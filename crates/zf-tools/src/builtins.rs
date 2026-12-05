use std::{
    io::Write,
    process::Stdio,
    sync::{Mutex, MutexGuard},
    time::Duration,
};

use async_trait::async_trait;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;
use zf_core::{DangerLevel, Error, Result, ToolDefinition};

use crate::{resolve_workspace_path, workspace_files::read_text, Tool, ToolContext};

fn lock_file_writes() -> Result<MutexGuard<'static, ()>> {
    static FILE_WRITES: Mutex<()> = Mutex::new(());
    FILE_WRITES
        .lock()
        .map_err(|_| Error::Tool("file write lock unavailable".into()))
}

pub struct CompleteTaskTool;

#[async_trait]
impl Tool for CompleteTaskTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "task.complete".into(),
            description: "Finish the task and return the final result to the user.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "result": {"type": "string", "description": "Final user-facing result"}
                },
                "required": ["result"],
                "additionalProperties": false
            }),
            danger_level: DangerLevel::Read,
            requires_approval: false,
        }
    }

    async fn execute(&self, _context: &ToolContext, arguments: Value) -> Result<Value> {
        let result = arguments
            .get("result")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::InvalidRequest("task.complete requires result".into()))?;
        Ok(json!({"result": result}))
    }
}

pub struct ListDirTool;

#[async_trait]
impl Tool for ListDirTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "fs.list".into(),
            description: "List files and directories inside the workspace.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Workspace-relative directory", "default": "."}
                },
                "additionalProperties": false
            }),
            danger_level: DangerLevel::Read,
            requires_approval: false,
        }
    }

    async fn execute(&self, context: &ToolContext, arguments: Value) -> Result<Value> {
        let path = arguments.get("path").and_then(Value::as_str).unwrap_or(".");
        let directory = resolve_workspace_path(context, path, false)?;
        let mut entries = Vec::new();
        for entry in std::fs::read_dir(&directory).map_err(Error::Io)? {
            let entry = entry.map_err(Error::Io)?;
            let metadata = entry.metadata().map_err(Error::Io)?;
            entries.push(json!({
                "name": entry.file_name().to_string_lossy(),
                "path": entry.path().strip_prefix(&context.workspace_root).unwrap_or(entry.path().as_path()).to_string_lossy(),
                "type": if metadata.is_dir() { "directory" } else if metadata.is_file() { "file" } else { "other" },
                "size": metadata.len(),
            }));
        }
        entries.sort_by(|left, right| {
            left["name"]
                .as_str()
                .unwrap_or_default()
                .cmp(right["name"].as_str().unwrap_or_default())
        });
        Ok(json!({"path": path, "entries": entries}))
    }
}

pub const VISUAL_GUIDE: &str = "visual_guide";
pub struct VisualGuideTool;

#[async_trait]
impl Tool for VisualGuideTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: VISUAL_GUIDE.into(),
            description: "Return the design and safety guide for a dsh-visual SVG reply fence."
                .into(),
            parameters: json!({"type":"object","properties":{},"additionalProperties":false}),
            danger_level: DangerLevel::Read,
            requires_approval: false,
        }
    }

    async fn execute(&self, _context: &ToolContext, _arguments: Value) -> Result<Value> {
        Ok(json!(include_str!(
            "../../../components/dsh-visual-output/guide.txt"
        )))
    }
}

pub struct WriteFileTool;

#[async_trait]
impl Tool for WriteFileTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "fs.write".into(),
            description: "Write a UTF-8 text file inside the workspace. Requires approval.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Workspace-relative file path"},
                    "content": {"type": "string", "description": "Full file content"}
                },
                "required": ["path", "content"],
                "additionalProperties": false
            }),
            danger_level: DangerLevel::Write,
            requires_approval: true,
        }
    }

    async fn execute(&self, context: &ToolContext, arguments: Value) -> Result<Value> {
        let path = required_string(&arguments, "path")?;
        let _guard = lock_file_writes()?;
        let change = prepare_write(context, path, &arguments)?;
        std::fs::write(&change.file, change.after.as_bytes()).map_err(Error::Io)?;
        Ok(json!({
            "path": path,
            "bytes": change.after.len(),
            "written": true,
            "diff": change.diff,
            "diff_truncated": change.diff_truncated,
        }))
    }
}

pub struct EditFileTool;

