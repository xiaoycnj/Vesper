use std::{path::Path, sync::Arc};

mod legacy;
pub use legacy::{ImportReport, LegacyMessage};

use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use zf_core::{
    validate_assistant_name, Approval, ApprovalStatus, AssistantProfile, Error, KernelEvent,
    Result, Run, RunOptions, RunStatus, Session,
};

#[derive(Clone)]
pub struct Storage {
    connection: Arc<std::sync::Mutex<Connection>>,
}

#[derive(Debug, Clone)]
pub struct AuditRecord {
    pub run_id: Option<String>,
    pub tool_call_id: Option<String>,
    pub tool_name: String,
    pub allowed: bool,
    pub approved: bool,
    pub duration_ms: i64,
    pub result: String,
    pub error: Option<String>,
}

impl std::fmt::Debug for Storage {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("Storage").finish_non_exhaustive()
    }
}

impl Storage {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref();
        if let Some(parent) = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
        {
            std::fs::create_dir_all(parent)?;
        }
        let connection = Connection::open(path).map_err(storage_error)?;
        connection
            .pragma_update(None, "journal_mode", "WAL")
            .map_err(storage_error)?;
        connection
            .pragma_update(None, "foreign_keys", "ON")
            .map_err(storage_error)?;
        connection
            .busy_timeout(std::time::Duration::from_secs(5))
            .map_err(storage_error)?;
        let storage = Self {
            connection: Arc::new(std::sync::Mutex::new(connection)),
        };
        storage.migrate()?;
        Ok(storage)
    }

    fn migrate(&self) -> Result<()> {
        let connection = self.lock();
        connection
            .execute_batch(
                r#"
                CREATE TABLE IF NOT EXISTS sessions (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    metadata TEXT NOT NULL DEFAULT '{}'
                );

                CREATE TABLE IF NOT EXISTS runs (
                    id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                    status TEXT NOT NULL,
                    input TEXT NOT NULL,
                    output TEXT,
                    error TEXT,
                    created_at TEXT NOT NULL,
                    started_at TEXT,
                    finished_at TEXT,
                    messages TEXT NOT NULL DEFAULT '[]',
                    options TEXT NOT NULL DEFAULT '{}'
                );
                CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id, created_at);
                CREATE TABLE IF NOT EXISTS run_reviews (
                    run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
                    verdict TEXT NOT NULL CHECK (verdict IN ('accepted','needs_changes')),
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS legacy_messages (
                    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                    id TEXT NOT NULL,
                    role TEXT NOT NULL,
                    content TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    model TEXT,
                    parent TEXT,
                    archive INTEGER NOT NULL,
                    ordinal INTEGER NOT NULL,
                    PRIMARY KEY(session_id,id)
                );
                CREATE INDEX IF NOT EXISTS legacy_messages_order ON legacy_messages(session_id,created_at,archive,ordinal);
                CREATE TABLE IF NOT EXISTS legacy_canvas (id INTEGER PRIMARY KEY, document TEXT NOT NULL);

                CREATE TABLE IF NOT EXISTS assistant_profile (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    name TEXT,
                    onboarded INTEGER NOT NULL DEFAULT 0,
                    pending INTEGER NOT NULL DEFAULT 0,
                    revision INTEGER NOT NULL DEFAULT 0
                );
                INSERT OR IGNORE INTO assistant_profile (id) VALUES (1);

                CREATE TABLE IF NOT EXISTS events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    event_id TEXT NOT NULL UNIQUE,
                    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                    run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
                    seq INTEGER NOT NULL,
                    kind TEXT NOT NULL,
                    payload TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    UNIQUE(run_id, seq)
                );
                CREATE INDEX IF NOT EXISTS idx_events_run ON events(run_id, seq);

                CREATE TABLE IF NOT EXISTS approvals (
                    id TEXT PRIMARY KEY,
                    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
                    tool_call_id TEXT NOT NULL,
                    tool_name TEXT NOT NULL,
                    arguments TEXT NOT NULL,
                    status TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    resolved_at TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_approvals_run ON approvals(run_id, status);

                CREATE TABLE IF NOT EXISTS audit (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    created_at TEXT NOT NULL,
                    run_id TEXT,
                    tool_call_id TEXT,
                    tool_name TEXT NOT NULL,
                    allowed INTEGER NOT NULL,
                    approved INTEGER NOT NULL,
                    duration_ms INTEGER NOT NULL,
                    result TEXT NOT NULL,
                    error TEXT
                );
                "#,
            )
            .map_err(storage_error)?;
        Ok(())
    }

    pub fn create_session(&self, title: String, metadata: Value) -> Result<Session> {
        let now = Utc::now();
        let session = Session {
            id: uuid::Uuid::new_v4().to_string(),
            title,
            created_at: now,
            updated_at: now,
            metadata,
        };
        let connection = self.lock();
        connection
            .execute(
                "INSERT INTO sessions (id, title, created_at, updated_at, metadata)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    session.id,
                    session.title,
                    session.created_at.to_rfc3339(),
                    session.updated_at.to_rfc3339(),
                    serde_json::to_string(&session.metadata)?
                ],
            )
            .map_err(storage_error)?;
        Ok(session)
    }

    pub fn get_session(&self, id: &str) -> Result<Session> {
        let connection = self.lock();
        connection
            .query_row(
                "SELECT id, title, created_at, updated_at, metadata
                 FROM sessions WHERE id = ?1",
                [id],
                row_to_session,
            )
            .optional()
            .map_err(storage_error)?
            .ok_or_else(|| Error::NotFound(format!("session {id}")))
    }

    pub fn list_sessions(&self, limit: i64, offset: i64) -> Result<Vec<Session>> {
        let connection = self.lock();
        let mut statement = connection
            .prepare(
                "SELECT id, title, created_at, updated_at, metadata
                 FROM sessions ORDER BY updated_at DESC LIMIT ?1 OFFSET ?2",
            )
            .map_err(storage_error)?;
        let rows = statement
            .query_map(params![limit, offset], row_to_session)
            .map_err(storage_error)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(storage_error)
    }

    pub fn reset_assistant_profile(&self) -> Result<()> {
        self.lock().execute(
            "UPDATE assistant_profile SET name = NULL, onboarded = 0, pending = 0, revision = revision + 1 WHERE id = 1",
            [],
        ).map_err(storage_error)?;
        Ok(())
    }

    pub fn assistant_profile(&self) -> Result<AssistantProfile> {
        self.lock()
            .query_row(
                "SELECT name, pending, revision FROM assistant_profile WHERE id = 1",
                [],
                |row| {
                    Ok(AssistantProfile {
                        name: row.get(0)?,
                        pending: row.get(1)?,
                        revision: row.get(2)?,
                    })
                },
            )
            .map_err(storage_error)
    }

    pub fn finish_assistant_onboarding(&self, name: Option<&str>) -> Result<AssistantProfile> {
        let name = name.map(validate_assistant_name).transpose()?;
        self.lock()
            .execute(
                "UPDATE assistant_profile SET name = ?1, onboarded = 1, pending = ?2,
                revision = revision + 1 WHERE id = 1 AND onboarded = 0",
                params![name, name.is_none()],
            )
            .map_err(storage_error)?;
        self.assistant_profile()
    }

    pub fn dismiss_assistant_onboarding(&self) -> Result<AssistantProfile> {
        self.lock().execute(
            "UPDATE assistant_profile SET pending = 0, revision = revision + 1 WHERE id = 1 AND pending = 1",
            [],
        ).map_err(storage_error)?;
        self.assistant_profile()
    }

    pub fn set_assistant_name(
        &self,
        name: Option<&str>,
        revision: Option<i64>,
    ) -> Result<AssistantProfile> {
        let name = name.map(validate_assistant_name).transpose()?;
        self.lock()
            .query_row(
                "UPDATE assistant_profile SET name = ?1, onboarded = 1, pending = 0,
                revision = revision + 1 WHERE id = 1 AND (?2 IS NULL OR revision = ?2)
                RETURNING name, pending, revision",
                params![name, revision],
                |row| {
                    Ok(AssistantProfile {
                        name: row.get(0)?,
                        pending: row.get(1)?,
                        revision: row.get(2)?,
                    })
                },
            )
            .optional()
            .map_err(storage_error)?
            .ok_or_else(|| Error::PolicyDenied("assistantNameChanged".into()))
    }

    pub fn canvas_snapshot(&self) -> Result<Value> {
        let connection = self.lock();
        let mut sessions = connection
            .prepare(
                "SELECT s.id, s.title, s.created_at, s.updated_at, s.metadata,
                    EXISTS(SELECT 1 FROM runs WHERE session_id = s.id)
                    OR EXISTS(SELECT 1 FROM legacy_messages WHERE session_id = s.id),
                    (SELECT json_extract(options, '$.handoff_from') FROM runs
                      WHERE session_id = s.id AND json_extract(options, '$.handoff_from') IS NOT NULL
                      ORDER BY created_at DESC LIMIT 1)
             FROM sessions s ORDER BY s.updated_at DESC",
            )
            .map_err(storage_error)?;
        let sessions = sessions
            .query_map([], |row| {
                Ok((
                    row_to_session(row)?,
                    row.get::<_, bool>(5)?,
                    row.get::<_, Option<String>>(6)?,
                ))
            })
            .map_err(storage_error)?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(storage_error)?;
        let mut runs = connection
            .prepare(
                "SELECT id, session_id, status, created_at
               FROM runs
              WHERE status IN ('queued','running','waiting_approval') OR finished_at > ?1
              ORDER BY created_at DESC",
            )
            .map_err(storage_error)?;
        let cutoff = (Utc::now() - chrono::Duration::seconds(45)).to_rfc3339();
        let runs = runs.query_map([cutoff], |row| {
            Ok(serde_json::json!({"id":row.get::<_,String>(0)?, "session_id":row.get::<_,String>(1)?,
                "status":row.get::<_,String>(2)?, "created_at":row.get::<_,String>(3)?}))
        }).map_err(storage_error)?
          .collect::<std::result::Result<Vec<_>, _>>().map_err(storage_error)?;
        Ok(serde_json::json!({
            "sessions":sessions.into_iter().map(|(session,has_messages,handoff_from)| serde_json::json!({"session":session,"has_messages":has_messages,"handoff_from":handoff_from})).collect::<Vec<_>>(),
            "runs":runs,
        }))
    }

    /// Summary rows for the dashboard. Chat content and tool arguments stay in storage.
    pub fn project_activity(&self) -> Result<Value> {
        let connection = self.lock();
        let mut stmt = connection.prepare(
            "WITH counts AS (
                SELECT session_id, count(*) AS runs, sum(status='completed') AS done,
                sum(status='waiting_approval') AS waiting, sum(status IN ('failed','timed_out')) AS failed,
                max(coalesce(finished_at,started_at,created_at)) AS latest
                FROM runs GROUP BY session_id
             ), tools AS (
                SELECT r.session_id, count(*) AS calls, sum(a.result='error') AS errors
                FROM audit a JOIN runs r ON r.id=a.run_id GROUP BY r.session_id
             )
             SELECT s.id,s.title,json_extract(s.metadata,'$.project_id'),json_extract(s.metadata,'$.team.codename'),
             json_extract(s.metadata,'$.team.team'),max(s.updated_at,coalesce(c.latest,s.updated_at)) AS latest,
             coalesce(c.runs,0),coalesce(c.done,0),coalesce(c.waiting,0),coalesce(c.failed,0),
             coalesce(t.calls,0),coalesce(t.errors,0),
             json_extract(s.metadata,'$.community_account_id'),
             json_extract(s.metadata,'$.provider_account_scope'),
             json_extract(s.metadata,'$.conversation_mode') FROM sessions s
             LEFT JOIN counts c ON c.session_id=s.id LEFT JOIN tools t ON t.session_id=s.id
             ORDER BY latest DESC,s.id"
        ).map_err(storage_error)?;
        let rows = stmt.query_map([], |row| Ok(serde_json::json!({
            "id":row.get::<_,String>(0)?, "title":row.get::<_,String>(1)?,
            "project":row.get::<_,Option<String>>(2)?, "member":row.get::<_,Option<String>>(3)?,
            "team":row.get::<_,Option<String>>(4)?, "updated":row.get::<_,String>(5)?,
            "runs":row.get::<_,i64>(6)?, "completed":row.get::<_,i64>(7)?, "waiting":row.get::<_,i64>(8)?,
            "failed":row.get::<_,i64>(9)?, "calls":row.get::<_,i64>(10)?, "errors":row.get::<_,i64>(11)?,
            "community_account_id":row.get::<_,Option<String>>(12)?,
            "provider_account_scope":row.get::<_,Option<String>>(13)?,
            "mode":row.get::<_,Option<String>>(14)?
        }))).map_err(storage_error)?;
        Ok(Value::Array(
            rows.collect::<rusqlite::Result<Vec<_>>>()
                .map_err(storage_error)?,
        ))
    }

    /// Active runs, recent runs and outstanding team reviews for the selected sessions.
    /// Excludes prompts, output, model settings, and approval arguments.
    pub fn project_supervision(&self, sessions: &[String]) -> Result<Value> {
        const PAGE: usize = 1000;
        if sessions.len() > 4000 || sessions.iter().any(|id| id.is_empty() || id.len() > 128) {
            return Err(Error::InvalidRequest("invalid supervision scope".into()));
        }
        let ids = serde_json::to_string(sessions)?;
        let connection = self.lock();
        let mut stmt = connection.prepare(
            "WITH scoped AS (SELECT DISTINCT value AS id FROM json_each(?1)),
             recent AS (
                SELECT (SELECT r.id FROM runs r WHERE r.session_id = s.id
                    ORDER BY r.created_at DESC, r.id DESC LIMIT 1) AS id FROM scoped s
             )
             SELECT r.id, r.session_id, r.status, r.created_at, r.started_at, r.finished_at,
                    json_extract(r.options, '$.handoff_from'),
                    CASE WHEN r.status = 'waiting_approval' THEN
                      (SELECT count(*) FROM approvals a WHERE a.run_id = r.id AND a.status = 'pending')
                    ELSE 0 END,
                    v.verdict
             FROM scoped s JOIN runs r ON r.session_id = s.id
             LEFT JOIN run_reviews v ON v.run_id = r.id
             WHERE r.status IN ('queued','running','waiting_approval') OR r.id IN recent OR
                   (r.status = 'completed' AND json_extract(r.options, '$.handoff_from') IS NOT NULL
                    AND (v.verdict IS NULL OR v.verdict = 'needs_changes'))
             ORDER BY CASE r.status WHEN 'waiting_approval' THEN 0 WHEN 'running' THEN 1
                WHEN 'queued' THEN 2 ELSE 3 END, r.created_at DESC, r.id DESC LIMIT ?2"
        ).map_err(storage_error)?;
        let mut rows = stmt.query_map(params![ids, PAGE as i64 + 1], |row| Ok(serde_json::json!({
            "id":row.get::<_,String>(0)?, "session_id":row.get::<_,String>(1)?,
            "status":row.get::<_,String>(2)?, "created_at":row.get::<_,String>(3)?,
            "started_at":row.get::<_,Option<String>>(4)?, "finished_at":row.get::<_,Option<String>>(5)?,
            "handoff_from":row.get::<_,Option<String>>(6)?, "pending":row.get::<_,i64>(7)?,
            "review":row.get::<_,Option<String>>(8)?
        }))).map_err(storage_error)?
            .collect::<rusqlite::Result<Vec<_>>>().map_err(storage_error)?;
        let truncated = rows.len() > PAGE;
        rows.truncate(PAGE);
        Ok(serde_json::json!({"runs":rows,"truncated":truncated}))
    }

    pub fn review_team_run(&self, id: &str, verdict: &str) -> Result<()> {
        if !matches!(verdict, "accepted" | "needs_changes") {
            return Err(Error::InvalidRequest("unknown review outcome".into()));
        }
        let changed = self
            .lock()
            .execute(
                "INSERT INTO run_reviews (run_id, verdict, updated_at)
             SELECT id, ?2, ?3 FROM runs
             WHERE id = ?1 AND status = 'completed'
               AND json_extract(options, '$.handoff_from') IS NOT NULL
             ON CONFLICT(run_id) DO UPDATE SET verdict = excluded.verdict,
               updated_at = excluded.updated_at",
                params![id, verdict, Utc::now().to_rfc3339()],
            )
            .map_err(storage_error)?;
        if changed == 0 {
            return Err(Error::InvalidRequest(
                "only completed team tasks can be reviewed".into(),
            ));
        }
        Ok(())
    }

    pub fn delete_session(&self, id: &str) -> Result<bool> {
        let connection = self.lock();
        let affected = connection
            .execute("DELETE FROM sessions WHERE id = ?1", [id])
            .map_err(storage_error)?;
        Ok(affected > 0)
    }

    pub fn create_run(&self, session_id: &str, input: String, options: RunOptions) -> Result<Run> {
        self.get_session(session_id)?;
        let now = Utc::now();
        let run = Run {
            id: uuid::Uuid::new_v4().to_string(),
            session_id: session_id.to_string(),
            status: RunStatus::Queued,
            input,
            output: None,
            error: None,
            created_at: now,
            started_at: None,
            finished_at: None,
            messages: Vec::new(),
            options,
        };
        let mut connection = self.lock();
        let transaction = connection.transaction().map_err(storage_error)?;
        let (existing_scope, existing_community): (Option<String>, Option<String>) = transaction
            .query_row(
                "SELECT json_extract(metadata, '$.provider_account_scope'),
                        json_extract(metadata, '$.community_account_id')
                 FROM sessions WHERE id = ?1",
                [session_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(storage_error)?
            .unwrap_or_default();
        if existing_community.is_some() && run.options.provider_account_scope.is_some() {
            return Err(Error::PolicyDenied("providerSessionAccount".into()));
        }
        match (
            existing_scope.as_deref(),
            run.options.provider_account_scope.as_deref(),
        ) {
            (Some(existing), Some(requested)) if existing != requested => {
                return Err(Error::PolicyDenied("providerSessionAccount".into()));
            }
            (Some(_), None) => {
                return Err(Error::PolicyDenied("providerSessionAccount".into()));
            }
            _ => {}
        }
        if let Some(account) = run.options.community_account_id.as_deref() {
            let changed = transaction
                .execute(
                    "UPDATE sessions SET metadata = json_set(
                     CASE WHEN json_type(metadata) = 'object' THEN metadata ELSE '{}' END,
                     '$.community_account_id', ?2)
                 WHERE id = ?1 AND (json_extract(metadata, '$.community_account_id') IS NULL
                     OR json_extract(metadata, '$.community_account_id') = ?2)",
                    params![session_id, account],
                )
                .map_err(storage_error)?;
            if changed == 0 {
                return Err(Error::PolicyDenied("communitySessionAccount".into()));
            }
        }
        if let Some(scope) = run.options.provider_account_scope.as_deref() {
            let changed = transaction
                .execute(
                    "UPDATE sessions SET metadata = json_set(
                     CASE WHEN json_type(metadata) = 'object' THEN metadata ELSE '{}' END,
                     '$.provider_account_scope', ?2)
                 WHERE id = ?1 AND (json_extract(metadata, '$.provider_account_scope') IS NULL
                     OR json_extract(metadata, '$.provider_account_scope') = ?2)",
                    params![session_id, scope],
                )
                .map_err(storage_error)?;
            if changed == 0 {
                return Err(Error::PolicyDenied("providerSessionAccount".into()));
            }
        }
        transaction
            .execute(
                "INSERT INTO runs
                 (id, session_id, status, input, output, error, created_at, started_at,
                  finished_at, messages, options)
                 VALUES (?1, ?2, ?3, ?4, NULL, NULL, ?5, NULL, NULL, '[]', ?6)",
                params![
                    run.id,
                    run.session_id,
                    status_text(run.status),
                    run.input,
                    run.created_at.to_rfc3339(),
                    serde_json::to_string(&run.options)?
                ],
            )
            .map_err(storage_error)?;
        transaction
            .execute(
                "UPDATE sessions SET updated_at = ?2 WHERE id = ?1",
                params![session_id, now.to_rfc3339()],
            )
            .map_err(storage_error)?;
        transaction.commit().map_err(storage_error)?;
        Ok(run)
    }

    pub fn bind_legacy_community_sessions(&self, provider: &str, account: &str) -> Result<()> {
        let mut connection = self.lock();
        let transaction = connection.transaction().map_err(storage_error)?;
        transaction
            .execute(
                "UPDATE sessions SET metadata = json_set(
                CASE WHEN json_type(metadata) = 'object' THEN metadata ELSE '{}' END,
                '$.community_account_id', ?2)
             WHERE json_extract(metadata, '$.community_account_id') IS NULL AND EXISTS (
                SELECT 1 FROM runs WHERE session_id = sessions.id
                AND json_extract(options, '$.provider_id') = ?1)",
                params![provider, account],
            )
            .map_err(storage_error)?;
        transaction
            .execute(
                "UPDATE runs SET options = json_set(options, '$.community_account_id', ?2)
             WHERE json_extract(options, '$.provider_id') = ?1
                AND json_extract(options, '$.community_account_id') IS NULL
                AND EXISTS (SELECT 1 FROM sessions WHERE id = runs.session_id
                AND json_extract(metadata, '$.community_account_id') = ?2)",
                params![provider, account],
            )
            .map_err(storage_error)?;
        transaction.commit().map_err(storage_error)
    }

    pub fn get_run(&self, id: &str) -> Result<Run> {
        let connection = self.lock();
        connection
            .query_row(
                "SELECT id, session_id, status, input, output, error, created_at, started_at,
                        finished_at, messages, options
                 FROM runs WHERE id = ?1",
                [id],
                row_to_run,
            )
            .optional()
            .map_err(storage_error)?
            .ok_or_else(|| Error::NotFound(format!("run {id}")))
    }

    pub fn list_runs(&self, session_id: Option<&str>, limit: i64) -> Result<Vec<Run>> {
        let connection = self.lock();
        let mut statement = connection
            .prepare(
                "SELECT id, session_id, status, input, output, error, created_at, started_at,
                        finished_at, messages, options
                 FROM runs
                 WHERE (?1 IS NULL OR session_id = ?1)
                 ORDER BY created_at DESC LIMIT ?2",
            )
            .map_err(storage_error)?;
        let rows = statement
            .query_map(params![session_id, limit], row_to_run)
            .map_err(storage_error)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(storage_error)
    }

    pub fn save_run(&self, run: &Run) -> Result<()> {
        let connection = self.lock();
        connection
            .execute(
                "UPDATE runs
                 SET status = ?2, output = ?3, error = ?4, started_at = ?5,
                     finished_at = ?6, messages = ?7
                 WHERE id = ?1",
                params![
                    run.id,
                    status_text(run.status),
                    run.output,
                    run.error,
                    run.started_at.map(|value| value.to_rfc3339()),
                    run.finished_at.map(|value| value.to_rfc3339()),
                    serde_json::to_string(&run.messages)?
                ],
            )
            .map_err(storage_error)?;
        Ok(())
    }

    pub fn fail_incomplete_runs(&self, reason: &str) -> Result<usize> {
        let now = Utc::now().to_rfc3339();
        let mut connection = self.lock();
        let transaction = connection.transaction().map_err(storage_error)?;
        transaction
            .execute(
                "UPDATE approvals
                 SET status = 'denied', resolved_at = ?1
                 WHERE status = 'pending'
                   AND run_id IN (
                       SELECT id FROM runs
                       WHERE status IN ('queued', 'running', 'waiting_approval')
                   )",
                params![now],
            )
            .map_err(storage_error)?;
        let affected = transaction
            .execute(
                "UPDATE runs
                 SET status = 'failed', error = ?1, finished_at = ?2
                 WHERE status IN ('queued', 'running', 'waiting_approval')",
                params![reason, now],
            )
            .map_err(storage_error)?;
        transaction.commit().map_err(storage_error)?;
        Ok(affected)
    }

    pub fn append_event(
        &self,
        session_id: &str,
        run_id: Option<&str>,
        kind: impl Into<String>,
        payload: Value,
    ) -> Result<KernelEvent> {
        let kind = kind.into();
        let now = Utc::now();
        let event = KernelEvent {
            id: uuid::Uuid::new_v4().to_string(),
            session_id: session_id.to_string(),
            run_id: run_id.map(str::to_string),
            seq: 0,
            kind,
            payload,
            created_at: now,
        };
        let mut connection = self.lock();
        let transaction = connection.transaction().map_err(storage_error)?;
        let seq = match run_id {
            Some(run_id) => transaction
                .query_row(
                    "SELECT COALESCE(MAX(seq), 0) + 1 FROM events WHERE run_id = ?1",
                    [run_id],
                    |row| row.get(0),
                )
                .map_err(storage_error)?,
            None => 0,
        };
        transaction
            .execute(
                "INSERT INTO events
                 (event_id, session_id, run_id, seq, kind, payload, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    event.id,
                    event.session_id,
                    event.run_id,
                    seq,
                    event.kind,
                    serde_json::to_string(&event.payload)?,
                    event.created_at.to_rfc3339()
                ],
            )
            .map_err(storage_error)?;
        transaction.commit().map_err(storage_error)?;
        Ok(KernelEvent { seq, ..event })
    }

    pub fn list_events(&self, run_id: &str, after: i64, limit: i64) -> Result<Vec<KernelEvent>> {
        let connection = self.lock();
        let mut statement = connection
            .prepare(
                "SELECT event_id, session_id, run_id, seq, kind, payload, created_at
                 FROM events
                 WHERE run_id = ?1 AND seq > ?2
                 ORDER BY seq ASC LIMIT ?3",
            )
            .map_err(storage_error)?;
        let rows = statement
            .query_map(params![run_id, after, limit], row_to_event)
            .map_err(storage_error)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(storage_error)
    }

    pub fn create_approval(
        &self,
        run_id: &str,
        tool_call_id: &str,
        tool_name: &str,
        arguments: Value,
    ) -> Result<Approval> {
        let now = Utc::now();
        let approval = Approval {
            id: uuid::Uuid::new_v4().to_string(),
            run_id: run_id.to_string(),
            tool_call_id: tool_call_id.to_string(),
            tool_name: tool_name.to_string(),
            arguments,
            status: ApprovalStatus::Pending,
            created_at: now,
            resolved_at: None,
        };
        let connection = self.lock();
        connection
            .execute(
                "INSERT INTO approvals
                 (id, run_id, tool_call_id, tool_name, arguments, status, created_at, resolved_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL)",
                params![
                    approval.id,
                    approval.run_id,
                    approval.tool_call_id,
                    approval.tool_name,
                    serde_json::to_string(&approval.arguments)?,
                    approval_status_text(approval.status),
                    approval.created_at.to_rfc3339()
                ],
            )
            .map_err(storage_error)?;
        Ok(approval)
    }

    pub fn get_approval(&self, id: &str) -> Result<Approval> {
        let connection = self.lock();
        connection
            .query_row(
                "SELECT id, run_id, tool_call_id, tool_name, arguments, status, created_at,
                        resolved_at
                 FROM approvals WHERE id = ?1",
                [id],
                row_to_approval,
            )
            .optional()
            .map_err(storage_error)?
            .ok_or_else(|| Error::NotFound(format!("approval {id}")))
    }

    pub fn resolve_approval(&self, id: &str, approved: bool) -> Result<bool> {
        let now = Utc::now().to_rfc3339();
        let status = if approved {
            approval_status_text(ApprovalStatus::Approved)
        } else {
            approval_status_text(ApprovalStatus::Denied)
        };
        let connection = self.lock();
        let affected = connection
            .execute(
                "UPDATE approvals
                 SET status = ?2, resolved_at = ?3
                 WHERE id = ?1 AND status = 'pending' AND EXISTS (
                     SELECT 1 FROM runs r WHERE r.id = approvals.run_id
                     AND r.status IN ('queued','running','waiting_approval'))",
                params![id, status, now],
            )
            .map_err(storage_error)?;
        Ok(affected > 0)
    }

    pub fn resolve_canvas_answer(&self, id: &str, answer: &Value) -> Result<bool> {
        let connection = self.lock();
        let affected = connection.execute(
            "UPDATE approvals
             SET status = 'approved', resolved_at = ?2, arguments = json_set(arguments, '$.answer', json(?3))
             WHERE id = ?1 AND status = 'pending' AND tool_name IN ('user.question','plan.review')
               AND EXISTS (SELECT 1 FROM runs r WHERE r.id = approvals.run_id
                           AND r.status IN ('queued','running','waiting_approval'))",
            params![id, Utc::now().to_rfc3339(), serde_json::to_string(answer)?],
        ).map_err(storage_error)?;
        Ok(affected > 0)
    }

    pub fn list_pending_approvals(&self, run_id: &str) -> Result<Vec<Approval>> {
        let connection = self.lock();
        let mut statement = connection
            .prepare(
                "SELECT id, run_id, tool_call_id, tool_name, arguments, status, created_at,
                        resolved_at
                 FROM approvals
                 WHERE run_id = ?1 AND status = 'pending' AND EXISTS (
                     SELECT 1 FROM runs r WHERE r.id = approvals.run_id
                     AND r.status IN ('queued','running','waiting_approval'))
                 ORDER BY created_at ASC",
            )
            .map_err(storage_error)?;
        let rows = statement
            .query_map([run_id], row_to_approval)
            .map_err(storage_error)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(storage_error)
    }

    pub fn append_audit(&self, record: AuditRecord) -> Result<()> {
        let connection = self.lock();
        connection
            .execute(
                "INSERT INTO audit
                 (created_at, run_id, tool_call_id, tool_name, allowed, approved,
                  duration_ms, result, error)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    Utc::now().to_rfc3339(),
                    record.run_id,
                    record.tool_call_id,
                    record.tool_name,
                    record.allowed,
                    record.approved,
                    record.duration_ms,
                    record.result,
                    record.error
                ],
            )
            .map_err(storage_error)?;
        Ok(())
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.connection
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

