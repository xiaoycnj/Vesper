use async_trait::async_trait;
use reqwest::{header::HeaderValue, Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use zf_core::{CompletionRequest, CompletionResponse, Error, Message, ProviderKind, Result};
use zf_providers::{
    chat_body, parse_chat, parse_chat_stream, CompletionBody, Provider, StreamDelta, StreamSink,
    STREAM_ACCEPT,
};

pub const PROVIDER: &str = "zhufeng-community";

#[derive(Clone, Serialize, Deserialize)]
pub struct Model {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub relay_id: String,
}

pub fn catalog(config: &Value) -> Option<Vec<Model>> {
    let mut entries = config["models"].as_array()?.iter().collect::<Vec<_>>();
    entries.sort_by_key(|entry| entry["default"] != true);
    let mut models = Vec::<Model>::new();
    for entry in entries {
        if entry["enabled"] == false
            || entry["keyRef"].as_str().unwrap_or("server") != "server"
            || !matches!(
                entry["category"].as_str().unwrap_or("language"),
                "language" | "text" | "chat" | "coding" | "code"
            )
        {
            continue;
        }
        let mut ids: Vec<_> = entry["modelIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str().or_else(|| v["id"].as_str()))
            .collect();
        if ids.is_empty() {
            ids.extend(entry["model"].as_str().or_else(|| entry["id"].as_str()));
        }
        let relay_id = ids.first().copied().unwrap_or_default();
        for id in ids {
            if id.trim().is_empty()
                || id.len() > 200
                || id.chars().any(char::is_control)
                || models.iter().any(|m| m.id == id)
            {
                continue;
            }
            let label = entry["name"].as_str().unwrap_or(id);
            let name = if label == id {
                id.to_owned()
            } else {
                format!("{label} · {id}")
            };
            models.push(Model {
                id: id.into(),
                relay_id: relay_id.into(),
                name: name.chars().filter(|c| !c.is_control()).take(120).collect(),
            });
            if models.len() == 500 {
                return Some(models);
            }
        }
    }
    Some(models)
}

pub struct Relay {
    pub account_id: String,
    pub client: Client,
    pub url: Url,
    pub key: HeaderValue,
    pub user: Option<u64>,
    pub models: Vec<Model>,
    pub selected: String,
    pub instructions: String,
    pub generation: Arc<AtomicU64>,
    pub issued: u64,
}

#[async_trait]
impl Provider for Relay {
    fn id(&self) -> &str {
        PROVIDER
    }
    fn kind(&self) -> ProviderKind {
        ProviderKind::OpenAi
    }
    fn community_account_id(&self) -> Option<&str> {
        Some(&self.account_id)
    }
    async fn complete(&self, request: CompletionRequest) -> Result<CompletionResponse> {
        self.request(request, None).await
    }

    async fn complete_streaming(
        &self,
        request: CompletionRequest,
        on_text: &mut StreamSink<'_>,
    ) -> Result<CompletionResponse> {
        self.request(request, Some(on_text)).await
    }
}

impl Relay {
    async fn request(
        &self,
        mut request: CompletionRequest,
        on_text: Option<&mut StreamSink<'_>>,
    ) -> Result<CompletionResponse> {
        if self.generation.load(Ordering::SeqCst) != self.issued {
            return Err(Error::Provider("communityAccountChanged".into()));
        }
        let model = if request.model.is_empty() {
            &self.selected
        } else {
            &request.model
        };
        let selected = self
            .models
            .iter()
            .find(|entry| &entry.id == model)
            .ok_or_else(|| {
                Error::Provider("Model is unavailable for this community account".into())
            })?;
        let mut url = self.url.clone();
        let line = if selected.relay_id.is_empty() {
            model
        } else {
            &selected.relay_id
        };
        url.query_pairs_mut().append_pair("model", line);
        // Community gateways validate function names against the OpenAI wire format.
        // Keep kernel tool names in the stored transcript and encode only on the wire.
        let names: Vec<_> = request
            .tools
            .iter()
            .map(|tool| (tool.name.clone(), tool.name.replace('.', "_")))
            .collect();
        for tool in &mut request.tools {
            tool.name = tool.name.replace('.', "_");
        }
        for msg in &mut request.messages {
            for tool in &mut msg.tool_calls {
                tool.name = tool.name.replace('.', "_");
            }
        }
        if !self.instructions.is_empty() {
            request.messages.insert(
                1.min(request.messages.len()),
                Message::user(format!("Coding preferences: {}", self.instructions)),
            );
        }
        let mut body = chat_body(&request, model, request.temperature, request.max_tokens);
        let streaming = on_text.is_some();
        if streaming {
            body["stream"] = Value::Bool(true);
            if request.stream_usage {
                body["stream_options"] = serde_json::json!({"include_usage": true});
            }
        }
        let mut builder = self
            .client
            .post(url)
            .timeout(Duration::from_secs(120))
            .header("X-ZF-Key", self.key.clone());
        if streaming {
            builder = builder.header(reqwest::header::ACCEPT, STREAM_ACCEPT);
        }
        if let Some(user) = self.user {
            builder = builder.header("X-ZF-User", user);
        }
        let response = builder
            .json(&body)
            .send()
            .await
            .map_err(|_| Error::Provider("communityNetwork".into()))?;
        let status = response.status();
        if !status.is_success() {
            let code = relay_issue(status.as_u16(), None);
            return Err(Error::Provider(code.map_or_else(
                || format!("Community relay HTTP {}", status.as_u16()),
                str::to_owned,
            )));
        }
        let body = CompletionBody::open(response, streaming, "communityNetwork").await?;
        let mut result = if body.is_stream() {
            let mut ignore = |_: StreamDelta<'_>| {};
            parse_chat_stream(
                PROVIDER,
                body,
                on_text.unwrap_or(&mut ignore),
                "communityNetwork",
                |event| relay_issue(200, Some(event)),
            )
            .await?
        } else {
            let text = body.text(8 * 1024 * 1024, "communityNetwork").await?;
            parse_chat(PROVIDER, &text).map_err(|error| {
                let body = serde_json::from_str::<Value>(&text).ok();
                relay_issue(200, body.as_ref()).map_or(error, |code| Error::Provider(code.into()))
            })?
        };
        for tool in &mut result.message.tool_calls {
            if let Some((local, _)) = names.iter().find(|(_, wire)| wire == &tool.name) {
                tool.name.clone_from(local);
            }
        }
        Ok(result)
    }
}

fn relay_issue(status: u16, body: Option<&Value>) -> Option<&'static str> {
    let body = body.unwrap_or(&Value::Null);
    let error = &body["error"];
    let status = error["status"]
        .as_u64()
        .or_else(|| error["status"].as_str()?.parse().ok())
        .or_else(|| body["status"].as_u64())
        .unwrap_or(status.into());
    let code = error["code"]
        .as_str()
        .or_else(|| body["code"].as_str())
        .unwrap_or_default();
    match (status, code) {
        (401, _) | (_, "unauthorized" | "not_logged_in") => Some("communityExpired"),
        (402, _) | (_, "insufficient_quota" | "insufficient_balance") => Some("communityQuota"),
        (429, _) | (_, "rate_limit_exceeded") => Some("communityRate"),
        (500..=599, _) => Some("communityNetwork"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn routes_relay_failures_to_the_right_dialog() {
        use super::relay_issue;
        use serde_json::json;
        assert_eq!(
            relay_issue(200, Some(&json!({"error":{"code":"insufficient_quota"}}))),
            Some("communityQuota")
        );
        assert_eq!(relay_issue(402, None), Some("communityQuota"));
        assert_eq!(relay_issue(401, None), Some("communityExpired"));
        assert_eq!(relay_issue(503, None), Some("communityNetwork"));
        assert_eq!(relay_issue(429, None), Some("communityRate"));
        assert_eq!(relay_issue(403, None), None);
    }
}