#[async_trait]
impl Tool for EditFileTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "fs.edit".into(),
            description: "Replace exact text in an existing file. The match must be unique by default. Read the file first and pass its source_hash. Requires approval.".into(),
            parameters: json!({
                "type":"object",
                "properties":{
                    "path":{"type":"string","description":"Workspace-relative file path"},
                    "old_string":{"type":"string","description":"Exact, non-empty text to replace, including context needed to make it unique"},
                    "new_string":{"type":"string","description":"Replacement text, which can be empty"},
                    "replace_all":{"type":"boolean","description":"Replace every exact occurrence instead of requiring one unique match","default":false},
                    "source_hash":{"type":"string","description":"source_hash from fs.read to reject changes made since that read"}
                },
                "required":["path","old_string","new_string"],
                "additionalProperties":false
            }),
            danger_level: DangerLevel::Write,
            requires_approval: true,
        }
    }

    async fn execute(&self, context: &ToolContext, arguments: Value) -> Result<Value> {
        let path = required_string(&arguments, "path")?;
        let _guard = lock_file_writes()?;
        let change = prepare_edit(context, path, &arguments)?;
        let parent = change
            .file
            .parent()
            .ok_or_else(|| Error::InvalidRequest("file has no parent".into()))?;
        let mut staged = tempfile::NamedTempFile::new_in(parent).map_err(Error::Io)?;
        staged
            .write_all(change.after.as_bytes())
            .map_err(Error::Io)?;
        staged.as_file().sync_all().map_err(Error::Io)?;
        let current = resolve_workspace_path(context, path, false)?;
        if current != change.file || read_text(&current, 2 * 1024 * 1024)? != change.source.text {
            return Err(Error::PolicyDenied(
                "file changed during the edit; read it and review a new diff".into(),
            ));
        }
        staged
            .as_file()
            .set_permissions(current.metadata().map_err(Error::Io)?.permissions())
            .map_err(Error::Io)?;
        staged
            .persist(&current)
            .map_err(|error| Error::Io(error.error))?;
        Ok(json!({
            "path": path, "bytes": change.after.len(), "written": true,
            "diff": change.diff, "diff_truncated": change.diff_truncated
        }))
    }
}

fn prepare_edit(context: &ToolContext, path: &str, arguments: &Value) -> Result<FileChange> {
    let old = required_string(arguments, "old_string")?;
    let new = required_string(arguments, "new_string")?;
    if old.is_empty()
        || old == new
        || old.len() > 1024 * 1024
        || new.len() > 1024 * 1024
        || old.contains('\0')
        || new.contains('\0')
    {
        return Err(Error::InvalidRequest(
            "edit requires distinct text up to 1 MiB and non-empty old_string".into(),
        ));
    }
    let replace_all = match arguments.get("replace_all") {
        None => false,
        Some(value) => value
            .as_bool()
            .ok_or_else(|| Error::InvalidRequest("replace_all must be a boolean".into()))?,
    };
    let file = resolve_workspace_path(context, path, false)?;
    let source = Source {
        text: read_text(&file, 2 * 1024 * 1024)?,
        exists: true,
    };
    check_expected_state(arguments, &source)?;
    if let Some(expected) = arguments.get("source_hash") {
        if expected.as_str() != Some(sha256(source.text.as_bytes()).as_str()) {
            return Err(Error::PolicyDenied(
                "file no longer matches source_hash; read it again before editing".into(),
            ));
        }
    }
    // The read window shows numbered lines. The model may supply LF for a CRLF file.
    let crlf = source.text.contains("\r\n")
        && source
            .text
            .match_indices('\n')
            .all(|(index, _)| index > 0 && source.text.as_bytes()[index - 1] == b'\r');
    let normalize = |text: &str| {
        if crlf {
            text.replace("\r\n", "\n").replace('\n', "\r\n")
        } else {
            text.to_owned()
        }
    };
    let old = normalize(old);
    let new = normalize(new);
    if old == new {
        return Err(Error::InvalidRequest(
            "the edit leaves the file unchanged".into(),
        ));
    }
    let count = source.text.matches(&old).count();
    if count == 0 {
        return Err(Error::Tool(
            "old_string was not found; read the relevant lines and retry with exact text".into(),
        ));
    }
    if count != 1 && !replace_all {
        return Err(Error::Tool(format!(
            "old_string matches {count} places; give more context or explicitly set replace_all"
        )));
    }
    let remaining = source.text.len() - count * old.len();
    if remaining.saturating_add(count.saturating_mul(new.len())) > 2 * 1024 * 1024 {
        return Err(Error::Tool("edited file would exceed 2 MiB".into()));
    }
    let after = source.text.replace(&old, &new);
    let (diff, diff_truncated) = unified_diff(path, &source.text, &after, context.max_output_chars);
    Ok(FileChange {
        file,
        source,
        after,
        diff,
        diff_truncated,
    })
}

