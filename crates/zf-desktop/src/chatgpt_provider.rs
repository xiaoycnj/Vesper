use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use reqwest::Client;
use serde_json::Value;
use tokio::sync::Mutex;
use zf_core::{CompletionRequest, CompletionResponse, Error, ProviderKind, Result};
use zf_providers::{
    parse_responses_stream_with_error, responses_body, CompletionBody, Provider, StreamSink,
    STREAM_ACCEPT,
};

use crate::chatgpt_oauth::ChatGptAuth;

pub(crate) struct ChatGptProvider {
    id: String,
    account_id: String,
    account_scope: String,
    auth: Arc<Mutex<ChatGptAuth>>,
    client: Client,
}

impl ChatGptProvider {
    pub(crate) fn new(
        id: String,
        account_id: String,
        account_scope: String,
        auth: Arc<Mutex<ChatGptAuth>>,
    ) -> Result<Self> {
        let client = Client::builder()
            .timeout(Duration::from_secs(180))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| Error::Provider("ChatGPT connection could not be initialized".into()))?;
        Ok(Self {
            id,
            account_id,
            account_scope,
            auth,
            client,
        })
    }

    async fn request(
        &self,
        request: CompletionRequest,
        on_text: &mut StreamSink<'_>,
    ) -> Result<CompletionResponse> {
        let model = if request.model.is_empty() {
            return Err(Error::InvalidRequest("chatgptModelRequired".into()));
        } else {
            request.model.as_str()
        };
        let (endpoint, token) = self
            .auth
            .lock()
            .await
            .authorization_for_model(&self.account_id, model)
            .await
            .map_err(|code| Error::Provider(code.into()))?;
        let mut body = responses_body(&request, model, request.max_tokens);
        body["stream"] = Value::Bool(true);
        body["store"] = Value::Bool(false);
        let response = self
            .client
            .post(endpoint)
            .bearer_auth(token)
            .header(reqwest::header::ACCEPT, STREAM_ACCEPT)
            .json(&body)
            .send()
            .await
            .map_err(|_| Error::Provider("ChatGPT Responses request failed".into()))?;
        let status = response.status();
        let request_id = response
            .headers()
            .get("x-request-id")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let opened =
            CompletionBody::open(response, true, "ChatGPT Responses stream failed").await?;
        if !status.is_success() {
            let text = opened
                .text(64 * 1024, "ChatGPT Responses request failed")
                .await?;
            return Err(Error::Provider(format_chatgpt_error(
                format!("ChatGPT Responses returned HTTP {}", status.as_u16()),
                &serde_json::from_str(&text).unwrap_or(Value::Null),
                request_id.as_deref(),
            )));
        }
        if !opened.is_stream() {
            return Err(Error::Provider(
                "ChatGPT did not return a Responses stream".into(),
            ));
        }
        parse_responses_stream_with_error(opened, &request.tools, on_text, |event| {
            let message = format_chatgpt_error(
                "ChatGPT Responses stream failed".into(),
                event,
                request_id.as_deref(),
            );
            Error::Provider(message)
        })
        .await
    }
}

#[async_trait]
impl Provider for ChatGptProvider {
    fn id(&self) -> &str {
        &self.id
    }

    fn kind(&self) -> ProviderKind {
        ProviderKind::Responses
    }

    fn account_scope(&self) -> Option<&str> {
        Some(&self.account_scope)
    }

    async fn complete(&self, request: CompletionRequest) -> Result<CompletionResponse> {
        self.request(request, &mut |_| {}).await
    }

    async fn complete_streaming(
        &self,
        request: CompletionRequest,
        on_text: &mut StreamSink<'_>,
    ) -> Result<CompletionResponse> {
        self.request(request, on_text).await
    }
}

fn format_chatgpt_error(mut message: String, value: &Value, request_id: Option<&str>) -> String {
    let code = value["error"]["code"]
        .as_str()
        .or_else(|| value["code"].as_str())
        .filter(|code| {
            matches!(
                *code,
                "subscription_sharing_user_not_eligible"
                    | "subscription_sharing_usage_limit_exceeded"
                    | "subscription_sharing_usage_unavailable"
                    | "subscription_sharing_unsupported_capability"
                    | "subscription_sharing_route_not_supported"
                    | "subscription_sharing_invalid_user"
                    | "subscription_sharing_user_unavailable"
                    | "invalid_token"
            )
        });
    if let Some(code) = code {
        message.push_str(&format!(" ({code})"));
    }
    if let Some(request_id) = request_id.filter(|value| {
        value.starts_with("req_")
            && value.len() <= 80
            && value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    }) {
        message.push_str(&format!(" [request_id={request_id}]"));
    }
    message
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_safe_error_fields_without_echoing_untrusted_body() {
        let message = format_chatgpt_error(
            "ChatGPT Responses returned HTTP 403".into(),
            &serde_json::json!({"error":{"code":"subscription_sharing_route_not_supported","param":"tools","message":"never-print"},"access_token":"never-print"}),
            Some("req_fixture"),
        );
        assert!(message.contains("subscription_sharing_route_not_supported"));
        assert!(!message.contains("parameter=tools"));
        assert!(message.contains("req_fixture"));
        assert!(!message.contains("never-print"));
    }
}
