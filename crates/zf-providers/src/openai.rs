use std::collections::BTreeMap;

use async_trait::async_trait;
use reqwest::Client;
use secrecy::{ExposeSecret, SecretString};
use serde::Deserialize;
use serde_json::{json, Value};
use zf_core::{
    CompletionRequest, CompletionResponse, Error, FinishReason, Message, ProviderConfig,
    ProviderKind, Result, ToolCall, Usage,
};

use crate::{sse, Provider, StreamDelta, StreamSink};

#[derive(Clone)]
pub struct OpenAiProvider {
    id: String,
    endpoint: String,
    responses_endpoint: String,
    kind: ProviderKind,
    model: String,
    api_key: Option<SecretString>,
    client: Client,
    temperature: Option<f32>,
    max_tokens: Option<u32>,
}

impl std::fmt::Debug for OpenAiProvider {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("OpenAiProvider")
            .field("id", &self.id)
            .field("endpoint", &self.endpoint)
            .field("model", &self.model)
            .field("api_key_configured", &self.api_key.is_some())
            .finish_non_exhaustive()
    }
}

impl OpenAiProvider {
    pub fn new(config: &ProviderConfig) -> Result<Self> {
        Self::with_key(config, config.resolve_api_key()?)
    }

    pub fn with_key(config: &ProviderConfig, api_key: Option<SecretString>) -> Result<Self> {
        let endpoint = join_endpoint(
            &config.base_url,
            if config.kind == ProviderKind::Responses {
                "/responses"
            } else {
                "/chat/completions"
            },
        );
        let client = Client::builder()
            .timeout(std::time::Duration::from_secs(config.timeout_secs))
            .build()
            .map_err(|error| Error::Provider(error.to_string()))?;
        Ok(Self {
            id: config.id.clone(),
            endpoint,
            responses_endpoint: join_endpoint(
                config
                    .base_url
                    .trim_end_matches('/')
                    .trim_end_matches("/chat/completions"),
                "/responses",
            ),
            kind: config.kind,
            model: config.model.clone(),
            api_key,
            client,
            temperature: config.temperature,
            max_tokens: config.max_tokens,
        })
    }
}

#[async_trait]
impl Provider for OpenAiProvider {
    fn id(&self) -> &str {
        &self.id
    }