pub struct PatchPreviewTool;

#[async_trait]
impl Tool for PatchPreviewTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "fs.patch.preview".into(),
            description: "Preview a workspace file patch without changing files.".into(),
            parameters: patch_parameters(),
            danger_level: DangerLevel::Read,
            requires_approval: false,
        }
    }

    async fn execute(&self, context: &ToolContext, arguments: Value) -> Result<Value> {
        preview_patch(context, &arguments)
    }
}

pub struct ApplyPatchTool;

#[async_trait]
impl Tool for ApplyPatchTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "fs.patch.apply".into(),
            description: "Apply a workspace file patch. Requires approval.".into(),
            parameters: patch_parameters(),
            danger_level: DangerLevel::Write,
            requires_approval: true,
        }
    }

    async fn execute(&self, context: &ToolContext, arguments: Value) -> Result<Value> {
        let path = required_string(&arguments, "path")?;
        let _guard = lock_file_writes()?;
        let change = prepare_patch(context, path, &arguments)?;
        std::fs::write(&change.file, change.after.as_bytes()).map_err(Error::Io)?;
        Ok(json!({
            "path": path,
            "written": true,
            "bytes": change.after.len(),
            "diff": change.diff,
            "diff_truncated": change.diff_truncated,
        }))
    }
}

fn patch_parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "Workspace-relative file path"},
            "patch": {"type": "string", "description": "Patch in the documented Begin/Update/Hunk/End format"}
        },
        "required": ["path", "patch"],
        "additionalProperties": false
    })
}

pub fn preview_patch(context: &ToolContext, arguments: &Value) -> Result<Value> {
    let relative = required_string(arguments, "path")?;
    let change = prepare_patch(context, relative, arguments)?;
    Ok(json!({
        "path": relative,
        "preview": true,
        "before_bytes": change.source.text.len(),
        "after_bytes": change.after.len(),
        "diff": change.diff,
        "diff_truncated": change.diff_truncated,
        "source_hash": sha256(change.source.text.as_bytes()),
        "source_exists": change.source.exists,
    }))
}

struct Source {
    text: String,
    exists: bool,
}

impl Source {
    fn read(file: &std::path::Path) -> Result<Self> {
        match std::fs::read_to_string(file) {
            Ok(text) => Ok(Self { text, exists: true }),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Self {
                text: String::new(),
                exists: false,
            }),
            Err(error) => Err(Error::Io(error)),
        }
    }
}

struct FileChange {
    file: std::path::PathBuf,
    source: Source,
    after: String,
    diff: String,
    diff_truncated: bool,
}

fn prepare_write(context: &ToolContext, relative: &str, arguments: &Value) -> Result<FileChange> {
    let content = required_string(arguments, "content")?;
    if content.len() > 1024 * 1024 {
        return Err(Error::Tool("content exceeds 1 MiB write limit".into()));
    }
    let file = resolve_workspace_path(context, relative, true)?;
    if file
        .metadata()
        .is_ok_and(|metadata| metadata.len() > 2 * 1024 * 1024)
    {
        return Err(Error::Tool("file exceeds 2 MiB write limit".into()));
    }
    let source = Source::read(&file)?;
    check_expected_state(arguments, &source)?;
    let (diff, diff_truncated) =
        unified_diff(relative, &source.text, content, context.max_output_chars);
    Ok(FileChange {
        file,
        source,
        after: content.to_owned(),
        diff,
        diff_truncated,
    })
}

