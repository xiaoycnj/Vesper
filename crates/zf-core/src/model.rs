use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const EVENT_SESSION_CREATED: &str = "session.created";
pub const EVENT_RUN_CREATED: &str = "run.created";
pub const EVENT_RUN_STARTED: &str = "run.started";
pub const EVENT_TURN_STARTED: &str = "turn.started";
pub const EVENT_MODEL_MESSAGE: &str = "model.message";
pub const EVENT_TOOL_STARTED: &str = "tool.started";
pub const EVENT_TOOL_FINISHED: &str = "tool.finished";
pub const EVENT_TOOL_APPROVAL_REQUIRED: &str = "tool.approval_required";
pub const EVENT_RUN_FINISHED: &str = "run.finished";
pub const EVENT_RUN_FAILED: &str = "run.failed";
pub const EVENT_RUN_CANCELLED: &str = "run.cancelled";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Session {
    pub id: String,
    pub title: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub metadata: Value,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SessionMode {
    Chat,
    #[default]
    Work,
}

impl Session {
    pub fn mode(&self) -> SessionMode {
        match self.metadata.get("conversation_mode") {
            None => SessionMode::Work,
            Some(value) if value == "work" => SessionMode::Work,
            Some(_) => SessionMode::Chat,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    Queued,
    Running,
    WaitingApproval,
    Completed,
    Failed,
    Cancelled,
    TimedOut,
}

impl RunStatus {
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Completed | Self::Failed | Self::Cancelled | Self::TimedOut
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Run {
    pub id: String,
    pub session_id: String,
    pub status: RunStatus,
    pub input: String,
    pub output: Option<String>,
    pub error: Option<String>,
    pub created_at: DateTime<Utc>,
    pub started_at: Option<DateTime<Utc>>,
    pub finished_at: Option<DateTime<Utc>>,
    pub messages: Vec<Message>,
    pub options: RunOptions,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct RunOptions {
    pub provider_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub community_account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_account_scope: Option<String>,
    pub model: Option<String>,
    pub temperature: Option<f32>,
    pub max_tokens: Option<u32>,
    pub max_turns: Option<u32>,
    pub stream: bool,
    /// The sending client's UTC offset, in minutes. Absent when time sharing is disabled.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_time_offset_minutes: Option<i32>,
    pub canvas_interactions: bool,
    pub image_tools: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assistant_rename: Option<AssistantRename>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub skills: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub routing: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handoff_from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssistantRename {
    Request,
    Setup,
}

#[derive(Debug, Clone, Serialize)]
pub struct AssistantProfile {
    pub name: Option<String>,
    pub pending: bool,
    pub revision: i64,
}

pub fn validate_assistant_name(name: &str) -> crate::Result<&str> {
    let name = name.trim_matches(' ');
    if name.is_empty()
        || name.chars().count() > 24
        || !name.chars().any(|character| character.is_alphanumeric())
        || !name.chars().all(|character| {
            character.is_alphanumeric()
                || matches!(character, ' ' | '·' | '-' | '_' | '.' | '\'' | '’' | '∞')
        })
    {
        return Err(crate::Error::InvalidRequest("invalidAssistantName".into()));
    }
    Ok(name)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Message {
    pub role: Role,
    #[serde(default)]
    pub content: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_calls: Vec<ToolCall>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    /// Opaque protocol state for a tool loop in the current run only.
    #[serde(skip)]
    pub provider_state: Value,
}

impl Message {
    pub fn system(content: impl Into<String>) -> Self {
        Self {
            role: Role::System,
            content: content.into(),
            tool_calls: Vec::new(),
            tool_call_id: None,
            provider_state: Value::Null,
        }
    }

    pub fn user(content: impl Into<String>) -> Self {
        Self {
            role: Role::User,
            content: content.into(),
            tool_calls: Vec::new(),
            tool_call_id: None,
            provider_state: Value::Null,
        }
    }

    pub fn assistant(content: impl Into<String>, tool_calls: Vec<ToolCall>) -> Self {
        Self {
            role: Role::Assistant,
            content: content.into(),
            tool_calls,
            tool_call_id: None,
            provider_state: Value::Null,
        }
    }

    pub fn tool(tool_call_id: impl Into<String>, content: impl Into<String>) -> Self {
        Self {
            role: Role::Tool,
            content: content.into(),
            tool_calls: Vec::new(),
            tool_call_id: Some(tool_call_id.into()),
            provider_state: Value::Null,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    System,
    User,
    Assistant,
    Tool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: Value,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum DangerLevel {
    Read,
    Write,
    Execute,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolDefinition {
    pub name: String,
    pub description: String,
    pub parameters: Value,
    pub danger_level: DangerLevel,
    pub requires_approval: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct CompletionRequest {
    pub model: String,
    pub messages: Vec<Message>,
    pub tools: Vec<ToolDefinition>,
    pub temperature: Option<f32>,
    pub max_tokens: Option<u32>,
    pub adapter: crate::AstraSettings,
    pub reasoning: Option<String>,
    pub model_supports_reasoning: Option<bool>,
    pub stream_usage: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompletionResponse {
    pub message: Message,
    pub usage: Usage,
    pub finish_reason: FinishReason,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
pub struct Usage {
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
}

impl Usage {
    pub fn total(self) -> u64 {
        self.input_tokens + self.output_tokens
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FinishReason {
    Stop,
    ToolCalls,
    Length,
    Other(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KernelEvent {
    pub id: String,
    pub session_id: String,
    pub run_id: Option<String>,
    pub seq: i64,
    pub kind: String,
    pub payload: Value,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalStatus {
    Pending,
    Approved,
    Denied,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Approval {
    pub id: String,
    pub run_id: String,
    pub tool_call_id: String,
    pub tool_name: String,
    pub arguments: Value,
    pub status: ApprovalStatus,
    pub created_at: DateTime<Utc>,
    pub resolved_at: Option<DateTime<Utc>>,
}
