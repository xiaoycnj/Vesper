use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fs,
    io::{Cursor, Read},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};

use serde::Deserialize;
use serde_json::{json, Value};
use zf_core::{Config, Error, Result};
use zf_plugins::packages::{
    bounded_bytes, digest, safe_component, valid_id, ClientExtension, InstalledPackage,
    PackageInfo, PackageStore, PackagedSkill, PythonGrants, MAX_PACKAGE_BYTES, PACKAGE_MUTATIONS,
    SKILL_PERMISSION,
};

const MAX_SKILL_BYTES: usize = 128 * 1024;
const MAX_TEXT_BYTES: usize = 256 * 1024;
const MAX_CATALOG_ITEMS: usize = 64;
const MAX_PENDING: usize = 4;
const PREVIEW_TTL: Duration = Duration::from_secs(600);
const LEGACY_CAPS: &[&str] = &[
    "tool.register",
    "file.read",
    "file.write",
    "log.write",
    "plugin.manage",
    "net.fetch",
    "ui.mount",
    "event.listen",
    "store.write",
    "http.route",
    "event.use",
    "store.rw",
    "schedule.every",
];

pub(crate) fn python_sources(bytes: &[u8]) -> Result<(String, BTreeMap<String, Vec<u8>>)> {
    inspect(bytes)?;
    let end = bytes
        .windows(2)
        .rposition(|window| window == b"\n{")
        .ok_or_else(|| invalid("missing zplug footer"))?;
    let mut zip = zip::ZipArchive::new(Cursor::new(&bytes[..end]))
        .map_err(|error| invalid(error.to_string()))?;
    let manifest: Manifest = serde_json::from_slice(&read_zip_entry(
        zip.by_name("manifest.json")
            .map_err(|error| invalid(error.to_string()))?,
        64 * 1024,
    )?)?;
    let entry = manifest.entry.ok_or_else(|| invalid("no Python entry"))?.py;
    let mut sources = BTreeMap::new();
    let mut size = 0;
    for index in 0..zip.len() {
        let file = zip
            .by_index(index)
            .map_err(|error| invalid(error.to_string()))?;
        let name = std::str::from_utf8(file.name_raw())
            .map_err(|_| invalid("ZIP entry name must be UTF-8"))?;
        if file.is_file() && name.ends_with(".py") {
            let name = name.to_owned();
            let source = read_zip_entry(file, 1024 * 1024)?;
            size += source.len();
            if size > 4 * 1024 * 1024 {
                return Err(invalid("Python package exceeds its source limit"));
            }
            sources.insert(name, source);
        }
    }
    if !sources.contains_key(&entry) {
        return Err(invalid("Python entry filename must match case"));
    }
    Ok((entry, sources))
}

#[derive(Deserialize)]
struct Footer {
    sha256: String,
    manifest_sha256: String,
    plugin: String,
    format: String,
}

#[derive(Deserialize)]
struct Manifest {
    id: String,
    spec: u8,
    name: Option<String>,
    version: Option<String>,
    description: Option<String>,
    entry: Option<LegacyEntry>,
    #[serde(default)]
    capabilities: BTreeSet<String>,
    #[serde(default)]
    client: Option<ClientExtension>,
}

#[derive(Deserialize)]
struct LegacyEntry {
    py: String,
}

struct PluginDraftTool {
    workspace: PathBuf,
}

#[async_trait::async_trait]
impl zf_tools::Tool for PluginDraftTool {
    fn definition(&self) -> zf_core::ToolDefinition {
        zf_core::ToolDefinition {
            name: "plugin.create".into(),
            description: "Create a .zplug plugin draft in plugins/market. Supports isolated Python tools, opt-in Skills, and declarative client shortcuts/panels. Only writes the draft; the user must review and approve every requested permission in the plugin marketplace before installation.".into(),
            parameters: json!({
                "type":"object",
                "properties":{
                    "id":{"type":"string","description":"ASCII plugin identifier, 1-64 characters"},
                    "name":{"type":"string"},
                    "description":{"type":"string"},
                    "python_source":{"type":"string","description":"Optional Python source. Must define setup(ctx) and register tools with ctx.tool.register({name, description, exec}). Runs in the isolated WASI runtime."},
                    "capabilities":{"type":"array","items":{"type":"string","enum":["tool.register","file.read","file.write","net.fetch"]},"uniqueItems":true},
                    "skill":{"type":"object","properties":{"id":{"type":"string"},"name":{"type":"string"},"description":{"type":"string"},"text":{"type":"string"}},"required":["id","name","description","text"],"additionalProperties":false},
                    "client":{"type":"object","properties":{"accent":{"type":"string","pattern":"^#[0-9a-fA-F]{6}$"},"shortcuts":{"type":"array","maxItems":8,"items":{"type":"object","properties":{"label":{"type":"string"},"prompt":{"type":"string"}},"required":["label","prompt"],"additionalProperties":false}},"panels":{"type":"array","maxItems":6,"items":{"type":"object","properties":{"title":{"type":"string"},"body":{"type":"string"}},"required":["title","body"],"additionalProperties":false}}},"additionalProperties":false}
                },
                "required":["id","name","description"],"additionalProperties":false
            }),
            danger_level: zf_core::DangerLevel::Write,
            requires_approval: true,
        }
    }