fn prepare_patch(context: &ToolContext, relative: &str, arguments: &Value) -> Result<FileChange> {
    let patch = required_string(arguments, "patch")?;
    if patch.len() > 1024 * 1024 {
        return Err(Error::Tool("patch exceeds 1 MiB limit".into()));
    }
    let file = resolve_workspace_path(context, relative, true)?;
    validate_patch_target(relative, patch)?;
    let add_file = patch.lines().any(|line| line.starts_with("*** Add File:"));
    if add_file && file.exists() {
        return Err(Error::InvalidRequest(format!(
            "patch add target already exists: {relative}"
        )));
    }
    if !add_file && !file.is_file() {
        return Err(Error::NotFound(format!(
            "patch target does not exist: {relative}"
        )));
    }
    if file
        .metadata()
        .is_ok_and(|metadata| metadata.len() > 2 * 1024 * 1024)
    {
        return Err(Error::Tool("file exceeds 2 MiB patch limit".into()));
    }
    let source = Source::read(&file)?;
    check_expected_state(arguments, &source)?;
    let after = apply_patch_text(&source.text, patch)?;
    let (diff, diff_truncated) =
        unified_diff(relative, &source.text, &after, context.max_output_chars);
    Ok(FileChange {
        file,
        source,
        after,
        diff,
        diff_truncated,
    })
}

pub fn approval_preview(
    context: &ToolContext,
    name: &str,
    arguments: &Value,
) -> Result<Option<Value>> {
    let prepare: fn(&ToolContext, &str, &Value) -> Result<FileChange> = match name {
        "fs.write" => prepare_write,
        "fs.edit" => prepare_edit,
        "fs.patch.apply" => prepare_patch,
        _ => return Ok(None),
    };
    let path = required_string(arguments, "path")?;
    let change = prepare(context, path, arguments)?;
    Ok(Some(json!({
        "path": path,
        "diff": change.diff,
        "diff_truncated": change.diff_truncated,
        "source_hash": sha256(change.source.text.as_bytes()),
        "source_exists": change.source.exists,
    })))
}

fn check_expected_state(arguments: &Value, source: &Source) -> Result<()> {
    if let Some(expected) = arguments
        .get("_approval_source_hash")
        .and_then(Value::as_str)
    {
        if sha256(source.text.as_bytes()) != expected
            || source.exists
                != arguments["_approval_source_exists"]
                    .as_bool()
                    .unwrap_or(false)
        {
            return Err(Error::PolicyDenied(
                "file changed after approval; review the new diff".into(),
            ));
        }
    }
    Ok(())
}

