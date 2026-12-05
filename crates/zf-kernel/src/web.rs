use axum::{
    http::header,
    response::{IntoResponse, Response},
    routing::get,
    Router,
};

pub const CONTENT_SECURITY_POLICY: &str =
    "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

pub const DESKTOP_CONTENT_SECURITY_POLICY: &str =
    "default-src 'self'; img-src 'self' data:; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
pub const MODEL_FRAME_SECURITY_POLICY: &str =
    "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'none'";
pub const BRAND_ICON: &[u8] = include_bytes!("../../../ui/brand/vesper.png");

const ASSETS: &[(&str, &str, &str)] = &[
    (
        "/brand/providers/openai.svg",
        "image/svg+xml",
        include_str!("../../../ui/brand/providers/openai.svg"),
    ),
    (
        "/brand/providers/google.svg",
        "image/svg+xml",
        include_str!("../../../ui/brand/providers/google.svg"),
    ),
    (
        "/brand/providers/zhufeng.svg",
        "image/svg+xml",
        include_str!("../../../ui/brand/providers/zhufeng.svg"),
    ),
    (
        "/chat-backdrop.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../ui/chat-backdrop.js"),
    ),
    (
        "/motion.css",
        "text/css; charset=utf-8",
        include_str!("../../../ui/motion.css"),
    ),
    (
        "/run-activity.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../ui/run-activity.js"),
    ),
    (
        "/canvas-dashboard.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../ui/canvas-dashboard.js"),
    ),
    (
        "/zf-canvas/canvas.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../components/zf-in-dsh/canvas.js"),
    ),
    (
        "/zf-canvas/canvas.css",
        "text/css; charset=utf-8",
        include_str!("../../../components/zf-in-dsh/canvas.css"),
    ),
    (
        "/zf-canvas/icon.svg",
        "image/svg+xml",
        include_str!("../../../components/zf-in-dsh/icon.svg"),
    ),
    (
        "/zf-canvas/react.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../components/zf-in-dsh/vendor/react.production.min.js"),
    ),
    (
        "/zf-canvas/react-dom.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../components/zf-in-dsh/vendor/react-dom.production.min.js"),
    ),
    (
        "/astra/models/direct/composer.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../components/astra/model-configurator/direct/composer.js"),
    ),
    (
        "/astra/models/direct/providers.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../components/astra/model-configurator/direct/providers.js"),
    ),
    (
        "/astra/models/direct/primitives.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../components/astra/model-configurator/direct/primitives.js"),
    ),
    (
        "/astra/models/direct/astra-ui.css",
        "text/css; charset=utf-8",
        include_str!("../../../components/astra/model-configurator/direct/astra-ui.css"),
    ),
    (
        "/astra/models/direct/bridge.css",
        "text/css; charset=utf-8",
        include_str!("../../../components/astra/model-configurator/direct/bridge.css"),
    ),
    (
        "/astra/models/icons/baichuan-color.svg",
        "image/svg+xml",
        include_str!(
            "../../../components/astra/model-configurator/direct/icons/baichuan-color.svg"
        ),
    ),
    (
        "/astra/models/icons/claude-color.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/claude-color.svg"),
    ),
    (
        "/astra/models/icons/cohere-color.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/cohere-color.svg"),
    ),
    (
        "/astra/models/icons/deepseek-color.svg",
        "image/svg+xml",
        include_str!(
            "../../../components/astra/model-configurator/direct/icons/deepseek-color.svg"
        ),
    ),
    (
        "/astra/models/icons/doubao-color.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/doubao-color.svg"),
    ),
    (
        "/astra/models/icons/gemini-color.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/gemini-color.svg"),
    ),
    (
        "/astra/models/icons/grok.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/grok.svg"),
    ),
    (
        "/astra/models/icons/hunyuan-color.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/hunyuan-color.svg"),
    ),
    (
        "/astra/models/icons/internlm-color.svg",
        "image/svg+xml",
        include_str!(
            "../../../components/astra/model-configurator/direct/icons/internlm-color.svg"
        ),
    ),
    (
        "/astra/models/icons/ling-color.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/ling-color.svg"),
    ),
    (
        "/astra/models/icons/longcat-color.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/longcat-color.svg"),
    ),
    (
        "/astra/models/icons/meta-color.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/meta-color.svg"),
    ),
    (
        "/astra/models/icons/minimax-color.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/minimax-color.svg"),
    ),
    (
        "/astra/models/icons/mistral-color.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/mistral-color.svg"),
    ),
    (
        "/astra/models/icons/moonshot.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/moonshot.svg"),
    ),
    (
        "/astra/models/icons/nvidia-color.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/nvidia-color.svg"),
    ),
    (
        "/astra/models/icons/ollama.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/ollama.svg"),
    ),
    (
        "/astra/models/icons/openai.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/openai.svg"),
    ),
    (
        "/astra/models/icons/qwen-color.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/qwen-color.svg"),
    ),
    (
        "/astra/models/icons/stepfun-color.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/stepfun-color.svg"),
    ),
    (
        "/astra/models/icons/wenxin-color.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/wenxin-color.svg"),
    ),
    (
        "/astra/models/icons/xiaomimimo.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/xiaomimimo.svg"),
    ),
    (
        "/astra/models/icons/yi-color.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/yi-color.svg"),
    ),
    (
        "/astra/models/icons/zhipu-color.svg",
        "image/svg+xml",
        include_str!("../../../components/astra/model-configurator/direct/icons/zhipu-color.svg"),
    ),
    (
        "/astra/models/registry.json",
        "application/json",
        include_str!("../../../components/astra/model-configurator/registry.json"),
    ),
    (
        "/choices.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../ui/choices.js"),
    ),
    (
        "/choices.css",
        "text/css; charset=utf-8",
        include_str!("../../../ui/choices.css"),
    ),
    (
        "/appearance.css",
        "text/css; charset=utf-8",
        include_str!("../../../ui/appearance.css"),
    ),
    (
        "/projects.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../ui/projects.js"),
    ),
    (
        "/studio.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../ui/studio.js"),
    ),
    (
        "/studio.css",
        "text/css; charset=utf-8",
        include_str!("../../../ui/studio.css"),
    ),
    (
        "/interactive.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../ui/interactive.js"),
    ),
    (
        "/astra/iui.mjs",
        "text/javascript; charset=utf-8",
        include_str!("../../../components/astra/iui/src/astra_iui/web/iui.mjs"),
    ),
    (
        "/astra/iui.css",
        "text/css; charset=utf-8",
        include_str!("../../../components/astra/iui/src/astra_iui/web/iui.css"),
    ),
    (
        "/astra/startup.css",
        "text/css; charset=utf-8",
        include_str!("../../../components/astra/startup/workspace-loading.css"),
    ),
    (
        "/astra/models/index.html",
        "text/html; charset=utf-8",
        include_str!("../../../components/astra/model-configurator/index.html"),
    ),
    (
        "/astra/models/app.mjs",
        "text/javascript; charset=utf-8",
        include_str!("../../../components/astra/model-configurator/app.mjs"),
    ),
    (
        "/astra/models/model-config.mjs",
        "text/javascript; charset=utf-8",
        include_str!("../../../components/astra/model-configurator/model-config.mjs"),
    ),
    (
        "/astra/models/style.css",
        "text/css; charset=utf-8",
        include_str!("../../../components/astra/model-configurator/style.css"),
    ),
    (
        "/onboarding.css",
        "text/css; charset=utf-8",
        include_str!("../../../ui/onboarding.css"),
    ),
    (
        "/chatgpt-login.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../ui/chatgpt-login.js"),
    ),
    (
        "/community.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../ui/community.js"),
    ),
    (
        "/",
        "text/html; charset=utf-8",
        include_str!("../../../ui/index.html"),
    ),
    (
        "/workbench.css",
        "text/css; charset=utf-8",
        include_str!("../../../ui/workbench.css"),
    ),
    (
        "/workbench.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../ui/workbench.js"),
    ),
    (
        "/message-motion.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../ui/message-motion.js"),
    ),
    (
        "/context-menu.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../ui/context-menu.js"),
    ),
    (
        "/visual-output.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../ui/visual-output.js"),
    ),
    (
        "/dsh-visual/normalize.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../components/dsh-visual-output/normalize.js"),
    ),
    (
        "/dsh-visual/chart.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../components/dsh-visual-output/chart.js"),
    ),
    (
        "/dsh-visual/cards.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../components/dsh-visual-output/cards.js"),
    ),
    (
        "/content.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../ui/content.js"),
    ),
    (
        "/i18n.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../ui/i18n.js"),
    ),
    (
        "/panels.js",
        "text/javascript; charset=utf-8",
        include_str!("../../../ui/panels.js"),
    ),
];

pub fn asset(path: &str) -> Option<(&'static str, &'static str)> {
    ASSETS
        .iter()
        .find(|(name, _, _)| *name == path)
        .map(|(_, mime, body)| (*mime, *body))
}

pub(crate) fn routes<S: Clone + Send + Sync + 'static>() -> Router<S> {
    ASSETS.iter().fold(
        Router::new().route(
            "/brand/vesper.png",
            get(|| async { ([(header::CONTENT_TYPE, "image/png")], BRAND_ICON) }),
        ),
        |router, &(path, mime, body)| {
            router.route(path, get(move || async move { response(mime, body) }))
        },
    )
}

fn response(mime: &'static str, content: &'static str) -> Response {
    (
        [
            (header::CONTENT_TYPE, mime),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::REFERRER_POLICY, "no-referrer"),
            (header::CACHE_CONTROL, "no-cache"),
            (header::CONTENT_SECURITY_POLICY, CONTENT_SECURITY_POLICY),
        ],
        content,
    )
        .into_response()
}
