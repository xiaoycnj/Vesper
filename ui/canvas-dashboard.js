import { localeName, t } from "./i18n.js";
import { element } from "./content.js";
import { activityForEvent, createActivityLine } from "./run-activity.js";
import { copyCanvasWindows, readCanvasClipboard, showCanvasMenu } from "./context-menu.js";

let library;
function loadLibrary() {
  return library ??= import("/zf-canvas/react.js")
    .then(() => import("/zf-canvas/react-dom.js"))
    .then(() => import("/zf-canvas/canvas.js"))
    .catch(error => { library = null; throw error; });
}

function store(value) {
  const listeners = new Set();
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next) {
      value = next;
      for (const listener of listeners) listener();
    },
  };
}

const active = status => ["queued", "running", "waiting_approval"].includes(status);
const textBlocks = text => [{ type: "text", text }];
const message = (role, text) => ({ type: "event", event: {
  type: role + "/message", data: { message: { content: textBlocks(text) } },
} });
const wireEvent = (event, type, data) => ({ type: "event", event: {
  type, data, seq: event.seq, time: Date.parse(event.created_at),
} });
const artifactTools = { "fs.read": "read", "fs.write": "write", "fs.edit": "edit", "fs.patch.apply": "edit",
  "fs.patch.preview": "edit", "process.exec": "bash" };

function eventRows(event, runId) {
  const payload = event.payload;
  if (event.kind === "run.created") return [message("user", payload.input)];
  if (event.kind === "model.message") return payload.content ? [message("assistant", payload.content)] : [];
  const callId = runId + ":" + payload.tool_call_id;
  if (event.kind === "tool.started") {
    const args = payload.arguments ?? {};
    return [wireEvent(event, "tool/call", {
      callId, name: artifactTools[payload.name] || payload.name, label: payload.name,
      arguments: JSON.stringify({ path: args.path, command: args.command }),
    })];
  }
  if (event.kind === "tool.finished") {
    let output = payload.output ?? "";
    if (payload.name === "fs.read" && payload.ok) {
      if (typeof payload.result?.content === "string") output = payload.result.content;
      else {
        try { output = JSON.parse(output).content ?? output; } catch { /* Keep the old preview. */ }
      }
    }
    return [wireEvent(event, "tool/result", { result: payload.result,
      message: { toolCallId: callId, isError: !payload.ok, content: textBlocks(output) },
    })];
  }
  if (event.kind === "run.finished" && payload.output) {
    return [message("assistant", payload.output)];
  }
  if (event.kind === "run.failed" && payload.error) return [message("assistant", payload.error)];
  return [];
}

function makeRun(run) {
  return { ...run, cursor: 0, entries: [], partial: null, closedTurn: 0, watcher: null, loaded: false, syncing: null,
    task: "activityPlan", thinking: false, answering: false };
}

function completedRows(run) {
  const rows = [];
  for (const event of run.entries) {
    const preceding = rows.at(-1);
    if (preceding?.event.type === "assistant/message" && event.event.type === "assistant/message" &&
        preceding.event.data.message.content[0].text === event.event.data.message.content[0].text) continue;
    rows.push(event);
  }
  return rows.length ? rows : [
    ...(run.input ? [message("user", run.input)] : []),
    ...(run.output ? [message("assistant", run.output)] : []),
  ];
}