fn sha256(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn validate_patch_target(path: &str, patch: &str) -> Result<()> {
    let headers = patch
        .lines()
        .filter(|line| line.starts_with("*** Update File:") || line.starts_with("*** Add File:"))
        .collect::<Vec<_>>();
    if headers.len() != 1 {
        return Err(Error::InvalidRequest(
            "patch has no supported file target".into(),
        ));
    }
    let header = headers[0];
    let target = header
        .split_once(':')
        .map(|(_, target)| target.trim())
        .unwrap_or_default();
    if target != path {
        return Err(Error::PolicyDenied(
            "patch target must match the approved workspace path".into(),
        ));
    }
    if patch
        .lines()
        .any(|line| line.starts_with("*** Delete File:") || line.starts_with("*** Move to:"))
    {
        return Err(Error::InvalidRequest(
            "delete and move directives are not supported".into(),
        ));
    }
    Ok(())
}

fn apply_patch_text(original: &str, patch: &str) -> Result<String> {
    let lines: Vec<&str> = patch.lines().collect();
    if lines.first().copied() != Some("*** Begin Patch")
        || lines.last().copied() != Some("*** End Patch")
    {
        return Err(Error::InvalidRequest(
            "patch must start with *** Begin Patch and end with *** End Patch".into(),
        ));
    }
    let newline = if original.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let mut output = original
        .split_terminator('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line).to_owned())
        .collect::<Vec<_>>();
    let trailing_newline = original.ends_with('\n');
    let mut index = 1;
    let mut found_update = false;
    let mut search_from = 0;
    while index + 1 < lines.len() {
        let header = lines[index];
        if let Some(update_path) = header.strip_prefix("*** Update File:") {
            if update_path.trim().is_empty() {
                return Err(Error::InvalidRequest("patch update path is empty".into()));
            }
            found_update = true;
            index += 1;
            while index + 1 < lines.len() && !lines[index].starts_with("*** ") {
                if !lines[index].starts_with("@@") {
                    return Err(Error::InvalidRequest(format!(
                        "expected patch hunk header at line {}",
                        index + 1
                    )));
                }
                let anchor = lines[index].trim_start_matches('@').trim();
                index += 1;
                let mut old = Vec::new();
                let mut new = Vec::new();
                while index + 1 < lines.len()
                    && !lines[index].starts_with("@@")
                    && !lines[index].starts_with("*** ")
                {
                    let line = lines[index];
                    if line == "\\ No newline at end of file" {
                        index += 1;
                        continue;
                    }
                    let (prefix, value) =
                        line.split_at(line.chars().next().map_or(0, char::len_utf8));
                    match prefix {
                        " " => {
                            old.push(value.to_owned());
                            new.push(value.to_owned());
                        }
                        "-" => old.push(value.to_owned()),
                        "+" => new.push(value.to_owned()),
                        _ => {
                            return Err(Error::InvalidRequest(format!(
                                "invalid patch line {}",
                                index + 1
                            )));
                        }
                    }
                    index += 1;
                }
                if old.is_empty() && new.is_empty() {
                    return Err(Error::InvalidRequest("empty patch hunk".into()));
                }
                let start = find_hunk(&output, &old, anchor, index, search_from)?;
                output.splice(start..start + old.len(), new);
                search_from = start;
            }
            continue;
        }
        if header.starts_with("*** Add File:") {
            if !output.is_empty() {
                return Err(Error::InvalidRequest(
                    "cannot add a patch to an existing file".into(),
                ));
            }
            index += 1;
            while index + 1 < lines.len() && !lines[index].starts_with("*** ") {
                let Some(content) = lines[index].strip_prefix('+') else {
                    return Err(Error::InvalidRequest(
                        "added file lines must start with +".into(),
                    ));
                };
                output.push(content.to_owned());
                index += 1;
            }
            found_update = true;
            continue;
        }
        return Err(Error::InvalidRequest(format!(
            "unsupported patch directive: {header}"
        )));
    }
    if !found_update {
        return Err(Error::InvalidRequest(
            "patch contains no file changes".into(),
        ));
    }
    let mut result = output.join(newline);
    if trailing_newline {
        result.push('\n');
    }
    Ok(result)
}

fn find_hunk(
    lines: &[String],
    old: &[String],
    anchor: &str,
    offset: usize,
    search_from: usize,
) -> Result<usize> {
    if old.is_empty() {
        if anchor.is_empty() {
            return Err(Error::InvalidRequest(
                "insertion-only hunks must include a context line".into(),
            ));
        }
        return lines
            .iter()
            .enumerate()
            .skip(search_from)
            .find(|(_, line)| line.contains(anchor))
            .map(|(position, _)| position + 1)
            .ok_or_else(|| Error::Tool(format!("patch context not found: {anchor}")));
    }
    let start = if anchor.is_empty() {
        search_from
    } else {
        lines
            .iter()
            .enumerate()
            .skip(search_from)
            .find(|(_, line)| line.contains(anchor))
            .map(|(position, _)| position)
            .ok_or_else(|| Error::Tool(format!("patch context not found: {anchor}")))?
    };
    lines[start..]
        .windows(old.len())
        .position(|window| window == old)
        .map(|position| start + position)
        .ok_or_else(|| Error::Tool(format!("patch hunk did not match near input line {offset}")))
}

fn unified_diff(path: &str, before: &str, after: &str, limit: usize) -> (String, bool) {
    if before == after {
        return (format!("--- a/{path}\n+++ b/{path}\n(no changes)"), false);
    }
    let old: Vec<_> = before
        .split_terminator('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect();
    let new: Vec<_> = after
        .split_terminator('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect();
    let mut prefix = 0;
    while prefix < old.len().min(new.len()) && old[prefix] == new[prefix] {
        prefix += 1;
    }
    let mut suffix = 0;
    while suffix
        < old
            .len()
            .saturating_sub(prefix)
            .min(new.len().saturating_sub(prefix))
        && old[old.len() - 1 - suffix] == new[new.len() - 1 - suffix]
    {
        suffix += 1;
    }
    let context_before = prefix.saturating_sub(3);
    let old_end = old.len() - suffix + suffix.min(3);
    let new_end = new.len() - suffix + suffix.min(3);
    let old_count = old_end - context_before;
    let new_count = new_end - context_before;
    let mut diff = format!(
        "--- a/{path}\n+++ b/{path}\n@@ -{},{} +{},{} @@\n",
        context_before + 1,
        old_count,
        context_before + 1,
        new_count
    );
    if context_before > 0 {
        diff.push_str("... unchanged lines omitted ...\n");
    }
    for line in &old[context_before..prefix] {
        diff.push(' ');
        diff.push_str(line);
        diff.push('\n');
    }
    for line in &old[prefix..old.len() - suffix] {
        diff.push('-');
        diff.push_str(line);
        diff.push('\n');
    }
    for line in &new[prefix..new.len() - suffix] {
        diff.push('+');
        diff.push_str(line);
        diff.push('\n');
    }
    if suffix > 0 {
        for line in &old[old.len() - suffix..old_end] {
            diff.push(' ');
            diff.push_str(line);
            diff.push('\n');
        }
    }
    if suffix > 3 {
        diff.push_str("... unchanged lines omitted ...\n");
    }
    let truncated = diff.chars().count() > limit;
    if truncated {
        let mut clipped = diff.chars().take(limit).collect::<String>();
        clipped.push_str("\n[diff truncated]");
        (clipped, true)
    } else {
        (diff, false)
    }
}

pub struct ShellTool;

#[async_trait]
impl Tool for ShellTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "process.exec".into(),
            description: "Run a shell command in the workspace. Requires approval.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "command": {"type": "string", "description": "Command line to execute"},
                    "timeout_secs": {"type": "integer", "minimum": 1, "maximum": 300}
                },
                "required": ["command"],
                "additionalProperties": false
            }),
            danger_level: DangerLevel::Execute,
            requires_approval: true,
        }
    }

    async fn execute(&self, context: &ToolContext, arguments: Value) -> Result<Value> {
        let command_line = required_string(&arguments, "command")?;
        let timeout = arguments
            .get("timeout_secs")
            .and_then(Value::as_u64)
            .map(Duration::from_secs)
            .unwrap_or(context.timeout)
            .min(context.timeout);
        let mut process = if cfg!(windows) {
            let mut command = tokio::process::Command::new("powershell");
            command.args(["-NoProfile", "-NonInteractive", "-Command", command_line]);
            command
        } else {
            let mut command = tokio::process::Command::new("sh");
            command.args(["-c", command_line]);
            command
        };
        let output_limit = context.max_output_chars.clamp(256, 1_000_000);
        process
            .current_dir(&context.workspace_root)
            .kill_on_drop(true)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = process.spawn().map_err(Error::Io)?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| Error::Tool("stdout pipe unavailable".into()))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| Error::Tool("stderr pipe unavailable".into()))?;
        let stdout_task = tokio::spawn(capture_stream(stdout, output_limit));
        let stderr_task = tokio::spawn(capture_stream(stderr, output_limit));
        let status = match tokio::time::timeout(timeout, child.wait()).await {
            Ok(result) => result?,
            Err(_) => {
                let _ = child.kill().await;
                return Err(Error::Timeout);
            }
        };
        let (stdout, stdout_truncated, stdout_chunks) = stdout_task
            .await
            .map_err(|error| Error::Tool(format!("stdout capture failed: {error}")))??;
        let (stderr, stderr_truncated, stderr_chunks) = stderr_task
            .await
            .map_err(|error| Error::Tool(format!("stderr capture failed: {error}")))??;
        Ok(json!({
            "exit_code": status.code(),
            "success": status.success(),
            "stdout": stdout,
            "stderr": stderr,
            "stdout_chunks": stdout_chunks,
            "stderr_chunks": stderr_chunks,
            "stdout_truncated": stdout_truncated,
            "stderr_truncated": stderr_truncated,
        }))
    }
}

