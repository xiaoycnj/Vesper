mod adapters;
mod anthropic;
mod openai;
mod registry;
mod responses;
mod sse;

pub use anthropic::AnthropicProvider;
pub use openai::{chat_body, parse_chat, parse_chat_stream, OpenAiProvider};
pub use registry::{ProviderInfo, ProviderRegistry};
pub use responses::{parse_responses_stream_with_error, responses_body};
pub use sse::{CompletionBody, STREAM_ACCEPT};

use async_trait::async_trait;
use zf_core::{CompletionRequest, CompletionResponse, ProviderKind, Result};

pub enum StreamDelta<'text> {
    Text(&'text str),
    Thinking,
}

pub type StreamSink<'a> = dyn FnMut(StreamDelta<'_>) + Send + 'a;

#[async_trait]
pub trait Provider: Send + Sync {
    fn id(&self) -> &str;
    fn kind(&self) -> ProviderKind;
    fn community_account_id(&self) -> Option<&str> {
        None
    }
    fn account_scope(&self) -> Option<&str> {
        None
    }
    async fn complete(&self, request: CompletionRequest) -> Result<CompletionResponse>;

    async fn complete_streaming(
        &self,
        request: CompletionRequest,
        _on_text: &mut StreamSink<'_>,
    ) -> Result<CompletionResponse> {
        self.complete(request).await
    }
}