fn row_to_session(row: &rusqlite::Row<'_>) -> rusqlite::Result<Session> {
    Ok(Session {
        id: row.get(0)?,
        title: row.get(1)?,
        created_at: parse_time(row.get(2)?),
        updated_at: parse_time(row.get(3)?),
        metadata: serde_json::from_str(&row.get::<_, String>(4)?).unwrap_or(Value::Null),
    })
}

fn row_to_run(row: &rusqlite::Row<'_>) -> rusqlite::Result<Run> {
    Ok(Run {
        id: row.get(0)?,
        session_id: row.get(1)?,
        status: parse_status(&row.get::<_, String>(2)?),
        input: row.get(3)?,
        output: row.get(4)?,
        error: row.get(5)?,
        created_at: parse_time(row.get(6)?),
        started_at: row.get::<_, Option<String>>(7)?.map(parse_time),
        finished_at: row.get::<_, Option<String>>(8)?.map(parse_time),
        messages: serde_json::from_str(&row.get::<_, String>(9)?).unwrap_or_default(),
        options: serde_json::from_str(&row.get::<_, String>(10)?).unwrap_or_default(),
    })
}

fn row_to_event(row: &rusqlite::Row<'_>) -> rusqlite::Result<KernelEvent> {
    Ok(KernelEvent {
        id: row.get(0)?,
        session_id: row.get(1)?,
        run_id: row.get(2)?,
        seq: row.get(3)?,
        kind: row.get(4)?,
        payload: serde_json::from_str(&row.get::<_, String>(5)?).unwrap_or(Value::Null),
        created_at: parse_time(row.get(6)?),
    })
}

