//! Bounded local file discovery and line reads. The interfaces follow the
//! read/glob/grep workflow of DeepSeek Harness, using Vesper's workspace policy.
use std::{
    fs::File,
    io::Read,
    path::Path,
    time::{Duration, Instant},
};

use async_trait::async_trait;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use walkdir::WalkDir;
use zf_core::{DangerLevel, Error, Result, ToolDefinition};

use crate::{resolve_workspace_path, Tool, ToolContext};

const MAX_READ: usize = 2 * 1024 * 1024;
const MAX_SEARCH_FILE: usize = 1024 * 1024;
const MAX_SEARCH_BYTES: usize = 32 * 1024 * 1024;

pub struct ReadFileTool;

#[async_trait]
impl Tool for ReadFileTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "fs.read".into(),
            description: "Read a line window from a UTF-8 workspace file. Use next_offset to continue and source_hash as the basis for fs.edit.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Workspace-relative file path"},
                    "offset": {"type": "integer", "minimum": 1, "description": "First line (1-based, default 1)"},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 1000, "description": "Maximum lines (default 200)"}
                },
                "required": ["path"],
                "additionalProperties": false
            }),
            danger_level: DangerLevel::Read,
            requires_approval: false,
        }
    }

    async fn execute(&self, context: &ToolContext, arguments: Value) -> Result<Value> {
        let path = required(&arguments, "path")?;
        let offset = integer(&arguments, "offset", 1, usize::MAX)?;
        let limit = integer(&arguments, "limit", 200, 1000)?;
        let file = resolve_workspace_path(context, path, false)?;
        let content = read_text(&file, MAX_READ)?;
        let total_lines = content.lines().count();
        let mut page = String::new();
        let mut line_count = 0;
        let mut clipped_line = false;
        let budget = context.max_output_chars.clamp(1, 14_000);
        let mut remaining = budget;
        for line in content.split_inclusive('\n').skip(offset - 1).take(limit) {
            let length = line.chars().count();
            if length > remaining {
                if line_count == 0 {
                    page.extend(line.chars().take(remaining));
                    line_count = 1;
                    clipped_line = true;
                }
                break;
            }
            page.push_str(line);
            line_count += 1;
            remaining -= length;
        }
        let end = offset.saturating_sub(1).saturating_add(line_count);
        Ok(json!({
            "path": path, "content": page, "bytes": content.len(),
            "offset": offset, "line_count": line_count, "total_lines": total_lines,
            "next_offset": (end < total_lines).then(|| end + 1),
            "line_truncated": clipped_line,
            "source_hash": hex::encode(Sha256::digest(content.as_bytes()))
        }))
    }
}

/// The canvas's existing file-preview RPC still gets the whole bounded text.
pub fn read_workspace_file(context: &ToolContext, path: &str) -> Result<Value> {
    let file = resolve_workspace_path(context, path, false)?;
    let content = read_text(&file, MAX_READ)?;
    Ok(json!({"path": path, "bytes": content.len(), "content": content}))
}

pub(crate) fn read_text(file: &Path, cap: usize) -> Result<String> {
    let info = file.metadata().map_err(Error::Io)?;
    if !info.is_file() {
        return Err(Error::InvalidRequest("expected a regular text file".into()));
    }
    if info.len() > cap as u64 {
        return Err(Error::Tool(format!(
            "file exceeds the {cap}-byte read limit"
        )));
    }
    let mut content = String::new();
    File::open(file)
        .map_err(Error::Io)?
        .take(cap as u64 + 1)
        .read_to_string(&mut content)
        .map_err(Error::Io)?;
    if content.len() > cap {
        return Err(Error::Tool(format!(
            "file exceeds the {cap}-byte read limit"
        )));
    }
    if content.contains('\0') {
        return Err(Error::InvalidRequest(
            "expected UTF-8 text, found a binary file".into(),
        ));
    }
    Ok(content)
}

pub struct SearchFilesTool;

