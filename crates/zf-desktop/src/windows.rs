use std::{
    collections::BTreeMap,
    env, fs,
    io::{Read, Write},
    os::windows::fs::OpenOptionsExt,
    path::PathBuf,
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, OnceLock,
    },
    time::{Duration, Instant},
};

use crate::community_models::PROVIDER;
use ::windows::{
    core::{w, PCWSTR},
    Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK},
};
use anyhow::{ensure, Context, Result};
use clap::Parser;
use secrecy::SecretString;
use serde_json::{json, Value};
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy},
    platform::run_return::EventLoopExtRunReturn,
    window::WindowBuilder,
};
use tokio::{
    runtime::Runtime,
    sync::{oneshot, Mutex, RwLock},
};
use wry::{
    http::{header, Method, Request, Response, StatusCode},
    NewWindowResponse, WebContext, WebViewBuilder, WebViewBuilderExtWindows,
};
use zf_core::{Config, ProviderConfig, ProviderKind, StudioModel, StudioProfile};
use zf_kernel::{web, Kernel, RpcRequest, RpcService};
use zf_providers::{AnthropicProvider, OpenAiProvider, Provider, ProviderRegistry};

use crate::community::Community;
use crate::studio::Studio;

const URL: &str = "zf://workbench/";
const VIRTUAL_ORIGIN: &str = "https://zf.workbench";
const RESET_PENDING: &str = "reset.pending";
const RESET_PREFERENCES: &str = include_str!("../../../ui/reset-preferences.js");

pub(crate) enum DesktopEvent {
    Restart,
    OpenBrowser(crate::browser::BrowserOptions, oneshot::Sender<Result<()>>),
    BrowserAction(tao::window::WindowId, crate::browser::Action),
}

const BREAK_INTERVAL: Duration = Duration::from_secs(3 * 60 * 60);

#[derive(Default)]
struct BreakReminder {
    opened_at: OnceLock<Instant>,
    shown: AtomicBool,
}

impl BreakReminder {
    fn remaining_ms(&self, now: Instant, shown: bool) -> Option<u64> {
        if self.shown.load(Ordering::Relaxed) {
            return None;
        }
        let elapsed = self.opened_at.get().map_or(Duration::ZERO, |opened| {
            now.saturating_duration_since(*opened)
        });
        let remaining = BREAK_INTERVAL.saturating_sub(elapsed);
        if remaining.is_zero() && shown {
            self.shown.store(true, Ordering::Relaxed);
            return None;
        }
        Some(remaining.as_nanos().div_ceil(1_000_000) as u64)
    }
}

#[derive(Parser)]
struct Args {
    #[arg(long)]
    config: Option<PathBuf>,
    #[arg(long, requires = "import_report")]
    import_astra: Option<PathBuf>,
    #[arg(long, requires = "import_astra")]
    import_report: Option<PathBuf>,
}

pub fn run() {
    if let Err(error) = open(Args::parse()) {
        let message: Vec<u16> = format!("{error:#}").encode_utf16().chain([0]).collect();
        unsafe {
            MessageBoxW(
                None,
                PCWSTR(message.as_ptr()),
                w!("Vesper"),
                MB_OK | MB_ICONERROR,
            );
        }
    }
}