fn row_to_approval(row: &rusqlite::Row<'_>) -> rusqlite::Result<Approval> {
    Ok(Approval {
        id: row.get(0)?,
        run_id: row.get(1)?,
        tool_call_id: row.get(2)?,
        tool_name: row.get(3)?,
        arguments: serde_json::from_str(&row.get::<_, String>(4)?).unwrap_or(Value::Null),
        status: parse_approval_status(&row.get::<_, String>(5)?),
        created_at: parse_time(row.get(6)?),
        resolved_at: row.get::<_, Option<String>>(7)?.map(parse_time),
    })
}

fn parse_time(value: String) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(&value)
        .map(|value| value.with_timezone(&Utc))
        .unwrap_or_else(|_| Utc::now())
}

fn status_text(status: RunStatus) -> &'static str {
    match status {
        RunStatus::Queued => "queued",
        RunStatus::Running => "running",
        RunStatus::WaitingApproval => "waiting_approval",
        RunStatus::Completed => "completed",
        RunStatus::Failed => "failed",
        RunStatus::Cancelled => "cancelled",
        RunStatus::TimedOut => "timed_out",
    }
}

fn parse_status(value: &str) -> RunStatus {
    match value {
        "queued" => RunStatus::Queued,
        "running" => RunStatus::Running,
        "waiting_approval" => RunStatus::WaitingApproval,
        "completed" => RunStatus::Completed,
        "failed" => RunStatus::Failed,
        "cancelled" => RunStatus::Cancelled,
        "timed_out" => RunStatus::TimedOut,
        _ => RunStatus::Failed,
    }
}

