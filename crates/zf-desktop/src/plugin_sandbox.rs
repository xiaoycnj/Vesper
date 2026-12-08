use std::{
    collections::BTreeMap,
    ffi::OsString,
    fs,
    io::Read,
    net::{IpAddr, Ipv4Addr},
    os::windows::{ffi::OsStringExt, io::AsRawHandle},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

use windows::Win32::{
    Foundation::HANDLE,
    Storage::FileSystem::{
        GetFileInformationByHandle, GetFinalPathNameByHandleW, BY_HANDLE_FILE_INFORMATION,
        VOLUME_NAME_DOS,
    },
};

use serde::Deserialize;
use serde_json::{json, Value};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
};
use zf_core::{Config, DangerLevel, Error, Result, ToolDefinition};
use zf_plugins::packages::{
    bounded_bytes, digest, safe_component, InstalledPackage, PackageStore, PACKAGE_MUTATIONS,
};
use zf_tools::{resolve_workspace_path, Tool, ToolContext};

const MAX_WIRE: usize = 256 * 1024;
const MAX_FILE: usize = 64 * 1024;
const MAX_BODY: usize = 32 * 1024;
const BRIDGE: &str = include_str!("plugin_bridge.py");
const RUNTIME_FILES: &[(&str, &str)] = &[
    (
        "wasmtime.dll",
        "f16bb1d2d866d927d62f39fc316a74eb1fbc16be6e203436872e99b30c57ab56",
    ),
    (
        "python.wasm",
        "dd076791fb6d1286a5dfe105852dfb3367e10562de68ca0a618e615625cdf636",
    ),
    (
        "lib/python315.zip",
        "824ef833a837cba9703c7df794b33d8060cc7cc3a54d78e68a50206b71e942a2",
    ),
];

static RUNTIME: OnceLock<std::result::Result<PathBuf, String>> = OnceLock::new();

fn runtime() -> Result<&'static Path> {
    RUNTIME
        .get_or_init(|| {
            let exe = std::env::current_exe().map_err(|error| error.to_string())?;
            let parent = exe.parent().ok_or("desktop executable has no parent")?;
            let root = parent.join("plugin-runtime");
            for (file, checksum) in RUNTIME_FILES {
                let path = root.join(file);
                let bytes = bounded_bytes(&path, 64 * 1024 * 1024)
                    .map_err(|_| "Python sandbox runtime is missing")?;
                if digest(&bytes) != *checksum {
                    return Err("Python sandbox runtime checksum mismatch".into());
                }
            }
            if !root.join("vesper-python-guest.exe").is_file() {
                return Err("Python sandbox launcher is missing".into());
            }
            Ok(root)
        })
        .as_deref()
        .map_err(|error| Error::Config(error.to_owned()))
}

#[derive(Clone)]
pub struct Sandbox {
    config: Arc<Config>,
    catalog: Arc<Mutex<BTreeMap<String, CachedTools>>>,
}

struct PythonTool {
    sandbox: Sandbox,
    record: InstalledPackage,
    name: String,
    definition: ToolDefinition,
}

#[derive(Clone, Deserialize)]
struct ManifestTool {
    name: String,
    description: String,
}

struct CachedTools {
    epoch: String,
    tools: Vec<ManifestTool>,
}

impl Sandbox {
    pub fn new(config: Config) -> Self {
        Self {
            config: Arc::new(config),
            catalog: Arc::new(Mutex::new(BTreeMap::new())),
        }
    }

    fn context(&self) -> Result<ToolContext> {
        ToolContext::from_config(&self.config.policy, &self.config.runtime)
    }