fn open(args: Args) -> Result<()> {
    let import = args
        .import_astra
        .map(|path| path.canonicalize())
        .transpose()?;
    let report_path = args
        .import_report
        .map(|path| env::current_dir().map(|cwd| cwd.join(path)))
        .transpose()?;
    let config_path = prepare_config(args.config)?;
    let config = Config::load(&config_path)?;
    let profile = config.storage.data_dir.join("workbench-webview");
    fs::create_dir_all(&config.storage.data_dir)?;
    let desktop_lock = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .share_mode(0)
        .open(config.storage.data_dir.join("desktop.lock"))
        .context("Could not lock the Vesper data directory")?;
    let runtime = Runtime::new()?;
    let activity = crate::activity::ActivityReporter::new(config.storage.data_dir.clone()).ok();
    let community = Community::new(config.storage.data_dir.clone())?;
    let reset_marker = config.storage.data_dir.join(RESET_PENDING);
    let reset_phase = match fs::read_to_string(&reset_marker) {
        Ok(phase) => Some(phase),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    if reset_phase
        .as_deref()
        .is_some_and(|phase| phase != "preferences")
    {
        runtime.block_on(clear_settings(
            &config,
            &config_path,
            &community,
            activity.as_ref(),
        ))?;
    }
    let mut plugin_recovery = zf_plugins::recovery::RecoveryState::load(&config.storage.data_dir)?;
    if !plugin_recovery.active.is_empty() {
        plugin_recovery
            .failures
            .extend(plugin_recovery.active.keys().cloned());
        plugin_recovery.active.clear();
        plugin_recovery.save(&config.storage.data_dir)?;
    }
    let config = Config::load(&config_path)?;
    fs::create_dir_all(&profile)?;
    if let Some(path) = import {
        let studio = Studio::new(config_path, &config.storage.data_dir);
        let result = runtime.block_on(crate::astra::import(
            &studio,
            &config.storage.data_dir,
            &path,
        ));
        let output = match result {
            Ok(report) => serde_json::to_value(report)?,
            Err(error) => json!({"error":error.to_string()}),
        };
        fs::write(
            report_path.context("Missing import report path")?,
            serde_json::to_vec_pretty(&output)?,
        )?;
        return Ok(());
    }
    let mut context = WebContext::new(Some(profile.canonicalize()?));
    let studio = Studio::new(config_path.clone(), &config.storage.data_dir);
    let mut event_loop = EventLoopBuilder::<DesktopEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let chatgpt = Arc::new(tokio::sync::Mutex::new(
        crate::chatgpt_oauth::ChatGptAuth::new(&config.storage.data_dir)?,
    ));
    let service = Arc::new(DesktopRpc {
        config,
        config_path,
        kernel: Mutex::new(None),
        keys: Mutex::default(),
        community: Mutex::new(community),
        chatgpt,
        studio,
        break_reminder: BreakReminder::default(),
        activity,
        plugin_market: crate::plugin_market::PluginMarket::default(),
        reset_requested: AtomicBool::new(false),
        reset_gate: RwLock::new(()),
        proxy: Some(proxy.clone()),
    });

    let icon = tao::window::Icon::from_rgba(
        include_bytes!("../../../ui/brand/vesper.rgba").to_vec(),
        64,
        64,
    )
    .ok();
    let window = WindowBuilder::new()
        .with_title("Vesper")
        .with_window_icon(icon)
        .with_inner_size(LogicalSize::new(1240.0, 824.0))
        .with_min_inner_size(LogicalSize::new(440.0, 540.0))
        .with_visible(false)
        .build(&event_loop)?;

    let handle = runtime.handle().clone();
    let requests = service.clone();
    let webview = WebViewBuilder::new_with_web_context(&mut context)
        .with_url(URL)
        .with_https_scheme(true)
        .with_background_color((239, 242, 246, 255))
        .with_initialization_script(if reset_phase.is_some() {
            RESET_PREFERENCES
        } else {
            ""
        })
        .with_clipboard(true)
        .with_default_context_menus(false)
        .with_general_autofill_enabled(false)
        .with_navigation_handler(|url| {
            url.starts_with(URL) || url.starts_with("https://zf.workbench/") || url == "about:blank"
        })
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_asynchronous_custom_protocol("zf".into(), move |_, request, responder| {
            let service = requests.clone();
            handle.spawn(async move {
                responder.respond(service.respond(request).await);
            });
        })
        .build(&window)
        .context(
            "Could not open the window. Check that Microsoft WebView2 Runtime is installed.",
        )?;
    service.break_reminder.opened_at.get_or_init(Instant::now);
    window.set_visible(true);
    let mut browser: Option<crate::browser::Browser> = None;
    let mut restart = false;
    event_loop.run_return(|event, target, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::UserEvent(DesktopEvent::Restart) => {
                restart = true;
                *flow = ControlFlow::Exit;
            }
            Event::UserEvent(DesktopEvent::OpenBrowser(options, reply)) => {
                let result = if let Some(view) = &browser {
                    view.show(options)
                } else {
                    crate::browser::Browser::new(
                        target,
                        proxy.clone(),
                        &window,
                        &service.config.storage.data_dir,
                        options,
                    )
                    .map(|view| {
                        browser = Some(view);
                    })
                };
                let _ = reply.send(result);
            }
            Event::UserEvent(DesktopEvent::BrowserAction(id, action)) => {
                if let Some(view) = browser.as_ref().filter(|view| view.id() == id) {
                    view.action(action);
                }
            }
            Event::WindowEvent {
                event, window_id, ..
            } if window_id == window.id() => {
                if matches!(event, WindowEvent::CloseRequested)
                    && !service.reset_requested.load(Ordering::Acquire)
                {
                    *flow = ControlFlow::Exit;
                }
            }
            Event::WindowEvent {
                event, window_id, ..
            } if browser.as_ref().is_some_and(|view| view.id() == window_id) => match event {
                WindowEvent::CloseRequested => browser = None,
                WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
                    if let Some(view) = &browser {
                        view.resize();
                    }
                }
                _ => {}
            },
            _ => {}
        }
    });
    drop(browser);
    drop(webview);
    drop(window);
    drop(context);
    let config_path = service.config_path.clone();
    drop(service);
    runtime.shutdown_timeout(Duration::from_secs(2));
    drop(desktop_lock);
    if restart {
        Command::new(env::current_exe()?)
            .arg("--config")
            .arg(config_path)
            .spawn()
            .context("Settings were reset. Reopen Vesper to finish first-run setup.")?;
    }
    Ok(())
}

fn prepare_config(explicit: Option<PathBuf>) -> Result<PathBuf> {
    if let Some(path) = explicit {
        let path = path.canonicalize().context("Cannot open --config")?;
        env::set_current_dir(path.parent().context("Config folder missing")?)?;
        return Ok(path);
    }
    let executable = env::current_exe()?;
    let install_dir = executable.parent().context("Application folder missing")?;
    let installed = install_dir.join("vesper.installed").is_file()
        && !install_dir.join("config.toml").is_file();
    let root = if installed {
        let local = env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .context("Could not locate local application data")?;
        let root = local.join("Vesper");
        fs::create_dir_all(&root)?;
        root
    } else {
        install_dir
            .ancestors()
            .take(4)
            .find(|path| {
                path.join("config.example.toml").is_file() && path.join("Cargo.toml").is_file()
            })
            .unwrap_or(install_dir)
            .to_path_buf()
    };
    env::set_current_dir(&root)?;
    let path = root.join("config.toml");
    if !path.is_file() {
        let template = include_str!("../../../config.example.toml");
        let mut file = tempfile::NamedTempFile::new_in(&root)?;
        if installed {
            fs::create_dir_all(root.join("workspace"))?;
            let mut defaults: toml_edit::DocumentMut = template.parse()?;
            defaults["policy"]["workspace_root"] = toml_edit::value("workspace");
            file.write_all(defaults.to_string().as_bytes())?;
        } else {
            file.write_all(template.as_bytes())?;
        }
        file.as_file().sync_all()?;
        if let Err(error) = file.persist_noclobber(&path) {
            if error.error.kind() != std::io::ErrorKind::AlreadyExists || !path.is_file() {
                return Err(error.into());
            }
        }
    }
    Ok(path)
}

