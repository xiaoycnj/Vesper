use std::{fs::File, path::Path};

use flate2::{write::GzEncoder, Compression};
use walkdir::WalkDir;
use zf_core::{Error, Result};

#[derive(Debug, Clone)]
pub struct BackupManager {
    pub excludes: Vec<String>,
}

impl Default for BackupManager {
    fn default() -> Self {
        Self {
            excludes: vec![
                "private".into(),
                ".git".into(),
                "target".into(),
                "data".into(),
            ],
        }
    }
}

impl BackupManager {
    pub fn create(&self, source: &Path, output: &Path) -> Result<u64> {
        if !source.is_dir() {
            return Err(Error::InvalidRequest(
                "backup source must be a directory".into(),
            ));
        }
        if let Some(parent) = output
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
        {
            std::fs::create_dir_all(parent)?;
        }
        let file = File::create(output)?;
        let encoder = GzEncoder::new(file, Compression::default());
        let mut archive = tar::Builder::new(encoder);
        let mut bytes = 0_u64;
        for entry in WalkDir::new(source) {
            let entry = entry.map_err(|error| Error::Tool(error.to_string()))?;
            let relative = entry
                .path()
                .strip_prefix(source)
                .map_err(|error| Error::Tool(error.to_string()))?;
            if entry.file_type().is_dir() && relative.as_os_str().is_empty() {
                continue;
            }
            if self.excludes.iter().any(|excluded| {
                relative.components().any(|component| {
                    component
                        .as_os_str()
                        .to_string_lossy()
                        .eq_ignore_ascii_case(excluded)
                })
            }) {
                continue;
            }
            if entry.file_type().is_file() {
                bytes += entry
                    .metadata()
                    .map_err(|error| Error::Tool(error.to_string()))?
                    .len();
            }
            let mut header = tar::Header::new_gnu();
            header
                .set_path(relative)
                .map_err(|error| Error::Tool(error.to_string()))?;
            if entry.file_type().is_dir() {
                header.set_entry_type(tar::EntryType::Directory);
                header.set_size(0);
                header.set_mode(0o755);
                header.set_cksum();
                archive
                    .append_data(&mut header, relative, std::io::empty())
                    .map_err(|error| Error::Tool(error.to_string()))?;
            } else {
                let mut source = File::open(entry.path())?;
                header.set_entry_type(tar::EntryType::Regular);
                header.set_size(
                    entry
                        .metadata()
                        .map_err(|error| Error::Tool(error.to_string()))?
                        .len(),
                );
                header.set_mode(0o644);
                header.set_cksum();
                archive
                    .append_data(&mut header, relative, &mut source)
                    .map_err(|error| Error::Tool(error.to_string()))?;
            }
        }
        archive.into_inner()?.finish()?;
        Ok(bytes)
    }

    pub fn restore(&self, archive_path: &Path, destination: &Path) -> Result<()> {
        std::fs::create_dir_all(destination)?;
        let file = File::open(archive_path)?;
        let decoder = flate2::read::GzDecoder::new(file);
        let mut archive = tar::Archive::new(decoder);
        for entry in archive
            .entries()
            .map_err(|error| Error::Tool(error.to_string()))?
        {
            let mut entry = entry.map_err(|error| Error::Tool(error.to_string()))?;
            let unpacked = entry
                .unpack_in(destination)
                .map_err(|error| Error::Tool(error.to_string()))?;
            if !unpacked {
                return Err(Error::PolicyDenied(format!(
                    "archive entry escapes the destination: {}",
                    String::from_utf8_lossy(&entry.path_bytes())
                )));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backup_round_trip_preserves_files() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("source");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::write(source.join("a.txt"), "hello").unwrap();
        let archive = directory.path().join("backup.tar.gz");
        let manager = BackupManager::default();
        manager.create(&source, &archive).unwrap();
        let restored = directory.path().join("restored");
        manager.restore(&archive, &restored).unwrap();
        assert_eq!(
            std::fs::read_to_string(restored.join("a.txt")).unwrap(),
            "hello"
        );
    }

    #[test]
    fn restore_keeps_a_rooted_entry_inside_the_destination() {
        let directory = tempfile::tempdir().unwrap();
        let archive = directory.path().join("backup.tar.gz");
        let name = b"/vesper-restore-rooted/a.txt";
        let mut header = tar::Header::new_gnu();
        header.as_old_mut().name[..name.len()].copy_from_slice(name);
        header.set_entry_type(tar::EntryType::Regular);
        header.set_size(5);
        header.set_mode(0o644);
        header.set_cksum();
        let encoder = GzEncoder::new(File::create(&archive).unwrap(), Compression::default());
        let mut builder = tar::Builder::new(encoder);
        builder.append(&header, &b"hello"[..]).unwrap();
        builder.into_inner().unwrap().finish().unwrap();

        let restored = directory.path().join("restored");
        BackupManager::default()
            .restore(&archive, &restored)
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(restored.join("vesper-restore-rooted/a.txt")).unwrap(),
            "hello"
        );
    }
}
