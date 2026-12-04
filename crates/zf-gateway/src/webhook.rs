use std::time::{SystemTime, UNIX_EPOCH};

use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode},
    Json, Router,
};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::Sha256;
use subtle::ConstantTimeEq;
use zf_core::{Error, Result};

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WebhookRequest {
    pub source: String,
    pub payload: Value,
}

#[derive(Clone)]
pub struct WebhookState {
    pub secret: Vec<u8>,
    pub tolerance_secs: u64,
}

pub fn verify_signature(
    payload: &[u8],
    secret: &[u8],
    header: &str,
    tolerance_secs: u64,
) -> Result<bool> {
    let (timestamp, signature) = header
        .split_once(',')
        .and_then(|(timestamp, signature)| {
            let signature = signature.strip_prefix("v1=")?;
            Some((timestamp, signature))
        })
        .ok_or_else(|| Error::InvalidRequest("invalid signature header".into()))?;
    let timestamp = timestamp
        .parse::<u64>()
        .map_err(|_| Error::InvalidRequest("invalid signature timestamp".into()))?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| Error::InvalidRequest(error.to_string()))?
        .as_secs();
    if now.abs_diff(timestamp) > tolerance_secs {
        return Ok(false);
    }
    let expected = create_signature(payload, secret, timestamp)?
        .split_once(',')
        .and_then(|(_, signature)| signature.strip_prefix("v1="))
        .unwrap_or_default()
        .to_string();
    Ok(expected.as_bytes().ct_eq(signature.as_bytes()).into())
}

pub fn create_signature(payload: &[u8], secret: &[u8], timestamp: u64) -> Result<String> {
    let mut mac = HmacSha256::new_from_slice(secret)
        .map_err(|_| Error::Config("invalid webhook secret".into()))?;
    mac.update(timestamp.to_string().as_bytes());
    mac.update(b".");
    mac.update(payload);
    Ok(format!(
        "{timestamp},v1={}",
        hex::encode(mac.finalize().into_bytes())
    ))
}

pub fn router() -> Router<WebhookState> {
    Router::new()
        .route("/webhook", axum::routing::post(handler))
        .route("/health", axum::routing::get(|| async { "ok" }))
}

async fn handler(
    State(state): State<WebhookState>,
    headers: HeaderMap,
    body: Bytes,
) -> std::result::Result<Json<Value>, StatusCode> {
    let signature = headers
        .get("x-zf-signature")
        .and_then(|value| value.to_str().ok())
        .ok_or(StatusCode::UNAUTHORIZED)?;
    let valid = verify_signature(&body, &state.secret, signature, state.tolerance_secs)
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    if !valid {
        return Err(StatusCode::UNAUTHORIZED);
    }
    serde_json::from_slice::<WebhookRequest>(&body).map_err(|_| StatusCode::BAD_REQUEST)?;
    Ok(Json(json!({"accepted": true})))
}

use serde_json::json;

#[cfg(test)]
mod tests {
    use super::*;

    fn now() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs()
    }

    #[tokio::test]
    async fn a_body_is_verified_as_the_bytes_the_sender_signed() {
        let state = WebhookState {
            secret: b"secret".to_vec(),
            tolerance_secs: 300,
        };
        let body = br#"{"source": "ci", "payload": {"b": 1, "a": 2}}"#;
        let signature = create_signature(body, &state.secret, now()).unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("x-zf-signature", signature.parse().unwrap());
        let accepted = handler(State(state), headers, Bytes::from_static(body)).await;
        assert!(accepted.is_ok());
    }

    #[test]
    fn the_configured_tolerance_bounds_the_signature_age() {
        let signature = create_signature(b"{}", b"secret", now() - 60).unwrap();
        assert!(verify_signature(b"{}", b"secret", &signature, 300).unwrap());
        assert!(!verify_signature(b"{}", b"secret", &signature, 30).unwrap());
    }
}
