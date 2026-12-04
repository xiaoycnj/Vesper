use std::sync::Arc;

use zf_core::{Error, ProviderConfig, ProviderKind, Result};

use crate::{AnthropicProvider, OpenAiProvider, Provider};

#[derive(Clone, Default)]
pub struct ProviderRegistry {
    providers: Vec<Arc<dyn Provider>>,
    default_id: String,
}

impl std::fmt::Debug for ProviderRegistry {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ProviderRegistry")
            .field("default_id", &self.default_id)
            .field("providers", &self.providers.len())
            .finish()
    }
}

impl ProviderRegistry {
    pub fn from_configs(configs: &[ProviderConfig]) -> Result<Self> {
        let mut providers: Vec<Arc<dyn Provider>> = Vec::new();
        for config in configs {
            let provider: Arc<dyn Provider> = match config.kind {
                ProviderKind::OpenAi | ProviderKind::Responses => {
                    Arc::new(OpenAiProvider::new(config)?)
                }
                ProviderKind::Anthropic => Arc::new(AnthropicProvider::new(config)?),
            };
            providers.push(provider);
        }
        Self::from_providers(
            providers,
            configs
                .iter()
                .find(|item| item.default)
                .map(|item| item.id.clone()),
        )
    }

    pub fn from_providers(
        providers: Vec<Arc<dyn Provider>>,
        default_id: Option<String>,
    ) -> Result<Self> {
        if providers.is_empty() {
            return Err(Error::Config("at least one provider is required".into()));
        }
        let default_id = match default_id {
            Some(id) if providers.iter().any(|provider| provider.id() == id) => id,
            Some(id) => {
                return Err(Error::Config(format!(
                    "default provider {id} is not registered"
                )))
            }
            None => providers[0].id().to_string(),
        };
        Ok(Self {
            providers,
            default_id,
        })
    }

    pub fn get(&self, id: &str) -> Result<Arc<dyn Provider>> {
        self.providers
            .iter()
            .find(|provider| provider.id() == id)
            .cloned()
            .ok_or_else(|| Error::NotFound(format!("provider {id}")))
    }

    pub fn default_provider(&self) -> Result<Arc<dyn Provider>> {
        self.providers
            .iter()
            .find(|provider| provider.id() == self.default_id)
            .cloned()
            .ok_or_else(|| Error::Config("Configure a model provider first".into()))
    }

    pub fn list(&self) -> Vec<ProviderInfo> {
        self.providers
            .iter()
            .map(|provider| ProviderInfo {
                id: provider.id().to_string(),
                kind: provider.kind(),
                default: provider.id() == self.default_id,
                account_scope: provider.account_scope().map(str::to_owned),
            })
            .collect()
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct ProviderInfo {
    pub id: String,
    pub kind: ProviderKind,
    pub default: bool,
    pub account_scope: Option<String>,
}