    fn store<'a>(&'a self, context: &ToolContext) -> PackageStore<'a> {
        PackageStore::new(&self.config.storage.data_dir, &context.workspace_root)
    }

    fn disabled(&self) -> bool {
        zf_plugins::packages::safe_mode(&self.config.storage.data_dir)
    }

    fn check(&self, context: &ToolContext, record: &InstalledPackage) -> Result<()> {
        let current = self.store(context).get(&record.info.id)?;
        if !current.is_some_and(|current| {
            current.info.digest == record.info.digest
                && current.python_epoch == record.python_epoch
                && current.python_grants.register_tools
                && current.python_grants == record.python_grants
        }) {
            return Err(Error::PolicyDenied(
                "Python plugin permission was revoked or changed".into(),
            ));
        }
        Ok(())
    }

    pub async fn probe(&self, id: &str) -> Result<Value> {
        let context = self.context()?;
        let record = self
            .store(&context)
            .get(id)?
            .ok_or_else(|| Error::NotFound(format!("plugin {id}")))?;
        self.run(&context, &record, None, Value::Null).await
    }

    async fn run(
        &self,
        context: &ToolContext,
        record: &InstalledPackage,
        tool: Option<&str>,
        arguments: Value,
    ) -> Result<Value> {
        if self.disabled() {
            return Err(Error::PolicyDenied(
                "plugins are disabled in safe mode".into(),
            ));
        }
        self.check(context, record)?;
        let bundle = runtime()?;
        let archive = self.store(context).archive(record)?;
        let (entry, sources) = crate::plugin_market::python_sources(&archive)?;
        // The only guest preopen is a new temp folder. Neither the workspace nor the
        // installed runtime, package store, credential store or user profile is mounted.
        let scratch = tempfile::tempdir()?;
        let root = scratch.path();
        let py_lib = root.join("py/lib");
        fs::create_dir_all(py_lib.join("python3.15"))?;
        fs::copy(
            bundle.join("lib/python315.zip"),
            py_lib.join("python315.zip"),
        )?;
        let guest_work = root.join("work");
        let source_root = guest_work.join("plugins").join(&record.info.id);
        for (path, bytes) in sources {
            let path = source_root.join(path);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::write(path, bytes)?;
        }
        if record.python_grants.file_read && tool.is_some() {
            if let Some(path) = arguments["path"].as_str() {
                // Original file tools use open/stat on a path relative to their project.
                // Give them a snapshot of that one granted file instead of a host mount.
                if let Ok(path_on_host) = scoped_file(context, record, path, false) {
                    fs::write(guest_work.join(path), read_scoped(&path_on_host)?)?;
                }
            }
        }
        fs::write(root.join("bridge.py"), BRIDGE)?;
        let entry = format!("/guest/work/plugins/{}/{}", record.info.id, entry);
        let method = if tool.is_some() { "call" } else { "list" };
        let start = json!({"method":method,"entry":entry,"tool":tool,"arguments":arguments});
        let mut cli = Command::new(bundle.join("vesper-python-guest.exe"));
        cli.arg(root)
            .arg(bundle.join("python.wasm"))
            .env_clear()
            .current_dir(root)
            .creation_flags(0x08000000)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        zf_plugins::recovery::RecoveryState::begin_plugin(
            &self.config.storage.data_dir,
            &record.info.id,
        )?;
        let mut child = match cli.spawn() {
            Ok(child) => child,
            Err(error) => {
                zf_plugins::recovery::RecoveryState::finish_plugin(
                    &self.config.storage.data_dir,
                    &record.info.id,
                    true,
                )?;
                return Err(Error::Tool(format!(
                    "could not start Python sandbox: {error}"
                )));
            }
        };
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| Error::Tool("sandbox input unavailable".into()))?;
        let mut stdout = BufReader::new(
            child
                .stdout
                .take()
                .ok_or_else(|| Error::Tool("sandbox output unavailable".into()))?,
        );
        let drive = async {
            send(&mut stdin, &start).await?;
            for _ in 0..=8 {
                let mut line = Vec::new();
                let length = (&mut stdout)
                    .take(MAX_WIRE as u64 + 1)
                    .read_until(b'\n', &mut line)
                    .await?;
                if length == 0 {
                    return Err(Error::Tool(
                        "Python sandbox exited before returning a result".into(),
                    ));
                }
                if length > MAX_WIRE {
                    return Err(Error::Tool(
                        "Python sandbox output exceeded its limit".into(),
                    ));
                }
                let message: Value = serde_json::from_slice(&line)?;
                if let Some(request) = message.get("request") {
                    let reply = if tool.is_some() {
                        match self.broker(context, record, request).await {
                            Ok(value) => json!({"result":value}),
                            Err(error) => json!({"error":error.to_string()}),
                        }
                    } else {
                        json!({"error":"host requests are unavailable during tool discovery"})
                    };
                    send(&mut stdin, &reply).await?;
                } else {
                    self.check(context, record)?;
                    if let Some(error) = message["error"].as_str() {
                        return Err(Error::Tool(error.chars().take(512).collect()));
                    }
                    return message
                        .get("result")
                        .cloned()
                        .ok_or_else(|| Error::Tool("missing Python result".into()));
                }
            }
            Err(Error::Tool("too many Python broker requests".into()))
        };
        let revoke = async {
            loop {
                self.check(context, record)?;
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        };
        let active = tokio::select! {
            result = drive => result,
            result = revoke => result,
            _ = tokio::time::sleep(Duration::from_secs(18)) => Err(Error::Timeout),
        };
        // Reap before the scratch directory is dropped, including on revocation.
        let _ = child.kill().await;
        let plugin_fault = matches!(&active, Err(Error::Tool(_) | Error::Timeout));
        zf_plugins::recovery::RecoveryState::finish_plugin(
            &self.config.storage.data_dir,
            &record.info.id,
            plugin_fault,
        )?;
        active
    }

    async fn broker(
        &self,
        context: &ToolContext,
        record: &InstalledPackage,
        request: &Value,
    ) -> Result<Value> {
        self.check(context, record)?;
        match request["kind"].as_str() {
            Some("read") if record.python_grants.file_read => {
                let path = scoped_file(context, record, field(request, "path")?, false)?;
                let bytes = read_scoped(&path)?;
                Ok(json!(String::from_utf8(bytes).map_err(|_| Error::Tool(
                    "plugin file is not UTF-8".into()
                ))?))
            }
            Some("write") if record.python_grants.file_write && context.allow_write => {
                let _guard = PACKAGE_MUTATIONS.lock().unwrap();
                self.check(context, record)?;
                let path = scoped_file(context, record, field(request, "path")?, true)?;
                let contents = field(request, "content")?;
                if contents.len() > MAX_FILE {
                    return Err(Error::InvalidRequest(
                        "plugin output file exceeds 64 KiB".into(),
                    ));
                }
                use std::io::Write;
                let parent = path
                    .parent()
                    .ok_or_else(|| Error::PolicyDenied("invalid plugin output path".into()))?;
                let mut file = tempfile::NamedTempFile::new_in(parent)?;
                file.write_all(contents.as_bytes())?;
                file.as_file().sync_all()?;
                file.persist(&path).map_err(|error| error.error)?;
                Ok(json!({"written":true}))
            }
            Some("fetch") if !record.python_grants.network_hosts.is_empty() => {
                let url =
                    permitted_url(field(request, "url")?, &record.python_grants.network_hosts)?;
                let host = url.host_str().unwrap().to_owned();
                let resolved = tokio::time::timeout(
                    Duration::from_secs(3),
                    tokio::net::lookup_host((host.as_str(), 443)),
                )
                .await
                .map_err(|_| Error::Timeout)??
                .take(17)
                .collect::<Vec<_>>();
                if resolved.is_empty()
                    || resolved.len() > 16
                    || resolved.iter().any(|address| !public_ip(address.ip()))
                {
                    return Err(Error::PolicyDenied(
                        "plugin host DNS must resolve to public addresses".into(),
                    ));
                }
                let client = reqwest::Client::builder()
                    .no_proxy()
                    .redirect(reqwest::redirect::Policy::none())
                    .resolve_to_addrs(&host, &resolved)
                    .timeout(Duration::from_secs(5))
                    .build()
                    .map_err(|_| Error::Tool("could not create plugin HTTP client".into()))?;
                self.check(context, record)?;
                let mut response = client
                    .get(url)
                    .send()
                    .await
                    .map_err(|_| Error::Tool("plugin HTTPS request failed".into()))?;
                if response
                    .content_length()
                    .is_some_and(|length| length > MAX_BODY as u64)
                {
                    return Err(Error::Tool(
                        "plugin HTTP response exceeded its limit".into(),
                    ));
                }
                let mut body = Vec::new();
                while let Some(chunk) = response
                    .chunk()
                    .await
                    .map_err(|_| Error::Tool("plugin HTTPS response failed".into()))?
                {
                    self.check(context, record)?;
                    if body.len() + chunk.len() > MAX_BODY {
                        return Err(Error::Tool(
                            "plugin HTTP response exceeded its limit".into(),
                        ));
                    }
                    body.extend_from_slice(&chunk);
                }
                Ok(
                    json!({"status":response.status().as_u16(),"text":String::from_utf8_lossy(&body)}),
                )
            }
            _ => Err(Error::PolicyDenied(
                "this Python host operation is not granted".into(),
            )),
        }
    }
}