function createBridge({ rpc, state, runOptions, openSession, getLayout, repaint, models, onAssistantChanged }) {
  const overview = store({ sessions: { ids: [], byId: {}, loading: true }, workspaces: { items: [] } });
  const records = new Map();
  const shown = new Set();
  const interactions = new Map();
  let signal;
  let timer;
  let poll;
  let overviewKey;

  function publish(record) {
    const entries = [...record.legacy];
    for (const run of [...record.runs.values()].sort((a, b) => a.order - b.order)) {
      run.committed ??= completedRows(run);
      entries.push(...run.committed);
      if (run.partial?.text) entries.push({ type: "transient", event: {
        data: { chunk: { type: "text-delta", text: run.partial.text } },
      } });
    }
    record.events.set({ entries, artifactJournal: record.artifactJournal });
    const working = [...record.runs.values()].findLast(run => active(run.status));
    const activity = working && {
      task: working.status === "waiting_approval" && working.task === "activityPlan" ? "activityApproval" : working.task,
      mode: working.status !== "waiting_approval" && working.thinking ? "thinking" : working.answering ? "answer" : "task",
    };
    const previous = record.status.getSnapshot();
    if (previous.running !== Boolean(working) || previous.model !== record.model ||
        previous.activity?.mode !== activity?.mode || previous.activity?.task !== activity?.task) {
      record.status.set({ running: Boolean(working), model: record.model, activity });
    }
  }

  function recordFor(id) {
    if (records.has(id)) return records.get(id);
    const record = { id, runs: new Map(), legacy: [], count: 0, history: null,
      events: store({ entries: [] }), status: store({ running: false }),
      queue: null, model: undefined, error: null, artifactJournal: { entries: [] } };
    record.binding = { eventSource: record.events, session: {
      ...record.status,
      async prompt(blocks) {
        const input = blocks.find(block => block.type === "text")?.text?.trim();
        if (!input || record.queue) return { ok: false };
        if (state.connection !== "online") throw new Error(t("offline"));
        const options = { ...runOptions(record.model), stream: true, canvas_interactions: true, assistant_rename: "request" };
        if (record.status.getSnapshot().running) {
          record.queue = { input, options };
          return { ok: true };
        }
        await start(record, { input, options });
        return { ok: true };
      },
      async cancel() {
        record.queue = null;
        const running = [...record.runs.values()].filter(run => active(run.status));
        await Promise.all(running.map(run => rpc("run.cancel", { id: run.id })));
      },
    } };
    records.set(id, record);
    return record;
  }

  async function start(record, { input, options }) {
    const run = await rpc("run.start", { session_id: record.id, input, options });
    if (!record.runs.has(run.id)) record.runs.set(run.id, makeRun({ ...run, order: Date.parse(run.created_at) }));
    publish(record);
  }

  function roster(snapshot) {
    const recent = new Map();
    for (const run of snapshot.runs) if (!recent.has(run.session_id)) recent.set(run.session_id, run);
    const layout = getLayout();
    const refs = new Map(layout.nodes.filter(node => node.kind === "chat" && node.ref).map(node => [node.id, node.ref]));
    const parents = new Map();
    const addParent = (child, parent) => {
      if (!child || !parent || child === parent || parents.has(child)) return;
      let ancestor = parent;
      while (parents.has(ancestor)) ancestor = parents.get(ancestor);
      if (ancestor !== child) parents.set(child, parent);
    };
    for (const edge of layout.edges) addParent(refs.get(edge.to), refs.get(edge.from));
    for (const { session, handoff_from } of snapshot.sessions) addParent(session.id,
      session.metadata?.parent_id ?? session.metadata?.parentSessionId ?? handoff_from);
    const ids = [], members = [], byId = Object.create(null);
    for (const { session, has_messages } of snapshot.sessions) {
      if (session.metadata?.community_account_id && session.metadata.community_account_id !== state.communityAccountId) continue;
      if (session.metadata?.provider_account_scope && session.metadata.provider_account_scope !== state.chatGptAccountScope) continue;
      const id = session.id;
      if (state.project == null || (state.membership[id] ?? session.metadata?.project_id ?? state.legacyProjects.get(id)) === state.project) members.push(id);
      const run = recent.get(id);
      byId[id] = { id, displayTitle: session.title, parentId: parents.get(id),
        updatedAt: Date.parse(session.updated_at), lastActiveAt: Date.parse(session.updated_at),
        running: active(run?.status), retainedBy: { mainView: Number(state.selected === id) },
        blank: !has_messages && !shown.has(id) && state.selected !== id };
      ids.push(id);
    }
    const title = state.projects.find(project => project.id === state.project)?.name || t("workspace");
    return { sessions: { ids, byId, loading: false },
      workspaces: { items: [{ id: state.project || "workbench", title, sessionIds: members }] } };
  }

  async function readHistory(record, generation) {
    if (record.id.startsWith("legacy:")) {
      const messages = await rpc("legacy.history", { id: record.id, limit: 80 });
      if (generation.aborted) return;
      record.legacy = [...messages].reverse().filter(row => ["user", "assistant"].includes(row.role))
        .map(row => message(row.role, row.content));
    }
    const runs = await rpc("run.list", { session_id: record.id, limit: 26 });
    if (generation.aborted) return;
    for (const run of [...runs].reverse()) {
      const order = Date.parse(run.created_at);
      const known = record.runs.get(run.id);
      if (known) Object.assign(known, { input: run.input, output: run.output, order, committed: null });
      else record.runs.set(run.id, makeRun({ ...run, order }));
    }
    publish(record);
    await Promise.allSettled(runs.slice(0, 3).map(run => sync(record, run, generation)));
  }

  function approvalWindow(approval) {
    const key = approval.id;
    if (["user.question", "plan.review"].includes(approval.tool_name)) return {
      key, kind: approval.tool_name === "plan.review" ? "plan-review" : "question",
      questions: approval.arguments.questions,
      answer: answer => rpc("interaction.answer", { id: key, answer }),
      dismiss: () => rpc("approval.resolve", { id: key, approved: false }),
    };
    return { key, kind: "approval", toolName: approval.tool_name,
      reason: approval.arguments?.preview?.diff || JSON.stringify(approval.arguments ?? {}, null, 2),
      answer: decision => rpc("approval.resolve", { id: key, approved: decision === "allowed-once" }),
    };
  }

  async function follow(record, run, generation) {
    const controller = new AbortController();
    run.watcher = controller;
    const cancel = () => controller.abort();
    generation.addEventListener("abort", cancel, { once: true });
    let turn = 0, offset = 0, thinking = false;
    try {
      while (!controller.signal.aborted && active(run.status)) {
        const update = await rpc("run.progress", { id: run.id, turn, offset, thinking }, undefined, controller.signal);
        if (controller.signal.aborted || update?.done) break;
        if (!update) continue;
        const replace = update.turn !== turn || update.from !== offset;
        turn = update.turn; offset = update.offset;
        thinking = update.thinking === true;
        if (turn <= run.closedTurn) continue;
        run.thinking = thinking;
        if (replace) run.answering = false;
        if (update.text) {
          run.answering = true;
          run.partial = { turn, text: (replace ? "" : run.partial?.text || "") + update.text };
        }
        publish(record);
        await new Promise(resolve => setTimeout(resolve, 55));
      }
    } catch (error) {
      if (!controller.signal.aborted) record.error = error;
    } finally {
      generation.removeEventListener("abort", cancel);
      if (run.watcher === controller) run.watcher = null;
    }
  }

  async function sync(record, summary, generation) {
    let run = record.runs.get(summary.id);
    if (!run) {
      run = makeRun({ ...summary, order: Date.parse(summary.created_at) || Date.now() });
      record.runs.set(run.id, run);
    }
    if (run.syncing) return run.syncing;
    const pending = syncEvents(record, run, summary, generation);
    run.syncing = pending;
    try { await pending; }
    finally { run.syncing = null; }
  }

  async function syncEvents(record, run, summary, generation) {
    const changed = run.status !== summary.status || !run.loaded;
    run.status = summary.status;
    if (!changed && !active(run.status)) return;
    const events = await rpc("run.events", { id: run.id, after: run.cursor, limit: 2000 }, undefined, generation);
    const approvals = run.status === "waiting_approval" ? await rpc("approval.list", { run_id: run.id }) : [];
    if (generation.aborted) return;
    for (const event of events) {
      run.cursor = event.seq;
      run.entries.push(...eventRows(event, run.id));
      run.committed = null;
      const task = activityForEvent(event);
      if (task) run.task = task;
      if (event.kind === "tool.started") { run.thinking = false; run.answering = false; }
      if (event.kind === "model.message") {
        run.closedTurn = Math.max(run.closedTurn, event.payload.turn || 0);
        if (run.partial?.turn <= run.closedTurn) run.partial = null;
      }
    }
    if (events.some(event => event.kind === "tool.started" || event.kind === "tool.finished")) {
      const rows = [...record.runs.values()].sort((a, b) => a.order - b.order).flatMap(item =>
        item.entries.filter(entry => entry.event.type === "tool/call" || entry.event.type === "tool/result"));
      record.artifactJournal = { entries: rows };
    }
    if (events.some(event => event.kind === "tool.finished" && event.payload.name === "agent.name.ed" && event.payload.ok)) {
      void onAssistantChanged?.().catch(() => {});
    }
    if (events.length < 2000) run.loaded = true;
    for (const [key, item] of interactions) if (item.runId === run.id) interactions.delete(key);
    for (const approval of approvals) {
      interactions.set(approval.id, { sessionId: record.id, runId: run.id, pendingInteraction: approvalWindow(approval) });
    }
    if (active(run.status)) {
      if (!run.watcher && state.connection === "online") void follow(record, run, generation);
    } else {
      run.watcher?.abort();
      run.partial = null;
    }
    if (events.length || changed) publish(record);
  }

  async function tick(generation) {
    if (generation.aborted || poll === generation) return;
    poll = generation;
    try {
      const snapshot = await rpc("canvas.snapshot", {}, undefined, generation);
      if (generation.aborted) return;
      const rosterState = roster(snapshot);
      const work = snapshot.runs.filter(run => records.get(run.session_id)?.count);
      for (let index = 0; index < work.length && !generation.aborted; index += 6) {
        await Promise.allSettled(work.slice(index, index + 6).map(run => sync(recordFor(run.session_id), run, generation)));
      }
      if (generation.aborted) return;
      for (const record of records.values()) {
        if (record.queue && !record.status.getSnapshot().running) {
          const next = record.queue;
          record.queue = null;
          await start(record, next);
        }
      }
      const key = JSON.stringify([rosterState, [...interactions.keys()], localeName()]);
      if (key !== overviewKey) { overviewKey = key; overview.set(rosterState); }
      repaint(null);
    } catch (error) {
      if (!generation.aborted) repaint(error);
    } finally {
      if (poll === generation) poll = null;
      const busy = [...records.values()].some(record => record.status.getSnapshot().running);
      if (!generation.aborted) timer = setTimeout(() => void tick(generation), busy ? 650 : 1500);
    }
  }

  const backends = {
    activity: createActivityLine,
    sessions: {
      retain(id, options) {
        const record = recordFor(id);
        record.count++;
        if (options.expanded && !record.history) {
          record.history = readHistory(record, signal).catch(error => {
            record.history = null;
            throw error;
          });
        }
        return { ready: options.expanded && record.history || Promise.resolve(), binding: record.binding,
          release: () => { record.count = Math.max(0, record.count - 1); } };
      },
      binding: id => recordFor(id).binding,
    },
    uiWorkspace: { openSession },
    uiSession: { sessionStatus: { getSnapshot: () => [...interactions.values()].map(item => [item.sessionId, item]) } },
    remote: { workspaceFiles: { read: async (_, path, __, cancel) => {
      if (state.connection !== "online" && state.desktopInfo) return rpc("artifact.open", { path }, undefined, cancel);
      return rpc("canvas.file", { path }, undefined, cancel);
    } } },
    models: {
      choices: models,
      select(id, model) {
        const record = recordFor(id);
        record.model = model;
        publish(record);
      },
    },
  };
  return { overview, ctx: { get: name => backends[name] },
    open() {
      const controller = new AbortController();
      signal = controller.signal;
      overviewKey = null;
      void tick(signal);
      return () => { controller.abort(); clearTimeout(timer); records.clear(); interactions.clear(); shown.clear(); };
    },
    reveal(id) {
      shown.add(id);
      if (signal && !signal.aborted && poll !== signal) {
        clearTimeout(timer);
        void tick(signal);
      }
    },
  };
}

