# Sign in with ChatGPT

Vesper's Windows desktop client follows OpenAI's open-source Sign in with ChatGPT (SIWC) token-sharing example. It uses the public dynamic-registration client ID, opens the system browser, binds a random loopback callback, validates state and PKCE, and validates the returned ID token before storing an account.

The initial authorization requests these scopes:

```text
openid profile email offline_access resource.invoke chatgpt.tokens.use.direct
```

Credential storage is local to the current Windows user and protected with DPAPI. The UI only receives account and model metadata. Tokens are not returned over JSON-RPC or written to application logs. Signing out clears local tokens and the cached model catalog, and attempts issuer revocation. The local account registration can be reused to sign in again.

After OpenAI grants both `resource.invoke` and `chatgpt.tokens.use.direct`, Vesper reads the active account's visible models from the official `/v1/models` endpoint. Inference uses `/v1/responses` with `stream: true` and `store: false`. Model choices stay bound to the active account and do not fall back to an API key. OpenAI determines account eligibility and available usage.

Local tests use a mock issuer, a test-only signing key under `crates/zf-desktop/tests/fixtures/`, and mock model and Responses endpoints. The desktop smoke test checks package startup, the account interface, and model selection with fixtures. The official model catalog was also checked with an existing grant. A new real ChatGPT authorization and real plan inference were outside this release's tests.

[OpenAI Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) · [Models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)