async fn clear_settings(
    config: &Config,
    config_path: &std::path::Path,
    community: &Community,
    activity: Option<&crate::activity::ActivityReporter>,
) -> Result<()> {
    let data = &config.storage.data_dir;
    let mut defaults = Config::default();
    defaults.storage.data_dir = data.clone();
    defaults.policy.workspace_root = config.policy.workspace_root.clone();
    defaults.validate()?;
    let default_bytes = toml::to_string_pretty(&defaults)?;
    community.reset().map_err(anyhow::Error::msg)?;
    if let Some(activity) = activity {
        activity.reset().await?;
    }
    zf_plugins::packages::PackageStore::clear_all_permissions(data)?;
    zf_plugins::packages::set_safe_mode(data, false)?;
    let database = data.join("kernel.db");
    if database.is_file() {
        zf_storage::Storage::open(database)?.reset_assistant_profile()?;
    }
    for name in [
        "astra-provider-keys.json",
        "community-oauth.toml",
        crate::chatgpt_oauth::VAULT_FILE,
        "activity-report.json",
        "plugins.json",
        "extensions.json",
        "plugin-recovery.json",
    ] {
        remove_if_present(&data.join(name))?;
    }
    crate::studio::atomic(config_path, default_bytes.as_bytes())?;
    crate::studio::atomic(&data.join(RESET_PENDING), b"preferences")
}

fn remove_if_present(path: &std::path::Path) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error).with_context(|| format!("Could not clear {}", path.display())),
    }
}

fn atomic_json(data_dir: &std::path::Path, name: &str, value: &Value) -> Result<()> {
    ensure!(
        zf_plugins::packages::safe_component(name),
        "invalid recovery state filename"
    );
    crate::studio::atomic(&data_dir.join(name), &serde_json::to_vec(value)?)
}

struct DesktopRpc {
    config: Config,
    config_path: PathBuf,
    kernel: Mutex<Option<RpcService>>,
    keys: Mutex<BTreeMap<String, SecretString>>,
    community: Mutex<Community>,
    chatgpt: Arc<tokio::sync::Mutex<crate::chatgpt_oauth::ChatGptAuth>>,
    studio: Arc<Studio>,
    break_reminder: BreakReminder,
    activity: Option<crate::activity::ActivityReporter>,
    plugin_market: crate::plugin_market::PluginMarket,
    reset_requested: AtomicBool,
    reset_gate: RwLock<()>,
    proxy: Option<EventLoopProxy<DesktopEvent>>,
}

impl DesktopRpc {
    async fn respond(&self, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
        if request.uri().scheme_str() != Some("zf")
            || request.uri().authority().map(|value| value.as_str()) != Some("workbench")
        {
            return response(StatusCode::FORBIDDEN, "text/plain", Vec::new());
        }
        if *request.method() == Method::GET {
            let path = request.uri().path();
            if path == "/brand/vesper.png" {
                return response(StatusCode::OK, "image/png", web::BRAND_ICON.to_vec());
            }
            if let Some(bytes) = self.studio.image(request.uri().path()).await {
                return response(StatusCode::OK, "image/png", bytes);
            }
            return match web::asset(path) {
                Some((mime, body)) => {
                    let mut response = response(StatusCode::OK, mime, body.as_bytes().to_vec());
                    if path == "/astra/models/index.html" {
                        response.headers_mut().insert(
                            header::CONTENT_SECURITY_POLICY,
                            header::HeaderValue::from_static(web::MODEL_FRAME_SECURITY_POLICY),
                        );
                    }
                    response
                }
                None => response(StatusCode::NOT_FOUND, "text/plain", Vec::new()),
            };
        }
        if *request.method() == Method::POST && request.uri().path() == "/plugin-package" {
            if !request
                .headers()
                .get(header::ORIGIN)
                .is_some_and(|origin| origin == VIRTUAL_ORIGIN)
                || !request
                    .headers()
                    .get(header::CONTENT_TYPE)
                    .is_some_and(|mime| mime == "application/octet-stream")
            {
                return response(StatusCode::FORBIDDEN, "text/plain", Vec::new());
            }
            if request.body().len() > zf_plugins::packages::MAX_PACKAGE_BYTES {
                return response(StatusCode::PAYLOAD_TOO_LARGE, "text/plain", Vec::new());
            }
            let _gate = self.reset_gate.read().await;
            if self.reset_requested.load(Ordering::Acquire) {
                return response(StatusCode::SERVICE_UNAVAILABLE, "text/plain", Vec::new());
            }
            let result = match self
                .plugin_market
                .preview_upload(&self.config, request.into_body())
            {
                Ok(value) => json!({"result":value}),
                Err(error) => rpc_error(Value::Null, error.to_string()),
            };
            return response(
                StatusCode::OK,
                "application/json",
                result.to_string().into_bytes(),
            );
        }
        if *request.method() != Method::POST
            || request.uri().path() != "/rpc"
            || request
                .headers()
                .get(header::ORIGIN)
                .is_some_and(|origin| origin != VIRTUAL_ORIGIN)
        {
            return response(StatusCode::FORBIDDEN, "text/plain", Vec::new());
        }
        if request.body().len() > 4 * 1024 * 1024 {
            return response(StatusCode::PAYLOAD_TOO_LARGE, "text/plain", Vec::new());
        }
        let result = match serde_json::from_slice(request.body()) {
            Ok(request) => self.rpc(request).await,
            Err(_) => {
                json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Invalid JSON-RPC request"}})
            }
        };
        response(
            StatusCode::OK,
            "application/json",
            result.to_string().into_bytes(),
        )
    }

