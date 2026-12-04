use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::json;
use zf_core::{
    CompletionRequest, CompletionResponse, Config, FinishReason, Message, ProviderKind, Result,
    RunStatus, ToolCall, Usage,
};
use zf_kernel::Kernel;
use zf_providers::{Provider, ProviderRegistry};

struct MockProvider {
    responses: Mutex<Vec<CompletionResponse>>,
    requests: Mutex<Vec<CompletionRequest>>,
}

#[async_trait]
impl Provider for MockProvider {
    fn id(&self) -> &str {
        "mock"
    }

    fn kind(&self) -> ProviderKind {
        ProviderKind::OpenAi
    }

    async fn complete(&self, request: CompletionRequest) -> Result<CompletionResponse> {
        self.requests.lock().unwrap().push(request);
        let response = self.responses.lock().unwrap().remove(0);
        Ok(response)
    }
}

fn response(message: Message) -> CompletionResponse {
    let finish_reason = if message.tool_calls.is_empty() {
        FinishReason::Stop
    } else {
        FinishReason::ToolCalls
    };
    CompletionResponse {
        message,
        usage: Usage {
            input_tokens: 10,
            output_tokens: 5,
        },
        finish_reason,
    }
}

fn kernel(
    directory: &tempfile::TempDir,
    responses: Vec<CompletionResponse>,
    allow_write: bool,
) -> (Arc<Kernel>, String) {
    let workspace = directory.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let mut config = Config::default();
    config.storage.data_dir = directory.path().join("data");
    config.policy.workspace_root = workspace;
    config.policy.allow_write = allow_write;
    let provider = Arc::new(MockProvider {
        responses: Mutex::new(responses),
        requests: Mutex::new(Vec::new()),
    });
    let registry = ProviderRegistry::from_providers(vec![provider], Some("mock".into())).unwrap();
    let kernel = Kernel::from_registry(config, registry).unwrap();
    let session = kernel.create_session("test".into(), json!({})).unwrap();
    (kernel, session.id)
}

#[tokio::test]
async fn chat_rejects_unadvertised_workspace_calls_and_does_not_load_local_skills() {
    use std::time::Duration;
    use zf_core::{RunOptions, SessionMode, EVENT_TOOL_APPROVAL_REQUIRED};

    let directory = tempfile::tempdir().unwrap();
    let calls = [
        "fs.list",
        "fs.read",
        "fs.write",
        "fs.patch.preview",
        "fs.patch.apply",
        "process.exec",
    ]
    .into_iter()
    .enumerate()
    .map(|(index, name)| ToolCall {
        id: index.to_string(),
        name: name.into(),
        arguments: json!({"path":"mode-fixture.txt","content":"blocked"}),
    })
    .collect();
    let (kernel, old) = kernel(
        &directory,
        vec![
            response(Message::assistant("", calls)),
            response(Message::assistant("No workspace activity.", vec![])),
        ],
        true,
    );
    assert_eq!(
        kernel.storage().get_session(&old).unwrap().mode(),
        SessionMode::Work
    );
    let chat = kernel
        .create_session("Chat".into(), json!({"conversation_mode":"chat"}))
        .unwrap();
    let run = kernel
        .start_run(
            &chat.id,
            "fixture only".into(),
            RunOptions {
                skills: vec!["workspace-skill".into()],
                canvas_interactions: true,
                ..Default::default()
            },
        )
        .unwrap();
    assert!(run.options.skills.is_empty());
    assert!(!run.options.canvas_interactions);
    let finished = kernel
        .wait_for_run(&run.id, Duration::from_secs(5))
        .await
        .unwrap();
    assert_eq!(finished.status, RunStatus::Completed);
    let results = finished
        .messages
        .iter()
        .filter(|message| message.role == zf_core::Role::Tool)
        .collect::<Vec<_>>();
    assert_eq!(results.len(), 6);
    assert!(results
        .iter()
        .all(|message| message.content.contains("unavailable in Chat mode")));
    assert!(!kernel
        .storage()
        .list_events(&run.id, 0, 100)
        .unwrap()
        .iter()
        .any(|event| event.kind == EVENT_TOOL_APPROVAL_REQUIRED));
    assert!(!directory.path().join("workspace/mode-fixture.txt").exists());
}

