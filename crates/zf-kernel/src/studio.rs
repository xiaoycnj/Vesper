use zf_core::{Config, Error, Result};

pub(crate) const IUI: &str = concat!(
    "When a structured interactive checklist or table helps, output a fenced iui JSON document. ",
    "The user can operate it locally and optionally add results to their draft. Example schema:\n",
    "~~~iui\n",
    r#"{"title":"Review plan","blocks":[{"type":"checklist","title":"Check","items":[{"label":"Read the draft"}]},{"type":"table","title":"Schedule","columns":["Task","Date"],"rows":[["Review","Friday"]]}]}"#,
    "\n~~~\n",
    "Also supported: text blocks with text; choices blocks with items and label; metrics blocks with items and label/value. ",
    "A card cannot approve tool calls or send messages automatically.\n",
    "For real numeric data use a dsh-ui fenced chart: ",
    r#"{"type":"chart","kind":"line","title":"Latency","unit":"ms","categories":["A","B"],"series":[{"name":"Median","values":[25,19]}]}"#,
    ". Kinds: bar, hbar, line and donut. Use dsh-ui metric, steps, compare or callout cards for structured summaries. ",
    "For a diagram, first call visual_guide and then write a dsh-visual fence with a title in the info string ",
    "and exactly one complete SVG using the guide's allowlist. Use standard iui for interactive checklist and choice cards."
);

pub(crate) const SKILLS: &[(&str, &str, &str, &str, &str)] = &[
    (
        "general",
        "通用助手",
        "General assistant",
        "",
        include_str!("../../../components/astra/skills/general/SKILL.md"),
    ),
    (
        "engineer",
        "代码工程师",
        "Code engineer",
        "",
        include_str!("../../../components/astra/skills/engineer/SKILL.md"),
    ),
    (
        "planner",
        "计划拆解",
        "Task planner",
        "",
        include_str!("../../../components/astra/skills/planner/SKILL.md"),
    ),
    (
        "study",
        "学习教练",
        "Study coach",
        "",
        include_str!("../../../components/astra/skills/study/SKILL.md"),
    ),
    (
        "writer",
        "中文写作",
        "Chinese writing",
        "",
        include_str!("../../../components/astra/skills/writer/SKILL.md"),
    ),
    ("iui", "交互卡片", "Interactive cards", "", IUI),
    (
        "code_review",
        "代码审查",
        "Code review",
        "检查正确性、安全性和可维护性。",
        include_str!("../../../components/original/skills/code_review/SKILL.md"),
    ),
    (
        "docs_sync",
        "文档同步",
        "Documentation sync",
        "从项目的主文档同步派生内容。",
        include_str!("../../../components/original/skills/docs_sync/SKILL.md"),
    ),
];
pub(crate) fn route(config: &Config, input: &str) -> Result<(String, String)> {
    let input_lower = input.to_lowercase();
    let tier = if [
        "comprehensive",
        "architecture",
        "complex",
        "复杂",
        "架构",
        "证明",
    ]
    .iter()
    .any(|word| input_lower.contains(word))
    {
        2u8
    } else if input.len() > 4000
        || ["code", "debug", "refactor", "代码", "调试"]
            .iter()
            .any(|word| input_lower.contains(word))
    {
        1
    } else {
        0
    };
    // This estimate covers the current input. The provider still enforces its full context limit.
    let tokens = input.len().div_ceil(3) as u64;
    let mut configured = Vec::new();
    let mut ranked = Vec::new();
    for provider in &config.providers {
        if provider.id.starts_with("chatgpt-") {
            continue;
        }
        let profile = config
            .studio
            .profiles
            .iter()
            .find(|profile| profile.id == provider.id);
        let Some(profile) = profile else {
            configured.push(provider);
            continue;
        };
        for model in &profile.models {
            if model.kind != "chat"
                || !model.enabled
                || !model.tool_calling
                || (model.context_window != 0 && tokens > model.context_window)
            {
                continue;
            }
            let level = match model.tier.as_str() {
                "standard" => 0u8,
                "flagship" => 2,
                _ => 1,
            };
            ranked.push((
                (level < tier, level.abs_diff(tier), !provider.default),
                provider,
                model,
            ));
        }
    }
    if let Some((_, provider, model)) = ranked.into_iter().min_by_key(|entry| entry.0) {
        return Ok((provider.id.clone(), model.id.clone()));
    }
    configured.sort_by_key(|provider| !provider.default);
    configured
        .first()
        .map(|provider| (provider.id.clone(), provider.model.clone()))
        .ok_or_else(|| {
            Error::InvalidRequest(
                "AutoRouter needs an enabled chat model with tool calling enabled".into(),
            )
        })
}
