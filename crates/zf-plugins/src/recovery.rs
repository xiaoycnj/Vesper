use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

use serde::{Deserialize, Serialize};
use zf_core::{Error, Result};

const STATE_FILE: &str = "plugin-recovery.json";
static RUN_STATE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct RecoveryState {
    pub disabled: bool,
    pub oobe_required: bool,
    pub active: BTreeMap<String, u32>,
    pub failures: BTreeSet<String>,
}

impl RecoveryState {
    pub fn begin_plugin(data_dir: &Path, plugin: &str) -> Result<()> {
        let _guard = RUN_STATE_LOCK
            .lock()
            .map_err(|_| Error::Storage("plugin recovery state is unavailable".into()))?;
        let mut state = Self::load(data_dir)?;
        state.begin(plugin);
        state.save(data_dir)
    }

    pub fn finish_plugin(data_dir: &Path, plugin: &str, failed: bool) -> Result<()> {
        let _guard = RUN_STATE_LOCK
            .lock()
            .map_err(|_| Error::Storage("plugin recovery state is unavailable".into()))?;
        let mut state = Self::load(data_dir)?;
        state.finish(plugin, failed);
        state.save(data_dir)
    }

    pub fn load(data_dir: &Path) -> Result<Self> {
        let path = data_dir.join(STATE_FILE);
        match fs::read(&path) {
            Ok(bytes) if bytes.len() <= 64 * 1024 => Ok(serde_json::from_slice(&bytes)?),
            Ok(_) => Err(Error::Storage(
                "plugin recovery state exceeds its limit".into(),
            )),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(error) => Err(error.into()),
        }
    }

    pub fn save(&self, data_dir: &Path) -> Result<()> {
        fs::create_dir_all(data_dir)?;
        let bytes = serde_json::to_vec(self)?;
        if bytes.len() > 64 * 1024 {
            return Err(Error::Storage(
                "plugin recovery state exceeds its limit".into(),
            ));
        }
        let mut file = tempfile::NamedTempFile::new_in(data_dir)?;
        use std::io::Write;
        file.write_all(&bytes)?;
        file.as_file().sync_all()?;
        file.persist(self.path(data_dir))
            .map_err(|error| error.error)?;
        Ok(())
    }

    pub fn path(&self, data_dir: &Path) -> PathBuf {
        data_dir.join(STATE_FILE)
    }

    pub fn begin(&mut self, plugin: &str) {
        *self.active.entry(plugin.to_owned()).or_default() += 1;
    }

    pub fn finish(&mut self, plugin: &str, failed: bool) {
        if let Some(count) = self.active.get_mut(plugin) {
            if *count <= 1 {
                self.active.remove(plugin);
            } else {
                *count -= 1;
            }
        }
        if failed {
            self.failures.insert(plugin.to_owned());
        }
    }

    pub fn safe_start(&mut self) {
        self.disabled = true;
        self.oobe_required = true;
        self.active.clear();
    }

    pub fn resume_plugins(&mut self) {
        self.disabled = false;
        self.active.clear();
        self.failures.clear();
    }

    pub fn finish_oobe(&mut self) {
        self.oobe_required = false;
        self.active.clear();
        self.failures.clear();
    }

    pub fn pending(&self) -> bool {
        !self.active.is_empty() || !self.failures.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_start_keeps_only_the_explicit_recovery_flags() {
        let temp = tempfile::tempdir().unwrap();
        let mut state = RecoveryState::default();
        state.begin("fixture.plugin");
        state.save(temp.path()).unwrap();

        let mut recovered = RecoveryState::load(temp.path()).unwrap();
        assert!(recovered.pending());
        recovered.safe_start();
        recovered.save(temp.path()).unwrap();

        let recovered = RecoveryState::load(temp.path()).unwrap();
        assert!(recovered.disabled);
        assert!(recovered.oobe_required);
        assert!(!recovered.pending());
    }

    #[test]
    fn overlapping_plugin_runs_keep_a_crash_marker_until_all_finish() {
        let mut state = RecoveryState::default();
        state.begin("fixture.plugin");
        state.begin("fixture.plugin");
        state.finish("fixture.plugin", false);
        assert_eq!(state.active.get("fixture.plugin"), Some(&1));
        state.finish("fixture.plugin", true);
        assert!(!state.active.contains_key("fixture.plugin"));
        assert!(state.failures.contains("fixture.plugin"));
    }

    #[test]
    fn successful_retry_does_not_erase_an_existing_failure_notice() {
        let mut state = RecoveryState::default();
        state.failures.insert("fixture.plugin".into());
        state.begin("fixture.plugin");
        state.finish("fixture.plugin", false);
        assert!(state.failures.contains("fixture.plugin"));
        assert!(state.pending());
    }
}