#[async_trait]
impl Tool for SearchFilesTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "fs.search".into(),
            description: "Find files by name or search UTF-8 workspace text for a literal string. Returns relative paths and line numbers. Use fs.read for context; no shell is needed.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "Literal text or part of a file name"},
                    "path": {"type": "string", "description": "Workspace-relative directory or file (default .)"},
                    "mode": {"type": "string", "enum": ["text","name"], "default": "text"},
                    "extension": {"type": "string", "description": "Optional file extension, e.g. rs"},
                    "case_sensitive": {"type": "boolean", "default": true},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 100, "default": 40}
                },
                "required": ["query"],
                "additionalProperties": false
            }),
            danger_level: DangerLevel::Read,
            requires_approval: false,
        }
    }

    async fn execute(&self, context: &ToolContext, arguments: Value) -> Result<Value> {
        let context = context.clone();
        tokio::task::spawn_blocking(move || search(&context, &arguments))
            .await
            .map_err(|error| Error::Tool(error.to_string()))?
    }
}

fn search(context: &ToolContext, arguments: &Value) -> Result<Value> {
    let raw = required(arguments, "query")?;
    if raw.trim().is_empty() || raw.len() > 512 || raw.contains(['\r', '\n', '\0']) {
        return Err(Error::InvalidRequest(
            "query must be a non-empty, single-line string up to 512 bytes".into(),
        ));
    }
    let path = arguments.get("path").and_then(Value::as_str).unwrap_or(".");
    let root = resolve_workspace_path(context, path, false)?;
    let names = match arguments
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("text")
    {
        "name" => true,
        "text" => false,
        _ => return Err(Error::InvalidRequest("mode must be text or name".into())),
    };
    let extension = arguments
        .get("extension")
        .and_then(Value::as_str)
        .map(|value| value.trim_start_matches('.'));
    let case_sensitive = arguments
        .get("case_sensitive")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let query = if case_sensitive {
        raw.to_owned()
    } else {
        raw.to_lowercase()
    };
    let matches = |value: &str| {
        if case_sensitive {
            value.contains(&query)
        } else {
            value.to_lowercase().contains(&query)
        }
    };
    let limit = integer(arguments, "limit", 40, 100)?;
    let started = Instant::now();
    let mut budget = context.max_output_chars.clamp(512, 14_000);
    let mut scanned_bytes = 0;
    let mut skipped = 0;
    let mut truncated = false;
    let mut results = Vec::new();
    let walk = WalkDir::new(root)
        .follow_links(false)
        .max_depth(32)
        .sort_by_file_name()
        .into_iter()
        .filter_entry(|entry| {
            !entry.file_type().is_symlink()
                && (entry.depth() == 0 || entry.file_name() != ".git")
                && entry.path().to_str().is_some_and(|path| {
                    resolve_workspace_path(context, path, false)
                        .is_ok_and(|resolved| resolved == entry.path())
                })
        });
    'tree: for (index, entry) in walk.enumerate() {
        if index >= 8000 || started.elapsed() >= context.timeout.min(Duration::from_secs(5)) {
            truncated = true;
            break;
        }
        let Ok(entry) = entry else {
            skipped += 1;
            continue;
        };
        if !entry.file_type().is_file() {
            if entry.depth() == 32 {
                truncated = true;
            }
            continue;
        }
        if extension.is_some_and(|expected| {
            !entry
                .path()
                .extension()
                .and_then(|value| value.to_str())
                .is_some_and(|value| value.eq_ignore_ascii_case(expected))
        }) {
            continue;
        }
        let relative = entry
            .path()
            .strip_prefix(&context.workspace_root)
            .map_err(|_| Error::PolicyDenied("search path escapes workspace".into()))?
            .to_string_lossy()
            .replace('\\', "/");
        let content;
        let mut lines = if names {
            None
        } else {
            if scanned_bytes >= MAX_SEARCH_BYTES {
                truncated = true;
                break;
            }
            let cap = MAX_SEARCH_FILE.min(MAX_SEARCH_BYTES - scanned_bytes);
            let Ok(text) = read_text(entry.path(), cap) else {
                skipped += 1;
                continue;
            };
            scanned_bytes += text.len();
            content = text;
            Some(content.lines().enumerate())
        };
        let found = |line: usize, text: &str| {
            json!({
                "path": relative, "line": (line != 0).then_some(line),
                "text": text.chars().take(240).collect::<String>()
            })
        };
        let add = |item: Value, results: &mut Vec<Value>, budget: &mut usize| {
            let cost = item.to_string().len() + 1;
            if results.len() == limit || cost > *budget {
                return false;
            }
            *budget -= cost;
            results.push(item);
            true
        };
        if let Some(lines) = lines.as_mut() {
            for (index, line) in lines {
                if matches(line) && !add(found(index + 1, line), &mut results, &mut budget) {
                    truncated = true;
                    break 'tree;
                }
            }
        } else if matches(&entry.file_name().to_string_lossy())
            && !add(found(0, ""), &mut results, &mut budget)
        {
            truncated = true;
            break;
        }
    }
    Ok(
        json!({ "path": path, "query": raw, "matches": results, "truncated": truncated, "skipped": skipped }),
    )
}