fn approval_status_text(status: ApprovalStatus) -> &'static str {
    match status {
        ApprovalStatus::Pending => "pending",
        ApprovalStatus::Approved => "approved",
        ApprovalStatus::Denied => "denied",
    }
}

fn parse_approval_status(value: &str) -> ApprovalStatus {
    match value {
        "approved" => ApprovalStatus::Approved,
        "denied" => ApprovalStatus::Denied,
        _ => ApprovalStatus::Pending,
    }
}

fn storage_error(error: rusqlite::Error) -> Error {
    Error::Storage(error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_community_session_cannot_be_run_under_a_different_account() {
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage::open(dir.path().join("kernel.db")).unwrap();
        let session = storage
            .create_session("Existing chat".into(), serde_json::json!({}))
            .unwrap();
        let original = storage
            .create_run(
                &session.id,
                "old turn".into(),
                RunOptions {
                    provider_id: Some("zhufeng-community".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        storage
            .bind_legacy_community_sessions("zhufeng-community", "first")
            .unwrap();
        assert_eq!(
            storage
                .get_run(&original.id)
                .unwrap()
                .options
                .community_account_id
                .as_deref(),
            Some("first")
        );
        assert_eq!(
            storage.get_session(&session.id).unwrap().metadata["community_account_id"],
            "first"
        );
        let refused = storage
            .create_run(
                &session.id,
                "wrong account".into(),
                RunOptions {
                    community_account_id: Some("second".into()),
                    ..Default::default()
                },
            )
            .unwrap_err();
        assert!(matches!(refused, Error::PolicyDenied(_)));
        assert_eq!(storage.list_runs(Some(&session.id), 10).unwrap().len(), 1);
    }

    #[test]
    fn a_plan_session_cannot_switch_accounts_or_fall_back_to_an_api_key() {
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage::open(dir.path().join("kernel.db")).unwrap();
        let session = storage
            .create_session("Plan chat".into(), serde_json::json!({}))
            .unwrap();
        let start = |scope: Option<&str>| {
            storage.create_run(
                &session.id,
                "message".into(),
                RunOptions {
                    provider_account_scope: scope.map(str::to_owned),
                    ..Default::default()
                },
            )
        };
        start(Some("chatgpt:a")).unwrap();
        assert!(matches!(
            start(Some("chatgpt:b")),
            Err(Error::PolicyDenied(_))
        ));
        assert!(matches!(start(None), Err(Error::PolicyDenied(_))));
        start(Some("chatgpt:a")).unwrap();
        assert_eq!(storage.list_runs(Some(&session.id), 10).unwrap().len(), 2);
    }

    #[test]
    fn events_have_monotonic_per_run_sequence() {
        let directory = tempfile::tempdir().unwrap();
        let storage = Storage::open(directory.path().join("kernel.db")).unwrap();
        let session = storage
            .create_session("test".into(), serde_json::json!({}))
            .unwrap();
        let run = storage
            .create_run(&session.id, "hello".into(), RunOptions::default())
            .unwrap();

        let first = storage
            .append_event(&session.id, Some(&run.id), "first", serde_json::json!({}))
            .unwrap();
        let second = storage
            .append_event(&session.id, Some(&run.id), "second", serde_json::json!({}))
            .unwrap();

        assert_eq!(first.seq, 1);
        assert_eq!(second.seq, 2);
        assert_eq!(storage.list_events(&run.id, 1, 10).unwrap().len(), 1);
    }

    #[test]
    fn approvals_can_only_be_resolved_once() {
        let directory = tempfile::tempdir().unwrap();
        let storage = Storage::open(directory.path().join("kernel.db")).unwrap();
        let session = storage
            .create_session("test".into(), serde_json::json!({}))
            .unwrap();
        let run = storage
            .create_run(&session.id, "hello".into(), RunOptions::default())
            .unwrap();
        let approval = storage
            .create_approval(&run.id, "call-1", "fs.write", serde_json::json!({}))
            .unwrap();

        assert!(storage.resolve_approval(&approval.id, true).unwrap());
        assert!(!storage.resolve_approval(&approval.id, false).unwrap());
        assert_eq!(
            storage.get_approval(&approval.id).unwrap().status,
            ApprovalStatus::Approved
        );
    }

    #[test]
    fn restart_cleanup_fails_incomplete_runs_and_denies_approvals() {
        let directory = tempfile::tempdir().unwrap();
        let storage = Storage::open(directory.path().join("kernel.db")).unwrap();
        let session = storage
            .create_session("test".into(), serde_json::json!({}))
            .unwrap();
        let mut run = storage
            .create_run(&session.id, "hello".into(), RunOptions::default())
            .unwrap();
        run.status = RunStatus::Running;
        storage.save_run(&run).unwrap();
        let approval = storage
            .create_approval(&run.id, "call-1", "fs.write", serde_json::json!({}))
            .unwrap();

        assert_eq!(storage.fail_incomplete_runs("restart").unwrap(), 1);
        let failed = storage.get_run(&run.id).unwrap();
        assert_eq!(failed.status, RunStatus::Failed);
        assert_eq!(failed.error.as_deref(), Some("restart"));
        assert!(failed.finished_at.is_some());
        assert_eq!(
            storage.get_approval(&approval.id).unwrap().status,
            ApprovalStatus::Denied
        );
    }
}
