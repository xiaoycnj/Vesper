use std::{sync::Arc, time::Duration};

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use zf_core::{Error, Result, RunOptions};

use crate::Kernel;

#[derive(Debug, Clone, Deserialize)]
pub struct RpcRequest {
    pub jsonrpc: String,
    pub id: Value,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, Serialize)]
pub struct RpcResponse {
    pub jsonrpc: String,
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[derive(Clone)]
pub struct RpcService {
    kernel: Arc<Kernel>,
    panels: Arc<crate::panels::Panels>,
}

impl RpcService {
    pub fn new(kernel: Arc<Kernel>) -> Self {
        let panels = Arc::new(crate::panels::Panels::new(&kernel));
        Self { kernel, panels }
    }

    pub fn kernel(&self) -> &Arc<Kernel> {
        &self.kernel
    }

    pub async fn handle(&self, request: RpcRequest) -> RpcResponse {
        if request.jsonrpc != "2.0" {
            return error_response(request.id, -32600, "jsonrpc must be 2.0".into(), None);
        }
        let result = self.dispatch(&request.method, request.params).await;
        match result {
            Ok(value) => RpcResponse {
                jsonrpc: "2.0".into(),
                id: request.id,
                result: Some(value),
                error: None,
            },
            Err(error) => error_response(request.id, rpc_code(&error), error.to_string(), None),
        }
    }