async fn send(target: &mut tokio::process::ChildStdin, value: &Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(value)?;
    if bytes.len() >= MAX_WIRE {
        return Err(Error::InvalidRequest(
            "Python sandbox request exceeded its limit".into(),
        ));
    }
    bytes.push(b'\n');
    target.write_all(&bytes).await?;
    target.flush().await?;
    Ok(())
}

fn field<'a>(value: &'a Value, name: &str) -> Result<&'a str> {
    value[name]
        .as_str()
        .ok_or_else(|| Error::InvalidRequest(format!("Python broker field {name} is required")))
}

fn scoped_file(
    context: &ToolContext,
    record: &InstalledPackage,
    path: &str,
    write: bool,
) -> Result<PathBuf> {
    if !safe_component(path) || path.len() > 180 || path.eq_ignore_ascii_case("plugins") {
        return Err(Error::PolicyDenied(
            "plugin file paths must be single regular filenames".into(),
        ));
    }
    let relative = format!(
        "plugin-files/{}/{path}",
        record.info.id.to_ascii_lowercase()
    );
    let expected = context.workspace_root.join(&relative);
    let resolved = resolve_workspace_path(context, &relative, write)?;
    if resolved != expected {
        return Err(Error::PolicyDenied(
            "plugin file links and aliases are not supported".into(),
        ));
    }
    if let Ok(metadata) = fs::symlink_metadata(&resolved) {
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err(Error::PolicyDenied("expected a regular plugin file".into()));
        }
    }
    Ok(resolved)
}