#[tokio::test]
async fn assistant_rename_uses_only_the_current_explicit_user_grant() {
    use std::time::Duration;
    use zf_core::{AssistantRename, RunOptions};

    let directory = tempfile::tempdir().unwrap();
    let edit = |id: &str, name: &str| ToolCall {
        id: id.into(),
        name: "agent.name.ed".into(),
        arguments: json!({"name":name}),
    };
    let (kernel, id) = kernel(
        &directory,
        vec![
            response(Message::assistant("", vec![edit("unguarded", "篡改")])),
            response(Message::assistant("未修改。", vec![])),
            response(Message::assistant(
                "",
                vec![
                    edit("wrong", "篡改"),
                    edit("right", "小岚"),
                    edit("replay", "小岚"),
                ],
            )),
            response(Message::assistant("我的名字是小岚。", vec![])),
        ],
        false,
    );
    let profile = kernel.storage().finish_assistant_onboarding(None).unwrap();
    assert!(profile.pending);
    let unguarded = kernel
        .start_run(
            &id,
            "讨论怎么给小说人物改名".into(),
            RunOptions {
                assistant_rename: Some(AssistantRename::Request),
                ..Default::default()
            },
        )
        .unwrap();
    kernel
        .wait_for_run(&unguarded.id, Duration::from_secs(5))
        .await
        .unwrap();
    assert!(kernel.storage().assistant_profile().unwrap().name.is_none());
    let approved = kernel
        .start_run(
            &id,
            "以后叫你「小岚」".into(),
            RunOptions {
                assistant_rename: Some(AssistantRename::Request),
                ..Default::default()
            },
        )
        .unwrap();
    kernel
        .wait_for_run(&approved.id, Duration::from_secs(5))
        .await
        .unwrap();
    let events = kernel.storage().list_events(&approved.id, 0, 100).unwrap();
    let outcomes: Vec<_> = events
        .iter()
        .filter(|event| event.kind == "tool.finished")
        .map(|event| event.payload["ok"].as_bool().unwrap())
        .collect();
    assert_eq!(outcomes, [false, true, false]);
    let renamed = kernel.storage().assistant_profile().unwrap();
    assert_eq!(renamed.name.as_deref(), Some("小岚"));
    assert!(!renamed.pending);
    assert!(kernel
        .storage()
        .set_assistant_name(Some("另一个名字"), Some(profile.revision))
        .is_err());
}