    async fn rpc(&self, request: RpcRequest) -> Value {
        let id = request.id.clone();
        if request.jsonrpc != "2.0" {
            return rpc_error(id, "Expected JSON-RPC 2.0");
        }
        if matches!(
            request.method.as_str(),
            "desktop.reset" | "plugin.recovery.safeStart"
        ) {
            let result = if request.method == "desktop.reset" {
                self.reset(&request.params).await
            } else {
                self.plugin_safe_start(&request.params).await
            };
            return match result {
                Ok(()) => json!({"jsonrpc":"2.0","id":id,"result":{"restarting":true}}),
                Err(error) => rpc_error(id, error.to_string()),
            };
        }
        let _gate = self.reset_gate.read().await;
        if self.reset_requested.load(Ordering::Acquire) {
            return rpc_error(id, "resetRestarting");
        }
        let info = match request.method.as_str() {
            "desktop.info" => {
                Some(json!({"version": env!("CARGO_PKG_VERSION"), "arch": env::consts::ARCH}))
            }
            "desktop.breakReminder" => Some(
                json!({"remaining_ms": self.break_reminder.remaining_ms(Instant::now(), request.params["shown"] == true)}),
            ),
            "desktop.preload" => return self.preload(id).await,
            "desktop.reset.finish" => {
                let marker = self.config.storage.data_dir.join(RESET_PENDING);
                if fs::read_to_string(&marker).ok().as_deref() != Some("preferences") {
                    return rpc_error(id, "resetFinishUnavailable");
                }
                match remove_if_present(&marker) {
                    Ok(()) => Some(json!({"cleared":true})),
                    Err(error) => return rpc_error(id, error.to_string()),
                }
            }
            "plugin.recovery.status" => {
                match zf_plugins::recovery::RecoveryState::load(&self.config.storage.data_dir) {
                    Ok(state) => Some(
                        json!({"disabled":zf_plugins::packages::safe_mode(&self.config.storage.data_dir),"oobe_required":state.oobe_required,
                        "pending":state.pending(),"failures":state.failures.iter().collect::<Vec<_>>()}),
                    ),
                    Err(error) => return rpc_error(id, error.to_string()),
                }
            }
            "plugin.recovery.dismiss" => {
                let mut state = match zf_plugins::recovery::RecoveryState::load(
                    &self.config.storage.data_dir,
                ) {
                    Ok(state) => state,
                    Err(error) => return rpc_error(id, error.to_string()),
                };
                state.failures.clear();
                state.oobe_required = false;
                match state.save(&self.config.storage.data_dir) {
                    Ok(()) => Some(json!({"dismissed":true})),
                    Err(error) => return rpc_error(id, error.to_string()),
                }
            }
            "plugin.recovery.finishOobe" => {
                let mut state = match zf_plugins::recovery::RecoveryState::load(
                    &self.config.storage.data_dir,
                ) {
                    Ok(state) => state,
                    Err(error) => return rpc_error(id, error.to_string()),
                };
                state.finish_oobe();
                match state.save(&self.config.storage.data_dir).and_then(|()| {
                    zf_plugins::packages::set_safe_mode(&self.config.storage.data_dir, true)
                }) {
                    Ok(()) => Some(json!({"ready":true})),
                    Err(error) => return rpc_error(id, error.to_string()),
                }
            }
            "browser.open" => {
                return match self.open_browser(request.params).await {
                    Ok(()) => json!({"jsonrpc":"2.0","id":id,"result":{"opened":true}}),
                    Err(error) => rpc_error(id, error.to_string()),
                };
            }
            _ => None,
        };
        if let Some(result) = info {
            return json!({"jsonrpc":"2.0","id":id,"result":result});
        }
        if request.method.starts_with("chatgpt.") {
            let result = self
                .chatgpt
                .lock()
                .await
                .dispatch(&request.method, request.params)
                .await;
            let changed = match request.method.as_str() {
                "chatgpt.poll" => result.as_ref().is_ok_and(|value| value["pending"] != true),
                "chatgpt.restore" | "chatgpt.select" | "chatgpt.models" | "chatgpt.signOut" => true,
                _ => false,
            };
            if changed {
                if let Err(error) = self
                    .account_request("desktop.syncModels", Value::Null)
                    .await
                {
                    return rpc_error(id, error.to_string());
                }
            }
            return match result {
                Ok(result) => json!({"jsonrpc":"2.0","id":id,"result":result}),
                Err(error) => rpc_error(id, error),
            };
        }
        if request.method.starts_with("activity.") {
            let Some(activity) = &self.activity else {
                return rpc_error(id, "activityUnavailable");
            };
            return match activity.dispatch(&request.method, request.params).await {
                Ok(result) => json!({"jsonrpc":"2.0","id":id,"result":result}),
                Err(error) => rpc_error(id, error),
            };
        }
        if request.method.starts_with("community.")
            || matches!(request.method.as_str(), "desktop.status" | "desktop.start")
        {
            let result = self.account_request(&request.method, request.params).await;
            return match result {
                Ok(value) => json!({"jsonrpc":"2.0","id":id,"result":value}),
                Err(error) => rpc_error(id, error.to_string()),
            };
        }
        if request.method.starts_with("studio.") || request.method.starts_with("image.") {
            return match self.studio.dispatch(&request.method, request.params).await {
                Ok(value) => json!({"jsonrpc":"2.0","id":id,"result":value}),
                Err(error) => rpc_error(id, error.to_string()),
            };
        }
        if request.method == "plugin.market.probePython" {
            let sandbox = crate::plugin_sandbox::Sandbox::new(self.config.clone());
            return match request.params["id"].as_str() {
                Some(plugin) => match sandbox.probe(plugin).await {
                    Ok(value) => json!({"jsonrpc":"2.0","id":id,"result":value}),
                    Err(error) => rpc_error(id, error.to_string()),
                },
                None => rpc_error(id, "plugin ID is required"),
            };
        }
        if request.method == "plugin.recovery.resume" {
            if request.params["confirmed"] != true {
                return rpc_error(id, "pluginRecoveryConfirm");
            }
            let result = (|| -> Result<()> {
                let mut state =
                    zf_plugins::recovery::RecoveryState::load(&self.config.storage.data_dir)?;
                state.resume_plugins();
                state.save(&self.config.storage.data_dir)?;
                zf_plugins::packages::set_safe_mode(&self.config.storage.data_dir, false)?;
                Ok(())
            })();
            return match result {
                Ok(()) => json!({"jsonrpc":"2.0","id":id,"result":{"ready":true}}),
                Err(error) => rpc_error(id, error.to_string()),
            };
        }
        if request.method.starts_with("plugin.market.") {
            return match self
                .plugin_market
                .dispatch(&self.config, &request.method, request.params)
            {
                Ok(value) => json!({"jsonrpc":"2.0","id":id,"result":value}),
                Err(error) => rpc_error(id, error.to_string()),
            };
        }
        if matches!(
            request.method.as_str(),
            "skill.list"
                | "skill.info"
                | "skill.setEnabled"
                | "plugin.list"
                | "plugin.setEnabled"
                | "plugin.clientExtensions"
        ) {
            return match zf_kernel::extensions_rpc(&self.config, &request.method, request.params) {
                Ok(value) => json!({"jsonrpc":"2.0","id":id,"result":value}),
                Err(error) => rpc_error(id, error.to_string()),
            };
        }
        if request.method == "artifact.open" {
            return match open_artifact(
                &self.config.policy.workspace_root,
                &self.config.policy.denied_paths,
                request.params,
            ) {
                Ok(value) => json!({"jsonrpc":"2.0","id":id,"result":value}),
                Err(error) => rpc_error(id, error.to_string()),
            };
        }
        if request.method == "link.open" {
            let url = request.params["url"]
                .as_str()
                .filter(|value| value.len() <= 2048)
                .and_then(|value| reqwest::Url::parse(value).ok())
                .filter(|url| {
                    matches!(url.scheme(), "https" | "http")
                        && url.host().is_some()
                        && url.username().is_empty()
                        && url.password().is_none()
                });
            return match url {
                Some(url) if crate::community_oauth::open_browser(&url).is_ok() => {
                    json!({"jsonrpc":"2.0","id":id,"result":{"opened":true}})
                }
                _ => rpc_error(id, "externalLinkError"),
            };
        }
        let handler = self.kernel.lock().await.clone();
        match handler {
            Some(handler) => serde_json::to_value(handler.handle(request).await)
                .unwrap_or_else(|_| rpc_error(id, "Could not serialize the response")),
            None => self.read_existing(id, request),
        }
    }

