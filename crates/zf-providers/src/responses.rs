use serde_json::{json, Value};
use zf_core::{
    CompletionRequest, CompletionResponse, Error, FinishReason, Message, Result, Role, ToolCall,
    ToolDefinition, Usage,
};

pub fn responses_body(request: &CompletionRequest, model: &str, max_tokens: Option<u32>) -> Value {
    let mut input = Vec::new();
    for message in &request.messages {
        if let Some(items) = message.provider_state["responses"].as_array() {
            input.extend(items.iter().cloned());
            continue;
        }
        match message.role {
            Role::Tool => input.push(json!({"type":"function_call_output",
                "call_id":message.tool_call_id,"output":message.content})),
            role => {
                if !message.content.is_empty() {
                    let role = match role {
                        Role::System => "developer",
                        Role::Assistant => "assistant",
                        _ => "user",
                    };
                    let content = if let Some(images) =
                        message.provider_state["image_urls"].as_array()
                    {
                        let mut parts = vec![json!({"type":"input_text","text":message.content})];
                        parts.extend(
                            images
                                .iter()
                                .filter_map(Value::as_str)
                                .map(|url| json!({"type":"input_image","image_url":url})),
                        );
                        json!(parts)
                    } else {
                        json!(message.content)
                    };
                    input.push(json!({"role":role,"content":content}));
                }
                input.extend(message.tool_calls.iter().map(|call| {
                    json!({
                        "type":"function_call","call_id":call.id,"name":call.name.replace('.',"_"),
                        "arguments":call.arguments.to_string()
                    })
                }));
            }
        }
    }
    let mut body = json!({"model":model,"input":input,"store":false});
    if !request.tools.is_empty() {
        body["tools"] =
            json!(request.tools.iter().map(|tool| json!({
            "type":"function","name":tool.name.replace('.',"_"),"description":tool.description,
            "parameters":tool.parameters,"strict":false
        })).collect::<Vec<_>>());
    }
    if let Some(max_tokens) = max_tokens {
        body["max_output_tokens"] = json!(max_tokens);
    }
    body
}

pub fn parse_responses(text: &str, tools: &[ToolDefinition]) -> Result<CompletionResponse> {
    finish(&serde_json::from_str(text)?, tools)
}

pub async fn parse_responses_stream(
    body: crate::CompletionBody,
    tools: &[ToolDefinition],
    on_text: &mut crate::StreamSink<'_>,
) -> Result<CompletionResponse> {
    parse_responses_stream_with_error(body, tools, on_text, |event| {
        crate::sse::provider_error("Responses API", event)
    })
    .await
}

pub async fn parse_responses_stream_with_error(
    body: crate::CompletionBody,
    tools: &[ToolDefinition],
    on_text: &mut crate::StreamSink<'_>,
    upstream_error: impl Fn(&Value) -> Error + Sync,
) -> Result<CompletionResponse> {
    let mut result = None;
    crate::sse::read(body, "Responses API stream failed", |kind, data| {
        if data.is_empty() {
            return Ok(false);
        }
        let event: Value = serde_json::from_str(data)
            .map_err(|_| Error::Provider("Invalid Responses API event".into()))?;
        match event["type"].as_str().unwrap_or(kind) {
            "response.output_text.delta" | "response.refusal.delta" => {
                if let Some(text) = event["delta"].as_str() {
                    on_text(crate::StreamDelta::Text(text));
                }
            }
            "response.output_item.added" if event["item"]["type"] == "reasoning" => {
                on_text(crate::StreamDelta::Thinking);
            }
            "response.completed" => {
                result = Some(finish(&event["response"], tools)?);
                return Ok(true);
            }
            "response.incomplete" => return Err(incomplete(&event["response"])),
            "error" => return Err(upstream_error(&event)),
            "response.failed" => return Err(upstream_error(&event["response"])),
            _ => {}
        }
        Ok(false)
    })
    .await?;
    result.ok_or_else(|| Error::Provider("Responses API stream ended before completion".into()))
}