fn read_scoped(path: &Path) -> Result<Vec<u8>> {
    let file = fs::File::open(path)?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let mut resolved = vec![0u16; 32768];
    let handle = HANDLE(file.as_raw_handle());
    // Inspect the file that is already open. A directory swap or a hard link must
    // not make the broker read a different file from the scoped path it approved.
    let actual_size = unsafe {
        GetFileInformationByHandle(handle, &mut info)
            .map_err(|_| Error::PolicyDenied("could not verify plugin file identity".into()))?;
        GetFinalPathNameByHandleW(handle, &mut resolved, VOLUME_NAME_DOS)
    } as usize;
    if info.nNumberOfLinks != 1
        || actual_size == 0
        || actual_size >= resolved.len()
        || OsString::from_wide(&resolved[..actual_size]) != path.as_os_str()
    {
        return Err(Error::PolicyDenied(
            "plugin files cannot be aliases or hard links".into(),
        ));
    }
    let file_size = (u64::from(info.nFileSizeHigh) << 32) | u64::from(info.nFileSizeLow);
    if file_size > MAX_FILE as u64 {
        return Err(Error::InvalidRequest(
            "plugin input file exceeds 64 KiB".into(),
        ));
    }
    let mut bytes = Vec::new();
    file.take(MAX_FILE as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > MAX_FILE {
        return Err(Error::InvalidRequest(
            "plugin input file exceeds 64 KiB".into(),
        ));
    }
    Ok(bytes)
}

pub(crate) fn public_hostname(host: &str) -> bool {
    host.len() <= 253
        && host.contains('.')
        && host.bytes().any(|byte| byte.is_ascii_alphabetic())
        && !host.ends_with(".localhost")
        && !host.ends_with(".local")
        && !host.ends_with(".internal")
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
}

fn permitted_url(input: &str, hosts: &[String]) -> Result<reqwest::Url> {
    let denied = || {
        Error::PolicyDenied(
            "plugin network requests require an approved public HTTPS hostname".into(),
        )
    };
    if input.len() > 2048 {
        return Err(denied());
    }
    let url = reqwest::Url::parse(input).map_err(|_| denied())?;
    if url.scheme() != "https"
        || url.port_or_known_default() != Some(443)
        || !url.username().is_empty()
        || url.password().is_some()
        || !url.domain().is_some_and(|host| {
            public_hostname(host) && hosts.iter().any(|allowed| allowed == host)
        })
    {
        return Err(denied());
    }
    Ok(url)
}

fn public_ip(ip: IpAddr) -> bool {
    let public_v4 = |ip: Ipv4Addr| {
        let [a, b, c, _] = ip.octets();
        !ip.is_private()
            && !ip.is_loopback()
            && !ip.is_link_local()
            && !ip.is_documentation()
            && a != 0
            && a < 224
            && !(a == 100 && (64..=127).contains(&b))
            && !(a == 198 && (18..=19).contains(&b))
            && !(a == 192 && b == 0 && c <= 2)
            && !(a == 192 && b == 88 && c == 99)
    };
    match ip {
        IpAddr::V4(ip) => public_v4(ip),
        IpAddr::V6(ip) => {
            let [first, second, ..] = ip.segments();
            (0x2000..=0x3fff).contains(&first)
                && first != 0x2002
                && first != 0x3fff
                && !(first == 0x2001 && (second < 0x0200 || second == 0x0db8))
        }
    }
}

#[async_trait::async_trait]
impl zf_kernel::PluginTools for Sandbox {
    async fn discover(&self) -> Vec<Arc<dyn Tool>> {
        if self.disabled() {
            return Vec::new();
        }
        let Ok(context) = self.context() else {
            return Vec::new();
        };
        let Ok(packages) = self.store(&context).list() else {
            return Vec::new();
        };
        self.catalog.lock().unwrap().retain(|id, cached| {
            packages.iter().any(|package| {
                package.info.id == *id
                    && package.python_grants.register_tools
                    && package.python_epoch == cached.epoch
            })
        });
        let mut tools = Vec::<Arc<dyn Tool>>::new();
        for record in packages
            .into_iter()
            .filter(|record| record.python_grants.register_tools)
            .take(4)
        {
            let cached = self
                .catalog
                .lock()
                .unwrap()
                .get(&record.info.id)
                .filter(|cached| cached.epoch == record.python_epoch)
                .map(|cached| cached.tools.clone());
            let list = if let Some(list) = cached {
                list
            } else {
                let Ok(list) = self.run(&context, &record, None, Value::Null).await else {
                    continue;
                };
                let Ok(list) = serde_json::from_value::<Vec<ManifestTool>>(list) else {
                    continue;
                };
                self.catalog.lock().unwrap().insert(
                    record.info.id.clone(),
                    CachedTools {
                        epoch: record.python_epoch.clone(),
                        tools: list.clone(),
                    },
                );
                list
            };
            let prefix = digest(record.info.id.as_bytes());
            for item in list.into_iter().take(32) {
                if item.name.is_empty()
                    || item.name.len() > 40
                    || !item
                        .name
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
                {
                    continue;
                }
                let approval = record.python_grants.file_write
                    || !record.python_grants.network_hosts.is_empty();
                let definition = ToolDefinition {
                    name: format!("zplug_{}_{}", &prefix[..12], item.name),
                    description: format!(
                        "{}: {}",
                        record.info.name,
                        item.description.chars().take(400).collect::<String>()
                    ),
                    parameters: json!({"type":"object","additionalProperties":true}),
                    danger_level: if approval {
                        DangerLevel::Execute
                    } else {
                        DangerLevel::Read
                    },
                    requires_approval: approval,
                };
                tools.push(Arc::new(PythonTool {
                    sandbox: self.clone(),
                    record: record.clone(),
                    name: item.name,
                    definition,
                }));
            }
        }
        tools
    }
}

#[async_trait::async_trait]
impl Tool for PythonTool {
    fn definition(&self) -> ToolDefinition {
        self.definition.clone()
    }

    async fn execute(&self, context: &ToolContext, arguments: Value) -> Result<Value> {
        self.sandbox
            .run(context, &self.record, Some(&self.name), arguments)
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_policy_uses_exact_public_https_hosts() {
        let allowed = vec!["example.com".into()];
        assert!(permitted_url("https://example.com/test", &allowed).is_ok());
        for url in [
            "http://example.com/",
            "https://example.com:8443/",
            "https://sub.example.com/",
            "https://user@example.com/",
            "https://127.0.0.1/",
        ] {
            assert!(permitted_url(url, &allowed).is_err());
        }
        for ip in [
            "127.0.0.1",
            "10.0.0.2",
            "198.18.1.123",
            "::1",
            "::ffff:8.8.8.8",
            "2001:db8::1",
        ] {
            assert!(!public_ip(ip.parse().unwrap()));
        }
        assert!(public_ip("8.8.8.8".parse().unwrap()));
        assert!(public_ip("2606:4700::1111".parse().unwrap()));
    }
}
