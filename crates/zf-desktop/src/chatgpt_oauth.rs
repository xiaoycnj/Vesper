use std::{
    fs,
    io::ErrorKind,
    net::Ipv4Addr,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    extract::State,
    http::{header, HeaderMap, StatusCode, Uri},
    response::{Html, IntoResponse},
    routing::get,
    Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::Utc;
use reqwest::{Client, Response, Url};
use ring::signature::{RsaPublicKeyComponents, RSA_PKCS1_2048_8192_SHA256};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::{net::TcpListener, sync::oneshot, task::JoinHandle};
use uuid::Uuid;

use crate::community::{crypt, protected_write};
use crate::community_oauth::open_browser;

type Result<T> = std::result::Result<T, &'static str>;
const ISSUER: &str = "https://auth.openai.com";
pub(crate) const RESOURCE: &str = "https://api.openai.com/v1";
// Scope set required by OpenAI's open-source dynamic registration example.
const SCOPES: &str =
    "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const REGISTRATION_CLIENT: &str = "dynamic_agent_client";
const CALLBACK: &str = "/auth/callback";
const LIFETIME: Duration = Duration::from_secs(300);
const MAX_RESPONSE: usize = 256 * 1024;
// Catalog entries include large model metadata even when only three fields are needed.
const MAX_MODEL_CATALOG: usize = 8 * 1024 * 1024;
pub(crate) const VAULT_FILE: &str = "chatgpt-accounts.dpapi";

pub(crate) struct ChatGptAuth {
    client: Client,
    issuer: String,
    data: PathBuf,
    #[cfg(test)]
    pub(crate) test_api_base: Option<String>,
    pending: Option<Attempt>,
    retry: Option<Registration>,
    catalog_issue: Option<(&'static str, Option<String>)>,
}

#[derive(Clone)]
pub(crate) struct ChatGptProviderAccount {
    pub id: String,
    pub provider_id: String,
    pub account_scope: String,
    pub models: Vec<ChatGptModel>,
}

#[derive(Default, Serialize, Deserialize)]
struct Vault {
    active: Option<String>,
    accounts: Vec<Account>,
}

#[derive(Serialize, Deserialize)]
struct Account {
    id: String,
    client_id: String,
    subject: String,
    name: Option<String>,
    email: Option<String>,
    tokens: Option<Tokens>,
    #[serde(default)]
    models: Vec<ChatGptModel>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct ChatGptModel {
    pub slug: String,
    pub display_name: String,
}

#[derive(Deserialize)]
struct ModelCatalogResponse {
    models: Vec<ModelCatalogEntry>,
}

#[derive(Deserialize)]
struct ModelCatalogEntry {
    slug: Option<String>,
    display_name: Option<String>,
    visibility: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Tokens {
    id_token: String,
    access_token: Option<String>,
    refresh_token: Option<String>,
    scopes: Vec<String>,
    expires_at: i64,
    refresh_at: Option<i64>,
}

struct Registration {
    account_id: Option<String>,
    client_id: String,
}

struct Attempt {
    id: String,
    registration: Option<Registration>,
    redirect: String,
    verifier: String,
    nonce: String,
    expires: Instant,
    result: oneshot::Receiver<Result<Code>>,
    listener: JoinHandle<()>,
}

impl Drop for Attempt {
    fn drop(&mut self) {
        self.listener.abort();
    }
}

struct Code {
    code: String,
    client_id: Option<String>,
}

struct Callback {
    state: String,
    host: String,
    sender: Mutex<Option<oneshot::Sender<Result<Code>>>>,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: Option<String>,
    id_token: Option<String>,
    refresh_token: Option<String>,
    token_type: Option<String>,
    expires_in: Option<u64>,
    scope: Option<String>,
    earliest_refresh_at: Option<Value>,
}

#[derive(Deserialize)]
struct Discovery {
    issuer: String,
    revocation_endpoint: String,
}

#[derive(Deserialize)]
struct Jwks {
    keys: Vec<Jwk>,
}

#[derive(Deserialize)]
struct Jwk {
    kid: Option<String>,
    kty: String,
    alg: Option<String>,
    #[serde(rename = "use")]
    usage: Option<String>,
    n: Option<String>,
    e: Option<String>,
}

#[derive(Deserialize)]
struct TokenHeader {
    alg: String,
    kid: String,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Audience {
    One(String),
    Many(Vec<String>),
}

#[derive(Deserialize)]
struct Identity {
    iss: String,
    sub: String,
    aud: Audience,
    azp: Option<String>,
    exp: i64,
    nbf: Option<i64>,
    iat: Option<i64>,
    nonce: Option<String>,
    name: Option<String>,
    email: Option<String>,
}

impl ChatGptAuth {
    pub(crate) fn new(data: &Path) -> anyhow::Result<Self> {
        Ok(Self {
            client: Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(10))
                .build()?,
            issuer: ISSUER.into(),
            data: data.into(),
            #[cfg(test)]
            test_api_base: None,
            pending: None,
            retry: None,
            catalog_issue: None,
        })
    }

    pub(crate) fn cancel_all(&mut self) {
        self.pending = None;
        self.retry = None;
    }

    pub(crate) async fn dispatch(&mut self, method: &str, params: Value) -> Result<Value> {
        let account_id = params["account_id"].as_str();
        let attempt_id = params["attempt_id"].as_str();
        match method {
            "chatgpt.accounts" => self.public_accounts(),
            "chatgpt.select" => {
                let id = account_id.ok_or("chatgptAccountMissing")?;
                let mut vault = self.read_vault()?;
                let account = vault.account(id)?;
                if account.tokens.is_none() {
                    return Err("chatgptReauthenticate");
                }
                vault.active = Some(id.into());
                self.save(&vault)?;
                self.sync_active_catalog().await
            }
            "chatgpt.models" => {
                let id = account_id.ok_or("chatgptAccountMissing")?;
                if self.read_vault()?.active.as_deref() != Some(id) {
                    return Err("providerAccountChanged");
                }
                let result = self.refresh_models(id).await;
                let mut public = self.public_accounts()?;
                public["account_id"] = json!(id);
                match result {
                    Ok(models) => public["models"] = json!(models),
                    Err(error) => public["catalog_error"] = json!(error),
                }
                Ok(public)
            }
            "chatgpt.start" => {
                self.begin(
                    account_id,
                    params["retry"] == true,
                    params["consent"] == true,
                    open_browser,
                )
                .await
            }
            "chatgpt.poll" => {
                let result = self.poll(attempt_id).await?;
                if result["pending"] == true {
                    Ok(result)
                } else {
                    self.sync_active_catalog().await
                }
            }
            "chatgpt.cancel" => {
                if self
                    .pending
                    .as_ref()
                    .is_some_and(|attempt| Some(attempt.id.as_str()) == attempt_id)
                {
                    self.cancel_all();
                }
                Ok(json!({"cancelled":true}))
            }
            "chatgpt.restore" => self.sync_active_catalog().await,
            "chatgpt.signOut" => {
                let id = account_id.ok_or("chatgptAccountMissing")?;
                if self.read_vault()?.active.as_deref() == Some(id) {
                    self.catalog_issue = None;
                }
                self.sign_out(id).await
            }
            _ => Err("chatgptProtocol"),
        }
    }

    fn endpoint(&self, path: &str) -> Url {
        // The origin is fixed in production. Tests use an isolated loopback origin.
        Url::parse(&format!("{}{path}", self.issuer)).expect("valid OAuth endpoint")
    }

    fn read_vault(&self) -> Result<Vault> {
        match fs::read(self.data.join(VAULT_FILE)) {
            Ok(bytes) => serde_json::from_slice(&crypt(&bytes, false).map_err(|_| "chatgptStore")?)
                .map_err(|_| "chatgptStore"),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(Vault::default()),
            Err(_) => Err("chatgptStore"),
        }
    }

    fn save(&self, vault: &Vault) -> Result<()> {
        protected_write(&self.data.join(VAULT_FILE), vault).map_err(|_| "chatgptStore")
    }

    pub(crate) fn api_endpoint(&self, path: &str) -> Url {
        let base = RESOURCE;
        #[cfg(test)]
        let base = self.test_api_base.as_deref().unwrap_or(base);
        Url::parse(&format!("{base}/{path}")).expect("fixed ChatGPT API endpoint")
    }

    pub(crate) fn accounts_for_provider(&self) -> Result<Vec<ChatGptProviderAccount>> {
        let vault = self.read_vault()?;
        Ok(vault
            .accounts
            .iter()
            .filter(|account| vault.active.as_deref() == Some(&account.id))
            .filter_map(|account| {
                let tokens = account.tokens.as_ref()?;
                if tokens.expires_at <= Utc::now().timestamp()
                    || !tokens.plan_usage()
                    || tokens.access_token.is_none()
                    || account.models.is_empty()
                {
                    return None;
                }
                let suffix = Uuid::parse_str(&account.id).ok()?.simple().to_string();
                Some(ChatGptProviderAccount {
                    id: account.id.clone(),
                    provider_id: format!("chatgpt-{suffix}"),
                    account_scope: format!("chatgpt:{}", account.id),
                    models: account.models.clone(),
                })
            })
            .collect())
    }

    fn public_accounts(&self) -> Result<Value> {
        let mut public = self.read_vault()?.public();
        if let Some((error, diagnostic)) = &self.catalog_issue {
            public["catalog_error"] = json!(error);
            if let Some(diagnostic) = diagnostic {
                public["catalog_diagnostic"] = json!(diagnostic);
            }
        }
        Ok(public)
    }

    async fn sync_active_catalog(&mut self) -> Result<Value> {
        self.catalog_issue = None;
        let vault = self.read_vault()?;
        let error = if let Some(id) = vault.active.as_deref() {
            if vault
                .account(id)?
                .tokens
                .as_ref()
                .is_some_and(Tokens::plan_usage)
            {
                let _ = self.refresh_models(id).await;
                None
            } else {
                self.refresh().await.err()
            }
        } else {
            None
        };
        if let Some(error) = error {
            self.catalog_issue = Some((error, None));
        }
        self.public_accounts()
    }

    pub(crate) async fn access_token_for(&mut self, id: &str) -> Result<String> {
        if self.read_vault()?.active.as_deref() != Some(id) {
            return Err("providerAccountChanged");
        }
        self.refresh_account(Some(id)).await?;
        let vault = self.read_vault()?;
        let account = vault.account(id)?;
        let tokens = account.tokens.as_ref().ok_or("chatgptReauthenticate")?;
        if tokens.expires_at <= Utc::now().timestamp() || !tokens.plan_usage() {
            return Err("chatgptPlanUsageUnavailable");
        }
        tokens
            .access_token
            .clone()
            .ok_or("chatgptPlanUsageUnavailable")
    }

    pub(crate) async fn authorization_for_model(
        &mut self,
        id: &str,
        model: &str,
    ) -> Result<(Url, String)> {
        let token = self.access_token_for(id).await?;
        if !self
            .read_vault()?
            .account(id)?
            .models
            .iter()
            .any(|item| item.slug == model)
        {
            return Err("chatgptModelUnavailable");
        }
        Ok((self.api_endpoint("responses"), token))
    }

    async fn refresh_models(&mut self, id: &str) -> Result<Vec<ChatGptModel>> {
        self.catalog_issue = None;
        let result = self.fetch_models(id).await;
        if let Err(error) = &result {
            self.catalog_issue.get_or_insert((error, None));
        }
        result
    }

    async fn fetch_models(&mut self, id: &str) -> Result<Vec<ChatGptModel>> {
        let token = self.access_token_for(id).await?;
        let response = self
            .client
            .get(self.api_endpoint("models"))
            .bearer_auth(token)
            .send()
            .await
            .map_err(|_| "chatgptCatalogNetwork")?;
        let status = response.status();
        if status != StatusCode::OK {
            self.catalog_issue = Some((
                "chatgptCatalogUnavailable",
                Some(format!("HTTP {}", status.as_u16())),
            ));
            if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) {
                let mut vault = self.read_vault()?;
                if let Some(account) = vault.accounts.iter_mut().find(|account| account.id == id) {
                    account.models.clear();
                }
                self.save(&vault)?;
            }
            return Err("chatgptCatalogUnavailable");
        }
        let catalog: ModelCatalogResponse = read_json_bounded(response, MAX_MODEL_CATALOG)
            .await
            .map_err(|_| "chatgptCatalogProtocol")?;
        let mut models = Vec::new();
        for entry in catalog
            .models
            .into_iter()
            .filter(|entry| entry.visibility.as_deref() == Some("list"))
        {
            let (Some(slug), Some(display_name)) = (entry.slug, entry.display_name) else {
                continue;
            };
            if !valid_model_slug(&slug)
                || !friendly(&display_name)
                || models.iter().any(|model: &ChatGptModel| model.slug == slug)
            {
                continue;
            }
            models.push(ChatGptModel {
                slug,
                display_name: display_name.chars().take(120).collect(),
            });
            if models.len() >= 500 {
                break;
            }
        }
        let mut vault = self.read_vault()?;
        let account = vault
            .accounts
            .iter_mut()
            .find(|account| account.id == id)
            .ok_or("chatgptAccountMissing")?;
        let tokens = account.tokens.as_ref().ok_or("chatgptReauthenticate")?;
        if !tokens.plan_usage() {
            return Err("chatgptPlanUsageUnavailable");
        }
        account.models.clone_from(&models);
        self.save(&vault)?;
        if models.is_empty() {
            return Err("chatgptCatalogEmpty");
        }
        Ok(models)
    }

    fn host_id(&self) -> Result<String> {
        let path = self.data.join("chatgpt-host-id");
        match fs::read_to_string(&path) {
            Ok(value)
                if value
                    .strip_prefix("urn:uuid:")
                    .is_some_and(|uuid| Uuid::parse_str(uuid).is_ok()) =>
            {
                Ok(value)
            }
            Ok(_) => Err("chatgptStore"),
            Err(error) if error.kind() == ErrorKind::NotFound => {
                let value = format!("urn:uuid:{}", Uuid::new_v4());
                crate::studio::atomic(&path, value.as_bytes()).map_err(|_| "chatgptStore")?;
                Ok(value)
            }
            Err(_) => Err("chatgptStore"),
        }
    }

    async fn begin(
        &mut self,
        account_id: Option<&str>,
        retry: bool,
        consent: bool,
        browser: impl FnOnce(&Url) -> std::result::Result<(), &'static str>,
    ) -> Result<Value> {
        let vault = self.read_vault()?;
        let account = account_id.map(|id| vault.account(id)).transpose()?;
        let registration = if retry {
            let saved = self.retry.take().ok_or("chatgptAttemptMissing")?;
            if saved.account_id.as_deref() != account_id {
                return Err("chatgptAccountMismatch");
            }
            Some(saved)
        } else {
            self.retry = None;
            account.map(|account| Registration {
                account_id: Some(account.id.clone()),
                client_id: account.client_id.clone(),
            })
        };
        let host_id = self.host_id()?;
        self.pending = None;
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|_| "chatgptBrowser")?;
        let host = listener
            .local_addr()
            .map_err(|_| "chatgptBrowser")?
            .to_string();
        let redirect = format!("http://{host}{CALLBACK}");
        let state = Uuid::new_v4().simple().to_string();
        let nonce = Uuid::new_v4().simple().to_string();
        let verifier = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let mut authorize = self.endpoint("/api/accounts/authorize");
        {
            let mut query = authorize.query_pairs_mut();
            let id = registration
                .as_ref()
                .map_or(REGISTRATION_CLIENT, |item| &item.client_id);
            query.extend_pairs([
                ("client_id", id),
                ("ext_agent_host_id", &host_id),
                ("response_type", "code"),
                ("redirect_uri", &redirect),
                ("scope", SCOPES),
                ("resource", RESOURCE),
                ("state", &state),
                ("nonce", &nonce),
                ("code_challenge_method", "S256"),
                ("code_challenge", &challenge),
            ]);
            if registration.is_none() {
                query.append_pair("agent_name_hint", "Vesper");
            }
            if consent && registration.is_some() {
                query.append_pair("prompt", "consent");
            }
            if let Some(tokens) = account.and_then(|account| account.tokens.as_ref()) {
                query.append_pair("id_token_hint", &tokens.id_token);
            }
        }
        let (sender, result) = oneshot::channel();
        let router = Router::new()
            .route(CALLBACK, get(receive))
            .route(
                "/vesper.png",
                get(|| async {
                    (
                        [
                            (header::CONTENT_TYPE, "image/png"),
                            (header::CACHE_CONTROL, "no-store"),
                        ],
                        zf_kernel::web::BRAND_ICON,
                    )
                }),
            )
            .with_state(Arc::new(Callback {
                state,
                host,
                sender: Mutex::new(Some(sender)),
            }));
        let task = tokio::spawn(async move {
            let _ =
                tokio::time::timeout(LIFETIME, async { axum::serve(listener, router).await }).await;
        });
        let attempt = Attempt {
            id: Uuid::new_v4().to_string(),
            registration,
            redirect,
            verifier,
            nonce,
            expires: Instant::now() + LIFETIME,
            result,
            listener: task,
        };
        browser(&authorize).map_err(|_| "chatgptBrowser")?;
        let response = json!({"attempt_id": attempt.id});
        self.pending = Some(attempt);
        Ok(response)
    }

    async fn poll(&mut self, id: Option<&str>) -> Result<Value> {
        let attempt = self
            .pending
            .as_mut()
            .filter(|attempt| Some(attempt.id.as_str()) == id)
            .ok_or("chatgptAttemptMissing")?;
        if Instant::now() >= attempt.expires {
            self.pending = None;
            return Err("chatgptTimeout");
        }
        let result = match attempt.result.try_recv() {
            Ok(result) => result,
            Err(oneshot::error::TryRecvError::Empty) => return Ok(json!({"pending":true})),
            Err(_) => Err("chatgptTimeout"),
        };
        let mut attempt = self.pending.take().expect("pending attempt");
        let code = result?;
        let registration = match attempt.registration.take() {
            Some(selected) => {
                if code
                    .client_id
                    .as_ref()
                    .is_some_and(|id| id != &selected.client_id)
                {
                    return Err("chatgptAccountMismatch");
                }
                selected
            }
            None => Registration {
                account_id: None,
                client_id: code
                    .client_id
                    .filter(|id| valid_client_id(id))
                    .ok_or("chatgptProtocol")?,
            },
        };
        let response = self
            .token(&[
                ("grant_type", "authorization_code"),
                ("client_id", &registration.client_id),
                ("code", &code.code),
                ("code_verifier", &attempt.verifier),
                ("redirect_uri", &attempt.redirect),
                ("resource", RESOURCE),
            ])
            .await;
        let response = match response {
            Err("invalid_grant") => {
                self.retry = Some(registration);
                return Err("chatgptFreshCode");
            }
            response => response?,
        };
        let id_token = response.id_token.as_deref().ok_or("chatgptIdentity")?;
        let identity = self
            .identity(id_token, &registration.client_id, Some(&attempt.nonce))
            .await?;
        let mut vault = self.read_vault()?;
        if let Some(account) = registration
            .account_id
            .as_deref()
            .map(|id| vault.account(id))
            .transpose()?
        {
            if account.subject != identity.sub || account.client_id != registration.client_id {
                return Err("chatgptAccountMismatch");
            }
        }
        let existing = vault
            .accounts
            .iter()
            .position(|account| account.client_id == registration.client_id);
        if existing.is_some_and(|index| vault.accounts[index].subject != identity.sub) {
            return Err("chatgptAccountMismatch");
        }
        let tokens = response.into_tokens(None, Some(identity.exp))?;
        let account = Account {
            id: existing
                .map(|index| vault.accounts[index].id.clone())
                .unwrap_or_else(|| Uuid::new_v4().to_string()),
            client_id: registration.client_id,
            subject: identity.sub,
            name: identity.name.filter(|value| friendly(value)),
            email: identity.email.filter(|value| friendly(value)),
            tokens: Some(tokens),
            models: Vec::new(),
        };
        vault.active = Some(account.id.clone());
        if let Some(index) = existing {
            vault.accounts[index] = account;
        } else {
            vault.accounts.push(account);
        }
        self.save(&vault)?;
        Ok(vault.public())
    }

    async fn identity(
        &self,
        token: &str,
        client_id: &str,
        nonce: Option<&str>,
    ) -> Result<Identity> {
        let response = self
            .client
            .get(self.endpoint("/.well-known/jwks.json"))
            .send()
            .await
            .map_err(|_| "chatgptNetwork")?;
        if response.status() != StatusCode::OK {
            return Err("chatgptNetwork");
        }
        let jwks = read_json(response).await?;
        verify_identity(
            token,
            &jwks,
            &self.issuer,
            client_id,
            nonce,
            Utc::now().timestamp(),
        )
    }

    async fn token(&self, fields: &[(&str, &str)]) -> Result<TokenResponse> {
        let response = self
            .client
            .post(self.endpoint("/api/accounts/oauth/token"))
            .form(fields)
            .send()
            .await
            .map_err(|_| "chatgptNetwork")?;
        let status = response.status();
        if status == StatusCode::OK {
            return read_json(response).await;
        }
        if status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS {
            return Err("chatgptNetwork");
        }
        let body: Value = read_json(response).await?;
        match body["error"].as_str() {
            Some("invalid_grant") => Err("invalid_grant"),
            Some(
                "invalid_refresh_token"
                | "token_expired"
                | "refresh_token_expired"
                | "refresh_token_invalidated"
                | "refresh_token_reused",
            ) => Err("chatgptReauthenticate"),
            Some("invalid_client") => Err("chatgptClient"),
            _ => Err("chatgptExchange"),
        }
    }

    async fn refresh(&self) -> Result<Value> {
        self.refresh_account(None).await
    }

    async fn refresh_account(&self, requested: Option<&str>) -> Result<Value> {
        let mut vault = self.read_vault()?;
        let selected = requested
            .map(str::to_owned)
            .or_else(|| vault.active.clone());
        let Some(account) =
            selected.and_then(|id| vault.accounts.iter_mut().find(|row| row.id == id))
        else {
            return Ok(vault.public());
        };
        let now = Utc::now().timestamp();
        let Some(tokens) = account.tokens.as_ref().filter(|tokens| {
            tokens.expires_at <= now + 120
                && tokens.refresh_at.is_none_or(|earliest| earliest <= now)
                && tokens.refresh_token.is_some()
        }) else {
            return Ok(vault.public());
        };
        let refresh = tokens.refresh_token.as_deref().expect("renewable session");
        let response = self
            .token(&[
                ("grant_type", "refresh_token"),
                ("client_id", &account.client_id),
                ("refresh_token", refresh),
                ("resource", RESOURCE),
            ])
            .await;
        let response = match response {
            Err("invalid_grant" | "chatgptReauthenticate") => {
                account.tokens = None;
                if vault.active.as_deref() == Some(&account.id) {
                    vault.active = None;
                }
                self.save(&vault)?;
                return Err("chatgptReauthenticate");
            }
            response => response?,
        };
        if let Some(token) = &response.id_token {
            let identity = self.identity(token, &account.client_id, None).await?;
            if identity.sub != account.subject {
                return Err("chatgptAccountMismatch");
            }
        }
        account.tokens = Some(response.into_tokens(Some(tokens), None)?);
        self.save(&vault)?;
        Ok(vault.public())
    }

    async fn sign_out(&mut self, id: &str) -> Result<Value> {
        self.cancel_all();
        let mut vault = self.read_vault()?;
        let row = vault
            .accounts
            .iter_mut()
            .find(|row| row.id == id)
            .ok_or("chatgptAccountMissing")?;
        let revoked = match row
            .tokens
            .as_ref()
            .and_then(|tokens| tokens.refresh_token.as_deref())
        {
            Some(token) => self.revoke(&row.client_id, token).await,
            None => true,
        };
        row.tokens = None;
        row.models.clear();
        if vault.active.as_deref() == Some(id) {
            vault.active = None;
        }
        self.save(&vault)?;
        let mut response = vault.public();
        response["revocation_confirmed"] = json!(revoked);
        Ok(response)
    }

    async fn revoke(&self, client_id: &str, refresh: &str) -> bool {
        let result = self
            .client
            .get(self.endpoint("/.well-known/openid-configuration"))
            .send()
            .await;
        let Ok(response) = result else { return false };
        if response.status() != StatusCode::OK {
            return false;
        }
        let Ok(discovery) = read_json::<Discovery>(response).await else {
            return false;
        };
        let Ok(url) = Url::parse(&discovery.revocation_endpoint) else {
            return false;
        };
        if discovery.issuer != self.issuer
            || url.origin() != self.endpoint("/").origin()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return false;
        }
        for backoff in [0, 250, 750] {
            if backoff != 0 {
                tokio::time::sleep(Duration::from_millis(backoff)).await;
            }
            let response = self
                .client
                .post(url.clone())
                .form(&[
                    ("token", refresh),
                    ("token_type_hint", "refresh_token"),
                    ("client_id", client_id),
                ])
                .send()
                .await;
            match response {
                Ok(mut response) if response.status() == StatusCode::OK => {
                    return matches!(response.chunk().await, Ok(None));
                }
                Ok(response) if !response.status().is_server_error() => return false,
                _ => {}
            }
        }
        false
    }
}

impl Vault {
    fn account(&self, id: &str) -> Result<&Account> {
        self.accounts
            .iter()
            .find(|row| row.id == id)
            .ok_or("chatgptAccountMissing")
    }

    fn public(&self) -> Value {
        let now = Utc::now().timestamp();
        let accounts: Vec<_> = self.accounts.iter().map(|row| {
            let tokens = row.tokens.as_ref();
            let connected = tokens.is_some_and(|tokens| tokens.expires_at > now);
            let plan_usage = tokens.is_some_and(Tokens::plan_usage);
            let suffix = Uuid::parse_str(&row.id).map(|id| id.simple().to_string()).unwrap_or_default();
            json!({"id":row.id,"name":row.name,"email":row.email,"connected":connected,
                "active":self.active.as_deref() == Some(row.id.as_str()),"signed_in":row.tokens.is_some(),
                "provider":"chatgpt","provider_id":format!("chatgpt-{suffix}"),
                "account_scope":format!("chatgpt:{}",row.id),"plan_usage":plan_usage,
                "model_count":row.models.len()})
        }).collect();
        json!({"accounts":accounts,"active_id":self.active})
    }
}

impl Tokens {
    fn plan_usage(&self) -> bool {
        ["resource.invoke", "chatgpt.tokens.use.direct"]
            .iter()
            .all(|required| self.scopes.iter().any(|scope| scope == required))
    }
}

impl TokenResponse {
    fn into_tokens(
        self,
        previous: Option<&Tokens>,
        identity_expires_at: Option<i64>,
    ) -> Result<Tokens> {
        let now = Utc::now().timestamp();
        let id_token = self
            .id_token
            .or_else(|| previous.map(|tokens| tokens.id_token.clone()))
            .ok_or("chatgptIdentity")?;
        let scopes: Vec<String> = self
            .scope
            .map(|scope| scope.split_ascii_whitespace().map(str::to_owned).collect())
            .or_else(|| previous.map(|tokens| tokens.scopes.clone()))
            .ok_or("chatgptProtocol")?;
        let valid = |value: &str| {
            !value.is_empty()
                && value.len() <= MAX_RESPONSE / 2
                && !value
                    .chars()
                    .any(|character| character.is_whitespace() || character.is_control())
        };
        let expects_refresh = scopes.iter().any(|scope| scope == "offline_access")
            || previous.is_some_and(|tokens| tokens.refresh_token.is_some());
        if self
            .refresh_token
            .as_deref()
            .is_some_and(|token| !valid(token))
            || (expects_refresh && self.refresh_token.is_none())
        {
            return Err("chatgptProtocol");
        }
        let expires_at = match self.access_token.as_deref() {
            Some(access)
                if valid(access)
                    && self
                        .token_type
                        .as_deref()
                        .is_some_and(|kind| kind.eq_ignore_ascii_case("bearer")) =>
            {
                self.expires_in
                    .and_then(|seconds| i64::try_from(seconds).ok())
                    .and_then(|seconds| now.checked_add(seconds))
            }
            None if self.refresh_token.is_none()
                && !scopes
                    .iter()
                    .any(|scope| scope == "chatgpt.tokens.use.direct") =>
            {
                identity_expires_at
            }
            _ => return Err("chatgptProtocol"),
        }
        .filter(|expiry| *expiry > now)
        .ok_or("chatgptProtocol")?;
        let refresh_at = self.earliest_refresh_at.as_ref().and_then(|value| {
            value.as_i64().or_else(|| {
                let text = value.as_str()?;
                text.parse().ok().or_else(|| {
                    chrono::DateTime::parse_from_rfc3339(text)
                        .ok()
                        .map(|time| time.timestamp())
                })
            })
        });
        Ok(Tokens {
            id_token,
            access_token: self.access_token,
            refresh_token: self.refresh_token,
            expires_at,
            scopes,
            refresh_at,
        })
    }
}

fn valid_client_id(id: &str) -> bool {
    id != REGISTRATION_CLIENT
        && !id.is_empty()
        && id.len() <= 256
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~'))
}

fn valid_model_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 200
        && slug
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:/-".contains(&byte))
}

