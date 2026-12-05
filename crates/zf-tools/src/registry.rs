use std::{collections::BTreeMap, path::PathBuf, sync::Arc, time::Duration};

use serde_json::Value;
use zf_core::{DangerLevel, Error, PolicyConfig, Result, RuntimeConfig, ToolCall, ToolDefinition};

use crate::Tool;

#[derive(Clone)]
pub struct ToolContext {
    pub workspace_root: PathBuf,
    pub allow_write: bool,
    pub allow_shell: bool,
    pub denied_paths: Vec<String>,
    pub timeout: Duration,
    pub max_output_chars: usize,
}

impl ToolContext {
    pub fn from_config(policy: &PolicyConfig, runtime: &RuntimeConfig) -> Result<Self> {
        let workspace_root = std::fs::canonicalize(&policy.workspace_root).map_err(|error| {
            Error::Config(format!(
                "cannot canonicalize workspace root {}: {error}",
                policy.workspace_root.display()
            ))
        })?;
        if !workspace_root.is_dir() {
            return Err(Error::Config(format!(
                "workspace root is not a directory: {}",
                workspace_root.display()
            )));
        }
        Ok(Self {
            workspace_root,
            allow_write: policy.allow_write,
            allow_shell: policy.allow_shell,
            denied_paths: policy.denied_paths.clone(),
            timeout: Duration::from_secs(runtime.tool_timeout_secs),
            max_output_chars: runtime.max_tool_output_chars,
        })
    }
}

#[derive(Clone, Default)]
pub struct ToolRegistry {
    tools: Arc<BTreeMap<String, Arc<dyn Tool>>>,
}

impl std::fmt::Debug for ToolRegistry {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ToolRegistry")
            .field("tools", &self.tools.keys().collect::<Vec<_>>())
            .finish()
    }
}

impl ToolRegistry {
    pub fn with_builtins() -> Self {
        let mut registry = Self::default();
        registry.register(Arc::new(crate::CompleteTaskTool));
        registry.register(Arc::new(crate::ListDirTool));
        registry.register(Arc::new(crate::ReadFileTool));
        registry.register(Arc::new(crate::SearchFilesTool));
        registry.register(Arc::new(crate::EditFileTool));
        registry.register(Arc::new(crate::VisualGuideTool));
        registry.register(Arc::new(crate::WriteFileTool));
        registry.register(Arc::new(crate::PatchPreviewTool));
        registry.register(Arc::new(crate::ApplyPatchTool));
        registry.register(Arc::new(crate::ShellTool));
        registry.register(Arc::new(crate::web_search::WebSearch));
        registry
    }

    pub fn register(&mut self, tool: Arc<dyn Tool>) {
        let definition = tool.definition();
        Arc::make_mut(&mut self.tools).insert(definition.name.clone(), tool);
    }

    pub fn definitions(&self) -> Vec<ToolDefinition> {
        self.tools.values().map(|tool| tool.definition()).collect()
    }

    pub fn get(&self, name: &str) -> Result<Arc<dyn Tool>> {
        self.tools
            .get(name)
            .cloned()
            .ok_or_else(|| Error::NotFound(format!("tool {name}")))
    }

    pub async fn execute(
        &self,
        context: &ToolContext,
        call: &ToolCall,
        approved: bool,
    ) -> Result<Value> {
        let tool = self.get(&call.name)?;
        let definition = tool.definition();
        authorize(&definition, context, approved)?;
        tool.execute(context, call.arguments.clone()).await
    }
}

fn authorize(definition: &ToolDefinition, context: &ToolContext, approved: bool) -> Result<()> {
    match definition.name.as_str() {
        "fs.write" | "fs.edit" | "fs.patch.apply" if !context.allow_write => {
            return Err(Error::PolicyDenied("file writes are disabled".into()));
        }
        "process.exec" if !context.allow_shell => {
            return Err(Error::PolicyDenied("shell execution is disabled".into()));
        }
        _ => {}
    }
    if definition.requires_approval && !approved {
        return Err(Error::ApprovalRequired(definition.name.clone()));
    }
    if definition.danger_level == DangerLevel::Read && definition.requires_approval {
        return Err(Error::Config(format!(
            "read-only tool {} cannot require approval",
            definition.name
        )));
    }
    Ok(())
}