fn finish(result: &Value, tools: &[ToolDefinition]) -> Result<CompletionResponse> {
    if result["status"] == "incomplete" {
        return Err(incomplete(result));
    }
    let output = result["output"]
        .as_array()
        .ok_or_else(|| Error::Provider("Responses API did not return output".into()))?;
    let mut calls = Vec::new();
    let mut content = String::new();
    for item in output {
        match item["type"].as_str() {
            Some("message") => {
                for block in item["content"].as_array().into_iter().flatten() {
                    if let Some(text) = block["text"].as_str().or_else(|| block["refusal"].as_str())
                    {
                        content.push_str(text);
                    }
                }
            }
            Some("function_call") => {
                let field = |name: &str| {
                    item[name].as_str().ok_or_else(|| {
                        Error::Provider(format!("Responses function call missing {name}"))
                    })
                };
                let name = field("name")?;
                let name = tools
                    .iter()
                    .find(|tool| tool.name.replace('.', "_") == name)
                    .map(|tool| tool.name.as_str())
                    .unwrap_or(name);
                calls.push(ToolCall {
                    id: field("call_id")?.into(),
                    name: name.into(),
                    arguments: serde_json::from_str(field("arguments")?)?,
                });
            }
            _ => {}
        }
    }
    let finish_reason = if !calls.is_empty() {
        FinishReason::ToolCalls
    } else {
        FinishReason::Stop
    };
    let mut message = Message::assistant(content, calls);
    if output
        .iter()
        .any(|item| item["type"] == "reasoning" && item["encrypted_content"].is_string())
    {
        let reusable: Vec<_> = output
            .iter()
            .filter(|item| match item["type"].as_str() {
                Some("reasoning") => item["encrypted_content"].is_string(),
                Some("message" | "function_call") => true,
                _ => false,
            })
            .collect();
        message.provider_state = json!({"responses":reusable});
    }
    Ok(CompletionResponse {
        message,
        finish_reason,
        usage: Usage {
            input_tokens: result["usage"]["input_tokens"].as_u64().unwrap_or_default(),
            output_tokens: result["usage"]["output_tokens"]
                .as_u64()
                .unwrap_or_default(),
        },
    })
}

fn incomplete(response: &Value) -> Error {
    let reason = response["incomplete_details"]["reason"]
        .as_str()
        .filter(|reason| matches!(*reason, "max_output_tokens" | "content_filter"))
        .unwrap_or("unknown");
    Error::Provider(format!(
        "Responses API response incomplete: {}",
        reason.chars().take(100).collect::<String>()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn responses_maps_function_ids_and_results() {
        let response = parse_responses(r#"{"output":[{"type":"function_call","call_id":"call_1","name":"fs_read","arguments":"{\"path\":\"x\"}"}]}"#, &[]).unwrap();
        assert_eq!(response.message.tool_calls[0].id, "call_1");
        let request = CompletionRequest {
            messages: vec![response.message, Message::tool("call_1", "data")],
            ..Default::default()
        };
        let body = responses_body(&request, "test", Some(123));
        assert_eq!(body["input"][1]["call_id"], "call_1");
        assert_eq!(body["input"][1]["output"], "data");
        assert_eq!(body["max_output_tokens"], 123);
    }

    #[test]
    fn encrypted_reasoning_is_replayed_with_the_tool_call_in_memory() {
        let parsed=parse_responses(r#"{"output":[{"id":"rs_1","type":"reasoning","summary":[],"encrypted_content":"opaque"},{"type":"function_call","call_id":"call_1","name":"fs_read","arguments":"{}"}]}"#,&[]).unwrap();
        assert!(!serde_json::to_string(&parsed.message)
            .unwrap()
            .contains("opaque"));
        let request = CompletionRequest {
            messages: vec![parsed.message, Message::tool("call_1", "fixture")],
            ..Default::default()
        };
        let body = responses_body(&request, "fixture", None);
        assert_eq!(body["input"][0]["encrypted_content"], "opaque");
        assert_eq!(body["input"][1]["call_id"], "call_1");
        assert_eq!(body["input"][2]["type"], "function_call_output");
    }
}
