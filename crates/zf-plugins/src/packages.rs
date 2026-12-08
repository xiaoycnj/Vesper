use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zf_core::{Error, Result};

pub const STORE_DIR: &str = ".vesper-plugin-store";
pub const SKILL_PERMISSION: &str = "skill.load";
pub const MAX_PACKAGE_BYTES: usize = 10 * 1024 * 1024;
const MAX_RECORD_BYTES: usize = 4 * 1024 * 1024;
const MAX_INSTALLED: usize = 64;
pub static PACKAGE_MUTATIONS: Mutex<()> = Mutex::new(());
const SAFE_MODE_FILE: &str = "plugins.safe-mode";

pub fn safe_mode(data: &Path) -> bool {
    fs::symlink_metadata(data.join(SAFE_MODE_FILE))
        .is_ok_and(|metadata| metadata.is_file() && !metadata.file_type().is_symlink())
}

pub fn set_safe_mode(data: &Path, enabled: bool) -> Result<()> {
    fs::create_dir_all(data)?;
    let path = data.join(SAFE_MODE_FILE);
    if enabled {
        match fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {
                return Ok(())
            }
            Ok(_) => {
                return Err(Error::PolicyDenied(
                    "plugin safe-mode marker must not be a link".into(),
                ))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        let mut file = tempfile::NamedTempFile::new_in(data)?;
        file.write_all(b"safe\n")?;
        file.as_file().sync_all()?;
        file.persist(path).map_err(|error| error.error)?;
    } else {
        match fs::remove_file(path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

#[derive(Clone, Serialize, Deserialize)]
pub struct PackageInfo {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub digest: String,
    pub capabilities: Vec<String>,
    pub python: bool,
    #[serde(default)]
    pub client: Option<ClientExtension>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ClientExtension {
    pub accent: Option<String>,
    pub shortcuts: Vec<ClientShortcut>,
    pub panels: Vec<ClientPanel>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClientShortcut {
    pub label: String,
    pub prompt: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClientPanel {
    pub title: String,
    pub body: String,
}

impl ClientExtension {
    pub fn validate(&self) -> Result<()> {
        if self.accent.as_ref().is_some_and(|color| {
            color.len() != 7
                || !color.starts_with('#')
                || !color[1..].bytes().all(|byte| byte.is_ascii_hexdigit())
        }) || self.shortcuts.len() > 8
            || self.panels.len() > 6
            || self.shortcuts.iter().any(|item| {
                item.label.trim().is_empty()
                    || item.label.chars().count() > 48
                    || item.prompt.trim().is_empty()
                    || item.prompt.chars().count() > 1000
            })
            || self.panels.iter().any(|item| {
                item.title.trim().is_empty()
                    || item.title.chars().count() > 48
                    || item.body.trim().is_empty()
                    || item.body.chars().count() > 1200
            })
        {
            return Err(Error::InvalidRequest(
                "invalid declarative client extension".into(),
            ));
        }
        Ok(())
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct PackagedSkill {
    pub name: String,
    pub description: String,
    pub text: String,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct InstalledPackage {
    pub info: PackageInfo,
    pub skills: BTreeMap<String, PackagedSkill>,
    pub grant_skills: bool,
    #[serde(default)]
    pub python_grants: PythonGrants,
    #[serde(default)]
    pub python_epoch: String,
    #[serde(default)]
    pub grant_client: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct PythonGrants {
    pub register_tools: bool,
    pub file_read: bool,
    pub file_write: bool,
    pub network_hosts: Vec<String>,
}

pub fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub fn safe_component(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    let device = matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || (stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
        .is_some_and(|suffix| {
            matches!(
                suffix,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        }));
    !name.is_empty()
        && !device
        && !name.ends_with(['.', ' '])
        && !name.chars().any(|ch| {
            ch.is_control() || matches!(ch, '/' | '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*')
        })
}

pub fn valid_id(id: &str) -> bool {
    id.len() <= 64
        && id
            .bytes()
            .next()
            .is_some_and(|byte| byte.is_ascii_alphanumeric())
        && super::safe_plugin_id(id).is_ok()
        && safe_component(id)
}

pub fn bounded_bytes(path: &Path, max: usize) -> Result<Vec<u8>> {
    let file = File::open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > max as u64 {
        return Err(Error::InvalidRequest(
            "plugin file exceeds its size limit".into(),
        ));
    }
    let mut bytes = Vec::new();
    file.take(max as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > max {
        return Err(Error::InvalidRequest(
            "plugin file exceeds its size limit".into(),
        ));
    }
    Ok(bytes)
}

pub struct PackageStore<'a> {
    data: &'a Path,
    scope: String,
}

impl<'a> PackageStore<'a> {
    pub fn new(data: &'a Path, canonical_workspace: &Path) -> Self {
        let root = canonical_workspace.to_string_lossy();
        let scope = if cfg!(windows) {
            root.to_ascii_lowercase()
        } else {
            root.into_owned()
        };
        Self {
            data,
            scope: digest(scope.as_bytes()),
        }
    }

    fn directory(&self, name: &str, create: bool) -> Result<Option<PathBuf>> {
        if create {
            fs::create_dir_all(self.data)?;
        }
        let mut path = match self.data.canonicalize() {
            Ok(path) => path,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        for part in [STORE_DIR, &self.scope, name] {
            path.push(part);
            match fs::symlink_metadata(&path) {
                Ok(metadata)
                    if metadata.is_dir()
                        && !metadata.file_type().is_symlink()
                        && path.canonicalize()? == path => {}
                Ok(_) => {
                    return Err(Error::PolicyDenied(
                        "plugin store directory must not be a link".into(),
                    ))
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound && create => {
                    fs::create_dir(&path)?
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(error) => return Err(error.into()),
            }
        }
        Ok(Some(path))
    }

    fn read_record(path: &Path) -> Result<InstalledPackage> {
        if fs::symlink_metadata(path)?.file_type().is_symlink() || path.canonicalize()? != path {
            return Err(Error::PolicyDenied(
                "plugin record must not be a link".into(),
            ));
        }
        let record: InstalledPackage =
            serde_json::from_slice(&bounded_bytes(path, MAX_RECORD_BYTES)?)?;
        if !valid_id(&record.info.id)
            || path.file_stem().and_then(|name| name.to_str())
                != Some(&record.info.id.to_ascii_lowercase())
        {
            return Err(Error::InvalidRequest(
                "plugin record ID does not match its filename".into(),
            ));
        }
        Ok(record)
    }

    pub fn get(&self, id: &str) -> Result<Option<InstalledPackage>> {
        if !valid_id(id) {
            return Err(Error::InvalidRequest("invalid plugin ID".into()));
        }
        let Some(directory) = self.directory("installed", false)? else {
            return Ok(None);
        };
        let path = directory.join(format!("{}.json", id.to_ascii_lowercase()));
        match Self::read_record(&path) {
            Ok(record) => Ok(Some(record)),
            Err(Error::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub fn list(&self) -> Result<Vec<InstalledPackage>> {
        let Some(directory) = self.directory("installed", false)? else {
            return Ok(Vec::new());
        };
        let mut records = Vec::new();
        for entry in fs::read_dir(directory)? {
            let path = entry?.path();
            if path.extension().and_then(|value| value.to_str()) == Some("json") {
                if records.len() >= MAX_INSTALLED {
                    return Err(Error::InvalidRequest("too many managed plugins".into()));
                }
                records.push(Self::read_record(&path)?);
            }
        }
        records.sort_by(|left, right| left.info.id.cmp(&right.info.id));
        Ok(records)
    }

    pub fn install(
        &self,
        record: &InstalledPackage,
        bytes: &[u8],
        previous: Option<&str>,
    ) -> Result<()> {
        let current = self.get(&record.info.id)?;
        if current.as_ref().map(|record| record.info.digest.as_str()) != previous {
            return Err(Error::InvalidRequest(
                "installed version changed; review again".into(),
            ));
        }
        if current.is_none() && self.list()?.len() >= MAX_INSTALLED {
            return Err(Error::InvalidRequest("too many managed plugins".into()));
        }
        if bytes.len() > MAX_PACKAGE_BYTES || digest(bytes) != record.info.digest {
            return Err(Error::InvalidRequest(
                "reviewed plugin package bytes changed".into(),
            ));
        }
        let directory = self
            .directory("packages", true)?
            .ok_or_else(|| Error::Storage("plugin store unavailable".into()))?;
        let path = directory.join(format!("{}.zplug", record.info.digest));
        // Replace the archive atomically too. Do not open an existing destination for writes.
        atomic_write(&directory, &path, bytes)?;
        self.write_record(record)
    }

    pub fn set_grant(&self, id: &str, expected: &str, grant: bool) -> Result<()> {
        let mut record = self
            .get(id)?
            .ok_or_else(|| Error::NotFound(format!("plugin {id}")))?;
        if record.info.digest != expected || (grant && record.skills.is_empty()) {
            return Err(Error::InvalidRequest(
                "plugin permissions changed; review again".into(),
            ));
        }
        record.grant_skills = grant;
        self.write_record(&record)
    }

    pub fn set_client_grant(&self, id: &str, expected: &str, grant: bool) -> Result<()> {
        let mut record = self
            .get(id)?
            .ok_or_else(|| Error::NotFound(format!("plugin {id}")))?;
        if record.info.digest != expected || (grant && record.info.client.is_none()) {
            return Err(Error::InvalidRequest(
                "plugin permissions changed; review again".into(),
            ));
        }
        record.grant_client = grant;
        self.write_record(&record)
    }

    pub fn revoke_all_grants(&self, id: &str, expected: &str) -> Result<()> {
        let mut record = self
            .get(id)?
            .ok_or_else(|| Error::NotFound(format!("plugin {id}")))?;
        if record.info.digest != expected {
            return Err(Error::InvalidRequest(
                "plugin permissions changed; review again".into(),
            ));
        }
        record.grant_skills = false;
        record.grant_client = false;
        record.python_grants = PythonGrants::default();
        record.python_epoch = uuid::Uuid::new_v4().to_string();
        self.write_record(&record)
    }

    pub fn set_python_grants(
        &self,
        reviewed: &InstalledPackage,
        grants: PythonGrants,
        epoch: String,
    ) -> Result<()> {
        let mut current = self
            .get(&reviewed.info.id)?
            .ok_or_else(|| Error::NotFound(format!("plugin {}", reviewed.info.id)))?;
        if current.info.digest != reviewed.info.digest
            || current.python_epoch != reviewed.python_epoch
        {
            return Err(Error::InvalidRequest(
                "plugin permissions changed; review again".into(),
            ));
        }
        current.python_grants = grants;
        current.python_epoch = epoch;
        self.write_record(&current)
    }

    pub fn clear_all_permissions(data: &'a Path) -> Result<()> {
        let _guard = PACKAGE_MUTATIONS
            .lock()
            .map_err(|_| Error::Storage("plugin store is unavailable".into()))?;
        let root = data.canonicalize()?.join(STORE_DIR);
        let metadata = match fs::symlink_metadata(&root) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
        };
        if !metadata.is_dir() || metadata.file_type().is_symlink() || root.canonicalize()? != root {
            return Err(Error::PolicyDenied(
                "plugin store directory must not be a link".into(),
            ));
        }
        for entry in fs::read_dir(root)? {
            let Some(scope) = entry?.file_name().into_string().ok().filter(|name| {
                name.len() == 64 && name.bytes().all(|byte| byte.is_ascii_hexdigit())
            }) else {
                continue;
            };
            let store = Self { data, scope };
            for mut record in store.list()? {
                record.grant_skills = false;
                record.grant_client = false;
                record.python_grants = PythonGrants::default();
                record.python_epoch = uuid::Uuid::new_v4().to_string();
                store.write_record(&record)?;
            }
        }
        Ok(())
    }

    pub fn archive(&self, record: &InstalledPackage) -> Result<Vec<u8>> {
        let digest_name = &record.info.digest;
        if digest_name.len() != 64 || !digest_name.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(Error::InvalidRequest("invalid stored plugin digest".into()));
        }
        let directory = self
            .directory("packages", false)?
            .ok_or_else(|| Error::NotFound("plugin archive".into()))?;
        let path = directory.join(format!("{digest_name}.zplug"));
        if fs::symlink_metadata(&path)?.file_type().is_symlink() || path.canonicalize()? != path {
            return Err(Error::PolicyDenied(
                "plugin archive must not be a link".into(),
            ));
        }
        let bytes = bounded_bytes(&path, MAX_PACKAGE_BYTES)?;
        if digest(&bytes) != *digest_name {
            return Err(Error::InvalidRequest(
                "stored plugin package checksum mismatch".into(),
            ));
        }
        Ok(bytes)
    }

    pub fn uninstall(&self, id: &str, expected: &str) -> Result<()> {
        let record = self
            .get(id)?
            .ok_or_else(|| Error::NotFound(format!("plugin {id}")))?;
        if record.info.digest != expected {
            return Err(Error::InvalidRequest(
                "installed version changed; review again".into(),
            ));
        }
        let installed = self
            .directory("installed", false)?
            .ok_or_else(|| Error::Storage("plugin store unavailable".into()))?;
        let trash = self
            .directory("trash", true)?
            .ok_or_else(|| Error::Storage("plugin trash unavailable".into()))?;
        let receipt = tempfile::Builder::new()
            .prefix(&format!("{}-", record.info.id))
            .suffix(".json")
            .tempfile_in(trash)?;
        let (_, recovered) = receipt.keep().map_err(|error| error.error)?;
        fs::rename(
            installed.join(format!("{}.json", id.to_ascii_lowercase())),
            recovered,
        )?;
        Ok(())
    }

    fn write_record(&self, record: &InstalledPackage) -> Result<()> {
        let directory = self
            .directory("installed", true)?
            .ok_or_else(|| Error::Storage("plugin store unavailable".into()))?;
        let path = directory.join(format!("{}.json", record.info.id.to_ascii_lowercase()));
        let bytes = serde_json::to_vec(record)?;
        if bytes.len() > MAX_RECORD_BYTES {
            return Err(Error::InvalidRequest(
                "plugin record exceeds its size limit".into(),
            ));
        }
        atomic_write(&directory, &path, &bytes)
    }
}

fn atomic_write(directory: &Path, target: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = tempfile::NamedTempFile::new_in(directory)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    file.persist(target).map_err(|error| error.error)?;
    Ok(())
}