#[tokio::test]
async fn workspace_skill_and_approved_write_complete_with_diff_and_artifact_events() {
    let directory = tempfile::tempdir().unwrap();
    let workspace = directory.path().join("workspace");
    std::fs::create_dir_all(workspace.join(".agents/skills/review-fixture")).unwrap();
    std::fs::write(
        workspace.join(".agents/skills/review-fixture/SKILL.md"),
        "When changing a file, retain an explicit reviewable diff.",
    )
    .unwrap();
    let mut config = Config::default();
    config.storage.data_dir = directory.path().join("data");
    config.policy.workspace_root = workspace.clone();
    config.policy.allow_write = true;
    let provider = Arc::new(MockProvider {
        responses: Mutex::new(vec![
            response(Message::assistant(
                "",
                vec![ToolCall {
                    id: "write-1".into(),
                    name: "fs.write".into(),
                    arguments: json!({
                        "path": "artifact.txt",
                        "content": "generated fixture artifact\n"
                    }),
                }],
            )),
            response(Message::assistant("Artifact written.", vec![])),
        ]),
        requests: Mutex::new(Vec::new()),
    });
    let registry =
        ProviderRegistry::from_providers(vec![provider.clone()], Some("mock".into())).unwrap();
    let kernel = Kernel::from_registry(config, registry).unwrap();
    let session = kernel
        .create_session("tool acceptance".into(), json!({}))
        .unwrap();
    let run = kernel
        .start_run(
            &session.id,
            "Create a small text artifact.".into(),
            zf_core::RunOptions {
                skills: vec!["review-fixture".into()],
                ..Default::default()
            },
        )
        .unwrap();

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    let approval = loop {
        if let Some(approval) = kernel
            .storage()
            .list_pending_approvals(&run.id)
            .unwrap()
            .first()
        {
            break approval.clone();
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "write approval was not requested"
        );
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    };
    assert!(approval.arguments["preview"]["diff"]
        .as_str()
        .unwrap()
        .contains("+generated fixture artifact"));
    assert!(approval.arguments.get("content").is_none());
    assert!(!workspace.join("artifact.txt").exists());

    kernel.resolve_approval(&approval.id, true).unwrap();
    let completed = kernel
        .wait_for_run(&run.id, std::time::Duration::from_secs(5))
        .await
        .unwrap();
    assert_eq!(completed.status, RunStatus::Completed);
    assert_eq!(
        std::fs::read_to_string(workspace.join("artifact.txt")).unwrap(),
        "generated fixture artifact\n"
    );
    let requested = provider.requests.lock().unwrap();
    assert!(requested[0].messages.iter().any(|message| {
        message.role == zf_core::Role::System
            && message.content.contains("review-fixture")
            && message
                .content
                .contains("retain an explicit reviewable diff")
    }));
    let events = kernel.storage().list_events(&run.id, 0, 100).unwrap();
    let finished = events
        .iter()
        .find(|event| event.kind == "tool.finished" && event.payload["name"] == "fs.write")
        .unwrap();
    assert!(finished.payload["ok"].as_bool().unwrap());
    assert_eq!(finished.payload["result"]["kind"], "artifact");
    assert!(finished.payload["result"]["diff"]
        .as_str()
        .unwrap()
        .contains("+generated fixture artifact"));
}

#[tokio::test]
async fn agent_loop_executes_tool_and_persists_events() {
    let directory = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(directory.path().join("workspace")).unwrap();
    std::fs::write(directory.path().join("workspace/hello.txt"), "hello").unwrap();
    let (kernel, session_id) = kernel(
        &directory,
        vec![
            response(Message::assistant(
                "",
                vec![ToolCall {
                    id: "call-1".into(),
                    name: "fs.list".into(),
                    arguments: json!({"path": "."}),
                }],
            )),
            response(Message::assistant("done", vec![])),
        ],
        false,
    );
    let run = kernel
        .start_run(&session_id, "list files".into(), Default::default())
        .unwrap();
    let completed = kernel
        .wait_for_run(&run.id, std::time::Duration::from_secs(5))
        .await
        .unwrap();
    assert_eq!(completed.status, RunStatus::Completed);
    assert_eq!(completed.output.as_deref(), Some("done"));
    let events = kernel.storage().list_events(&run.id, 0, 100).unwrap();
    assert!(events.iter().any(|event| event.kind == "tool.finished"));
    assert!(events.iter().any(|event| event.kind == "model.message"));
}

#[tokio::test]
async fn denied_write_approval_does_not_touch_the_file() {
    let directory = tempfile::tempdir().unwrap();
    let (kernel, session_id) = kernel(
        &directory,
        vec![
            response(Message::assistant(
                "",
                vec![ToolCall {
                    id: "call-write".into(),
                    name: "fs.write".into(),
                    arguments: json!({"path": "blocked.txt", "content": "nope"}),
                }],
            )),
            response(Message::assistant("recovered", vec![])),
        ],
        true,
    );
    let run = kernel
        .start_run(&session_id, "write a file".into(), Default::default())
        .unwrap();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
    let approval = loop {
        let pending = kernel.storage().list_pending_approvals(&run.id).unwrap();
        if let Some(approval) = pending.first() {
            break approval.clone();
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "approval was not requested"
        );
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    };
    kernel.resolve_approval(&approval.id, false).unwrap();
    let completed = kernel
        .wait_for_run(&run.id, std::time::Duration::from_secs(5))
        .await
        .unwrap();
    assert_eq!(completed.status, RunStatus::Completed);
    assert_eq!(completed.output.as_deref(), Some("recovered"));
    assert!(!directory.path().join("workspace/blocked.txt").exists());
}