const TERMINAL_CHUNK_BYTES: usize = 8192;

async fn capture_stream<R: tokio::io::AsyncRead + Unpin>(
    mut stream: R,
    limit: usize,
) -> std::io::Result<(String, bool, Vec<String>)> {
    let mut captured = Vec::new();
    let mut chunks = Vec::new();
    let mut buffer = [0_u8; TERMINAL_CHUNK_BYTES];
    let mut truncated = false;
    loop {
        let count = stream.read(&mut buffer).await?;
        if count == 0 {
            break;
        }
        let remaining = limit.saturating_sub(captured.len());
        let kept = count.min(remaining);
        if kept > 0 {
            let bytes = &buffer[..kept];
            captured.extend_from_slice(bytes);
            chunks.push(String::from_utf8_lossy(bytes).into_owned());
        }
        truncated |= kept < count;
    }
    let text = String::from_utf8_lossy(&captured).into_owned();
    let chunks = text
        .chars()
        .collect::<Vec<_>>()
        .chunks(2048)
        .map(|chunk| chunk.iter().collect())
        .collect();
    Ok((text, truncated, chunks))
}

fn required_string<'a>(arguments: &'a Value, key: &str) -> Result<&'a str> {
    arguments
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| Error::InvalidRequest(format!("{key} must be a string")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ToolRegistry;
    use std::path::Path;
    use zf_core::{PolicyConfig, RuntimeConfig, ToolCall};

    fn context(
        root: &Path,
        allow_write: bool,
        allow_shell: bool,
        max_output_chars: usize,
    ) -> ToolContext {
        let policy = PolicyConfig {
            workspace_root: root.to_path_buf(),
            allow_write,
            allow_shell,
            denied_paths: vec!["private".into(), ".git".into(), "target".into()],
        };
        let runtime = RuntimeConfig {
            tool_timeout_secs: 5,
            max_tool_output_chars: max_output_chars,
            ..Default::default()
        };
        ToolContext::from_config(&policy, &runtime).unwrap()
    }

    #[tokio::test]
    async fn exact_edit_preserves_crlf_and_requires_a_current_approved_unique_match() {
        let root = tempfile::tempdir().unwrap();
        let context = context(root.path(), true, false, 24_000);
        let path = root.path().join("notes.txt");
        let original = "title\r\nold\r\nend\r\nold\r\n";
        std::fs::write(&path, original).unwrap();
        let mut call = zf_core::ToolCall {
            id: "edit".into(),
            name: "fs.edit".into(),
            arguments: json!({"path":"notes.txt","old_string":"old","new_string":"new"}),
        };
        let tools = crate::ToolRegistry::with_builtins();
        assert!(matches!(
            tools.execute(&context, &call, false).await,
            Err(Error::ApprovalRequired(_))
        ));
        assert!(approval_preview(&context, &call.name, &call.arguments)
            .unwrap_err()
            .to_string()
            .contains("matches 2"));
        call.arguments["old_string"] = json!("title\nold");
        call.arguments["new_string"] = json!("title\nnew");
        call.arguments["source_hash"] = json!(sha256(original.as_bytes()));
        let approval = approval_preview(&context, &call.name, &call.arguments)
            .unwrap()
            .unwrap();
        assert!(approval["diff"].as_str().unwrap().contains("+new"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
        call.arguments["_approval_source_hash"] = approval["source_hash"].clone();
        call.arguments["_approval_source_exists"] = json!(true);
        let mut disabled = context.clone();
        disabled.allow_write = false;
        assert!(matches!(
            tools.execute(&disabled, &call, true).await,
            Err(Error::PolicyDenied(_))
        ));
        std::fs::write(&path, original.replace("end", "changed externally")).unwrap();
        assert!(matches!(
            tools.execute(&context, &call, true).await,
            Err(Error::PolicyDenied(_))
        ));
        assert!(std::fs::read_to_string(&path)
            .unwrap()
            .contains("changed externally"));
        std::fs::write(&path, original).unwrap();
        let result = tools.execute(&context, &call, true).await.unwrap();
        assert_eq!(result["written"], true);
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "title\r\nnew\r\nend\r\nold\r\n"
        );
    }

    #[tokio::test]
    async fn patch_preview_is_read_only_and_apply_returns_diff() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("note.txt"), "before\nkeep\n").unwrap();
        let context = context(root.path(), true, false, 4000);
        let arguments = json!({
            "path": "note.txt",
            "patch": "*** Begin Patch\n*** Update File: note.txt\n@@\n-before\n+after\n*** End Patch"
        });
        let preview = preview_patch(&context, &arguments).unwrap();
        assert!(preview["preview"].as_bool().unwrap());
        assert!(preview["diff"]
            .as_str()
            .unwrap()
            .contains("-before\n+after"));
        assert_eq!(
            std::fs::read_to_string(root.path().join("note.txt")).unwrap(),
            "before\nkeep\n"
        );

        let registry = ToolRegistry::with_builtins();
        let call = ToolCall {
            id: "patch".into(),
            name: "fs.patch.apply".into(),
            arguments,
        };
        assert!(matches!(
            registry.execute(&context, &call, false).await,
            Err(zf_core::Error::ApprovalRequired(_))
        ));
        let result = registry.execute(&context, &call, true).await.unwrap();
        assert!(result["written"].as_bool().unwrap());
        assert!(result["diff"].as_str().unwrap().contains("+after"));
        assert_eq!(
            std::fs::read_to_string(root.path().join("note.txt")).unwrap(),
            "after\nkeep\n"
        );
    }

    #[tokio::test]
    async fn patch_rejects_escape_denied_directory_and_mismatched_target() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join("private")).unwrap();
        std::fs::write(root.path().join("private/secret.txt"), "secret\n").unwrap();
        let context = context(root.path(), true, false, 4000);
        let patch = "*** Begin Patch\n*** Update File: note.txt\n@@\n-a\n+b\n*** End Patch";
        assert!(matches!(
            preview_patch(&context, &json!({"path":"../outside.txt","patch":patch})),
            Err(zf_core::Error::PolicyDenied(_)) | Err(zf_core::Error::NotFound(_))
        ));
        assert!(matches!(
            preview_patch(
                &context,
                &json!({"path":"private/secret.txt","patch":"*** Begin Patch\n*** Update File: private/secret.txt\n@@\n-secret\n+nope\n*** End Patch"})
            ),
            Err(zf_core::Error::PolicyDenied(_))
        ));
        assert!(matches!(
            preview_patch(
                &context,
                &json!({"path":"note.txt","patch":patch.replace("note.txt", "../outside.txt")})
            ),
            Err(zf_core::Error::PolicyDenied(_))
        ));
    }

    #[tokio::test]
    async fn approved_patch_rejects_a_file_changed_since_preview() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("note.txt");
        std::fs::write(&file, "before\n").unwrap();
        let context = context(root.path(), true, false, 4000);
        let arguments = json!({
            "path": "note.txt",
            "patch": "*** Begin Patch\n*** Update File: note.txt\n@@\n-before\n+approved\n*** End Patch"
        });
        let preview = approval_preview(&context, "fs.patch.apply", &arguments)
            .unwrap()
            .unwrap();
        std::fs::write(&file, "changed by another process\n").unwrap();
        let mut approved = arguments;
        approved["_approval_source_hash"] = preview["source_hash"].clone();
        approved["_approval_source_exists"] = preview["source_exists"].clone();
        assert!(matches!(
            ApplyPatchTool.execute(&context, approved).await,
            Err(zf_core::Error::PolicyDenied(message)) if message.contains("changed after approval")
        ));
        assert_eq!(
            std::fs::read_to_string(file).unwrap(),
            "changed by another process\n"
        );
    }

    #[tokio::test]
    async fn approved_patch_can_add_a_new_file() {
        let root = tempfile::tempdir().unwrap();
        let context = context(root.path(), true, false, 4000);
        let arguments = json!({
            "path": "new.txt",
            "patch": "*** Begin Patch\n*** Add File: new.txt\n+hello\n*** End Patch"
        });
        let preview = approval_preview(&context, "fs.patch.apply", &arguments)
            .unwrap()
            .unwrap();
        let mut approved = arguments;
        approved["_approval_source_hash"] = preview["source_hash"].clone();
        approved["_approval_source_exists"] = preview["source_exists"].clone();
        ApplyPatchTool.execute(&context, approved).await.unwrap();
        assert_eq!(
            std::fs::read_to_string(root.path().join("new.txt")).unwrap(),
            "hello"
        );
    }

    #[tokio::test]
    async fn shell_returns_real_exit_code_and_bounded_streams() {
        let root = tempfile::tempdir().unwrap();
        let context = context(root.path(), false, true, 512);
        let command = if cfg!(windows) {
            "[Console]::Out.Write('x' * 4096); [Console]::Error.Write('failure'); exit 7"
        } else {
            "head -c 4096 /dev/zero | tr '\\0' x; printf failure >&2; exit 7"
        };
        let output = ShellTool
            .execute(&context, json!({"command":command}))
            .await
            .unwrap();
        assert_eq!(output["exit_code"], 7);
        assert_eq!(output["success"], false);
        assert_eq!(output["stderr"], "failure");
        assert!(output["stdout_truncated"].as_bool().unwrap());
        assert!(output["stdout"].as_str().unwrap().len() <= 512);
        assert!(output["stdout_chunks"]
            .as_array()
            .unwrap()
            .iter()
            .all(Value::is_string));
    }
}
