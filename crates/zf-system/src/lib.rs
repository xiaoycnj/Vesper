mod audit;
mod backup;
mod release;
mod trash;
mod updater;
mod vault;

pub use audit::{AuditChain, AuditRecord};
pub use backup::BackupManager;
pub use release::ReleaseSigner;
pub use trash::{TrashEntry, TrashStore};
pub use updater::Updater;
pub use vault::Vault;

use std::path::{Path, PathBuf};
use zf_core::{Error, Result};

pub fn safe_join(root: &Path, relative: &str) -> Result<PathBuf> {
    let path = Path::new(relative);
    let mut components = path.components().peekable();
    if components.peek().is_none()
        || !components.all(|component| matches!(component, std::path::Component::Normal(_)))
    {
        return Err(Error::PolicyDenied("path escapes root".into()));
    }
    Ok(root.join(path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_join_rejects_traversal() {
        assert!(safe_join(Path::new("data"), "ok/file").is_ok());
        assert!(safe_join(Path::new("data"), "../secret").is_err());
    }

    #[test]
    fn safe_join_names_something_below_the_root() {
        for not_below in ["", ".", "/rooted"] {
            assert!(
                safe_join(Path::new("data"), not_below).is_err(),
                "{not_below:?} was accepted"
            );
        }
    }
}