    async fn execute(&self, context: &zf_tools::ToolContext, arguments: Value) -> Result<Value> {
        if !context.allow_write {
            return Err(Error::PolicyDenied(
                "plugin creation requires workspace write permission".into(),
            ));
        }
        if context.workspace_root != self.workspace {
            return Err(Error::PolicyDenied("plugin workspace changed".into()));
        }
        create_draft(&self.workspace, &arguments)
    }
}

pub(crate) struct DesktopPluginTools {
    sandbox: crate::plugin_sandbox::Sandbox,
    draft: Option<PluginDraftTool>,
    data_dir: PathBuf,
}

impl DesktopPluginTools {
    pub fn new(config: Config) -> Self {
        let data_dir = config.storage.data_dir.clone();
        let draft = zf_tools::ToolContext::from_config(&config.policy, &config.runtime)
            .ok()
            .filter(|context| context.allow_write)
            .map(|context| PluginDraftTool {
                workspace: context.workspace_root,
            });
        Self {
            sandbox: crate::plugin_sandbox::Sandbox::new(config),
            draft,
            data_dir,
        }
    }
}

#[async_trait::async_trait]
impl zf_kernel::PluginTools for DesktopPluginTools {
    async fn discover(&self) -> Vec<std::sync::Arc<dyn zf_tools::Tool>> {
        if zf_plugins::packages::safe_mode(&self.data_dir) {
            return Vec::new();
        }
        let mut tools = zf_kernel::PluginTools::discover(&self.sandbox).await;
        if let Some(draft) = &self.draft {
            tools.push(std::sync::Arc::new(PluginDraftTool {
                workspace: draft.workspace.clone(),
            }));
        }
        tools
    }
}

fn create_draft(workspace: &Path, params: &Value) -> Result<Value> {
    let bytes = build_client_package(params)?;
    let package = inspect(&bytes)?;
    reject_local_conflict(workspace, &package.info.id)?;
    let plugins = workspace.join("plugins");
    ensure_plain_directory(&plugins, "workspace plugins directory must not be a link")?;
    let root = plugins.join("market");
    ensure_plain_directory(&root, "plugin market folder must not be a link")?;
    let file = format!("{}.zplug", package.info.id.to_ascii_lowercase());
    let target = root.join(&file);
    if target.exists() {
        return Err(invalid(
            "plugin draft already exists; refusing to overwrite it",
        ));
    }
    let mut temporary = tempfile::NamedTempFile::new_in(&root)?;
    use std::io::Write;
    temporary.write_all(&bytes)?;
    temporary.as_file().sync_all()?;
    temporary
        .persist_noclobber(&target)
        .map_err(|error| error.error)?;
    Ok(json!({
        "kind":"plugin-draft",
        "path":format!("plugins/market/{file}"),
        "info":package.info.clone(),
        "permissions":package.info.capabilities.clone(),
        "has_client":package.info.client.is_some(),
        "has_skill":!package.skills.is_empty()
    }))
}

fn ensure_plain_directory(path: &Path, error: &str) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata)
            if metadata.is_dir()
                && !metadata.file_type().is_symlink()
                && path.canonicalize()? == path =>
        {
            Ok(())
        }
        Ok(_) => Err(Error::PolicyDenied(error.into())),
        Err(missing) if missing.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir(path)?;
            let metadata = fs::symlink_metadata(path)?;
            if !metadata.is_dir()
                || metadata.file_type().is_symlink()
                || path.canonicalize()? != path
            {
                return Err(Error::PolicyDenied(error.into()));
            }
            Ok(())
        }
        Err(error) => Err(error.into()),
    }
}