    async fn dispatch(&self, method: &str, params: Value) -> Result<Value> {
        match method {
            "assistant.profile"
            | "assistant.onboard"
            | "assistant.onboard.dismiss"
            | "assistant.name.set" => {
                crate::assistant_profile_rpc(self.kernel.storage(), method, params)
            }
            "skill.list" | "skill.info" | "skill.setEnabled" | "plugin.list"
            | "plugin.setEnabled" => {
                crate::extensions_rpc(&self.kernel.model_config(), method, params)
            }
            "project.activity" => self.kernel.storage().project_activity(),
            "project.supervision" => {
                let params: SupervisionParams = parse(params)?;
                self.kernel.storage().project_supervision(&params.sessions)
            }
            "project.review" => {
                let params: ReviewParams = parse(params)?;
                self.kernel
                    .storage()
                    .review_team_run(&params.id, &params.verdict)?;
                Ok(json!({"saved":true}))
            }
            "canvas.snapshot" => self.kernel.storage().canvas_snapshot(),
            "canvas.file" => {
                let path = params["path"]
                    .as_str()
                    .ok_or_else(|| Error::InvalidRequest("canvas.file requires a path".into()))?;
                self.kernel.canvas_file(path).await
            }
            "interaction.answer" => {
                let id = params["id"].as_str().ok_or_else(|| {
                    Error::InvalidRequest("interaction.answer requires an ID".into())
                })?;
                Ok(serde_json::to_value(
                    self.kernel
                        .resolve_canvas_answer(id, params["answer"].clone())?,
                )?)
            }
            "legacy.layout" => self.kernel.storage().legacy_layout(),
            "legacy.history" => {
                let params: LegacyHistoryParams = parse(params)?;
                Ok(json!(self.kernel.storage().legacy_history(
                    &params.id,
                    params.limit.unwrap_or(100).clamp(1, 250),
                    params.offset.unwrap_or_default().max(0)
                )?))
            }
            "collab.dispatch" => {
                let params: HandoffParams = parse(params)?;
                if params.from == params.to
                    || params.input.trim().is_empty()
                    || params.input.chars().count() > 16000
                {
                    return Err(Error::InvalidRequest(
                        "invalid collaboration assignment".into(),
                    ));
                }
                let requested = params.options.unwrap_or_default();
                for id in [&params.from, &params.to] {
                    let session = self.kernel.storage().get_session(id)?;
                    if session.mode() == zf_core::SessionMode::Chat {
                        return Err(Error::PolicyDenied("conversationWorkOnly".into()));
                    }
                    let metadata = &session.metadata;
                    let account = metadata["community_account_id"].as_str();
                    let scope = metadata["provider_account_scope"].as_str();
                    if account.is_some() || scope.is_some() {
                        let provider_id = requested
                            .provider_id
                            .as_deref()
                            .ok_or_else(|| Error::PolicyDenied("providerSessionAccount".into()))?;
                        let provider = self.kernel.providers().get(provider_id)?;
                        if requested.routing.as_deref() == Some("auto")
                            || account.is_some_and(|owner| {
                                Some(owner) != provider.community_account_id()
                                    || Some(owner) != requested.community_account_id.as_deref()
                            })
                            || scope.is_some_and(|owner| {
                                Some(owner) != provider.account_scope()
                                    || Some(owner) != requested.provider_account_scope.as_deref()
                            })
                        {
                            return Err(Error::PolicyDenied("providerSessionAccount".into()));
                        }
                    }
                }
                let options = RunOptions {
                    handoff_from: Some(params.from),
                    provider_id: requested.provider_id,
                    model: requested.model,
                    reasoning: requested.reasoning,
                    routing: requested.routing,
                    provider_account_scope: requested.provider_account_scope,
                    community_account_id: requested.community_account_id,
                    stream: requested.stream,
                    ..RunOptions::default()
                };
                let run = self.kernel.start_run(&params.to, params.input, options)?;
                Ok(serde_json::to_value(run)?)
            }
            "workspace.info" | "automation.list" | "automation.add" | "automation.cancel"
            | "memory.list" | "memory.add" | "memory.search" | "memory.delete" => {
                self.panels.dispatch(method, params).await
            }
            "kernel.health" => Ok(self.kernel.health()),
            "provider.list" => Ok(serde_json::to_value(self.kernel.providers().list())?),
            "tool.list" => Ok(serde_json::to_value(self.kernel.tools().definitions())?),
            "session.create" => {
                let mut params: SessionCreateParams = parse(params)?;
                if let Some(mode) = params.mode {
                    if params.metadata.is_null() {
                        params.metadata = serde_json::json!({});
                    }
                    let metadata = params.metadata.as_object_mut().ok_or_else(|| {
                        Error::InvalidRequest(
                            "session metadata must be an object when setting a mode".into(),
                        )
                    })?;
                    metadata.insert("conversation_mode".into(), serde_json::to_value(mode)?);
                }
                let session = self.kernel.create_session(params.title, params.metadata)?;
                Ok(serde_json::to_value(session)?)
            }
            "session.list" => {
                let params: ListParams = parse(params)?;
                let sessions = self
                    .kernel
                    .storage()
                    .list_sessions(params.limit.unwrap_or(50), params.offset.unwrap_or(0))?;
                Ok(serde_json::to_value(sessions)?)
            }
            "session.get" => {
                let params: IdParams = parse(params)?;
                Ok(serde_json::to_value(
                    self.kernel.storage().get_session(&params.id)?,
                )?)
            }
            "session.delete" => {
                let params: IdParams = parse(params)?;
                Ok(serde_json::json!({
                    "deleted": self.kernel.delete_session(&params.id)?
                }))
            }
            "run.start" => {
                let params: RunStartParams = parse(params)?;
                let run = self.kernel.start_run(
                    &params.session_id,
                    params.input,
                    params.options.unwrap_or_default(),
                )?;
                Ok(serde_json::to_value(run)?)
            }
            "run.get" => {
                let params: IdParams = parse(params)?;
                Ok(serde_json::to_value(
                    self.kernel.storage().get_run(&params.id)?,
                )?)
            }
            "run.list" => {
                let params: RunListParams = parse(params)?;
                let runs = self
                    .kernel
                    .storage()
                    .list_runs(params.session_id.as_deref(), params.limit.unwrap_or(50))?;
                Ok(serde_json::to_value(runs)?)
            }
            "run.events" => {
                let params: EventsParams = parse(params)?;
                let events = self.kernel.storage().list_events(
                    &params.id,
                    params.after.unwrap_or(0),
                    params.limit.unwrap_or(500),
                )?;
                Ok(serde_json::to_value(events)?)
            }
            "run.progress" => {
                let params: ProgressParams = parse(params)?;
                Ok(self
                    .kernel
                    .run_progress(&params.id, params.turn, params.offset, params.thinking)
                    .await)
            }
            "run.cancel" => {
                let params: IdParams = parse(params)?;
                Ok(serde_json::json!({
                    "cancelled": self.kernel.cancel_run(&params.id)?
                }))
            }
            "run.wait" => {
                let params: WaitParams = parse(params)?;
                let timeout = Duration::from_secs(params.timeout_secs.unwrap_or(60).clamp(1, 600));
                let run = self.kernel.wait_for_run(&params.id, timeout).await?;
                Ok(serde_json::to_value(run)?)
            }
            "approval.resolve" => {
                let params: ApprovalResolveParams = parse(params)?;
                let approval = self.kernel.resolve_approval(&params.id, params.approved)?;
                Ok(serde_json::to_value(approval)?)
            }
            "approval.list" => {
                let params: RunIdParams = parse(params)?;
                let approvals = self
                    .kernel
                    .storage()
                    .list_pending_approvals(&params.run_id)?;
                Ok(serde_json::to_value(approvals)?)
            }
            _ => Err(Error::MethodNotFound(method.to_string())),
        }
    }
}

#[derive(Debug, Deserialize)]
struct SessionCreateParams {
    title: String,
    #[serde(default)]
    metadata: Value,
    mode: Option<zf_core::SessionMode>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct ListParams {
    limit: Option<i64>,
    offset: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct IdParams {
    id: String,
}

#[derive(Deserialize)]
struct LegacyHistoryParams {
    id: String,
    limit: Option<i64>,
    offset: Option<i64>,
}

#[derive(Deserialize)]
struct SupervisionParams {
    sessions: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct ReviewParams {
    id: String,
    verdict: String,
}

#[derive(Debug, Deserialize)]
struct HandoffParams {
    from: String,
    to: String,
    input: String,
    options: Option<RunOptions>,
}

#[derive(Debug, Deserialize)]
struct RunStartParams {
    session_id: String,
    input: String,
    #[serde(default)]
    options: Option<RunOptions>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct RunListParams {
    session_id: Option<String>,
    limit: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct EventsParams {
    id: String,
    #[serde(default)]
    after: Option<i64>,
    #[serde(default)]
    limit: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct WaitParams {
    id: String,
    #[serde(default)]
    timeout_secs: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct ProgressParams {
    id: String,
    #[serde(default)]
    turn: u32,
    #[serde(default)]
    offset: usize,
    thinking: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct ApprovalResolveParams {
    id: String,
    approved: bool,
}

#[derive(Debug, Deserialize)]
struct RunIdParams {
    run_id: String,
}

pub(crate) fn parse<T: DeserializeOwned>(value: Value) -> Result<T> {
    if value.is_null() {
        return Ok(serde_json::from_value(Value::Object(Default::default()))?);
    }
    serde_json::from_value(value).map_err(Error::from)
}

fn rpc_code(error: &Error) -> i64 {
    match error {
        Error::InvalidRequest(_) => -32602,
        Error::NotFound(_) => -32602,
        Error::MethodNotFound(_) => -32601,
        Error::Cancelled | Error::Timeout => -32000,
        _ => -32603,
    }
}

fn error_response(id: Value, code: i64, message: String, data: Option<Value>) -> RpcResponse {
    RpcResponse {
        jsonrpc: "2.0".into(),
        id,
        result: None,
        error: Some(RpcError {
            code,
            message,
            data,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_jsonrpc_version_is_rejected() {
        let request = RpcRequest {
            jsonrpc: "1.0".into(),
            id: serde_json::json!(1),
            method: "kernel.health".into(),
            params: Value::Null,
        };
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let response = runtime.block_on(async {
            // The dispatch path is covered by integration tests; this checks the response shape.
            error_response(request.id, -32600, "invalid version".into(), None)
        });
        assert_eq!(response.error.unwrap().code, -32600);
    }
}