fn friendly(value: &str) -> bool {
    !value.trim().is_empty() && value.len() <= 512 && !value.chars().any(char::is_control)
}

fn callback_code(query: &str, expected: &str) -> Option<Result<Code>> {
    let mut items = std::collections::BTreeMap::new();
    if query.len() > 8192 {
        return None;
    }
    for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
        if items.insert(key, value).is_some() {
            return None;
        }
    }
    let state = items.get("state")?;
    if !bool::from(state.as_bytes().ct_eq(expected.as_bytes())) {
        return None;
    }
    if let Some(error) = items.get("error") {
        return Some(Err(match error.as_ref() {
            "access_denied" => "chatgptDenied",
            "invalid_client" => "chatgptClient",
            _ => "chatgptExchange",
        }));
    }
    let code = items
        .remove("code")
        .filter(|code| !code.is_empty() && code.len() <= 4096)?
        .into_owned();
    Some(Ok(Code {
        code,
        client_id: items.remove("client_id").map(|id| id.into_owned()),
    }))
}

async fn receive(
    State(callback): State<Arc<Callback>>,
    headers: HeaderMap,
    uri: Uri,
) -> impl IntoResponse {
    let accepted = (headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        == Some(&callback.host))
    .then(|| callback_code(uri.query()?, &callback.state))
    .flatten()
    .and_then(|code| {
        let successful = code.is_ok();
        callback.sender.lock().ok()?.take()?.send(code).ok()?;
        Some(successful)
    });
    let status = if accepted.is_some() {
        StatusCode::OK
    } else {
        StatusCode::BAD_REQUEST
    };
    let body = match accepted {
        Some(true) => "Authorization received. Return to Vesper to continue.",
        Some(false) => "Authorization did not complete. Return to Vesper.",
        None => "Invalid or expired callback.",
    };
    (
        status,
        [
            (header::CACHE_CONTROL, "no-store"),
            (header::REFERRER_POLICY, "no-referrer"),
            (header::CONTENT_SECURITY_POLICY, "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"),
        ],
        Html(format!(r#"<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Vesper</title><link rel="icon" href="/vesper.png"><style>:root{{color-scheme:light dark;font:16px system-ui}}main{{max-width:32rem;margin:14vh auto;padding:1.5rem;text-align:center}}img{{width:64px;height:64px}}</style><main><img src="/vesper.png" alt=""><h1>Vesper</h1><p>{body}</p></main></html>"#)),
    )
}

async fn read_json<T: DeserializeOwned>(response: Response) -> Result<T> {
    read_json_bounded(response, MAX_RESPONSE).await
}

async fn read_json_bounded<T: DeserializeOwned>(mut response: Response, limit: usize) -> Result<T> {
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "chatgptNetwork")? {
        if chunk.len() > limit.saturating_sub(body.len()) {
            return Err("chatgptProtocol");
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| "chatgptProtocol")
}

fn verify_identity(
    token: &str,
    jwks: &Jwks,
    issuer: &str,
    client_id: &str,
    nonce: Option<&str>,
    now: i64,
) -> Result<Identity> {
    if token.len() > MAX_RESPONSE / 2 {
        return Err("chatgptIdentity");
    }
    let (signed, signature) = token.rsplit_once('.').ok_or("chatgptIdentity")?;
    let (header, payload) = signed.split_once('.').ok_or("chatgptIdentity")?;
    let decode = |part| URL_SAFE_NO_PAD.decode(part).map_err(|_| "chatgptIdentity");
    let header: TokenHeader =
        serde_json::from_slice(&decode(header)?).map_err(|_| "chatgptIdentity")?;
    if header.alg != "RS256" || header.kid.is_empty() {
        return Err("chatgptIdentity");
    }
    let mut matching = jwks
        .keys
        .iter()
        .filter(|key| key.kid.as_deref() == Some(header.kid.as_str()));
    let key = matching.next().ok_or("chatgptIdentity")?;
    if matching.next().is_some()
        || key.kty != "RSA"
        || key.alg.as_deref().is_some_and(|alg| alg != "RS256")
        || key.usage.as_deref().is_some_and(|usage| usage != "sig")
    {
        return Err("chatgptIdentity");
    }
    let verifier = RsaPublicKeyComponents {
        n: decode(key.n.as_deref().ok_or("chatgptIdentity")?)?,
        e: decode(key.e.as_deref().ok_or("chatgptIdentity")?)?,
    };
    verifier
        .verify(
            &RSA_PKCS1_2048_8192_SHA256,
            signed.as_bytes(),
            &decode(signature)?,
        )
        .map_err(|_| "chatgptIdentity")?;
    let identity: Identity =
        serde_json::from_slice(&decode(payload)?).map_err(|_| "chatgptIdentity")?;
    let audience = match &identity.aud {
        Audience::One(value) => value == client_id,
        Audience::Many(values) => {
            values.iter().any(|value| value == client_id)
                && (values.len() == 1 || identity.azp.as_deref() == Some(client_id))
        }
    };
    if identity.iss != issuer
        || !audience
        || identity.azp.as_deref().is_some_and(|azp| azp != client_id)
        || identity.exp <= now
        || identity.nbf.is_some_and(|nbf| nbf > now + 30)
        || identity.iat.is_some_and(|iat| iat > now + 30)
        || !friendly(&identity.sub)
        || nonce.is_some_and(|expected| identity.nonce.as_deref() != Some(expected))
    {
        return Err("chatgptIdentity");
    }
    Ok(identity)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::post, Form, Json};
    use base64::engine::general_purpose::STANDARD;
    use ring::{
        rand::SystemRandom,
        signature::{RsaKeyPair, RSA_PKCS1_SHA256},
    };
    use std::collections::BTreeMap;

    #[tokio::test]
    async fn plan_catalog_and_stream_are_bound_to_the_active_account() {
        use crate::chatgpt_provider::ChatGptProvider;
        use zf_providers::{Provider, StreamDelta};

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, Router::new()
                .route("/v1/models", get(|headers: HeaderMap| async move {
                    let slug = match headers[header::AUTHORIZATION].to_str().unwrap() {
                        "Bearer test-a" => "fixture-a",
                        "Bearer test-b" => "fixture-b",
                        _ => panic!("unexpected account credential"),
                    };
                    Json(json!({"models":[
                        {"slug":slug,"display_name":"Z first","visibility":"list","extra_metadata":"x".repeat(850_000)},
                        {"slug":"no-display-name","visibility":"list"},
                        {"slug":"hidden","display_name":"Hidden","visibility":"hidden"},
                        {"slug":"fixture-shared","display_name":"A second","visibility":"list"},
                        {"slug":slug,"display_name":"Duplicate","visibility":"list"}
                    ]}))
                }))
                .route("/v1/responses", post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                    assert_eq!(headers[header::AUTHORIZATION], "Bearer test-a");
                    assert_eq!(body["stream"], true);
                    assert_eq!(body["store"], false);
                    let sse = match body["model"].as_str() {
                        Some("fixture-a") => concat!(
                            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hello\"}\n\n",
                            "data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\",\"content\":[{\"text\":\"Hello\"}]}]}}\n\n"
                        ),
                        Some("fixture-shared") => "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"subscription_sharing_usage_limit_exceeded\",\"message\":\"fixture-private\"}}}\n\n",
                        _ => panic!("unlisted model was sent"),
                    };
                    ([(header::CONTENT_TYPE, "text/event-stream"), (header::HeaderName::from_static("x-request-id"), "req_test")], sse)
                })))
                .await.unwrap();
        });
        let dir = tempfile::tempdir().unwrap();
        let mut auth = ChatGptAuth::new(dir.path()).unwrap();
        auth.test_api_base = Some(base);
        let account = |name: &str, plan| Account {
            id: Uuid::new_v4().to_string(),
            client_id: format!("fixture-{name}"),
            subject: name.into(),
            name: None,
            email: None,
            models: vec![],
            tokens: Some(Tokens {
                id_token: "fixture-identity".into(),
                access_token: Some(format!("test-{name}")),
                refresh_token: None,
                scopes: if plan {
                    SCOPES
                } else {
                    "openid chatgpt.tokens.use.direct"
                }
                .split_whitespace()
                .map(str::to_owned)
                .collect(),
                expires_at: Utc::now().timestamp() + 3600,
                refresh_at: None,
            }),
        };
        let a = account("a", true);
        let b = account("b", true);
        let identity = account("identity", false);
        let (a_id, b_id, identity_id) = (a.id.clone(), b.id.clone(), identity.id.clone());
        auth.save(&Vault {
            active: Some(a_id.clone()),
            accounts: vec![a, b, identity],
        })
        .unwrap();
        let snapshot = auth.dispatch("chatgpt.restore", Value::Null).await.unwrap();
        assert!(!snapshot.to_string().contains("test-a"));
        let mut rows = auth.accounts_for_provider().unwrap();
        assert_eq!(rows.len(), 1);
        let row = rows.pop().unwrap();
        assert_eq!(
            row.models
                .iter()
                .map(|model| model.slug.as_str())
                .collect::<Vec<_>>(),
            ["fixture-a", "fixture-shared"]
        );
        let auth = Arc::new(tokio::sync::Mutex::new(auth));
        let provider =
            ChatGptProvider::new(row.provider_id, row.id, row.account_scope, auth.clone()).unwrap();
        let request = |model: &str| zf_core::CompletionRequest {
            model: model.into(),
            ..Default::default()
        };
        let mut text = String::new();
        let response = provider
            .complete_streaming(request("fixture-a"), &mut |event| {
                if let StreamDelta::Text(delta) = event {
                    text.push_str(delta);
                }
            })
            .await
            .unwrap();
        assert_eq!(text, "Hello");
        assert_eq!(response.message.content, text);
        let error = provider
            .complete(request("fixture-shared"))
            .await
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("subscription_sharing_usage_limit_exceeded")
                && error.contains("req_test")
        );
        assert!(!error.contains("fixture-private"));
        assert!(provider
            .complete(request("hidden"))
            .await
            .unwrap_err()
            .to_string()
            .contains("chatgptModelUnavailable"));

        let mut guard = auth.lock().await;
        guard
            .dispatch("chatgpt.select", json!({"account_id":b_id}))
            .await
            .unwrap();
        let rows = guard.accounts_for_provider().unwrap();
        assert_eq!(rows[0].models[0].slug, "fixture-b");
        drop(guard);
        assert!(provider
            .complete(request("fixture-shared"))
            .await
            .unwrap_err()
            .to_string()
            .contains("providerAccountChanged"));
        let mut guard = auth.lock().await;
        let result = guard
            .dispatch("chatgpt.select", json!({"account_id":identity_id}))
            .await
            .unwrap();
        assert_eq!(result["accounts"][2]["plan_usage"], false);
        assert!(guard.accounts_for_provider().unwrap().is_empty());
        guard
            .dispatch("chatgpt.signOut", json!({"account_id":b_id}))
            .await
            .unwrap();
        assert!(guard
            .read_vault()
            .unwrap()
            .account(&b_id)
            .unwrap()
            .models
            .is_empty());
        server.abort();
    }

    #[derive(Deserialize)]
    struct FixtureKey {
        pkcs8: String,
        n: String,
        e: String,
    }

    fn fixture_key() -> FixtureKey {
        serde_json::from_str(include_str!(
            "../tests/fixtures/chatgpt-mock-signing-key.json"
        ))
        .unwrap()
    }

    fn signed_id_token(claims: Value) -> String {
        let key = RsaKeyPair::from_pkcs8(&STANDARD.decode(fixture_key().pkcs8).unwrap()).unwrap();
        let header = URL_SAFE_NO_PAD.encode(br#"{"kid":"tests","alg":"RS256"}"#);
        let payload = URL_SAFE_NO_PAD.encode(claims.to_string());
        let signed = format!("{header}.{payload}");
        let mut signature = vec![0; key.public().modulus_len()];
        key.sign(
            &RSA_PKCS1_SHA256,
            &SystemRandom::new(),
            signed.as_bytes(),
            &mut signature,
        )
        .unwrap();
        format!("{signed}.{}", URL_SAFE_NO_PAD.encode(signature))
    }

    fn jwks() -> Value {
        let key = fixture_key();
        json!({"keys":[{"kty":"RSA","kid":"tests","alg":"RS256","use":"sig","n":key.n,"e":key.e}]})
    }

    fn claims(issuer: &str, audience: &str, nonce: &str, subject: &str) -> Value {
        json!({"iss":issuer,"aud":audience,"sub":subject,"exp":Utc::now().timestamp()+600,
            "nonce":nonce,"email":"fixture@example.invalid","name":"Mock user"})
    }

    #[test]
    fn verifies_identity_signature_audience_expiry_and_nonce() {
        let keys: Jwks = serde_json::from_value(jwks()).unwrap();
        let verify = |token: &str| {
            verify_identity(
                token,
                &keys,
                ISSUER,
                "oaiapp_test",
                Some("n"),
                Utc::now().timestamp(),
            )
        };
        let valid = claims(ISSUER, "oaiapp_test", "n", "subject");
        assert_eq!(
            verify(&signed_id_token(valid.clone())).unwrap().sub,
            "subject"
        );
        for (field, value) in [
            ("iss", json!("https://other.invalid")),
            ("aud", json!("oaiapp_other")),
            ("aud", json!(["oaiapp_test", "oaiapp_other"])),
            ("azp", json!("oaiapp_other")),
            ("nonce", json!("different")),
            ("exp", json!(0)),
            ("sub", json!("")),
        ] {
            let mut invalid = valid.clone();
            invalid[field] = value;
            assert!(verify(&signed_id_token(invalid)).is_err(), "{field}");
        }
        let token = signed_id_token(valid);
        let (data, signature) = token.rsplit_once('.').unwrap();
        let mut bytes = URL_SAFE_NO_PAD.decode(signature).unwrap();
        bytes[0] ^= 1;
        assert!(verify(&format!("{data}.{}", URL_SAFE_NO_PAD.encode(bytes))).is_err());
        assert!(callback_code("code=abc&state=n&state=n", "n").is_none());
        assert!(callback_code("code=abc&state=wrong", "n").is_none());
    }

    #[test]
    fn first_party_invalid_client_and_limited_identity_grants_are_distinguished() {
        assert!(matches!(
            callback_code("error=invalid_client&state=expected", "expected"),
            Some(Err("chatgptClient"))
        ));
        assert!(callback_code("error=invalid_client&state=wrong", "expected").is_none());

        let parse = |scope: &str| {
            serde_json::from_value::<TokenResponse>(json!({
                "id_token":"synthetic-id-token",
                "scope":scope
            }))
            .unwrap()
        };
        let expiry = Utc::now().timestamp() + 120;
        let identity = parse("openid profile email")
            .into_tokens(None, Some(expiry))
            .unwrap();
        assert!(identity.access_token.is_none());
        assert_eq!(identity.expires_at, expiry);
        assert!(parse("openid offline_access")
            .into_tokens(None, Some(expiry))
            .is_err());
        assert!(parse("openid chatgpt.tokens.use.direct")
            .into_tokens(None, Some(expiry))
            .is_err());
    }

    #[derive(Default)]
    struct Mock {
        issuer: String,
        nonce: Mutex<String>,
        redirect: Mutex<String>,
        challenge: Mutex<String>,
        requests: Mutex<Vec<String>>,
    }

    async fn mock_token(
        State(mock): State<Arc<Mock>>,
        Form(fields): Form<BTreeMap<String, String>>,
    ) -> impl IntoResponse {
        let id = &fields["client_id"];
        assert!(valid_client_id(id));
        assert_eq!(fields["resource"], RESOURCE);
        assert!(!fields.contains_key("client_secret"));
        mock.requests
            .lock()
            .unwrap()
            .push(fields["grant_type"].clone());
        if fields["grant_type"] == "refresh_token" {
            assert_eq!(fields["refresh_token"], "fixture-refresh");
            assert!(!fields.contains_key("scope"));
            return (
                StatusCode::OK,
                Json(
                    json!({"access_token":"fixture-new-access","refresh_token":"fixture-rotated",
                "expires_in":3600,"token_type":"Bearer"}),
                ),
            );
        }
        assert_eq!(fields["grant_type"], "authorization_code");
        assert_eq!(fields["redirect_uri"], *mock.redirect.lock().unwrap());
        assert_eq!(
            URL_SAFE_NO_PAD.encode(Sha256::digest(fields["code_verifier"].as_bytes())),
            *mock.challenge.lock().unwrap()
        );
        if fields["code"] == "expired-code" {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"error":"invalid_grant"})),
            );
        }
        let id_token = signed_id_token(claims(
            &mock.issuer,
            id,
            &mock.nonce.lock().unwrap(),
            &fields["code"],
        ));
        (
            StatusCode::OK,
            Json(json!({"id_token":id_token,"access_token":"fixture-access",
            "refresh_token":"fixture-refresh","expires_in":60,"scope":SCOPES,"token_type":"Bearer"})),
        )
    }

    async fn start(
        auth: &mut ChatGptAuth,
        mock: &Mock,
        account: Option<&str>,
        retry: bool,
    ) -> (String, BTreeMap<String, String>) {
        let mut params = None;
        let result = auth
            .begin(account, retry, false, |url| {
                assert_eq!(url.path(), "/api/accounts/authorize");
                params = Some(url.query_pairs().into_owned().collect::<BTreeMap<_, _>>());
                Ok(())
            })
            .await
            .unwrap();
        let params = params.unwrap();
        assert_eq!(params["code_challenge_method"], "S256");
        assert_eq!(
            params["scope"].split_ascii_whitespace().collect::<Vec<_>>(),
            [
                "openid",
                "profile",
                "email",
                "offline_access",
                "resource.invoke",
                "chatgpt.tokens.use.direct",
            ]
        );
        assert_eq!(params["resource"], RESOURCE);
        assert!(params["redirect_uri"].starts_with("http://127.0.0.1:"));
        assert!(params["redirect_uri"].ends_with("/auth/callback"));
        *mock.nonce.lock().unwrap() = params["nonce"].clone();
        *mock.redirect.lock().unwrap() = params["redirect_uri"].clone();
        *mock.challenge.lock().unwrap() = params["code_challenge"].clone();
        (result["attempt_id"].as_str().unwrap().into(), params)
    }

    async fn callback(
        client: &Client,
        params: &BTreeMap<String, String>,
        fields: &[(&str, &str)],
    ) -> StatusCode {
        client
            .get(&params["redirect_uri"])
            .query(fields)
            .send()
            .await
            .unwrap()
            .status()
    }

    #[tokio::test]
    async fn registers_returns_refreshes_and_signs_out_without_crossing_accounts() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let issuer = format!("http://{}", listener.local_addr().unwrap());
        let mock = Arc::new(Mock {
            issuer: issuer.clone(),
            ..Mock::default()
        });
        let router = Router::new()
            .route("/.well-known/jwks.json",get(|| async { Json(jwks()) }))
            .route("/api/accounts/oauth/token",post(mock_token))
            .route("/.well-known/openid-configuration",get(|State(mock): State<Arc<Mock>>| async move {
                Json(json!({"issuer":mock.issuer, "revocation_endpoint":format!("{}/api/accounts/oauth/revoke",mock.issuer)}))
            }))
            .route("/api/accounts/oauth/revoke",post(|Form(fields): Form<BTreeMap<String,String>>| async move {
                assert_eq!(fields["client_id"],"oaiapp_second");
                assert_eq!(fields["token_type_hint"],"refresh_token");
                assert_eq!(fields["token"],"fixture-rotated");
                StatusCode::OK
            }))
            .with_state(mock.clone());
        let server = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        let data = tempfile::tempdir().unwrap();
        let mut auth = ChatGptAuth::new(data.path()).unwrap();
        auth.issuer = issuer.clone();
        let client = Client::new();

        let (id, first) = start(&mut auth, &mock, None, false).await;
        assert_eq!(first["client_id"], REGISTRATION_CLIENT);
        assert_eq!(first["agent_name_hint"], "Vesper");
        let host = first["ext_agent_host_id"].clone();
        assert_eq!(
            callback(
                &client,
                &first,
                &[("state", "wrong"), ("code", "subject-a")]
            )
            .await,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(auth.poll(Some(&id)).await.unwrap()["pending"], true);
        assert_eq!(
            callback(
                &client,
                &first,
                &[("state", &first["state"]), ("error", "access_denied")]
            )
            .await,
            StatusCode::OK
        );
        assert_eq!(auth.poll(Some(&id)).await, Err("chatgptDenied"));
        assert!(mock.requests.lock().unwrap().is_empty());

        let (id, first) = start(&mut auth, &mock, None, false).await;
        assert_eq!(first["ext_agent_host_id"], host);
        assert_eq!(
            callback(
                &client,
                &first,
                &[
                    ("state", &first["state"]),
                    ("code", "expired-code"),
                    ("client_id", "oaiapp_first")
                ]
            )
            .await,
            StatusCode::OK
        );
        assert_eq!(auth.poll(Some(&id)).await, Err("chatgptFreshCode"));
        let (id, retry) = start(&mut auth, &mock, None, true).await;
        assert_eq!(retry["client_id"], "oaiapp_first");
        assert_ne!(retry["nonce"], first["nonce"]);
        assert_ne!(retry["code_challenge"], first["code_challenge"]);
        assert!(!retry.contains_key("agent_name_hint"));
        assert_eq!(
            callback(
                &client,
                &retry,
                &[("state", &retry["state"]), ("code", "subject-a")]
            )
            .await,
            StatusCode::OK
        );
        let signed_in = auth.poll(Some(&id)).await.unwrap();
        let first_id = signed_in["accounts"][0]["id"].as_str().unwrap().to_owned();
        assert!(!signed_in.to_string().contains("fixture-access"));
        let encrypted = fs::read(data.path().join(VAULT_FILE)).unwrap();
        assert!(!encrypted
            .windows(b"fixture-access".len())
            .any(|part| part == b"fixture-access"));

        let (id, second) = start(&mut auth, &mock, None, false).await;
        assert_eq!(
            auth.read_vault().unwrap().active.as_deref(),
            Some(first_id.as_str())
        );
        assert_eq!(
            callback(
                &client,
                &second,
                &[
                    ("state", &second["state"]),
                    ("code", "subject-b"),
                    ("client_id", "oaiapp_second")
                ]
            )
            .await,
            StatusCode::OK
        );
        let signed_in = auth.poll(Some(&id)).await.unwrap();
        assert_eq!(signed_in["accounts"].as_array().unwrap().len(), 2);
        let second_id = signed_in["accounts"][1]["id"].as_str().unwrap().to_owned();
        assert_ne!(first_id, second_id);

        let mut reopened = ChatGptAuth::new(data.path()).unwrap();
        reopened.issuer = issuer;
        assert_eq!(reopened.host_id().unwrap(), host);
        let (id, returning) = start(&mut reopened, &mock, Some(&first_id), false).await;
        assert_eq!(returning["client_id"], "oaiapp_first");
        assert!(returning.contains_key("id_token_hint"));
        assert_eq!(
            callback(
                &client,
                &returning,
                &[("state", &returning["state"]), ("code", "subject-b")]
            )
            .await,
            StatusCode::OK
        );
        assert_eq!(
            reopened.poll(Some(&id)).await,
            Err("chatgptAccountMismatch")
        );
        let vault = reopened.read_vault().unwrap();
        assert_eq!(vault.active.as_deref(), Some(second_id.as_str()));
        assert!(
            reopened.refresh().await.unwrap()["accounts"][1]["connected"]
                .as_bool()
                .unwrap()
        );
        let vault = reopened.read_vault().unwrap();
        assert_eq!(
            vault
                .account(&second_id)
                .unwrap()
                .tokens
                .as_ref()
                .unwrap()
                .refresh_token
                .as_deref(),
            Some("fixture-rotated")
        );
        assert_eq!(
            reopened.sign_out(&second_id).await.unwrap()["revocation_confirmed"],
            true
        );
        let vault = reopened.read_vault().unwrap();
        assert!(vault.account(&second_id).unwrap().tokens.is_none());
        assert!(vault.account(&first_id).unwrap().tokens.is_some());
        let (_, returning) = start(&mut reopened, &mock, Some(&second_id), false).await;
        assert_eq!(returning["client_id"], "oaiapp_second");
        assert!(!returning.contains_key("id_token_hint"));
        reopened.cancel_all();
        server.abort();
    }
}