export function createCanvasDashboard(options) {
  let root, stop, generation = 0, libraryPromise, connectedLibrary;
  function bridgeError(error) {
    const notice = options.container.querySelector(".canvas-dashboard-status");
    notice.textContent = error?.message ?? "";
    notice.hidden = !error;
  }
  const bridge = createBridge({ ...options, repaint: bridgeError });
  const locale = () => localeName() === "en" ? connectedLibrary.DICT_EN : connectedLibrary.DICT_ZH;
  const translate = key => locale()[key] ?? key;
  bridge.ctx.locale = { bind: () => translate };
  bridge.ctx.layout = { close: options.hide };
  bridge.ctx.canvasMenu = {
    show: (event, actions) => showCanvasMenu(event, { ...actions, settings: showSettings,
      onError: error => options.openDialog(t("canvas"), element("p", "", error.message)) }),
    copy: (windows, titles) => copyCanvasWindows("overview", windows, titles),
    read: () => readCanvasClipboard("overview"),
    create: createWindow,
    unavailable: () => new Error(t("contextWindowUnavailable")),
  };

  function load() {
    libraryPromise ??= loadLibrary().then(result => (connectedLibrary = result))
      .catch(error => { libraryPromise = null; throw error; });
    return libraryPromise;
  }
  function close() {
    generation++;
    root?.unmount();
    root = null;
    stop?.();
    stop = null;
  }
  async function mount() {
    close();
    const request = generation;
    const loaded = await load();
    if (request !== generation) return;
    if (!loaded.settingsStore.getSnapshot().enabled) { options.original(); return; }
    const existing = options.getLayout();
    if (!loaded.readSavedView() && existing.nodes.length) {
      const manual = {}, sized = {};
      for (const node of existing.nodes) {
        if (!node.ref || node.kind !== "chat") continue;
        manual[node.ref] = { x: node.x, y: node.y };
        if (node.w && node.h) sized[node.ref] = { w: node.w, h: node.h };
      }
      loaded.writeSavedView({ manual, sized, pan: { x: existing.x, y: existing.y }, zoom: existing.zoom });
    }
    const React = globalThis.React;
    function useOverview(key) {
      return React.useSyncExternalStore(bridge.overview.subscribe, bridge.overview.getSnapshot)[key];
    }
    root = globalThis.ReactDOM.createRoot(options.container.querySelector(".canvas-dashboard-content"));
    stop = bridge.open();
    const unlisten = loaded.settingsStore.subscribe(() => {
      if (!loaded.settingsStore.getSnapshot().enabled) options.original();
    });
    const stopBridge = stop;
    stop = () => { unlisten(); stopBridge(); };
    root.render(React.createElement(loaded.CanvasPanel, { ctx: bridge.ctx,
      useSessions: select => select(useOverview("sessions")),
      useWorkspaces: select => select(useOverview("workspaces")),
    }));
  }
  async function showSettings() {
    const loaded = await load();
    const holder = element("div", "canvas-dashboard-settings");
    const version = options.openDialog(t("canvasDashboardSettings"), holder);
    if (!holder.isConnected) return version;
    const settingsRoot = globalThis.ReactDOM.createRoot(holder);
    settingsRoot.render(globalThis.React.createElement(loaded.CanvasSettings, { t: translate }));
    const observer = new MutationObserver(() => {
      if (holder.isConnected && options.dialog.open) return;
      observer.disconnect();
      settingsRoot.unmount();
    });
    observer.observe(options.dialog, { childList: true, subtree: true, attributes: true, attributeFilter: ["open"] });
    return version;
  }
  function enable() { return load().then(loaded => loaded.settingsStore.set({ enabled: true })); }
  async function createWindow() {
    const request = generation;
    const session = await options.newChat();
    if (!session || request !== generation) return null;
    bridge.reveal(session.id);
    return session.id;
  }
  return { mount, close, showSettings, enable, createWindow };
}