    async fn preload(&self, id: Value) -> Value {
        let workspace = (|| -> Result<_> {
            let config = Config::load(&self.config_path)?;
            let workspace = config
                .policy
                .workspace_root
                .canonicalize()
                .context("Workspace folder unavailable")?;
            fs::read_dir(&workspace)?.next().transpose()?;
            Ok((config, workspace))
        })();
        let (config, workspace) = match workspace {
            Ok(value) => value,
            Err(error) => return rpc_error(id, error.to_string()),
        };
        let chatgpt = self
            .chatgpt
            .lock()
            .await
            .accounts_for_provider()
            .unwrap_or_default();
        let account = self.community.lock().await;
        let keys = self.keys.lock().await;
        let model_state = match desktop_models(&config, &keys, &account, chatgpt, &self.chatgpt) {
            Ok((_, registry)) if registry.list().is_empty() => "missing",
            Ok(_) => "ready",
            Err(_) => "error",
        };
        json!({"jsonrpc":"2.0","id":id,"result":{"workspace":workspace,"model_state":model_state}})
    }

    async fn open_browser(&self, params: Value) -> Result<()> {
        let options = serde_json::from_value(params)?;
        let proxy = self.proxy.as_ref().context("Browser window unavailable")?;
        let (reply, result) = oneshot::channel();
        proxy
            .send_event(DesktopEvent::OpenBrowser(options, reply))
            .map_err(|_| anyhow::anyhow!("Browser window unavailable"))?;
        result.await?
    }