fn build_client_package(params: &Value) -> Result<Vec<u8>> {
    let id = required(params, "id")?;
    if !valid_id(id) {
        return Err(invalid("invalid plugin ID"));
    }
    let name = required(params, "name")?;
    let description = required(params, "description")?;
    if name.trim().is_empty() || name.chars().count() > 120 || description.chars().count() > 400 {
        return Err(invalid("plugin name or description exceeds its limit"));
    }
    let python_source = params
        .get("python_source")
        .and_then(Value::as_str)
        .unwrap_or("");
    if python_source.len() > 64 * 1024 || python_source.contains('\0') {
        return Err(invalid("Python source exceeds its limit"));
    }
    let capabilities = params
        .get("capabilities")
        .cloned()
        .unwrap_or_else(|| json!([]));
    let capabilities: BTreeSet<String> = serde_json::from_value(capabilities)?;
    if capabilities.iter().any(|capability| {
        !["tool.register", "file.read", "file.write", "net.fetch"].contains(&capability.as_str())
    }) || (!python_source.is_empty() && !capabilities.contains("tool.register"))
        || (capabilities.iter().any(|capability| {
            matches!(
                capability.as_str(),
                "file.read" | "file.write" | "net.fetch"
            )
        }) && python_source.is_empty())
    {
        return Err(invalid(
            "Python capabilities do not match the generated source",
        ));
    }
    let client: Option<ClientExtension> = params
        .get("client")
        .cloned()
        .map(serde_json::from_value)
        .transpose()?;
    if let Some(client) = &client {
        client.validate()?;
    }
    let skill: Option<Value> = params.get("skill").cloned();
    let mut entries = Vec::<(String, Vec<u8>)>::new();
    let mut manifest = json!({
        "spec":1,"id":id,"name":name,"version":"0.1.0","description":description,
        "capabilities":capabilities,"client":client
    });
    if !python_source.is_empty() {
        manifest["entry"] = json!({"py":"main.py"});
        entries.push(("main.py".into(), python_source.as_bytes().to_vec()));
    }
    if let Some(skill) = skill.as_ref() {
        let skill_id = required(skill, "id")?;
        if !safe_component(skill_id) || skill_id.len() > 80 {
            return Err(invalid("invalid Skill ID"));
        }
        let text = required(skill, "text")?;
        if text.trim().is_empty() || text.len() > MAX_SKILL_BYTES {
            return Err(invalid("Skill text is empty or exceeds its limit"));
        }
        let skill_name = required(skill, "name")?;
        let skill_description = required(skill, "description")?;
        let frontmatter = format!(
            "---\nname: {}\ndescription: {}\n---\n\n{}",
            skill_name, skill_description, text
        );
        entries.push((
            format!("skills/{skill_id}/SKILL.md"),
            frontmatter.into_bytes(),
        ));
    }
    if python_source.is_empty() && skill.is_none() && client.is_none() {
        return Err(invalid(
            "plugin needs Python source, a Skill, or a client extension",
        ));
    }
    let manifest_bytes = serde_json::to_vec(&manifest)?;
    entries.push(("manifest.json".into(), manifest_bytes.clone()));
    let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default();
    for (path, contents) in entries {
        writer
            .start_file(path, options)
            .map_err(|error| invalid(error.to_string()))?;
        use std::io::Write;
        writer.write_all(&contents)?;
    }
    let mut archive = writer
        .finish()
        .map_err(|error| invalid(error.to_string()))?
        .into_inner();
    let footer = json!({"format":"zplug@1","plugin":id,"sha256":digest(&archive),"manifest_sha256":digest(&manifest_bytes)});
    archive.push(b'\n');
    archive.extend_from_slice(footer.to_string().as_bytes());
    Ok(archive)
}

fn invalid(reason: impl Into<String>) -> Error {
    Error::InvalidRequest(reason.into())
}

fn read_zip_entry(file: impl Read, limit: usize) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(invalid("plugin entry exceeds its size limit"));
    }
    Ok(bytes)
}

fn inspect(bytes: &[u8]) -> Result<InstalledPackage> {
    if bytes.len() > MAX_PACKAGE_BYTES {
        return Err(invalid("zplug packages may be at most 10 MiB"));
    }
    let split = bytes
        .windows(2)
        .rposition(|window| window == b"\n{")
        .filter(|split| bytes.len() - split <= 4096)
        .ok_or_else(|| invalid("zplug@1 footer missing"))?;
    let (archive, footer) = (&bytes[..split], &bytes[split + 1..]);
    let footer: Footer = serde_json::from_slice(footer)?;
    if footer.format != "zplug@1" || footer.sha256 != digest(archive) {
        return Err(invalid("zplug archive checksum mismatch"));
    }
    let mut zip = zip::ZipArchive::new(Cursor::new(archive))
        .map_err(|error| invalid(format!("invalid zplug ZIP: {error}")))?;
    if zip.len() > 512 {
        return Err(invalid("zplug contains too many entries"));
    }
    let mut names = BTreeMap::new();
    let mut manifest = None;
    let mut skills = BTreeMap::new();
    let mut declared_size = 0_u64;
    let mut text_size = 0;
    for index in 0..zip.len() {
        let file = zip
            .by_index(index)
            .map_err(|error| invalid(format!("invalid ZIP entry: {error}")))?;
        let name = std::str::from_utf8(file.name_raw())
            .map_err(|_| invalid("ZIP entry name must be UTF-8"))?;
        let directory = file.is_dir();
        let name = if directory {
            name.strip_suffix('/').unwrap_or(name)
        } else {
            name
        };
        if name.len() > 240
            || !name.split('/').all(safe_component)
            || file.is_symlink()
            || file
                .unix_mode()
                .is_some_and(|mode| !matches!(mode & 0o170000, 0 | 0o040000 | 0o100000))
        {
            return Err(invalid("unsafe zplug entry path or type"));
        }
        if names.insert(name.to_lowercase(), directory).is_some() {
            return Err(invalid("duplicate zplug entries"));
        }
        declared_size = declared_size
            .checked_add(file.size())
            .ok_or_else(|| invalid("ZIP size overflow"))?;
        if declared_size > 64 * 1024 * 1024 {
            return Err(invalid("zplug expanded size exceeds 64 MiB"));
        }
        if directory {
            continue;
        }
        if name == "manifest.json" {
            manifest = Some(read_zip_entry(file, 64 * 1024)?);
        } else if let Some(id) = name
            .strip_prefix("skills/")
            .and_then(|name| name.strip_suffix("/SKILL.md"))
            .filter(|id| {
                !id.is_empty()
                    && id.len() <= 80
                    && id
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
            })
        {
            let id = id.to_owned();
            let text = String::from_utf8(read_zip_entry(file, MAX_SKILL_BYTES)?)
                .map_err(|_| invalid("packaged SKILL.md must be UTF-8"))?;
            if text.trim().is_empty() {
                continue;
            }
            text_size += text.len();
            if text_size > MAX_TEXT_BYTES || skills.len() >= 32 {
                return Err(invalid("zplug skill content exceeds its limit"));
            }
            let (name, description) = skill_metadata(&id, &text);
            skills.insert(
                id,
                PackagedSkill {
                    name,
                    description,
                    text,
                },
            );
        }
    }
    for name in names.keys() {
        for (index, _) in name.match_indices('/') {
            if names.get(&name[..index]) == Some(&false) {
                return Err(invalid("a zplug path is both a file and a directory"));
            }
        }
    }
    let manifest = manifest.ok_or_else(|| invalid("zplug root manifest.json is missing"))?;
    if digest(&manifest) != footer.manifest_sha256 {
        return Err(invalid("zplug manifest checksum mismatch"));
    }
    let manifest: Manifest = serde_json::from_slice(&manifest)?;
    if manifest.spec != 1 || manifest.id != footer.plugin || !valid_id(&manifest.id) {
        return Err(invalid("invalid zplug manifest spec or plugin ID"));
    }
    if manifest
        .capabilities
        .iter()
        .any(|capability| !LEGACY_CAPS.contains(&capability.as_str()))
    {
        return Err(invalid("zplug requests an unknown capability"));
    }
    if let Some(entry) = &manifest.entry {
        if !entry.py.split('/').all(safe_component)
            || !entry.py.ends_with(".py")
            || names.get(&entry.py.to_lowercase()) != Some(&false)
        {
            return Err(invalid("zplug Python entry is missing or invalid"));
        }
    } else if skills.is_empty() && manifest.client.is_none() {
        return Err(invalid("zplug requires a Python entry or a packaged Skill"));
    }
    if let Some(client) = &manifest.client {
        client.validate()?;
    }
    let name = manifest.name.unwrap_or_else(|| manifest.id.clone());
    Ok(InstalledPackage {
        info: PackageInfo {
            id: manifest.id,
            name: name.chars().take(120).collect(),
            version: manifest
                .version
                .unwrap_or_default()
                .chars()
                .take(80)
                .collect(),
            description: manifest
                .description
                .unwrap_or_default()
                .chars()
                .take(400)
                .collect(),
            digest: digest(bytes),
            capabilities: manifest.capabilities.into_iter().collect(),
            python: manifest.entry.is_some(),
            client: manifest.client,
        },
        skills,
        grant_skills: false,
        python_grants: PythonGrants::default(),
        python_epoch: String::new(),
        grant_client: false,
    })
}

