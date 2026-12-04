use super::*;
use axum::{
    extract::{Form, Query},
    routing::{get, post},
    Json, Router,
};
use std::time::Duration;
use zf_core::RunStatus;

#[test]
fn break_reminder_runs_once_per_window_at_three_hours() {
    let reminder = BreakReminder::default();
    let opened = Instant::now();
    reminder.opened_at.set(opened).unwrap();
    let due = opened + Duration::from_secs(10_800);
    assert_eq!(reminder.remaining_ms(opened, false), Some(10_800_000));
    assert_eq!(
        reminder.remaining_ms(due - Duration::from_nanos(1), true),
        Some(1)
    );
    assert_eq!(reminder.remaining_ms(due, false), Some(0));
    assert_eq!(reminder.remaining_ms(due, false), Some(0));
    assert_eq!(reminder.remaining_ms(due, true), None);
    assert_eq!(
        reminder.remaining_ms(due + Duration::from_secs(60), false),
        None
    );
    assert_eq!(
        BreakReminder::default().remaining_ms(due, false),
        Some(10_800_000)
    );
}

#[tokio::test]
async fn community_coding_uses_account_models_and_approval() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path();
    let key = uuid::Uuid::new_v4().to_string();
    let token = key.clone();
    let cat_key = key.clone();
    let relay_key = key.clone();
    let mock = Router::new().route("/api/auth.asp",post(move || async move {
        ([("set-cookie","session=fixture; Path=/; HttpOnly")],Json(json!({"success":true,"data":{"user":{"id":17,"user_group":"member"},"agent_api_key":token}})))
    })).route("/api/agent_api.asp",get(move |Query(fields):Query<BTreeMap<String,String>>| async move {
        assert_eq!(fields["key"],cat_key);
        Json(json!({"success":false,"message":"fixture legacy catalog server"}))
    })).route("/api/zf_models_config.json",get(|headers:axum::http::HeaderMap,Query(fields):Query<BTreeMap<String,String>>| async move {
        assert!(fields.is_empty());
        assert!(!headers.contains_key("cookie"));
        Json(json!({"models":[
            {"id":"line-id","name":"Fixture","modelIds":[{"id":"default"},{"id":"coding/v2"}],"apiUrl":"https://example.invalid/ignored"},
            {"model":"offline","enabled":false},{"model":"direct","keyRef":"user"},{"model":"picture","category":"image"}
        ]}))
    })).route("/api/user.asp", get(||async{Json(json!({"success":true,"data":{"checked_today":true,"points":9}}))})
        .post(|Form(fields): Form<BTreeMap<String,String>>|async move {assert_eq!(fields["a"],"checkin");Json(json!({"success":true}))}))
    .route("/api/zf_models_relay.asp",post(move |headers: axum::http::HeaderMap, Query(fields):Query<BTreeMap<String,String>>, Json(body):Json<Value>| async move {
        assert_eq!(fields["model"],"default");
        assert_eq!(headers["x-zf-key"],relay_key);
        assert_eq!(headers["x-zf-user"],"17");
        assert!(!headers.contains_key("cookie"));
        assert_eq!(body["model"],"coding/v2");
        assert_eq!(body["stream"], true);
        assert!(body["tools"].as_array().unwrap().iter().any(|tool|tool["function"]["name"] == "fs_write"));
        let messages = body["messages"].as_array().unwrap();
        assert!(messages.iter().any(|m| m["content"].as_str().is_some_and(|s|s.contains("Prefer Rust"))));
        let (delta, finish) = if messages.last().unwrap()["role"] == "tool" {
            assert!(messages.iter().any(|m|m["tool_calls"][0]["function"]["name"]=="fs_write"));
            (json!({"content":"fixture done"}), "stop")
        } else {
            (json!({"tool_calls":[{"index":0,"id":"edit","type":"function","function":{"name":"fs_write","arguments":json!({"path":"sample.rs","content":"fn main() {}"}).to_string()}}]}), "tool_calls")
        };
        let start = json!({"choices":[{"index":0,"delta":delta}]});
        let end = json!({"choices":[{"index":0,"delta":{},"finish_reason":finish}]});
        ([("content-type", "text/event-stream")], format!("data: {start}\n\ndata: {end}\n\ndata: [DONE]\n\n"))
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut account = Community::new(base.into()).unwrap();
    account.test_site(
        reqwest::Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap(),
    );
    let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let mut config = Config::default();
    config.policy.workspace_root = base.into();
    config.policy.allow_write = true;
    config.storage.data_dir = base.into();
    config.providers.push(ProviderConfig {
        id: "personal".into(),
        model: "private".into(),
        base_url: "https://example.invalid".into(),
        api_key_env: Some("ZF_TEST_UNUSED_COMMUNITY".into()),
        ..Default::default()
    });
    let path = base.join("config.toml");
    fs::write(&path, toml::to_string(&config).unwrap()).unwrap();
    let desktop = DesktopRpc {
        studio: Studio::new(path.clone(), base),
        config,
        config_path: path,
        kernel: Mutex::new(None),
        keys: Mutex::default(),
        community: Mutex::new(account),
        chatgpt: Arc::new(Mutex::new(
            crate::chatgpt_oauth::ChatGptAuth::new(base).unwrap(),
        )),
        break_reminder: BreakReminder::default(),
        activity: None,
        reset_requested: AtomicBool::new(false),
        reset_gate: RwLock::new(()),
        proxy: None,
        plugin_market: crate::plugin_market::PluginMarket::default(),
    };
    assert_eq!(
        desktop
            .account_request("desktop.status", Value::Null)
            .await
            .unwrap()["ready"],
        false
    );
    let rpc = |method: &'static str, params| desktop.account_request(method, params);
    rpc(
        "community.login",
        json!({"username":"example","password":"example"}),
    )
    .await
    .unwrap();
    let profile = rpc("community.profile", Value::Null).await.unwrap();
    assert_eq!(profile["models"].as_array().unwrap().len(), 2);
    assert_eq!(profile["catalog_source"], "public");
    assert!(!profile.to_string().contains(&key));
    rpc("community.checkin", Value::Null).await.unwrap();
    rpc("community.refresh", Value::Null).await.unwrap();
    assert_eq!(
        rpc("community.profile", Value::Null).await.unwrap()["stats"]["points"],
        9
    );
    let prefs =
        json!({"display_name":"Lin","default_model":"coding/v2","instructions":"Prefer Rust"});
    rpc("community.saveProfile", prefs.clone()).await.unwrap();
    let handler = desktop.kernel.lock().await.clone().unwrap();
    let kernel = handler.kernel();
    let session = kernel
        .create_session("fixture".into(), json!({"project_id":"demo"}))
        .unwrap();
    let run = kernel
        .start_run(
            &session.id,
            "write the sample".into(),
            zf_core::RunOptions {
                stream: true,
                ..Default::default()
            },
        )
        .unwrap();
    let approval = tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            if let Some(a) = kernel
                .storage()
                .list_pending_approvals(&run.id)
                .unwrap()
                .pop()
            {
                break a;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();
    assert!(!base.join("sample.rs").exists());
    kernel.resolve_approval(&approval.id, true).unwrap();
    let done = kernel
        .wait_for_run(&run.id, Duration::from_secs(6))
        .await
        .unwrap();
    assert_eq!(done.status, RunStatus::Completed, "{:?}", done.error);
    assert_eq!(done.output.as_deref(), Some("fixture done"));
    assert_eq!(
        fs::read_to_string(base.join("sample.rs")).unwrap(),
        "fn main() {}"
    );
    let rows = kernel.storage().project_activity().unwrap();
    assert_eq!(rows[0]["project"], "demo");
    assert_eq!(rows[0]["calls"], 1);
    let previous = kernel.providers().get(PROVIDER).unwrap();
    rpc("community.logout", Value::Null).await.unwrap();
    assert!(previous.complete(Default::default()).await.is_err());
    assert!(kernel.providers().get(PROVIDER).is_err());
    rpc(
        "community.login",
        json!({"username":"example","password":"example"}),
    )
    .await
    .unwrap();
    assert_eq!(
        rpc("community.profile", Value::Null).await.unwrap()["preferences"],
        prefs
    );
    server.abort();
}