    async fn reset(&self, params: &Value) -> Result<()> {
        ensure!(params["confirmed"] == true, "resetAllSettingsConfirm");
        let proxy = self.proxy.as_ref().context("Could not restart Vesper")?;
        let _gate = self.reset_gate.try_write().context("resetBusy")?;
        ensure!(
            !self.reset_requested.load(Ordering::Acquire),
            "resetRestarting"
        );
        let mut kernel = self.kernel.lock().await;
        ensure!(
            !kernel
                .as_ref()
                .is_some_and(|rpc| rpc.kernel().health()["active_runs"].as_u64().unwrap_or(0) > 0),
            "resetActiveRuns"
        );
        let community = self.community.lock().await;
        crate::studio::atomic(
            &self.config.storage.data_dir.join(RESET_PENDING),
            b"backend",
        )?;
        self.chatgpt.lock().await.cancel_all();
        clear_settings(
            &self.config,
            &self.config_path,
            &community,
            self.activity.as_ref(),
        )
        .await?;
        *kernel = None;
        self.keys.lock().await.clear();
        self.reset_requested.store(true, Ordering::Release);
        proxy.send_event(DesktopEvent::Restart).map_err(|_| {
            anyhow::anyhow!("Settings were reset. Reopen Vesper to finish first-run setup.")
        })
    }

    async fn plugin_safe_start(&self, params: &Value) -> Result<()> {
        ensure!(params["confirmed"] == true, "pluginRecoveryConfirm");
        let proxy = self.proxy.as_ref().context("Could not restart Vesper")?;
        let _gate = self.reset_gate.try_write().context("resetBusy")?;
        ensure!(
            !self.reset_requested.load(Ordering::Acquire),
            "resetRestarting"
        );
        ensure!(
            !self.kernel.lock().await.as_ref().is_some_and(|rpc| {
                rpc.kernel().health()["active_runs"].as_u64().unwrap_or(0) > 0
            }),
            "resetActiveRuns"
        );
        let data = &self.config.storage.data_dir;
        let mut recovery = zf_plugins::recovery::RecoveryState::load(data)?;
        recovery.safe_start();
        zf_plugins::packages::set_safe_mode(data, true)?;
        recovery.save(data)?;
        zf_plugins::packages::PackageStore::clear_all_permissions(data)?;
        atomic_json(data, "plugins.json", &json!({"enabled":[]}))?;
        let extensions = data.join("extensions.json");
        if extensions.is_file() {
            let mut state: Value = serde_json::from_slice(&fs::read(&extensions)?)?;
            if let Some(workspaces) = state.as_object_mut() {
                for preferences in workspaces.values_mut() {
                    if let Some(preferences) = preferences.as_object_mut() {
                        preferences.insert("enabled_plugins".into(), json!([]));
                    }
                }
            }
            crate::studio::atomic(&extensions, &serde_json::to_vec(&state)?)?;
        }
        *self.kernel.lock().await = None;
        self.reset_requested.store(true, Ordering::Release);
        proxy.send_event(DesktopEvent::Restart).map_err(|_| {
            anyhow::anyhow!(
                "Plugin permissions were disabled. Reopen Vesper to finish first-run setup."
            )
        })
    }

    async fn account_request(&self, method: &str, params: Value) -> Result<Value> {
        let account = self.community.lock().await;
        let value = if method.starts_with("community.") {
            let value = account
                .dispatch(method, params.clone())
                .await
                .map_err(anyhow::Error::msg)?;
            if matches!(
                method,
                "community.status"
                    | "community.accounts"
                    | "community.profile"
                    | "community.balance"
                    | "community.recharge"
                    | "community.oauth.providers"
                    | "community.oauth.start"
                    | "community.oauth.cancel"
            ) || (method == "community.checkin" && value["connected"] != false)
                || (method == "community.oauth.poll" && value["pending"] == true)
            {
                return Ok(value);
            }
            Some(value)
        } else {
            None
        };
        let mut base = self.config.clone();
        let models = Config::load(&self.config_path)?;
        base.providers = models.providers;
        base.studio = models.studio;
        drop(account);
        let mut service = self.kernel.lock().await;
        let chatgpt_snapshot = self
            .chatgpt
            .lock()
            .await
            .accounts_for_provider()
            .unwrap_or_default();
        let mut keys = self.keys.lock().await;
        if method == "desktop.start" {
            let supplied: BTreeMap<String, String> = serde_json::from_value(params)?;
            let required = missing_keys(&base);
            for name in required.iter().filter(|name| !keys.contains_key(*name)) {
                ensure!(
                    supplied.get(name).is_some_and(|v| !v.trim().is_empty()
                        && v.len() <= 4096
                        && !v.contains(['\r', '\n', '\0'])),
                    "Enter a valid key for {name}"
                );
            }
            for (name, key) in supplied {
                if required.contains(&name) {
                    keys.insert(name, SecretString::from(key.trim().to_string()));
                }
            }
        }
        let account = self.community.lock().await;
        if method == "desktop.status" {
            account.resume_catalog().await.map_err(anyhow::Error::msg)?;
        }
        let (config, registry) =
            desktop_models(&base, &keys, &account, chatgpt_snapshot, &self.chatgpt)?;
        let ready = !registry.list().is_empty();
        if let Some(handler) = service.as_ref() {
            handler.kernel().set_models(config, registry);
        } else if ready {
            let kernel = Kernel::from_registry(config, registry)?;
            kernel.set_image_tools(self.studio.clone());
            kernel.set_plugin_tools(Arc::new(crate::plugin_market::DesktopPluginTools::new(
                self.config.clone(),
            )));
            if let Some(legacy) = account.legacy_account_id().map_err(anyhow::Error::msg)? {
                kernel
                    .storage()
                    .bind_legacy_community_sessions(PROVIDER, &legacy)?;
            }
            *service = Some(RpcService::new(kernel));
        }
        let missing = missing_keys(&base)
            .into_iter()
            .filter(|name| !keys.contains_key(name))
            .collect::<Vec<_>>();
        Ok(value.unwrap_or_else(||json!({"ready":ready, "missing_keys":missing, "config_path":self.config_path,"workspace":self.config.policy.workspace_root})))
    }

