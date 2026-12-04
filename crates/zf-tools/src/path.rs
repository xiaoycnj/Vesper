use std::path::{Component, Path, PathBuf};

use zf_core::{Error, Result};

use crate::ToolContext;

pub fn resolve_workspace_path(
    context: &ToolContext,
    input: &str,
    for_write: bool,
) -> Result<PathBuf> {
    let input = input.trim();
    if input.is_empty() {
        return Err(Error::InvalidRequest("path cannot be empty".into()));
    }
    let raw = Path::new(input);
    let candidate = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        context.workspace_root.join(raw)
    };
    let resolved = canonicalize_target(&candidate, for_write)?;
    if !resolved.starts_with(&context.workspace_root) {
        return Err(Error::PolicyDenied(format!(
            "path escapes workspace: {}",
            candidate.display()
        )));
    }
    let relative = resolved
        .strip_prefix(&context.workspace_root)
        .unwrap_or(&resolved);
    if path_is_denied(relative, &context.denied_paths) {
        return Err(Error::PolicyDenied(format!(
            "path is in a denied directory: {}",
            resolved.display()
        )));
    }
    Ok(resolved)
}

fn canonicalize_target(path: &Path, for_write: bool) -> Result<PathBuf> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => return std::fs::canonicalize(path).map_err(Error::Io),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(Error::Io(error)),
    }
    if !for_write {
        return Err(Error::NotFound(format!(
            "path does not exist: {}",
            path.display()
        )));
    }
    let parent = path
        .parent()
        .ok_or_else(|| Error::InvalidRequest("path has no parent".into()))?;
    let canonical_parent = std::fs::canonicalize(parent).map_err(Error::Io)?;
    let file_name = path
        .file_name()
        .ok_or_else(|| Error::InvalidRequest("path has no file name".into()))?;
    Ok(canonical_parent.join(file_name))
}

fn path_is_denied(path: &Path, denied_paths: &[String]) -> bool {
    let components: Vec<String> = path
        .components()
        .filter_map(|component| match component {
            Component::Normal(value) => Some(value.to_string_lossy().to_string()),
            _ => None,
        })
        .collect();
    denied_paths
        .iter()
        .map(String::as_str)
        .chain([".vesper-plugin-store"])
        .any(|denied| {
            let denied = denied.trim_matches('/').trim_matches('\\');
            components.iter().any(|component| {
                if cfg!(windows) {
                    component.eq_ignore_ascii_case(denied)
                } else {
                    component == denied
                }
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn context(root: PathBuf) -> ToolContext {
        ToolContext {
            workspace_root: root,
            allow_write: false,
            allow_shell: false,
            denied_paths: vec!["private".into()],
            timeout: std::time::Duration::from_secs(5),
            max_output_chars: 24_000,
        }
    }

    #[test]
    fn traversal_is_rejected() {
        let directory = tempfile::tempdir().unwrap();
        let context = context(directory.path().canonicalize().unwrap());
        assert!(matches!(
            resolve_workspace_path(&context, "../outside.txt", false),
            Err(Error::PolicyDenied(_)) | Err(Error::NotFound(_))
        ));
    }

    #[test]
    fn denied_directory_is_rejected() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::create_dir(directory.path().join("private")).unwrap();
        std::fs::write(directory.path().join("private/secret.txt"), "secret").unwrap();
        let context = context(directory.path().canonicalize().unwrap());
        assert!(matches!(
            resolve_workspace_path(&context, "private/secret.txt", false),
            Err(Error::PolicyDenied(_))
        ));
    }

    #[test]
    fn dangling_symlink_is_not_a_new_file_inside_the_workspace() {
        let directory = tempfile::tempdir().unwrap();
        let workspace = directory.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        let outside = directory.path().join("outside.txt");
        let link = workspace.join("notes.txt");
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&outside, &link);
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_file(&outside, &link);
        // Windows creates symlinks only with Developer Mode or SeCreateSymbolicLinkPrivilege;
        // without either it fails with ERROR_PRIVILEGE_NOT_HELD and the case cannot be built.
        if matches!(&linked, Err(error) if error.raw_os_error() == Some(1314)) {
            return;
        }
        linked.unwrap();
        let context = context(workspace.canonicalize().unwrap());
        assert!(resolve_workspace_path(&context, "notes.txt", true).is_err());
    }
}
