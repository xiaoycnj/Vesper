mod host;
mod manifest;
pub mod packages;
pub mod recovery;
mod registry;

pub use host::{PluginHost, PythonAdapter};
pub use manifest::{Capability, PluginEntry, PluginManifest, PluginType};
pub use registry::{PluginInfo, PluginRegistry, PluginStateStore};

use std::path::{Path, PathBuf};
use zf_core::{Error, Result};

pub fn safe_plugin_id(id: &str) -> Result<&str> {
    if id.is_empty()
        || id == "."
        || id == ".."
        || id
            .chars()
            .any(|ch| !(ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_')))
    {
        return Err(Error::InvalidRequest(
            "plugin id may contain only ASCII letters, digits, '.', '-' and '_'".into(),
        ));
    }
    Ok(id)
}

pub fn plugin_dir(root: &Path, id: &str) -> Result<PathBuf> {
    Ok(root.join(safe_plugin_id(id)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plugin_ids_cannot_escape() {
        assert!(safe_plugin_id("tool.file-tools").is_ok());
        assert!(safe_plugin_id("../private").is_err());
    }

    #[test]
    fn safe_mode_is_persistent_and_does_not_touch_user_data() {
        let directory = tempfile::tempdir().unwrap();
        let conversation_db = directory.path().join("kernel.db");
        std::fs::write(&conversation_db, b"session fixture").unwrap();
        assert!(!packages::safe_mode(directory.path()));
        packages::set_safe_mode(directory.path(), true).unwrap();
        assert!(packages::safe_mode(directory.path()));
        assert_eq!(std::fs::read(&conversation_db).unwrap(), b"session fixture");
        packages::set_safe_mode(directory.path(), false).unwrap();
        assert!(!packages::safe_mode(directory.path()));
    }
}