    fn read_existing(&self, id: Value, request: RpcRequest) -> Value {
        if !matches!(
            request.method.as_str(),
            "project.activity"
                | "project.supervision"
                | "project.review"
                | "assistant.profile"
                | "assistant.onboard"
                | "assistant.onboard.dismiss"
                | "assistant.name.set"
                | "canvas.snapshot"
                | "legacy.layout"
                | "legacy.history"
                | "session.list"
                | "session.get"
                | "run.list"
                | "run.events"
        ) {
            return rpc_error(id, "Configure a model provider first");
        }
        let db = self.config.storage.data_dir.join("kernel.db");
        if !db.is_file() && request.method == "legacy.layout" {
            return json!({"jsonrpc":"2.0","id":id,"result":null});
        }
        let result = (|| -> zf_core::Result<Value> {
            let storage = zf_storage::Storage::open(db)?;
            let params = request.params;
            let id = params["id"].as_str().unwrap_or("");
            let limit = params["limit"].as_i64().unwrap_or(100).clamp(1, 2000);
            match request.method.as_str() {
                "assistant.profile"
                | "assistant.onboard"
                | "assistant.onboard.dismiss"
                | "assistant.name.set" => {
                    zf_kernel::assistant_profile_rpc(&storage, &request.method, params)
                }
                "project.activity" => storage.project_activity(),
                "project.supervision" => {
                    let sessions =
                        serde_json::from_value::<Vec<String>>(params["sessions"].clone()).map_err(
                            |_| zf_core::Error::InvalidRequest("invalid supervision scope".into()),
                        )?;
                    storage.project_supervision(&sessions)
                }
                "project.review" => {
                    let verdict = params["verdict"].as_str().unwrap_or("");
                    storage.review_team_run(id, verdict)?;
                    Ok(json!({"saved":true}))
                }
                "canvas.snapshot" => storage.canvas_snapshot(),
                "legacy.layout" => storage.legacy_layout(),
                "legacy.history" => Ok(json!(storage.legacy_history(
                    id,
                    limit.min(250),
                    params["offset"].as_i64().unwrap_or_default().max(0)
                )?)),
                "session.get" => Ok(json!(storage.get_session(id)?)),
                "session.list" => Ok(json!(storage.list_sessions(
                    limit,
                    params["offset"].as_i64().unwrap_or_default().max(0)
                )?)),
                "run.list" => Ok(json!(
                    storage.list_runs(params["session_id"].as_str(), limit)?
                )),
                "run.events" => Ok(json!(storage.list_events(
                    id,
                    params["after"].as_i64().unwrap_or_default(),
                    limit
                )?)),
                _ => unreachable!(),
            }
        })();
        match result {
            Ok(value) => json!({"jsonrpc":"2.0","id":id,"result":value}),
            Err(error) => rpc_error(id, error.to_string()),
        }
    }
}

fn open_artifact(
    workspace: &std::path::Path,
    denied_paths: &[String],
    params: Value,
) -> Result<Value> {
    use std::path::Path;

    let relative = params["path"]
        .as_str()
        .context("artifact.open requires a workspace-relative path")?;
    let relative_path = Path::new(relative);
    ensure!(
        !relative_path.is_absolute(),
        "artifact path must be relative"
    );
    ensure!(
        relative_path
            .components()
            .all(|component| matches!(component, std::path::Component::Normal(_))),
        "artifact path cannot contain traversal"
    );
    ensure!(
        matches!(
            relative_path
                .extension()
                .and_then(|extension| extension.to_str())
                .map(str::to_ascii_lowercase)
                .as_deref(),
            Some(
                "txt"
                    | "md"
                    | "rs"
                    | "toml"
                    | "json"
                    | "js"
                    | "ts"
                    | "py"
                    | "css"
                    | "csv"
                    | "xml"
                    | "yaml"
                    | "yml"
                    | "log"
            )
        ),
        "only workspace text artifacts can be opened"
    );
    let root = workspace.canonicalize()?;
    let target = root.join(relative_path).canonicalize()?;
    let relative = target
        .strip_prefix(&root)
        .context("artifact is outside the workspace")?;
    ensure!(target.is_file(), "artifact must be a regular file");
    ensure!(
        !path_is_denied(relative, denied_paths),
        "artifact is in a denied directory"
    );
    const MAX_ARTIFACT_BYTES: u64 = 2 * 1024 * 1024;
    let file = fs::File::open(&target)?;
    let mut bytes = Vec::new();
    file.take(MAX_ARTIFACT_BYTES + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= MAX_ARTIFACT_BYTES,
        "artifact exceeds the 2 MiB open limit"
    );
    let text = String::from_utf8(bytes).context("artifact is not UTF-8 text")?;
    Ok(json!({"opened":true,"path":relative,"text":text}))
}

fn path_is_denied(path: &std::path::Path, denied_paths: &[String]) -> bool {
    path.components().any(|component| {
        let std::path::Component::Normal(name) = component else {
            return false;
        };
        denied_paths.iter().any(|denied| {
            if cfg!(windows) {
                name.to_string_lossy()
                    .eq_ignore_ascii_case(denied.trim_matches(['/', '\\']))
            } else {
                name == denied.trim_matches(['/', '\\'])
            }
        })
    })
}