#[tokio::test]
async fn cancelling_during_an_approval_wait_cancels_the_run() {
    let directory = tempfile::tempdir().unwrap();
    let (kernel, session_id) = kernel(
        &directory,
        vec![response(Message::assistant(
            "",
            vec![
                ToolCall {
                    id: "call-write".into(),
                    name: "fs.write".into(),
                    arguments: json!({"path": "blocked.txt", "content": "nope"}),
                },
                ToolCall {
                    id: "call-done".into(),
                    name: "task.complete".into(),
                    arguments: json!({"result": "wrote the file"}),
                },
            ],
        ))],
        true,
    );
    let run = kernel
        .start_run(&session_id, "write a file".into(), Default::default())
        .unwrap();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
    while kernel
        .storage()
        .list_pending_approvals(&run.id)
        .unwrap()
        .is_empty()
    {
        assert!(
            tokio::time::Instant::now() < deadline,
            "approval was not requested"
        );
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert!(kernel.cancel_run(&run.id).unwrap());
    let finished = kernel
        .wait_for_run(&run.id, std::time::Duration::from_secs(5))
        .await
        .unwrap();
    assert_eq!(finished.status, RunStatus::Cancelled);
    assert_eq!(finished.output, None);
}

#[tokio::test]
async fn desktop_timestamps_only_decorate_outbound_user_messages() {
    use chrono::{FixedOffset, SecondsFormat};
    use std::time::Duration;
    use zf_core::{Role, RunOptions};

    let directory = tempfile::tempdir().unwrap();
    let mut config = Config::default();
    config.storage.data_dir = directory.path().join("data");
    config.policy.workspace_root = directory.path().to_path_buf();
    let provider = Arc::new(MockProvider {
        responses: Mutex::new(vec![response(Message::assistant("ok", vec![])); 4]),
        requests: Mutex::new(Vec::new()),
    });
    let registry = ProviderRegistry::from_providers(vec![provider.clone()], None).unwrap();
    let kernel = Kernel::from_registry(config, registry).unwrap();
    let session = kernel
        .create_session("timestamps".into(), json!({}))
        .unwrap();
    let mut runs = Vec::new();
    for (input, offset) in [
        ("older message", None),
        ("first prompt", Some(330)),
        ("second prompt", Some(-240)),
        ("turned off", None),
    ] {
        let run = kernel
            .start_run(
                &session.id,
                input.into(),
                RunOptions {
                    local_time_offset_minutes: offset,
                    ..RunOptions::default()
                },
            )
            .unwrap();
        let completed = kernel
            .wait_for_run(&run.id, Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(completed.status, RunStatus::Completed);
        assert_eq!(completed.input, input);
        assert!(!completed
            .messages
            .iter()
            .any(|message| message.content.contains("[Local time at send:")));
        runs.push(completed);
    }
    assert!(kernel
        .start_run(
            &session.id,
            "invalid".into(),
            RunOptions {
                local_time_offset_minutes: Some(1440),
                ..RunOptions::default()
            }
        )
        .is_err());

    let decorate = |run: &zf_core::Run, offset| {
        let time = run
            .created_at
            .with_timezone(&FixedOffset::east_opt(offset).unwrap());
        format!(
            "{}\n\n[Local time at send: {}]",
            run.input,
            time.to_rfc3339_opts(SecondsFormat::Secs, false)
        )
    };
    let first = decorate(&runs[1], 330 * 60);
    let second = decorate(&runs[2], -240 * 60);
    let requests = provider.requests.lock().unwrap();
    let users = |index: usize| {
        requests[index]
            .messages
            .iter()
            .filter(|message| message.role == Role::User)
            .map(|message| message.content.as_str())
            .collect::<Vec<_>>()
    };
    assert_eq!(users(0), ["older message"]);
    assert_eq!(users(1), ["older message", &first]);
    assert_eq!(users(2), ["older message", &first, &second]);
    assert_eq!(
        users(3),
        [
            "older message",
            "first prompt",
            "second prompt",
            "turned off"
        ]
    );
    assert!(!requests[2].messages.iter().any(|message| {
        message.role != Role::User && message.content.contains("[Local time at send:")
    }));
}
