mod bot;
mod mcp;
mod router;
mod webhook;

pub use bot::{BotAdapter, TelegramAdapter};
pub use mcp::{McpServer, McpTool};
pub use router::{ExternalRouter, RouteRule};
pub use webhook::{create_signature, router, verify_signature, WebhookRequest, WebhookState};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BotMessage {
    pub channel: String,
    pub user_id: String,
    pub text: String,
    pub message_id: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hmac_signatures_are_verified() {
        let payload = br#"{"ok":true}"#;
        let timestamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let signature = super::webhook::create_signature(payload, b"secret", timestamp).unwrap();
        assert!(verify_signature(payload, b"secret", &signature, 300).unwrap());
        assert!(verify_signature(payload, b"secret", "x", 300).is_err());
    }
}