fn missing_keys(config: &Config) -> Vec<String> {
    let imported = crate::astra::load_keys(&config.storage.data_dir);
    let mut names: Vec<_> = config
        .providers
        .iter()
        .filter_map(|provider| {
            let name = provider.api_key_env.as_deref()?;
            if imported.get(name).and_then(|key| key(provider)).is_some() {
                None
            } else {
                Some(name)
            }
        })
        .filter(|name| {
            !name.trim().is_empty() && env::var(name).map_or(true, |value| value.trim().is_empty())
        })
        .map(str::to_owned)
        .collect();
    names.sort();
    names.dedup();
    names
}

fn desktop_models(
    base: &Config,
    keys: &BTreeMap<String, SecretString>,
    account: &Community,
    chatgpt_accounts: Vec<crate::chatgpt_oauth::ChatGptProviderAccount>,
    chatgpt: &Arc<Mutex<crate::chatgpt_oauth::ChatGptAuth>>,
) -> Result<(Config, ProviderRegistry)> {
    let mut config = base.clone();
    let imported = crate::astra::load_keys(&config.storage.data_dir);
    config.providers.clear();
    let mut providers = Vec::<Arc<dyn Provider>>::new();
    for entry in &base.providers {
        if entry.id.starts_with("chatgpt-") {
            continue;
        }
        let key = entry
            .api_key_env
            .as_ref()
            .and_then(|name| keys.get(name))
            .cloned()
            .or_else(|| entry.resolve_api_key().ok().flatten())
            .or_else(|| {
                imported
                    .get(entry.api_key_env.as_deref()?)
                    .and_then(|key| key(entry))
            });
        if entry
            .api_key_env
            .as_ref()
            .is_some_and(|name| !name.trim().is_empty())
            && key.is_none()
        {
            continue;
        }
        let provider: Arc<dyn Provider> = match entry.kind {
            ProviderKind::OpenAi | ProviderKind::Responses => {
                Arc::new(OpenAiProvider::with_key(entry, key)?)
            }
            ProviderKind::Anthropic => Arc::new(AnthropicProvider::with_key(entry, key)?),
        };
        providers.push(provider);
        config.providers.push(entry.clone());
    }
    if let Some(relay) = account.relay().map_err(anyhow::Error::msg)? {
        ensure!(
            !base.providers.iter().any(|p| p.id == PROVIDER)
                && !config.studio.profiles.iter().any(|p| p.id == PROVIDER),
            "Reserved provider ID: {PROVIDER}"
        );
        let url = relay.url.as_str().to_owned();
        let mut models: Vec<_> = relay
            .models
            .iter()
            .map(|m| {
                let mut item = StudioModel::basic(m.id.clone());
                item.name.clone_from(&m.name);
                item
            })
            .collect();
        models.sort_by_key(|m| m.id != relay.selected);
        config.studio.profiles.push(StudioProfile {
            id: PROVIDER.into(),
            name: "朱峰社区".into(),
            api_protocol: "chat".into(),
            base_url: url.clone(),
            api_key_env: String::new(),
            registry_vendor: String::new(),
            system_prompt: String::new(),
            astra: Default::default(),
            timeout_secs: 120,
            model: relay.selected.clone(),
            models,
        });
        let default = !config.providers.iter().any(|p| p.default);
        config.providers.push(ProviderConfig {
            id: PROVIDER.into(),
            base_url: url,
            model: relay.selected.clone(),
            default,
            ..Default::default()
        });
        providers.push(Arc::new(relay));
    }
    config
        .studio
        .profiles
        .retain(|profile| !profile.id.starts_with("chatgpt-"));
    for account in chatgpt_accounts {
        let models = account
            .models
            .into_iter()
            .map(|model| {
                let mut entry = StudioModel::basic(model.slug);
                entry.name = model.display_name;
                entry
            })
            .collect::<Vec<_>>();
        let Some(model) = models.first().map(|model| model.id.clone()) else {
            continue;
        };
        let provider = crate::chatgpt_provider::ChatGptProvider::new(
            account.provider_id.clone(),
            account.id,
            account.account_scope.clone(),
            chatgpt.clone(),
        )?;
        let base_url = crate::chatgpt_oauth::RESOURCE.to_owned();
        config.studio.profiles.push(StudioProfile {
            id: account.provider_id.clone(),
            name: "ChatGPT".into(),
            api_protocol: "responses".into(),
            base_url: base_url.clone(),
            api_key_env: String::new(),
            registry_vendor: "openai".into(),
            system_prompt: String::new(),
            astra: Default::default(),
            timeout_secs: 180,
            model: model.clone(),
            models,
        });
        config.providers.push(ProviderConfig {
            id: account.provider_id,
            kind: ProviderKind::Responses,
            base_url,
            model,
            timeout_secs: 180,
            ..Default::default()
        });
        providers.push(Arc::new(provider));
    }
    let registry = if providers.is_empty() {
        ProviderRegistry::default()
    } else {
        ProviderRegistry::from_providers(
            providers,
            config.default_provider().map(|entry| entry.id.clone()),
        )?
    };
    Ok((config, registry))
}

fn response(status: StatusCode, mime: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime)
        .header(
            header::CONTENT_SECURITY_POLICY,
            web::DESKTOP_CONTENT_SECURITY_POLICY,
        )
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .expect("static response headers are valid")
}

fn rpc_error(id: Value, message: impl Into<String>) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":message.into()}})
}

#[cfg(test)]
#[path = "account_tests.rs"]
mod tests;