fn integer(arguments: &Value, key: &str, default: usize, max: usize) -> Result<usize> {
    let Some(value) = arguments.get(key) else {
        return Ok(default);
    };
    value
        .as_u64()
        .and_then(|number| usize::try_from(number).ok())
        .filter(|number| (1..=max).contains(number))
        .ok_or_else(|| Error::InvalidRequest(format!("{key} must be an integer from 1 to {max}")))
}

fn required<'a>(arguments: &'a Value, key: &str) -> Result<&'a str> {
    arguments
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| Error::InvalidRequest(format!("missing {key}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use zf_core::{PolicyConfig, RuntimeConfig};

    #[tokio::test]
    async fn read_pages_preserve_text_and_offer_a_stable_continuation() {
        let root = tempfile::tempdir().unwrap();
        let source = "开头\r\n第二行\r\nlast";
        std::fs::write(root.path().join("notes.txt"), source).unwrap();
        let context = ToolContext::from_config(
            &PolicyConfig {
                workspace_root: root.path().into(),
                ..Default::default()
            },
            &RuntimeConfig::default(),
        )
        .unwrap();
        let page = ReadFileTool
            .execute(&context, json!({"path":"notes.txt","offset":2,"limit":1}))
            .await
            .unwrap();
        assert_eq!(page["content"], "第二行\r\n");
        assert_eq!(page["next_offset"], 3);
        assert_eq!(page["total_lines"], 3);
        assert_eq!(
            page["source_hash"],
            hex::encode(Sha256::digest(source.as_bytes()))
        );
        assert_eq!(
            read_workspace_file(&context, "notes.txt").unwrap()["content"],
            source
        );
        assert!(ReadFileTool
            .execute(&context, json!({"path":"notes.txt","offset":0}))
            .await
            .is_err());
    }

    #[tokio::test]
    async fn search_returns_numbered_matches_and_excludes_denied_and_outside_files() {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("workspace");
        std::fs::create_dir_all(workspace.join("private")).unwrap();
        std::fs::write(workspace.join("note.txt"), "title\nNeedle\n").unwrap();
        std::fs::write(workspace.join("private/secret.txt"), "Needle").unwrap();
        std::fs::write(root.path().join("elsewhere.txt"), "Needle").unwrap();
        let context = ToolContext::from_config(
            &PolicyConfig {
                workspace_root: workspace,
                denied_paths: vec!["private".into()],
                ..Default::default()
            },
            &RuntimeConfig::default(),
        )
        .unwrap();
        let found = SearchFilesTool
            .execute(&context, json!({"query":"needle","case_sensitive":false}))
            .await
            .unwrap();
        assert_eq!(
            found["matches"],
            json!([{"path":"note.txt","line":2,"text":"Needle"}])
        );
        let names = SearchFilesTool
            .execute(
                &context,
                json!({"query":"note","mode":"name","extension":"txt"}),
            )
            .await
            .unwrap();
        assert_eq!(names["matches"][0]["path"], "note.txt");
        assert!(SearchFilesTool
            .execute(
                &context,
                json!({"query":"Needle","path":"../elsewhere.txt"})
            )
            .await
            .is_err());
    }
}