    fn kind(&self) -> ProviderKind {
        self.kind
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

impl OpenAiProvider {
    async fn request(
        &self,
        request: CompletionRequest,
        on_text: Option<&mut StreamSink<'_>>,
    ) -> Result<CompletionResponse> {
        let model = if request.model.is_empty() {
            &self.model
        } else {
            &request.model
        };
        let max_tokens = request.max_tokens.or(self.max_tokens);
        let vendor = crate::adapters::vendor(&self.endpoint, &request.adapter.vendor);
        let protocol = if self.kind == ProviderKind::Responses
            || (vendor == "openai"
                && model.to_ascii_lowercase().starts_with("gpt-6")
                && !request.tools.is_empty())
        {
            ProviderKind::Responses
        } else {
            self.kind
        };
        let mut body = if protocol == ProviderKind::Responses {
            crate::responses::responses_body(&request, model, max_tokens)
        } else {
            chat_body(
                &request,
                model,
                request.temperature.or(self.temperature),
                max_tokens,
            )
        };
        crate::adapters::openai(&mut body, &request, model, &self.id, protocol, vendor);
        let streaming = on_text.is_some();
        if streaming {
            body["stream"] = json!(true);
            if protocol == ProviderKind::OpenAi && (vendor == "openai" || request.stream_usage) {
                body["stream_options"] = json!({"include_usage": true});
            }
        }
        if protocol == ProviderKind::OpenAi {
            for tool in body
                .get_mut("tools")
                .and_then(Value::as_array_mut)
                .into_iter()
                .flatten()
            {
                wire_name(&mut tool["function"]["name"]);
            }
            for message in body["messages"].as_array_mut().into_iter().flatten() {
                if let Some(calls) = message.get_mut("tool_calls").and_then(Value::as_array_mut) {
                    for call in calls {
                        wire_name(&mut call["function"]["name"]);
                    }
                }
            }
        }
        let endpoint = if protocol == ProviderKind::Responses {
            &self.responses_endpoint
        } else {
            &self.endpoint
        };
        let mut builder = self.client.post(endpoint).json(&body);
        if streaming {
            builder = builder.header(reqwest::header::ACCEPT, sse::STREAM_ACCEPT);
        }
        if let Some(api_key) = &self.api_key {
            builder = builder.bearer_auth(api_key.expose_secret());
        }
        let response = builder
            .send()
            .await
            .map_err(|error| Error::Provider(format!("{} request failed: {error}", self.id)))?;
        let status = response.status();
        let network_error = format!("{} response stream failed", self.id);
        let body =
            sse::CompletionBody::open(response, streaming && status.is_success(), &network_error)
                .await?;
        let mut ignore = |_: StreamDelta<'_>| {};
        let on_text = on_text.unwrap_or(&mut ignore);
        let mut completion = if status.is_success() && body.is_stream() {
            if protocol == ProviderKind::Responses {
                return crate::responses::parse_responses_stream(body, &request.tools, on_text)
                    .await;
            }
            parse_chat_stream(&self.id, body, on_text, &network_error, |_| None).await?
        } else {
            let text = body.text(64 * 1024 * 1024, &network_error).await?;
            if !status.is_success() {
                return Err(Error::Provider(format!(
                    "{} returned HTTP {}: {}",
                    self.id,
                    status.as_u16(),
                    clip(&text, 2_000)
                )));
            }
            if protocol == ProviderKind::Responses {
                return crate::responses::parse_responses(&text, &request.tools);
            }
            parse_chat(&self.id, &text)?
        };
        for call in &mut completion.message.tool_calls {
            if let Some(tool) = request
                .tools
                .iter()
                .find(|tool| tool.name.replace('.', "_") == call.name)
            {
                call.name.clone_from(&tool.name);
            }
        }
        Ok(completion)
    }
}

fn wire_name(name: &mut Value) {
    if let Some(text) = name.as_str() {
        *name = json!(text.replace('.', "_"));
    }
}

pub fn chat_body(
    request: &CompletionRequest,
    model: &str,
    temperature: Option<f32>,
    max_tokens: Option<u32>,
) -> Value {
    let mut body = json!({
        "model": model,
        "messages": request.messages.iter().map(openai_message).collect::<Vec<_>>(),
        "stream": false,
    });
    if let Some(temperature) = temperature {
        body["temperature"] = json!(temperature);
    }
    if let Some(max_tokens) = max_tokens {
        body["max_tokens"] = json!(max_tokens);
    }
    if !request.tools.is_empty() {
        body["tools"] = Value::Array(
            request
                .tools
                .iter()
                .map(|tool| {
                    json!({
                        "type": "function",
                        "function": {
                            "name": tool.name,
                            "description": tool.description,
                            "parameters": tool.parameters,
                        }
                    })
                })
                .collect(),
        );
    }

    body
}

pub fn parse_chat(id: &str, text: &str) -> Result<CompletionResponse> {
    let parsed: OpenAiResponse = serde_json::from_str(text)
        .map_err(|error| Error::Provider(format!("{} invalid JSON: {error}", id)))?;
    let choice = parsed
        .choices
        .into_iter()
        .next()
        .ok_or_else(|| Error::Provider(format!("{} returned no choices", id)))?;
    finish_chat(id, choice, parsed.usage.unwrap_or_default())
}

pub async fn parse_chat_stream(
    id: &str,
    body: sse::CompletionBody,
    on_text: &mut StreamSink<'_>,
    transport_error: &str,
    classify: fn(&Value) -> Option<&'static str>,
) -> Result<CompletionResponse> {
    let mut content = String::new();
    let mut reasoning = String::new();
    let mut calls = BTreeMap::<u64, OpenAiToolCall>::new();
    let mut finish_reason = None;
    let mut usage = OpenAiUsage::default();
    let mut saw_choice = false;
    let mut done = false;
    let mut buffered_completion = None;
    sse::read(body, transport_error, |kind, data| {
        if data.trim() == "[DONE]" {
            done = true;
            return Ok(true);
        }
        if data.trim().is_empty() {
            return Ok(false);
        }
        let event: Value = serde_json::from_str(data)?;
        if let Some(code) = classify(&event) {
            return Err(Error::Provider(code.into()));
        }
        if kind == "error" || !event["error"].is_null() {
            return Err(sse::provider_error(id, &event));
        }
        if kind == "done"
            && event["ok"] == true
            && event["data"]["choices"].is_array()
            && !saw_choice
        {
            buffered_completion = Some(parse_chat(id, &event["data"].to_string())?);
            return Ok(true);
        }
        if let Some(tokens) = event.get("usage").filter(|tokens| !tokens.is_null()) {
            usage = serde_json::from_value(tokens.clone())?;
        }
        let Some(choice) = event["choices"].as_array().and_then(|choices| {
            choices
                .iter()
                .find(|choice| choice["index"].as_u64().unwrap_or(0) == 0)
        }) else {
            return Ok(false);
        };
        saw_choice = true;
        if let Some(reason) = choice["finish_reason"].as_str() {
            finish_reason = Some(reason.to_owned());
        }
        let delta = &choice["delta"];
        if let Some(text) = delta["reasoning_content"]
            .as_str()
            .or_else(|| delta["reasoning"].as_str())
        {
            if !text.is_empty() && content.is_empty() {
                on_text(StreamDelta::Thinking);
            }
            reasoning.push_str(text);
        }
        if let Some(text) = delta["content"]
            .as_str()
            .filter(|text| !text.is_empty())
            .or_else(|| delta["refusal"].as_str().filter(|text| !text.is_empty()))
        {
            on_text(StreamDelta::Text(text));
            content.push_str(text);
        }
        for part in delta["tool_calls"].as_array().into_iter().flatten() {
            let index = part["index"].as_u64().ok_or_else(|| {
                Error::Provider(format!("{id} did not identify a streamed tool call"))
            })?;
            let call = calls.entry(index).or_default();
            if let Some(tool_id) = part["id"].as_str().filter(|tool_id| !tool_id.is_empty()) {
                if !call.id.is_empty() && call.id != tool_id {
                    return Err(Error::Provider(format!(
                        "{id} changed a streamed tool call ID"
                    )));
                }
                call.id = tool_id.to_owned();
            }
            if let Some(name) = part["function"]["name"].as_str() {
                call.function.name.push_str(name);
            }
            if let Some(arguments) = part["function"]["arguments"].as_str() {
                call.function.arguments.push_str(arguments);
            }
        }
        Ok(false)
    })
    .await?;
    if let Some(completion) = buffered_completion {
        return Ok(completion);
    }
    if !saw_choice || (!done && finish_reason.is_none()) {
        return Err(Error::Provider(format!(
            "{id} response stream ended before completion"
        )));
    }
    if calls
        .values()
        .any(|call| call.id.is_empty() || call.function.name.is_empty())
    {
        return Err(Error::Provider(format!(
            "{id} returned an incomplete tool call"
        )));
    }
    finish_chat(
        id,
        OpenAiChoice {
            message: OpenAiMessage {
                content: Some(content),
                refusal: None,
                reasoning_content: (!reasoning.is_empty()).then_some(reasoning),
                tool_calls: Some(calls.into_values().collect()),
            },
            finish_reason,
        },
        usage,
    )
}

fn finish_chat(id: &str, choice: OpenAiChoice, usage: OpenAiUsage) -> Result<CompletionResponse> {
    let has_tool_calls = choice
        .message
        .tool_calls
        .as_ref()
        .is_some_and(|calls| !calls.is_empty());
    let tool_calls = choice
        .message
        .tool_calls
        .unwrap_or_default()
        .into_iter()
        .map(|call| {
            let arguments = if call.function.arguments.trim().is_empty() {
                Value::Object(Default::default())
            } else {
                serde_json::from_str(&call.function.arguments).map_err(|error| {
                    Error::Provider(format!(
                        "{} returned invalid tool arguments for {}: {error}",
                        id, call.function.name
                    ))
                })?
            };
            Ok(ToolCall {
                id: call.id,
                name: call.function.name,
                arguments,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    let content = choice
        .message
        .content
        .filter(|text| !text.is_empty())
        .or(choice.message.refusal)
        .unwrap_or_default();
    let mut message = Message::assistant(content, tool_calls);
    if let Some(reasoning) = choice.message.reasoning_content {
        message.provider_state = json!({"deepseek":reasoning});
    }
    Ok(CompletionResponse {
        message,
        usage: Usage {
            input_tokens: usage.prompt_tokens,
            output_tokens: usage.completion_tokens,
        },
        finish_reason: parse_finish_reason(choice.finish_reason.as_deref(), has_tool_calls),
    })
}

fn openai_message(message: &Message) -> Value {
    let mut value = json!({
        "role": role_text(message.role),
        "content": message.content,
    });
    if message.role == zf_core::Role::User {
        if let Some(images) = message.provider_state["image_urls"].as_array() {
            let mut content = vec![json!({"type":"text","text":message.content})];
            content.extend(
                images
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|url| json!({"type":"image_url","image_url":{"url":url}})),
            );
            value["content"] = json!(content);
        }
    }
    if !message.tool_calls.is_empty() {
        value["tool_calls"] = Value::Array(
            message
                .tool_calls
                .iter()
                .map(|call| {
                    json!({
                        "id": call.id,
                        "type": "function",
                        "function": {
                            "name": call.name,
                            "arguments": call.arguments.to_string(),
                        }
                    })
                })
                .collect(),
        );
    }
    if let Some(tool_call_id) = &message.tool_call_id {
        value["tool_call_id"] = json!(tool_call_id);
    }
    value
}

fn role_text(role: zf_core::Role) -> &'static str {
    match role {
        zf_core::Role::System => "system",
        zf_core::Role::User => "user",
        zf_core::Role::Assistant => "assistant",
        zf_core::Role::Tool => "tool",
    }
}

fn parse_finish_reason(reason: Option<&str>, has_tool_calls: bool) -> FinishReason {
    match reason {
        Some("length") => FinishReason::Length,
        Some("tool_calls") => FinishReason::ToolCalls,
        Some("stop") if has_tool_calls => FinishReason::ToolCalls,
        Some("stop") | None => FinishReason::Stop,
        Some(other) => FinishReason::Other(other.to_string()),
    }
}

fn join_endpoint(base_url: &str, suffix: &str) -> String {
    let base = base_url.trim_end_matches('/');
    if base.ends_with(suffix) {
        base.to_string()
    } else {
        format!("{base}{suffix}")
    }
}

fn clip(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        text.to_string()
    } else {
        format!("{}...", text.chars().take(limit).collect::<String>())
    }
}

#[derive(Debug, Deserialize)]
struct OpenAiResponse {
    choices: Vec<OpenAiChoice>,
    #[serde(default)]
    usage: Option<OpenAiUsage>,
}

#[derive(Debug, Deserialize)]
struct OpenAiChoice {
    message: OpenAiMessage,
    finish_reason: Option<String>,
}

#[derive(Debug, Deserialize)]
struct OpenAiMessage {
    reasoning_content: Option<String>,
    refusal: Option<String>,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    tool_calls: Option<Vec<OpenAiToolCall>>,
}

#[derive(Debug, Default, Deserialize)]
struct OpenAiToolCall {
    id: String,
    function: OpenAiFunction,
}

#[derive(Debug, Default, Deserialize)]
struct OpenAiFunction {
    name: String,
    #[serde(default)]
    arguments: String,
}

#[derive(Debug, Default, Deserialize)]
struct OpenAiUsage {
    #[serde(default)]
    prompt_tokens: u64,
    #[serde(default)]
    completion_tokens: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_join_is_idempotent() {
        assert_eq!(
            join_endpoint("https://example.test/v1/", "/chat/completions"),
            "https://example.test/v1/chat/completions"
        );
        assert_eq!(
            join_endpoint(
                "https://example.test/v1/chat/completions",
                "/chat/completions"
            ),
            "https://example.test/v1/chat/completions"
        );
    }

    #[test]
    fn tool_arguments_are_strings_in_openai_payload() {
        let message = Message::assistant(
            "",
            vec![ToolCall {
                id: "call-1".into(),
                name: "fs.read".into(),
                arguments: serde_json::json!({"path": "a.txt"}),
            }],
        );
        let payload = openai_message(&message);
        assert_eq!(
            payload["tool_calls"][0]["function"]["arguments"],
            "{\"path\":\"a.txt\"}"
        );
    }
}