fn skill_metadata(id: &str, text: &str) -> (String, String) {
    let mut name = id.replace(['-', '_'], " ");
    let mut description = String::new();
    let mut lines = text.trim_start_matches('\u{feff}').lines();
    if lines.next() == Some("---") {
        let header: Vec<_> = lines.take(64).collect();
        if let Some(end) = header.iter().position(|line| *line == "---") {
            for line in &header[..end] {
                if let Some((key, value)) = line.split_once(':') {
                    let value = value.trim().trim_matches(['"', '\'']);
                    match key {
                        "name" if !value.is_empty() => name = value.chars().take(120).collect(),
                        "description" => description = value.chars().take(400).collect(),
                        _ => {}
                    }
                }
            }
        }
    }
    (name, description)
}

pub struct PluginMarket {
    state: Mutex<HashMap<String, Pending>>,
}

struct Pending {
    expires: Instant,
    action: Action,
    package: InstalledPackage,
}

enum Action {
    Install {
        bytes: Vec<u8>,
        previous: Option<String>,
    },
    Grant,
    Client,
    Python,
    Remove,
}

impl Default for PluginMarket {
    fn default() -> Self {
        Self {
            state: Mutex::new(HashMap::new()),
        }
    }
}

fn workspace(config: &Config) -> Result<PathBuf> {
    Ok(config.policy.workspace_root.canonicalize()?)
}

fn catalog(workspace: &Path) -> Result<Option<PathBuf>> {
    let path = workspace.join("plugins/market");
    match path.canonicalize() {
        Ok(actual) if actual == path && actual.is_dir() => Ok(Some(actual)),
        Ok(_) => Err(Error::PolicyDenied(
            "plugin market folder must not be a link".into(),
        )),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn catalog_bytes(root: &Path, source: &str) -> Result<Vec<u8>> {
    if !safe_component(source) || !source.to_ascii_lowercase().ends_with(".zplug") {
        return Err(invalid("expected a .zplug file in the market folder"));
    }
    let path = root.join(source);
    if path.canonicalize()? != path || fs::symlink_metadata(&path)?.file_type().is_symlink() {
        return Err(Error::PolicyDenied(
            "market package must be a regular file in the market folder".into(),
        ));
    }
    bounded_bytes(&path, MAX_PACKAGE_BYTES)
}

fn details(package: &InstalledPackage) -> Value {
    let python = package.info.python
        && package
            .info
            .capabilities
            .iter()
            .any(|cap| cap == "tool.register");
    json!({
        "info":package.info,
        "skills":package.skills.keys().map(|id| format!("{}/{id}", package.info.id)).collect::<Vec<_>>(),
        "skill_previews":package.skills.iter().map(|(id,skill)| json!({"id":id,"name":skill.name,"description":skill.description})).collect::<Vec<_>>(),
        "grant_skills":package.grant_skills,
        "python_configurable":python,
        "python_grants":package.python_grants,
        "grant_client":package.grant_client,
        "client":package.info.client,
        "permissions":package.info.capabilities.iter().map(|id| json!({"id":id,"supported":python && matches!(id.as_str(), "tool.register" | "file.read" | "file.write" | "net.fetch")}))
            .chain((!package.skills.is_empty()).then(|| json!({"id":SKILL_PERMISSION,"supported":true})))
            .chain(package.info.client.as_ref().map(|_| json!({"id":"ui.mount","supported":true})))
            .collect::<Vec<_>>(),
    })
}

impl PluginMarket {
    pub fn preview_upload(&self, config: &Config, bytes: Vec<u8>) -> Result<Value> {
        let workspace = workspace(config)?;
        let store = PackageStore::new(&config.storage.data_dir, &workspace);
        self.preview_install(&store, &workspace, bytes, None)
    }

    fn preview_install(
        &self,
        store: &PackageStore,
        workspace: &Path,
        bytes: Vec<u8>,
        expected: Option<&str>,
    ) -> Result<Value> {
        let package = inspect(&bytes)?;
        if expected.is_some_and(|expected| expected != package.info.digest) {
            return Err(invalid("market package changed; refresh the catalog"));
        }
        reject_local_conflict(workspace, &package.info.id)?;
        let current = store.get(&package.info.id)?;
        if current
            .as_ref()
            .is_some_and(|current| current.info.digest == package.info.digest)
        {
            return Err(invalid("this exact version is already installed"));
        }
        let previous = current.map(|record| record.info);
        let action = Action::Install {
            bytes,
            previous: previous.as_ref().map(|info| info.digest.clone()),
        };
        self.prepare(package, action, previous)
    }

    fn prepare(
        &self,
        package: InstalledPackage,
        action: Action,
        previous: Option<PackageInfo>,
    ) -> Result<Value> {
        let now = Instant::now();
        let mut pending = self.state.lock().unwrap();
        pending.retain(|_, review| review.expires > now);
        if pending.len() >= MAX_PENDING {
            let first = pending
                .iter()
                .min_by_key(|(_, review)| review.expires)
                .map(|(token, _)| token.clone());
            if let Some(token) = first {
                pending.remove(&token);
            }
        }
        let token = uuid::Uuid::new_v4().to_string();
        let kind = match &action {
            Action::Install { previous: None, .. } => "install",
            Action::Install { .. } => "update",
            Action::Grant => "grant",
            Action::Client => "client",
            Action::Python => "python",
            Action::Remove => "remove",
        };
        let python_source_preview = match &action {
            Action::Install { bytes, .. } if package.info.python => python_sources(bytes)
                .ok()
                .and_then(|(entry, sources)| sources.get(&entry).cloned())
                .map(|source| {
                    String::from_utf8_lossy(&source[..source.len().min(64 * 1024)]).into_owned()
                }),
            _ => None,
        };
        let result = json!({
            "token":token,
            "kind":kind,
            "package":details(&package),
            "previous":previous,
            "python_source_preview":python_source_preview,
        });
        pending.insert(
            token,
            Pending {
                expires: now + PREVIEW_TTL,
                action,
                package,
            },
        );
        Ok(result)
    }

    pub fn dispatch(&self, config: &Config, method: &str, params: Value) -> Result<Value> {
        let workspace = workspace(config)?;
        let store = PackageStore::new(&config.storage.data_dir, &workspace);
        let safe_mode = zf_plugins::packages::safe_mode(&config.storage.data_dir);
        match method {
            "plugin.market.list" => {
                let mut offers = Vec::new();
                let mut errors = Vec::new();
                if let Some(root) = catalog(&workspace)? {
                    let mut paths = fs::read_dir(&root)?
                        .flatten()
                        .filter_map(|entry| entry.file_name().into_string().ok())
                        .filter(|name| name.to_ascii_lowercase().ends_with(".zplug"))
                        .take(MAX_CATALOG_ITEMS)
                        .collect::<Vec<_>>();
                    paths.sort();
                    for source in paths {
                        match catalog_bytes(&root, &source).and_then(|bytes| inspect(&bytes)) {
                            Ok(package) => {
                                offers.push(json!({"source":source,"package":details(&package)}))
                            }
                            Err(_) => errors.push(source),
                        }
                    }
                }
                Ok(json!({
                    "root":workspace.join("plugins/market"),
                    "installed":store.list()?.iter().map(details).collect::<Vec<_>>(),
                    "offers":offers,
                    "errors":errors,
                    "safe_mode":safe_mode,
                }))
            }
            "plugin.market.preview" => {
                if safe_mode {
                    return Err(Error::PolicyDenied(
                        "plugins are disabled in safe mode".into(),
                    ));
                }
                let root =
                    catalog(&workspace)?.ok_or_else(|| invalid("market folder is missing"))?;
                let source = required(&params, "source")?;
                let expected = required(&params, "digest")?;
                self.preview_install(
                    &store,
                    &workspace,
                    catalog_bytes(&root, source)?,
                    Some(expected),
                )
            }
            "plugin.market.review" => {
                let package = store
                    .get(required(&params, "id")?)?
                    .ok_or_else(|| invalid("plugin is not installed"))?;
                let action = match required(&params, "action")? {
                    "grant" if !package.skills.is_empty() && !package.grant_skills => Action::Grant,
                    "client" if package.info.client.is_some() && !package.grant_client => {
                        Action::Client
                    }
                    "python"
                        if package.info.python
                            && package
                                .info
                                .capabilities
                                .iter()
                                .any(|id| id == "tool.register") =>
                    {
                        Action::Python
                    }
                    "remove" => Action::Remove,
                    _ => return Err(invalid("plugin action is unavailable")),
                };
                self.prepare(package, action, None)
            }
            "plugin.market.revoke" => {
                let _guard = self.state.lock().unwrap();
                if params["permission"].as_str() == Some("ui.mount") {
                    store.set_client_grant(
                        required(&params, "id")?,
                        required(&params, "digest")?,
                        false,
                    )?;
                } else if params["permission"].as_str() == Some("all") {
                    store.revoke_all_grants(
                        required(&params, "id")?,
                        required(&params, "digest")?,
                    )?;
                } else {
                    store.set_grant(
                        required(&params, "id")?,
                        required(&params, "digest")?,
                        false,
                    )?;
                }
                Ok(json!({"saved":true}))
            }
            "plugin.market.cancel" => {
                self.state
                    .lock()
                    .unwrap()
                    .remove(required(&params, "token")?);
                Ok(json!({"cancelled":true}))
            }
            "plugin.market.apply" => {
                let mut pending = self.state.lock().unwrap();
                let Pending {
                    expires,
                    action,
                    mut package,
                } = pending
                    .remove(required(&params, "token")?)
                    .ok_or_else(|| invalid("plugin review expired; review the package again"))?;
                if Instant::now() >= expires {
                    return Err(invalid("plugin review expired"));
                }
                if safe_mode && !matches!(&action, Action::Remove) {
                    return Err(Error::PolicyDenied(
                        "plugins are disabled in safe mode".into(),
                    ));
                }
                let grant = params["grant_skills"]
                    .as_bool()
                    .ok_or_else(|| invalid("explicit permission decision required"))?;
                if grant && package.skills.is_empty() {
                    return Err(invalid(
                        "this package does not provide a supported permission",
                    ));
                }
                let grant_client = match params.get("grant_client").and_then(Value::as_bool) {
                    Some(value) => value,
                    None if matches!(&action, Action::Grant | Action::Python) => {
                        package.grant_client
                    }
                    None if matches!(&action, Action::Remove) => false,
                    None if package.info.client.is_none() || matches!(&action, Action::Client) => {
                        false
                    }
                    None => return Err(invalid("explicit client permission decision required")),
                };
                if grant_client && package.info.client.is_none() {
                    return Err(invalid("this package does not provide client extensions"));
                }
                let id = &package.info.id;
                let _mutations = PACKAGE_MUTATIONS.lock().unwrap();
                let epoch = uuid::Uuid::new_v4().to_string();
                match action {
                    Action::Install { bytes, previous } => {
                        reject_local_conflict(&workspace, id)?;
                        package.grant_skills = grant;
                        package.grant_client = grant_client;
                        package.python_grants = parse_python_grants(&package, &params)?;
                        prepare_python_folder(&workspace, id, &package.python_grants)?;
                        package.python_epoch = epoch;
                        store.install(&package, &bytes, previous.as_deref())?;
                    }
                    Action::Python => {
                        let grants = parse_python_grants(&package, &params)?;
                        prepare_python_folder(&workspace, id, &grants)?;
                        store.set_python_grants(&package, grants, epoch)?;
                    }
                    Action::Grant if grant || grant_client => {
                        if grant {
                            store.set_grant(id, &package.info.digest, true)?;
                        }
                        if grant_client {
                            store.set_client_grant(id, &package.info.digest, true)?;
                        }
                    }
                    Action::Grant => return Err(invalid("no plugin permission was granted")),
                    Action::Client => {
                        if !grant_client {
                            return Err(invalid("client extension permission was not granted"));
                        }
                        store.set_client_grant(id, &package.info.digest, true)?;
                    }
                    Action::Remove => store.uninstall(id, &package.info.digest)?,
                }
                Ok(json!({"id":id,"saved":true}))
            }
            _ => Err(Error::MethodNotFound(method.into())),
        }
    }
}

fn parse_python_grants(package: &InstalledPackage, params: &Value) -> Result<PythonGrants> {
    let Some(input) = params.get("python_grants") else {
        return Ok(PythonGrants::default());
    };
    let mut grants: PythonGrants = serde_json::from_value(input.clone())?;
    let supports = |name: &str| {
        package
            .info
            .capabilities
            .iter()
            .any(|capability| capability == name)
    };
    if grants == PythonGrants::default() {
        return Ok(grants);
    }
    if !package.info.python || !supports("tool.register") {
        return Err(invalid("this package cannot register Python tools"));
    }
    if !grants.register_tools
        && (grants.file_read || grants.file_write || !grants.network_hosts.is_empty())
    {
        return Err(invalid(
            "enable Python tools before granting broker permissions",
        ));
    }
    if grants.network_hosts.len() > 8
        || (!grants.network_hosts.is_empty() && !supports("net.fetch"))
    {
        return Err(invalid("this package did not request network permission"));
    }
    if (grants.file_read && !supports("file.read"))
        || (grants.file_write && !supports("file.write"))
    {
        return Err(invalid(
            "this package did not request file access permission",
        ));
    }
    for host in &mut grants.network_hosts {
        *host = host.trim().to_ascii_lowercase();
        if !crate::plugin_sandbox::public_hostname(host) {
            return Err(invalid("enter exact public HTTPS hostname(s)"));
        }
    }
    grants.network_hosts.sort();
    grants.network_hosts.dedup();
    Ok(grants)
}

fn prepare_python_folder(workspace: &Path, id: &str, grants: &PythonGrants) -> Result<()> {
    if !grants.file_read && !grants.file_write {
        return Ok(());
    }
    let mut path = workspace.to_path_buf();
    for part in ["plugin-files", &id.to_ascii_lowercase()] {
        path.push(part);
        match fs::symlink_metadata(&path) {
            Ok(metadata)
                if metadata.is_dir()
                    && !metadata.file_type().is_symlink()
                    && path.canonicalize()? == path => {}
            Ok(_) => {
                return Err(Error::PolicyDenied(
                    "plugin files folder must not be a link".into(),
                ))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => fs::create_dir(&path)?,
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

fn reject_local_conflict(workspace: &Path, id: &str) -> Result<()> {
    let root = workspace.join("plugins");
    match root.canonicalize() {
        Ok(path) if path != root || !path.is_dir() => {
            return Err(Error::PolicyDenied(
                "workspace plugins directory must not be a link".into(),
            ))
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    }
    for entry in fs::read_dir(root)? {
        if entry?
            .file_name()
            .to_string_lossy()
            .eq_ignore_ascii_case(id)
        {
            return Err(invalid(
                "an unmanaged workspace entry already uses this plugin ID",
            ));
        }
    }
    Ok(())
}

fn required<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(format!("{key} is required")))
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use super::*;

    fn package(version: &str, extra_path: &str, capabilities: &[&str]) -> Vec<u8> {
        let manifest = json!({
            "spec":1, "id":"fixture.market", "name":"Fixture",
            "version":version,"entry":{"py":"main.py"},"capabilities":capabilities
        })
        .to_string();
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default();
        for (name, contents) in [
            ("manifest.json", manifest.as_str()),
            ("main.py", "raise RuntimeError('must not run')"),
            (extra_path, "---\nname: Fixture\n---\nFIXTURE_SKILL_BODY"),
        ] {
            writer.start_file(name, options).unwrap();
            writer.write_all(contents.as_bytes()).unwrap();
        }
        let mut bytes = writer.finish().unwrap().into_inner();
        let footer = json!({
            "format":"zplug@1","plugin":"fixture.market",
            "sha256":digest(&bytes),"manifest_sha256":digest(manifest.as_bytes())
        });
        bytes.push(b'\n');
        bytes.extend(footer.to_string().as_bytes());
        bytes
    }

    fn client_package() -> Vec<u8> {
        let manifest = json!({
            "spec":1,
            "id":"fixture.client",
            "name":"Fixture Client",
            "version":"1.0.0",
            "description":"Client extension fixture",
            "client":{"accent":"#2F7E73","shortcuts":[{"label":"Summarize","prompt":"Summarize"}],"panels":[]}
        })
        .to_string();
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        writer
            .start_file("manifest.json", zip::write::SimpleFileOptions::default())
            .unwrap();
        writer.write_all(manifest.as_bytes()).unwrap();
        let mut archive = writer.finish().unwrap().into_inner();
        let footer = json!({
            "format":"zplug@1",
            "plugin":"fixture.client",
            "sha256":digest(&archive),
            "manifest_sha256":digest(manifest.as_bytes())
        });
        archive.push(b'\n');
        archive.extend_from_slice(footer.to_string().as_bytes());
        archive
    }

    #[test]
    fn agent_draft_builds_a_reviewable_client_plugin_without_overwriting() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().canonicalize().unwrap();
        let client = json!({
            "accent":"#2F7E73",
            "shortcuts":[{"label":"Summarize","prompt":"Summarize this workspace"}],
            "panels":[{"title":"Workspace note","body":"Read-only text panel"}]
        });
        let params = json!({
            "id":"fixture.client",
            "name":"Fixture Client",
            "description":"A client extension fixture",
            "client":client
        });
        let created = create_draft(&workspace, &params).unwrap();
        assert_eq!(created["kind"], "plugin-draft");
        assert_eq!(created["path"], "plugins/market/fixture.client.zplug");
        let target = workspace.join("plugins/market/fixture.client.zplug");
        let bytes = fs::read(&target).unwrap();
        let reviewed = inspect(&bytes).unwrap();
        assert_eq!(
            reviewed.info.client.unwrap().shortcuts[0].label,
            "Summarize"
        );
        assert!(!reviewed.grant_client);
        assert!(create_draft(&workspace, &params).is_err());
        assert_eq!(fs::read(target).unwrap(), bytes);
    }

    #[test]
    fn invalid_client_extensions_are_rejected_and_script_text_is_never_a_client_field() {
        let invalid = json!({
            "id":"fixture.invalid",
            "name":"Invalid",
            "description":"Bad accent",
            "client":{"accent":"red","shortcuts":[],"panels":[]}
        });
        assert!(build_client_package(&invalid).is_err());
        let source_text = "<script>steal()</script>";
        let valid = json!({
            "id":"fixture.text",
            "name":"Text only",
            "description":"Text content",
            "client":{"panels":[{"title":"Literal text","body":source_text}]}
        });
        let package = inspect(&build_client_package(&valid).unwrap()).unwrap();
        assert_eq!(package.info.client.unwrap().panels[0].body, source_text);
        assert!(!package.info.python);
    }

    #[test]
    fn client_extensions_require_separate_grant_and_revoke_immediately() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let mut config = Config::default();
        config.policy.workspace_root = workspace;
        config.storage.data_dir = temp.path().join("data");
        let market = PluginMarket::default();
        let run = |method: &str, params| market.dispatch(&config, method, params);
        let install = market.preview_upload(&config, client_package()).unwrap();
        let permissions = &install["package"]["permissions"];
        assert!(permissions
            .as_array()
            .unwrap()
            .contains(&json!({"id":"ui.mount","supported":true})));
        run(
            "plugin.market.apply",
            json!({"token":install["token"],"grant_skills":false,"grant_client":false}),
        )
        .unwrap();
        assert_eq!(
            zf_kernel::extensions_rpc(&config, "plugin.clientExtensions", Value::Null).unwrap(),
            json!([])
        );

        let review = run(
            "plugin.market.review",
            json!({"id":"fixture.client","action":"client"}),
        )
        .unwrap();
        run(
            "plugin.market.apply",
            json!({"token":review["token"],"grant_skills":false,"grant_client":true}),
        )
        .unwrap();
        let active =
            zf_kernel::extensions_rpc(&config, "plugin.clientExtensions", Value::Null).unwrap();
        assert_eq!(active[0]["client"]["shortcuts"][0]["label"], "Summarize");

        let info = run("plugin.market.list", json!({})).unwrap()["installed"][0].clone();
        run(
            "plugin.market.revoke",
            json!({"id":"fixture.client","digest":info["info"]["digest"],"permission":"ui.mount"}),
        )
        .unwrap();
        assert_eq!(
            zf_kernel::extensions_rpc(&config, "plugin.clientExtensions", Value::Null).unwrap(),
            json!([])
        );

        zf_plugins::packages::set_safe_mode(&config.storage.data_dir, true).unwrap();
        assert_eq!(
            zf_kernel::extensions_rpc(&config, "plugin.clientExtensions", Value::Null).unwrap(),
            json!([])
        );
    }

    #[test]
    fn rejects_unsafe_archive_and_mismatched_checksums() {
        assert!(inspect(&package("1", "../SKILL.md", &[])).is_err());
        assert!(inspect(&package("1", "skills/aux/SKILL.md", &[])).is_err());
        assert!(inspect(&package("1", "skills/ok/SKILL.md", &["unknown"])).is_err());
        let mut changed = package("1", "skills/ok/SKILL.md", &[]);
        changed[10] ^= 1;
        assert!(inspect(&changed).is_err());
    }

    #[test]
    fn review_required_for_every_version_and_removal() {
        let temp = tempfile::tempdir().unwrap();
        let mut config = Config::default();
        config.policy.workspace_root = temp.path().join("workspace");
        config.storage.data_dir = temp.path().join("data");
        fs::create_dir(&config.policy.workspace_root).unwrap();
        let market = PluginMarket::default();
        let run = |method: &str, params| market.dispatch(&config, method, params);
        let initial = market
            .preview_upload(
                &config,
                package("1", "skills/ok/SKILL.md", &["tool.register"]),
            )
            .unwrap();
        assert_eq!(
            initial["package"]["permissions"][0],
            json!({"id":"tool.register","supported":true})
        );
        assert!(!initial.to_string().contains("FIXTURE_SKILL_BODY"));
        assert!(run(
            "plugin.market.apply",
            json!({"token":"invalid","grant_skills":true})
        )
        .is_err());
        assert!(run("plugin.market.list", json!({})).unwrap()["installed"]
            .as_array()
            .unwrap()
            .is_empty());
        run(
            "plugin.market.apply",
            json!({"token":initial["token"],"grant_skills":true}),
        )
        .unwrap();
        assert!(run(
            "plugin.market.apply",
            json!({"token":initial["token"],"grant_skills":true})
        )
        .is_err());
        let update = market
            .preview_upload(&config, package("2", "skills/ok/SKILL.md", &["net.fetch"]))
            .unwrap();
        assert_eq!(update["kind"], "update");
        assert_eq!(update["previous"]["version"], "1");
        run(
            "plugin.market.apply",
            json!({"token":update["token"],"grant_skills":false}),
        )
        .unwrap();
        let updated = run("plugin.market.list", json!({})).unwrap();
        assert_eq!(updated["installed"][0]["grant_skills"], false);
        assert_eq!(updated["installed"][0]["info"]["version"], "2");
        let remove = run(
            "plugin.market.review",
            json!({"id":"fixture.market","action":"remove"}),
        )
        .unwrap();
        run(
            "plugin.market.apply",
            json!({"token":remove["token"],"grant_skills":false}),
        )
        .unwrap();
        assert!(run("plugin.market.list", json!({})).unwrap()["installed"]
            .as_array()
            .unwrap()
            .is_empty());
    }
}
