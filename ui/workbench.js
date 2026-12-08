import {createAstraComposer} from "/astra/models/direct/composer.js";
import { observeChoices } from "./choices.js";
import { mountChatBackdrop } from "./chat-backdrop.js";
import { drawIcon, element, formatReply, icon } from "./content.js";
import { applyLocale, localeName, t } from "./i18n.js";
import { createPanels, getPref, setPref } from "./panels.js";
import { createCommunity } from "./community.js";
import { createProjectViews } from "./projects.js";
import { createStudio } from "./studio.js";
import { mountContextMenus } from "./context-menu.js";
import { renderInteractive } from "./interactive.js";
import { captureDraft, createStreamText, flyDraft } from "./message-motion.js";
import { activityForEvent, createActivityLine } from "./run-activity.js";

const $ = selector => document.querySelector(selector);
const ui = {
  workspace: $(".workspace"),
  viewport: $("#viewport"), transcript: $("#transcript"), welcome: $("#welcome"), latest: $("#jump-latest"),
  prompt: $("#prompt"), send: $("#send"), stop: $("#stop"),
  sessions: $("#sessions"), search: $("#search"), searchField: $(".search-field"),
  title: $("#current-title"), status: $("#connection-text"), kernel: $("#kernel-version"),
  notice: $("#notice"), noticeText: $("#notice-text"),
  dialog: $("#dialog"), dialogTitle: $("#dialog-title"), dialogContent: $("#dialog-content"),
  live: $("#live-status"), rail: $("#rail"), menu: $(".menu-toggle"), scrim: $(".scrim"),
};

const labels = {
  queued: "queued", running: "running", waiting_approval: "waiting", completed: "completed",
  failed: "failed", cancelled: "cancelled", timed_out: "timedOut",
};
const eventLabels = {
  "run.created": "runCreated", "run.started": "runStarted", "run.finished": "runFinished",
  "run.failed": "failed", "run.cancelled": "runCancelled", "turn.started": "turnStarted",
  "model.message": "modelMessage", "tool.started": "toolStarted", "tool.finished": "toolFinished",
  "tool.approval_required": "waiting", "loop.warning": "loopWarning",
};
const runActive = run => ["queued", "running", "waiting_approval"].includes(run.status);
const sessionPageSize = 100;
const runPageSize = 30;
const legacyPageSize = 100;
const tokenKey = "zf.workbench.token";
const modelKey = "zf.workbench.model";
const selectedKey = "zf.workbench.session";
const desktop = location.origin === "https://zf.workbench";
const mobile = matchMedia("(max-width: 760px)");
const selectionStorage = desktop ? localStorage : sessionStorage;
const projectsKey = "zf.workbench.projects";
const membershipKey = "zf.workbench.membership";

function readJson(key, fallback) {
  try { return JSON.parse(readStorage(localStorage, key)) ?? fallback; } catch { return fallback; }
}

function readStorage(storage, key) {
  try { return storage.getItem(key) ?? ""; } catch { return ""; }
}

function saveStorage(storage, key, value) {
  try {
    if (value) storage.setItem(key, value);
    else storage.removeItem(key);
  } catch { /* The workspace can still run in this tab. */ }
}

function loadModel() {
  try { return JSON.parse(readStorage(localStorage, modelKey)) ?? {}; } catch { return {}; }
}

function initialToken() {
  const handoff = new URLSearchParams(location.hash.slice(1)).get("token");
  if (handoff) history.replaceState(null, "", location.pathname + location.search);
  return handoff || readStorage(sessionStorage, tokenKey);
}

const state = {
  token: initialToken(), connection: "checking", health: null, sessions: [], hasMoreSessions: false,
  selected: null, newMode: "chat", runs: [], approvals: new Map(), runLimit: runPageSize, loading: false,
  toolEvents: new Map(), eventCursors: new Map(),
  liveText: new Map(), activityLines: new Map(), progress: new AbortController(), flight: null,
  sending: false, stopping: false, pollTimer: null, view: 0, authVersion: 0,
  dialogVersion: 0, nextId: 0, model: loadModel(), drafts: new Map(),
  desktopInfo: null, workspaceInfo: null, projects: readJson(projectsKey, []),
  communityAccountId: null,
  chatGptAccountScope: null,
  communityLegacySelection: false,
  pluginRecoveryDialog: false,
  assistantProfile: { name: null, pending: false, revision: -1 }, nameSetup: false,
  membership: readJson(membershipKey, {}), project: null, navigation: [null], navIndex: 0,
  skills: readJson("zf.astra.skills", []),
  legacy: [], moreLegacy: false, legacyProjects: new Map(), legacyTeams: new Map(),
};

async function rpc(method, params = {}, token = state.token, cancel) {
  const headers = { "Content-Type": "application/json" };
  if (!desktop && token) headers.Authorization = "Bearer " + token;
  let response;
  const chatgptAuth = method.startsWith("chatgpt.");
  const timeout = AbortSignal.timeout(method === "community.login" || chatgptAuth ? 45000 : 20000);
  try {
    response = await fetch("/rpc", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: ++state.nextId, method, params }),
      signal: cancel ? AbortSignal.any([cancel, timeout]) : timeout,
    });
  } catch (error) {
    if (error instanceof TypeError || error.name === "TimeoutError") {
      if (method.startsWith("community.")) throw new Error("communityNetwork", { cause: error });
      if (chatgptAuth) throw new Error("chatgptNetwork", { cause: error });
    }
    throw error;
  }
  if (!response.ok) {
    const error = new Error(response.status === 401 ? t("badToken") : t("requestFailed", { status: response.status }));
    error.httpStatus = response.status;
    throw error;
  }
  const body = await response.json();
  if (body.error) {
    const error = new Error(body.error.message);
    error.rpcCode = body.error.code;
    throw error;
  }
  return body.result;
}

function showNotice(message, tone = "") {
  ui.notice.hidden = !message;
  ui.noticeText.textContent = message;
  ui.notice.dataset.tone = tone;
}

function issue(error) {
  if (error.httpStatus === 401) {
    saveStorage(sessionStorage, tokenKey, "");
    setConnection("auth");
  } else if (error instanceof TypeError || ["TimeoutError", "AbortError"].includes(error.name)) {
    setConnection("offline");
  }
  const code = error.message?.replace(/^(?:policy denied|provider error): /, "");
  const localized = /^(community|chatgpt|providerAccountChanged|providerSessionAccount)/.test(code ?? "") || ["conversationWorkOnly", "externalLinkError"].includes(code);
  showNotice((localized ? t(code) : error.message) || t("unfinished"), "error");
}

function setConnection(connection) {
  state.connection = connection;
  ui.status.textContent = { checking: t("checking"), online: t("online"), auth: t(desktop ? "configure" : "auth"), offline: t("offline") }[connection];
  for (const dot of [$("#connection-button .status-dot"), $("#rail-status")]) dot.dataset.state = connection;
  ui.kernel.textContent = connection === "online" && state.health ? "v" + state.health.version + " · " + t("runningLocal") : t("local");
  updateControls();
}

async function connect(token, warm) {
  const attempt = ++state.authVersion;
  clearTimeout(state.pollTimer);
  setConnection("checking");
  try {
    const [health, sessions] = await Promise.all([
      rpc("kernel.health", {}, token), warm?.sessions ?? rpc("session.list", { limit: sessionPageSize }, token),
    ]);
    if (attempt !== state.authVersion) return false;
    state.health = health;
    state.workspaceInfo = await rpc("workspace.info", {}, token).catch(() => null);
    if (attempt !== state.authVersion) return false;
    if (state.model.provider && !state.model.provider.startsWith("chatgpt-") && (!health.providers.some(p => p.id === state.model.provider) ||
        (state.model.provider === "zhufeng-community" && state.model.name &&
        !state.workspaceInfo?.providers.find(p => p.id === state.model.provider)?.models.some(m => m.id === state.model.name)))) {
      state.model = {};
      saveStorage(localStorage, modelKey, "");
    }
    state.token = token;
    saveStorage(sessionStorage, tokenKey, token);
    state.sessions = sessions;
    state.hasMoreSessions = sessions.length === sessionPageSize;
    await refreshLegacy(token, warm);
    setConnection("online");
    void refreshAssistantProfile().catch(() => {});
    showNotice("");
    updateModel();
    renderSessions();
    renderProjects();
    void rpc("automation.list").catch(() => {});
    const selected = state.selected ?? (getPref("restore", true) ? storedSession() : "");
    if (selected) {
      const session = sessions.find(item => item.id === selected);
      if (session && canSeeSession(session)) await selectSession(session.id);
      else if (session) await selectSession(null);
      else {
        let older = null;
        try { older = await rpc("session.get", { id: selected }); }
        catch (error) {
          if (!error.message.startsWith("not found")) throw error;
        }
        if (older && canSeeSession(older)) {
          state.sessions.push(older);
          await selectSession(older.id);
        } else await selectSession(null);
      }
    }
    return true;
  } catch (error) {
    if (attempt === state.authVersion) {
      if (error.httpStatus === 401) saveStorage(sessionStorage, tokenKey, "");
      setConnection(error.httpStatus === 401 ? "auth" : "offline");
      renderSessions();
      throw error;
    }
    return false;
  }
}

function actionButton(label, action, className = "text-button", glyph) {
  const node = element("button", className);
  node.type = "button";
  node.dataset.action = action;
  if (glyph) node.append(icon(glyph));
  node.append(label);
  return node;
}

function selectionKey() {
  return state.communityAccountId ? selectedKey + "." + state.communityAccountId : selectedKey;
}

function storedSession() {
  return readStorage(selectionStorage, selectionKey()) ||
    (state.communityLegacySelection ? readStorage(selectionStorage, selectedKey) : "");
}

function canSeeSession(session) {
  const owner = session.metadata?.community_account_id;
  const scope = session.metadata?.provider_account_scope;
  return (!owner || owner === state.communityAccountId) && (!scope || scope === state.chatGptAccountScope);
}

function renderSessions() {
  const query = ui.search.value.trim().toLocaleLowerCase();
  const items = state.sessions.filter(session =>
    canSeeSession(session) &&
    (state.project == null || sessionGroup(session) === state.project) &&
    session.title.toLocaleLowerCase().includes(query));
  const nodes = items.map(session => {
    const button = actionButton("", "session", "session-item", "chat");
    button.disabled = state.sending;
    button.dataset.id = session.id;
    button.title = session.title;
    if (session.id === state.selected) button.setAttribute("aria-current", "page");
    button.append(element("span", "session-label", session.title));
    return button;
  });
  if (nodes.length === 0) {
    const message = state.connection !== "online" ? t("historyOffline") : query ? t("noMatches") : t("noHistory");
    nodes.push(element("p", "session-empty", message));
  }
  if (state.hasMoreSessions) nodes.push(actionButton(t("moreSessions"), "more-sessions", "session-item session-more"));
  ui.sessions.replaceChildren(...nodes);
}

function rememberDraft() {
  if (ui.prompt.value) state.drafts.set(state.selected, ui.prompt.value);
  else state.drafts.delete(state.selected);
}

function updateTitle() {
  $("#pin-session").hidden = !state.selected;
  const session = state.sessions.find(item => item.id === state.selected);
  ui.title.textContent = session?.title ?? t("new");
  const projectId = session ? sessionGroup(session) : state.project;
  $("#current-project").textContent = state.projects.find(item => item.id === projectId)?.name ?? t("workspace");
  $("[data-action='move-project']").hidden = !session || !state.projects.length;
  $("[data-action='back']").disabled = state.navIndex < 1 || state.sending;
  $("[data-action='forward']").disabled = state.navIndex >= state.navigation.length - 1 || state.sending;
  $("[data-action='delete']").hidden = !session || state.connection !== "online";
}

function updateControls() {
  renderConversationMode();
  ui.prompt.style.height = "auto";
  const promptHeight = Math.min(ui.prompt.scrollHeight, Math.min(window.innerHeight * .27, 215));
  ui.prompt.style.height = promptHeight + "px";
  ui.prompt.style.overflowY = ui.prompt.scrollHeight > promptHeight + 1 ? "auto" : "hidden";
  const active = state.runs.some(runActive);
  ui.send.hidden = active;
  const canSubmit = state.connection === "online" || (desktop && state.nameSetup && state.assistantProfile.pending);
  ui.send.disabled = !canSubmit || state.loading || state.sending || !ui.prompt.value.trim();
  ui.prompt.placeholder = t(state.nameSetup ? "assistantNamePlaceholder" : "placeholder");
  ui.stop.hidden = !active;
  ui.stop.disabled = state.connection !== "online" || state.stopping;
  updateLatestControl();
  for (const button of document.querySelectorAll("[data-action='new'], [data-action='session']")) {
    button.disabled = state.sending;
  }
  $("[data-action='delete']").disabled = active || state.loading || state.sending;
  updateTitle();
}

function currentMode() {
  if (!state.selected) return state.newMode;
  const metadata = state.sessions.find(item => item.id === state.selected)?.metadata;
  return !Object.hasOwn(metadata ?? {}, "conversation_mode") || metadata.conversation_mode === "work" ? "work" : "chat";
}

function modeLabel(mode) { return mode === "work" ? "conversationWork" : "conversationChat"; }

function renderConversationMode() {
  const mode = currentMode();
  if (ui.workspace.dataset.conversationMode !== mode) ui.workspace.dataset.conversationMode = mode;
  ui.workspace.toggleAttribute("data-chat-thread", mode === "chat" && Boolean(state.selected));
  const picker = $("#conversation-mode-picker");
  const badge = $("#conversation-mode-badge");
  picker.hidden = Boolean(state.selected);
  picker.disabled = state.sending;
  picker.dataset.mode = mode;
  picker.querySelector('input[value="' + mode + '"]').checked = true;
  badge.hidden = !state.selected;
  badge.textContent = t(modeLabel(mode));
  badge.title = t("conversationModeLocked");
  $("#conversation-mode-detail").textContent = t(modeLabel(mode) + "Detail");
  for (const button of document.querySelectorAll("[data-work-only], [data-chat-only]")) {
    button.hidden = button.hasAttribute("data-work-only") ? mode === "chat" : mode === "work";
  }
}

function assistantNameLabel() {
  const label = element("strong", "", state.assistantProfile.name || t("app"));
  label.dataset.assistantName = "";
  return label;
}

function assistantIntro(interactive) {
  const row = element("article", "answer-row assistant-intro");
  const avatar = element("span", "answer-avatar", "∞");
  avatar.setAttribute("aria-hidden", "true");
  const content = element("div");
  const heading = element("div", "answer-head");
  heading.append(assistantNameLabel());
  content.append(heading, element("p", "assistant-intro-question", t("assistantNameQuestion")));
  if (interactive) {
    const actions = element("div", "assistant-name-actions");
    const choose = actionButton(t("assistantNameChoose"), "", "text-button");
    choose.setAttribute("aria-pressed", String(state.nameSetup));
    choose.addEventListener("click", () => {
      state.nameSetup = true;
      renderAssistantGuide();
      updateControls();
      ui.prompt.focus();
    });
    const skip = actionButton(t("assistantNameDefault"), "", "text-button");
    skip.addEventListener("click", () => void dismissAssistantIntro().catch(issue));
    actions.append(choose, skip);
    content.append(actions);
    if (state.nameSetup) content.append(element("p", "assistant-name-input-help", t("assistantNameInputHelp")));
  }
  row.append(avatar, content);
  return row;
}

function renderAssistantGuide() {
  const guide = $("#assistant-name-guide");
  guide.hidden = !state.assistantProfile.pending || Boolean(state.selected);
  guide.replaceChildren(...(guide.hidden ? [] : [assistantIntro(true)]));
}

function applyAssistantProfile(profile) {
  if (profile.revision < state.assistantProfile.revision) return;
  state.assistantProfile = profile;
  if (!profile.pending) state.nameSetup = false;
  for (const label of document.querySelectorAll("[data-assistant-name]")) {
    label.textContent = profile.name || t("app");
  }
  renderAssistantGuide();
  updateControls();
}

async function refreshAssistantProfile() {
  applyAssistantProfile(await rpc("assistant.profile"));
}

async function dismissAssistantIntro() {
  applyAssistantProfile(await rpc("assistant.onboard.dismiss"));
}

function assistantNameEditor() {
  const form = element("form", "assistant-name-editor");
  const input = element("input");
  input.maxLength = 24;
  input.autocomplete = "off";
  input.setAttribute("aria-label", t("assistantName"));
  input.value = state.assistantProfile.name ?? "";
  input.placeholder = t("app");
  const save = element("button", "primary-button", t("assistantNameSave"));
  save.type = "submit";
  const feedback = element("span", "assistant-name-feedback");
  feedback.setAttribute("role", "status");
  form.append(input, save, feedback);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    save.disabled = true;
    delete feedback.dataset.error;
    try {
      const profile = await rpc("assistant.name.set", { name: input.value.trim() || null });
      applyAssistantProfile(profile);
      input.value = state.assistantProfile.name ?? "";
      feedback.textContent = t("assistantNameSaved");
    } catch (error) {
      feedback.dataset.error = "true";
      feedback.textContent = t(error.message.replace(/^invalid request: /, ""));
    } finally {
      save.disabled = false;
    }
  });
  return form;
}

function renderRun(run) {
  const active = runActive(run);
  const entry = element("article", "run");
  entry.dataset.run = run.id;
  entry.append(element("div", "user-message", run.input));

  const row = element("div", "answer-row");
  const avatar = element("span", "answer-avatar", "∞");
  avatar.setAttribute("aria-hidden", "true");
  const detail = element("div");
  const head = element("div", "answer-head");
  const status = element("span", "run-status", t(labels[run.status] ?? run.status));
  status.dataset.active = active;
  status.dataset.warning = !active && run.status !== "completed";
  head.append(assistantNameLabel(), status);
  detail.append(head);

  if (run.options?.routing === "auto" && run.options.model) {
    head.append(element("span", "run-status", t("autoRouter") + " · " + run.options.model));
  }
  if (run.options?.handoff_from) {
    const origin = state.sessions.find(session => session.id === run.options.handoff_from);
    const source = actionButton(t("kiteRelation", { name: origin?.title || t("kite") }), "handoff-source");
    source.dataset.id = run.options.handoff_from;
    head.append(source);
  }
  if (active) {
    const activity = runActivity(run.id);
    detail.append(activity.line.node);
    updateRunActivity(run, activity);
  }
  if (run.output) renderInteractive(detail, run.output, run.id, text => {
    ui.prompt.value += (ui.prompt.value ? "\n\n" : "") + text;
    updateControls();
    ui.prompt.focus();
  }, formatReply);
  else if (run.status === "completed") detail.append(element("div", "run-status", t("emptyReply")));
  else if (active || state.liveText.has(run.id)) {
    const live = element("div", "reply-live");
    const text = state.liveText.get(run.id);
    if (text) live.append(text.node);
    detail.append(live);
  }
  if (run.error && run.status !== "cancelled") {
    const status = statusKind(run.error);
    detail.append(element("div", "run-error", status ? t(status.title) : run.error));
    if (status) detail.append(actionButton(t("statusDetails"), "run-status", "text-button", "info"));
    if (status) detail.lastElementChild.dataset.id = run.id;
  }
  for (const event of state.toolEvents.get(run.id) ?? []) {
    if (event.kind !== "tool.finished") continue;
    detail.append(renderToolResult(event.payload));
  }
  for (const approval of state.approvals.get(run.id) ?? []) detail.append(renderApproval(approval));

  const actions = element("div", "run-actions");
  if (run.output) {
    const copy = actionButton(t("copy"), "copy", "text-button", "copy");
    copy.dataset.id = run.id;
    actions.append(copy);
  }
  const copyPrompt = actionButton(t("copyPrompt"), "copy-prompt", "text-button", "copy");
  copyPrompt.dataset.id = run.id;
  actions.append(copyPrompt);
  const events = actionButton(t("logs"), "events", "text-button", "log");
  events.dataset.id = run.id;
  actions.append(events);
  row.append(avatar, detail);
  detail.append(actions);
  entry.append(row);
  return entry;
}

function runActivity(id) {
  if (!state.activityLines.has(id)) state.activityLines.set(id, {
    line: createActivityLine(), task: "activityPlan", thinking: false, answering: false,
  });
  return state.activityLines.get(id);
}

function updateRunActivity(run, activity = runActivity(run.id)) {
  const waiting = run.status === "waiting_approval";
  activity.line.update(waiting && activity.task === "activityPlan" ? "activityApproval" : activity.task,
    !waiting && activity.thinking ? "thinking" : activity.answering ? "answer" : "task");
}

function renderApproval(approval) {
  const card = element("div", "approval");
  const preview = approval.arguments?.preview;
  const args = preview?.diff
    ? element("pre", "tool-diff", preview.diff + (preview.diff_truncated ? "\n" + t("outputTruncated") : ""))
    : element("pre", "", JSON.stringify(approval.arguments, null, 2));
  const actions = element("div", "approval-actions");
  if (["user.question", "plan.review"].includes(approval.tool_name)) {
    actions.append(actionButton(t("canvasAnswer"), "canvas", "primary-button"));
    card.append(element("strong", "", approval.tool_name), actions);
    return card;
  }
  for (const [label, approved] of [[t("deny"), false], [t("approve"), true]]) {
    const button = actionButton(label, "approval", approved ? "primary-button" : "text-button");
    button.dataset.id = approval.id;
    button.dataset.approved = approved;
    actions.append(button);
  }
  card.append(element("strong", "", t("toolApproval", { name: approval.tool_name })), args, actions);
  return card;
}

function renderToolResult(payload) {
  const card = element("details", "tool-result");
  const ok = payload.ok === true;
  const name = payload.name || t("toolResult");
  card.append(element("summary", "", `${name} · ${ok ? t("toolSucceeded") : t("toolFailed")}`));
  const result = payload.result;
  if (ok && result?.kind === "plugin-draft" && desktop) {
    card.append(element("p", "tool-meta", result.path));
    const review = actionButton(t("pluginDraftReview"), "plugin-market", "text-button", "layers");
    review.dataset.path = result.path;
    card.append(review);
    return card;
  }
  if (ok && result?.kind === "image" && /^\/generated\/[\da-f-]{36}\.png$/i.test(result.src)) {
    const figure = element("figure", "chat-image-result");
    const trigger = element("button", "chat-image-preview");
    trigger.type = "button";
    trigger.setAttribute("aria-label", t("chatImagePreview"));
    const image = element("img");
    image.src = result.src; image.alt = t("chatImageResult"); image.loading = "lazy";
    trigger.append(image);
    trigger.addEventListener("click", () => {
      const full = image.cloneNode();
      full.className = "chat-image-full";
      const href = element("a", "text-button", t("chatImageDownload"));
      href.href = result.src; href.download = result.id + ".png";
      openDialog(t("chatImagePreview"), full, href);
    });
    figure.append(trigger, element("figcaption", "", result.model + " · " + result.size));
    return figure;
  }
  if (!ok && result?.kind !== "terminal") {
    card.append(element("pre", "tool-output tool-error", payload.output || t("toolFailed")));
    return card;
  }
  if (!ok) card.dataset.failed = "true";
  const fileLink = path => {
    if (!desktop) return element("span", "", path);
    const open = actionButton(path, "open-artifact", "text-button", "arrow");
    open.dataset.path = path;
    return open;
  };
  if (result?.kind === "terminal") {
    const code = result.exit_code == null ? t("unknownExitCode") : `${t("exitCode")} ${result.exit_code}`;
    card.append(element("div", "tool-meta", `${code} · ${result.success ? t("commandSucceeded") : t("commandFailed")}`));
    for (const [label, chunks, content, truncated] of [
      [t("stdout"), result.stdout_chunks, result.stdout, result.stdout_truncated],
      [t("stderr"), result.stderr_chunks, result.stderr, result.stderr_truncated],
    ]) {
      if (!content) continue;
      card.append(element("h4", "tool-stream-label", label));
      const pre = element("pre", "tool-output");
      const text = Array.isArray(chunks) && chunks.length ? chunks.join("") : content;
      pre.textContent = text + (truncated ? `\n${t("outputTruncated")}` : "");
      card.append(pre);
    }
  } else if (result?.kind === "file-read") {
    card.append(fileLink(result.path));
    const text = result.content.replace(/\r?\n$/, "");
    const pre = element("pre", "tool-output");
    if (result.line_count) pre.textContent = text.split(/\r?\n/).map((line, i) => `${result.offset + i} │ ${line}`).join("\n");
    card.append(pre);
    if (result.line_truncated) card.append(element("small", "tool-meta", t("outputTruncated")));
    if (result.next_offset) card.append(element("small", "tool-meta", t("fileReadNext", { line: result.next_offset })));
  } else if (result?.kind === "file-search") {
    const rows = element("ul", "tool-file-matches");
    for (const match of result.matches) {
      const row = element("li");
      row.append(fileLink(match.path));
      if (match.line) row.append(element("code", "", ` ${match.line} │ ${match.text}`));
      rows.append(row);
    }
    card.append(rows.childElementCount ? rows : element("span", "tool-meta", t("fileSearchEmpty")));
    if (result.truncated) card.append(element("small", "tool-meta", t("outputTruncated")));
  } else if (result?.kind === "artifact" || result?.kind === "diff") {
    if (result.diff) card.append(element("pre", "tool-diff", result.diff + (result.diff_truncated ? `\n${t("outputTruncated")}` : "")));
    if (result.kind === "artifact" && result.path && desktop) {
      const open = actionButton(t("openArtifact"), "open-artifact", "text-button", "arrow");
      open.dataset.path = result.path;
      card.append(open);
    }
  } else if (payload.output) {
    card.append(element("pre", "tool-output", payload.output));
  }
  return card;
}

function renderConversation(scrollToEnd = false) {
  ui.welcome.hidden = Boolean(state.selected);
  ui.transcript.hidden = !state.selected;
  if (!state.selected) void refreshClientPluginSurface();
  renderAssistantGuide();
  if (!state.selected) {
    ui.viewport.scrollTop = 0;
    ui.transcript.replaceChildren();
    return;
  }

  const nodes = [];
  if (state.loading) nodes.push(element("p", "session-empty", t("loadingThread")));
  if (!state.loading && !state.runs.length && !state.legacy.length) nodes.push(element("p", "session-empty", t("threadEmpty")));
  if (state.legacy.length) {
    nodes.push(element("h2", "legacy-heading", t("legacyHistory")));
    if (state.moreLegacy) nodes.push(actionButton(t("legacyMore"), "more-legacy"));
    nodes.push(...state.legacy.map(renderLegacyMessage));
  }
  if (state.runs.length >= state.runLimit) nodes.push(actionButton(t("earlier"), "more-runs"));
  if (state.runs.some(run => run.options?.assistant_rename === "setup")) nodes.push(assistantIntro(false));
  nodes.push(...state.runs.map(renderRun));
  ui.transcript.replaceChildren(...nodes);
  if (scrollToEnd) ui.viewport.scrollTop = ui.viewport.scrollHeight;
  updateLatestControl();
}

function renderLegacyMessage(message) {
  if (message.role === "user") return element("div", "user-message legacy-user", message.content);
  if (message.role === "assistant") {
    const body = element("article", "legacy-message");
    body.append(element("small", "", message.model || t("app")), formatReply(message.content));
    return body;
  }
  const details = element("details", "legacy-tool");
  const label = { tool: t("legacyTool"), tool_call: t("legacyCall") }[message.role] ?? message.role;
  details.append(element("summary", "", label), element("pre", "", message.content));
  return details;
}

async function selectSession(id, preserveDraft = true, track = true, persist = true) {
  if (id) {
    let session = state.sessions.find(item => item.id === id);
    if (!session) { session = await rpc("session.get", { id }); state.sessions.push(session); }
    if (desktop && !canSeeSession(session)) throw new Error("communitySessionAccount");
  }
  state.nameSetup = false;
  clearTimeout(state.pollTimer);
  state.flight?.();
  state.progress.abort();
  state.progress = new AbortController();
  state.liveText.clear();
  for (const activity of state.activityLines.values()) activity.line.dispose();
  state.activityLines.clear();
  if (preserveDraft) rememberDraft();
  const view = ++state.view;
  state.selected = id;
  if (track) trackSelection(id);
  if (persist) saveStorage(selectionStorage, selectionKey(), id);
  state.runLimit = runPageSize;
  state.runs = [];
  state.toolEvents.clear();
  state.eventCursors.clear();
  state.legacy = [];
  state.moreLegacy = false;
  state.approvals = new Map();
  state.loading = Boolean(id);
  ui.prompt.value = state.drafts.get(id) ?? "";
  closeRail();
  renderSessions();
  renderConversation();
  updateControls();
  if (!id) return;
  try {
    await loadRuns(view);
  } finally {
    if (view === state.view) {
      state.loading = false;
      renderConversation(true);
      const motion = getComputedStyle(ui.transcript).getPropertyValue("--motion-panel").trim();
      if (parseFloat(motion) > 0) {
        ui.transcript.animate([{ opacity: .45, translate: "0 3px" }, { opacity: 1, translate: "0 0" }],
          { duration: parseFloat(motion) * (motion.endsWith("ms") ? 1 : 1000), easing: "ease-out" });
      }
      updateControls();
      for (const run of state.runs.filter(runActive)) watchProgress(run);
      schedulePoll();
    }
  }
}

async function loadRuns(view) {
  const id = state.selected;
  const [runs, legacy] = await Promise.all([
    rpc("run.list", { session_id: id, limit: state.runLimit }),
    id?.startsWith("legacy:") && !state.legacy.length ? rpc("legacy.history", { id, limit: legacyPageSize }) : null,
  ]);
  if (view !== state.view) return;
  state.runs = runs.reverse();
  await refreshToolEvents(view, state.runs);
  if (legacy) {
    state.legacy = legacy;
    state.moreLegacy = legacy.length === legacyPageSize;
  }
  await refreshApprovals(view, state.runs);
}

async function refreshApprovals(view, runs) {
  const waiting = runs.filter(run => run.status === "waiting_approval");
  const lists = await Promise.all(waiting.map(async run => [run.id, await rpc("approval.list", { run_id: run.id })]));
  if (view === state.view) state.approvals = new Map(lists);
}

async function refreshToolEvents(view, runs) {
  const recent = runs.slice(-50);
  const results = await Promise.all(recent.map(async run => {
    const after = state.eventCursors.get(run.id) ?? 0;
    const events = await rpc("run.events", { id: run.id, after, limit: 2000 });
    return [run.id, events];
  }));
  if (view !== state.view) return;
  let assistantRenamed = false;
  let pluginFailed = false;
  for (const [runId, events] of results) {
    if (!events.length) continue;
    assistantRenamed ||= events.some(event => event.kind === "tool.finished" &&
      event.payload.name === "agent.name.ed" && event.payload.ok);
    const collected = state.toolEvents.get(runId) ?? [];
    pluginFailed ||= events.some(event => event.kind === "tool.finished" &&
      event.payload.ok === false && String(event.payload.name ?? "").startsWith("zplug_"));
    collected.push(...events.filter(event => event.kind === "tool.finished").map(event => ({ kind: event.kind, payload: event.payload })));
    state.toolEvents.set(runId, collected.slice(-100));
    state.eventCursors.set(runId, events[events.length - 1].seq);
    const run = runs.find(item => item.id === runId);
    if (!runActive(run)) continue;
    const activity = runActivity(runId);
    for (const event of events) {
      const task = activityForEvent(event);
      if (task) activity.task = task;
      if (event.kind === "tool.started") {
        activity.thinking = false;
        activity.answering = false;
      }
    }
    updateRunActivity(run, activity);
  }
  if (assistantRenamed) await refreshAssistantProfile().catch(() => {});
  if (pluginFailed) void showPluginRecoveryDialog();
}

function atTranscriptEnd() {
  return ui.viewport.scrollHeight - ui.viewport.scrollTop - ui.viewport.clientHeight < 90;
}

function updateLatestControl() {
  if (ui.latest) ui.latest.hidden = !state.selected || atTranscriptEnd();
}

async function watchProgress(run) {
  if (!run.options?.stream) return;
  const signal = state.progress.signal;
  let turn = 0;
  let offset = 0;
  let thinking = false;
  let failures = 0;
  const current = () => !signal.aborted && state.connection === "online" &&
    state.runs.some(item => item.id === run.id && runActive(item));
  while (current()) {
    let update;
    try {
      update = await rpc("run.progress", { id: run.id, turn, offset, thinking }, state.token, signal);
      failures = 0;
    } catch (error) {
      if (!current() || error.httpStatus === 401 || error.rpcCode === -32601) return;
      await new Promise(resolve => setTimeout(resolve, 100 * 2 ** Math.min(failures++, 4)));
      continue;
    }
    if (!current() || update?.done) return;
    if (!update) continue;
    const reset = turn !== update.turn || offset !== update.from;
    turn = update.turn;
    offset = update.offset;
    thinking = update.thinking === true;
    const activity = runActivity(run.id);
    activity.thinking = thinking;
    if (update.text) activity.answering = true;
    if (reset && !update.text) activity.answering = false;
    updateRunActivity(state.runs.find(item => item.id === run.id), activity);
    if (!update.text) continue;
    const follow = atTranscriptEnd();
    let stream = state.liveText.get(run.id);
    if (stream?.sealed) return;
    if (reset || !stream || stream.turn !== turn) {
      stream = createStreamText();
      stream.turn = turn;
      state.liveText.set(run.id, stream);
      ui.transcript.querySelector('[data-run="' + CSS.escape(run.id) + '"] .reply-live')
        ?.replaceChildren(stream.node);
    }
    stream.append(update.text);
    if (follow && (!document.querySelector(".draft-flight") ||
        stream.node.getBoundingClientRect().bottom > ui.viewport.getBoundingClientRect().bottom)) {
      ui.viewport.scrollTop = ui.viewport.scrollHeight;
    }
    await new Promise(resolve => setTimeout(resolve, 32));
  }
}

function schedulePoll() {
  clearTimeout(state.pollTimer);
  if (state.connection === "online" && state.runs.some(runActive)) state.pollTimer = setTimeout(poll, 750);
}

async function poll() {
  const view = state.view;
  const active = state.runs.filter(runActive);
  if (!active.length || state.connection !== "online") return;

  try {
    if (desktop) {
      const recovery = await rpc("plugin.recovery.status").catch(() => null);
      if (recovery?.pending && recovery.failures?.length) void showPluginRecoveryDialog();
    }
    const updates = await Promise.all(active.map(run => rpc("run.get", { id: run.id })));
    if (view !== state.view) return;
    const previousApprovals = JSON.stringify([...state.approvals]);
    await refreshApprovals(view, updates);
    const previousEvents = JSON.stringify([...state.toolEvents]);
    await refreshToolEvents(view, updates);
    if (view !== state.view) return;
    await Promise.all(updates.filter(run => run.output && !runActive(run)).map(run =>
      state.liveText.get(run.id)?.finish(run.output)));
    if (view !== state.view) return;
    let changed = previousApprovals !== JSON.stringify([...state.approvals]) || previousEvents !== JSON.stringify([...state.toolEvents]);
    for (const run of updates) {
      const index = state.runs.findIndex(item => item.id === run.id);
      if (index < 0) continue;
      if (state.runs[index].status !== run.status || state.runs[index].output !== run.output) {
        changed = true;
        ui.live.textContent = t(labels[run.status] ?? run.status);
        if (run.error) showStatus(run.error, () => restoreRunDraft(run), "restoreDraft");
        if (!runActive(run) && getPref("runAlerts", false)) {
          showNotice(t("finishNotice", { status: ui.live.textContent }));
        }
      }
      state.runs[index] = run;
      if (!runActive(run)) {
        state.activityLines.get(run.id)?.line.dispose();
        state.activityLines.delete(run.id);
      }
      if (run.output) state.liveText.delete(run.id);
    }
    if (changed) {
      const atEnd = atTranscriptEnd();
      const focus = ui.transcript.contains(document.activeElement) ? document.activeElement.dataset : null;
      renderConversation(atEnd);
      if (focus?.action && focus.id) {
        const next = [...ui.transcript.querySelectorAll("button")].find(node =>
          node.dataset.action === focus.action && node.dataset.id === focus.id &&
          node.dataset.approved === focus.approved);
        next?.focus({ preventScroll: true });
      }
      updateControls();
    }
  } catch (error) {
    if (view === state.view) issue(error);
  } finally {
    if (view === state.view) schedulePoll();
  }
}

function availableProviders() {
  return (state.health?.providers ?? []).map(provider=>{
    const info=state.workspaceInfo?.providers.find(item=>item.id===provider.id);
    return {...provider,...info,name:info?.name||provider.id,models:info?.models??[]};
  });
}

function updateModel() {
  modelPicker.sync(availableProviders(),state.model);
  $("#skill-button").textContent = t("studioSkills") + (state.skills.length ? " · " + state.skills.length : "");
  $("#send-hint").textContent = t(getPref("sendKey", "enter") === "ctrl" ? "ctrlEnter" : "enter");
}

function setSelectedSkills(values) {
  state.skills = values;
  saveStorage(localStorage, "zf.astra.skills", JSON.stringify(values));
  updateModel();
}

function runOptions(override) {
  const community_account_id = desktop ? state.communityAccountId ?? "none" : undefined;
  const image_tools = desktop;
  const local_time_offset_minutes = desktop && getPref("messageLocalTime", true) ? -new Date().getTimezoneOffset() : undefined;
  const context = { skills: state.skills, stream: true, community_account_id, image_tools, local_time_offset_minutes };
  if (override?.provider_id) {
    const provider = state.health?.providers?.find(item => item.id === override.provider_id);
    return { ...context, ...override, provider_account_scope: provider?.account_scope || undefined };
  }
  if (state.model.auto) return { ...context, routing: "auto" };
  const provider = state.health?.providers?.find(item => item.id === state.model.provider);
  return { ...context, provider_id: state.model.provider?.startsWith("chatgpt-") ? state.model.provider : provider?.id,
    provider_account_scope: provider?.account_scope || undefined, model: state.model.name || undefined,
    reasoning: state.model.reasoning || undefined };
}

async function sendMessage() {
  const input = ui.prompt.value.trim();
  if (!input || ui.send.disabled || state.runs.some(runActive)) return;
  const setup = state.nameSetup && state.assistantProfile.pending;
  const chosen = availableProviders().find(item => item.id === state.model.provider);
  if (state.model.provider?.startsWith("chatgpt-") && (!chosen || (state.model.name && !chosen.models.some(model => model.id === state.model.name)))) {
    showNotice(t("chatgptModelUnavailable"), "error");
    return;
  }
  if (!state.model.provider && !state.model.auto && state.health?.providers?.find(item => item.default)?.account_scope) {
    showNotice(t("chatgptSelectModel"), "error");
    return;
  }
  if (setup && ([...input].length > 24 || !/[\p{L}\p{N}]/u.test(input) ||
      !/^[\p{L}\p{N} ·_.'’∞-]+$/u.test(input))) {
    showNotice(t("invalidAssistantName"), "error");
    return;
  }
  const draft = ui.prompt.value;
  const mode = currentMode();
  const origin = captureDraft(ui.prompt, input);
  const view = state.view;
  const options = { ...runOptions(), assistant_rename: setup ? "setup" : "request" };
  if (mode === "chat") delete options.skills;
  let sessionId = state.selected;
  state.sending = true;
  updateControls();
  showNotice("");

  try {
    if (setup && state.connection !== "online") {
      applyAssistantProfile(await rpc("assistant.name.set", { name: input }));
      if (ui.prompt.value === draft) ui.prompt.value = "";
      rememberDraft();
      showNotice(t("assistantNameNamed", { name: state.assistantProfile.name }));
      return;
    }
    if (!setup && state.assistantProfile.pending) await dismissAssistantIntro().catch(() => {});
    if (!sessionId) {
      const title = setup ? t("assistantName") : [...input.replace(/\s+/g, " ")].slice(0, 34).join("");
      const session = await rpc("session.create", { title, mode, metadata: { source: "workbench", project_id: state.project } });
      sessionId = session.id;
      state.sessions.unshift(session);
      if (state.view === view) {
        state.selected = sessionId;
        trackSelection(sessionId);
        saveStorage(selectionStorage, selectionKey(), sessionId);
        state.drafts.delete(null);
      }
      renderSessions();
    }
    const run = await rpc("run.start", { session_id: sessionId, input, options });
    const sessionIndex = state.sessions.findIndex(session => session.id === sessionId);
    if (sessionIndex >= 0 && (run.options.community_account_id || run.options.provider_account_scope)) {
      state.sessions[sessionIndex].metadata = {
        ...state.sessions[sessionIndex].metadata,
        community_account_id: run.options.community_account_id,
        provider_account_scope: run.options.provider_account_scope,
      };
    }
    if (sessionIndex > 0) state.sessions.unshift(...state.sessions.splice(sessionIndex, 1));
    renderSessions();
    if (state.view === view) {
      state.nameSetup = false;
      state.runs.push(run);
      if (ui.prompt.value === draft) ui.prompt.value = "";
      rememberDraft();
      renderConversation(true);
      watchProgress(run);
      schedulePoll();
      if (ui.prompt.value === "") {
        state.flight?.();
        const bubble = ui.transcript.querySelector('[data-run="' + CSS.escape(run.id) + '"] > .user-message');
        state.flight = flyDraft(origin, bubble, ui.viewport);
      }
      ui.live.textContent = t("sent");
    }
  } catch (error) {
    if (state.view === view) renderConversation();
    if (!setup || error.message !== "invalid request: invalidAssistantName") issue(error);
    else showNotice(t("invalidAssistantName"), "error");
  } finally {
    state.sending = false;
    updateControls();
  }
}

function openDialog(title, ...children) {
  delete ui.dialog.dataset.kind;
  closeModelMenu();
  ui.dialogTitle.textContent = title;
  ui.dialogContent.replaceChildren(...children);
  state.dialogVersion++;
  if (!ui.dialog.open) ui.dialog.showModal();
  ui.dialog.scrollTop = 0;
  return state.dialogVersion;
}

async function showPluginRecoveryDialog() {
  if (!desktop || state.pluginRecoveryDialog || !$("#onboarding").hidden || ui.dialog.open) return;
  const recovery = await rpc("plugin.recovery.status").catch(() => null);
  if (!recovery?.pending || !recovery.failures?.length) return;
  state.pluginRecoveryDialog = true;
  const detail = element("p", "", t("pluginRecoveryDescription", { plugins: recovery.failures.join(", ") }));
  const actions = element("div", "dialog-actions");
  const later = actionButton(t("pluginRecoveryContinue"), "", "text-button");
  const manage = actionButton(t("plugins"), "", "text-button");
  const safe = actionButton(t("pluginRecoverySafeStart"), "", "danger-button");
  const dismiss = async () => {
    try { await rpc("plugin.recovery.dismiss"); ui.dialog.close(); }
    catch (error) { detail.textContent = error.message; }
    finally { state.pluginRecoveryDialog = false; }
  };
  later.addEventListener("click", dismiss);
  manage.addEventListener("click", async () => {
    await rpc("plugin.recovery.dismiss").catch(() => {});
    state.pluginRecoveryDialog = false;
    ui.dialog.close();
    panels.settings("plugins");
  });
  safe.addEventListener("click", async () => {
    safe.disabled = manage.disabled = later.disabled = true;
    detail.textContent = t("pluginRecoveryConfirm");
    try { await rpc("plugin.recovery.safeStart", { confirmed: true }); }
    catch (error) {
      detail.textContent = error.message;
      safe.disabled = manage.disabled = later.disabled = false;
    }
  });
  actions.append(later, manage, safe);
  openDialog(t("pluginRecoveryTitle"), detail, actions);
}

ui.dialog.addEventListener("close", () => { void showPluginRecoveryDialog(); });

const statusCards = {
  communityQuota: { title: "statusQuota", detail: "statusQuotaDetail", icon: "cpu", action: "accountBalance" },
  budget: { title: "statusBudget", detail: "statusBudgetDetail", icon: "cpu", action: "restoreDraft" },
  communityExpired: { title: "statusExpired", detail: "statusExpiredDetail", icon: "lock", action: "statusRelogin" },
  communityNetwork: { title: "statusNetwork", detail: "statusNetworkDetail", icon: "info" },
  communityRate: { title: "statusRate", detail: "statusRateDetail", icon: "clock", action: "restoreDraft" },
};

function statusKind(error) {
  const code = error?.replace(/^provider error: /, "");
  if (code?.startsWith("token budget exceeded:")) return statusCards.budget;
  return Object.hasOwn(statusCards, code) ? statusCards[code] : null;
}

function restoreRunDraft(run) {
  if (state.selected !== run.session_id) return;
  if (!ui.prompt.value) ui.prompt.value = run.input;
  else if (ui.prompt.value !== run.input) ui.prompt.value += "\n\n" + run.input;
  rememberDraft();
  updateControls();
  ui.prompt.focus();
}

function showStatus(error, recover, recoveryLabel = "statusRetry") {
  const status = statusKind(error);
  if (!status) return;
  const act = status.action === "statusRelogin" ? () => community.manage(true) :
    status.action === "accountBalance" ? () => rpc("community.balance").catch(issue) : recover;
  showCard(status,act,status.action ?? recoveryLabel,"statusLater");
}

function showCard(status,act,primaryLabel,laterLabel,markSeen) {
  const dialog = $("#status-dialog");
  if (dialog.open) return false;
  const close = actionButton("", "", "icon-button status-close", "close");
  close.setAttribute("aria-label", t("close"));
  close.addEventListener("click", () => dialog.close());
  const art = element("div", "status-art");
  art.setAttribute("aria-hidden", "true");
  const preview = element("div", "status-preview");
  const symbol = element("div", "status-symbol");
  symbol.append(icon(status.icon));
  const lines = element("div", "status-lines");
  lines.append(element("i"), element("i"), element("i"));
  preview.append(symbol, lines);
  art.append(preview, element("div", "status-pane"));
  const copy = element("div", "status-copy");
  const title = element("h2", "", typeof status.title === "function" ? status.title() : t(status.title));
  title.id = "status-dialog-title";
  const description = element("p", "", t(status.detail));
  description.id = "status-dialog-description";
  const actions = element("div", "status-actions");
  const primary = actionButton(t(act ? primaryLabel : "statusOkay"), "", "status-primary");
  primary.autofocus = true;
  primary.addEventListener("click", () => {
    dialog.close();
    Promise.resolve().then(act).catch(issue);
  });
  actions.append(primary);
  if (act) {
    const later = actionButton(t(laterLabel), "", "status-secondary");
    later.addEventListener("click", () => dialog.close());
    actions.append(later);
  }
  copy.append(title, description, actions);
  dialog.replaceChildren(art, close, copy);
  dialog.showModal();
  if (markSeen) dialog.addEventListener("close",markSeen,{once:true});
  return true;
}

function watchBreakReminder() {
  const dialogs = [ui.dialog, $("#status-dialog"), $("#community-signin")];
  let timer, checking = false, finished = false;

  async function check() {
    if (finished || checking) return;
    checking = true;
    clearTimeout(timer);
    let delay = 60_000;
    try {
      const { remaining_ms } = await rpc("desktop.breakReminder");
      if (remaining_ms === null) {
        finished = true;
      } else if (remaining_ms > 0) {
        delay = remaining_ms;
      } else if (document.hidden || !$("#onboarding").hidden || !$("#astra-boot").hidden || dialogs.some(node => node.open)) {
        delay = 5_000;
      } else if (showCard({ title: "breakTitle", detail: "breakDetail", icon: "clock" })) {
        finished = true;
        await rpc("desktop.breakReminder", { shown: true });
      }
    } catch { /* A temporary desktop RPC failure should not interrupt the user. */ }
    finally {
      checking = false;
      if (!finished) timer = setTimeout(check, delay);
    }
  }

  for (const dialog of dialogs) dialog.addEventListener("close", check);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void check(); });
  void check();
}

const tour = {
  settings:["settings","settings","guideSettings"], profile:["profilePage","person","guideProfile"],
  dashboard:["projectDashboard","layers","guideDashboard"], canvas:["canvas","canvas","guideCanvas"],
  images:["imageManager","image","guideImages"], "studio-config":["studioConfigure","cpu","guideModels"],
  automations:["automations","clock","guideAutomations"], customizations:["customizations","layers","guideCustomizations"],
  plugins:["plugins","layers","guidePlugins"], memory:["memory","layers","guideMemory"],
  workspaceSettings:["workspaceSettings","folder","guideWorkspace"], appearance:["appearance","settings","guideAppearance"],
};
function featureGuide(key, openDetails) {
  const feature = tour[key];
  if (!feature || !getPref("featureGuides",true) || getPref("guide."+key,false)) return;
  const [label,icon,detail] = feature;
  showCard({title:()=>t("guideWelcome",{page:t(label)}),detail,icon},
    openDetails || (()=>showCard({title:label,detail:tourSteps[key],icon},null,"statusOkay")),
    "guideTakeMe","guideLater",()=>setPref("guide."+key,true));
}

const tourSteps = {
  settings:"startSettings", appearance:"startAppearance", profile:"startProfile",
  dashboard:"startDashboard", canvas:"startCanvas", images:"startImages",
  automations:"startAutomations", customizations:"startCustomizations",
  workspaceSettings:"startWorkspace",
};

const release = "0.1.10";
function showRelease(force = false) {
  if (!force && (!getPref("featureGuides",true) || getPref("releaseSeen",null) === release)) return;
  showCard({title:"releaseTitle",detail:"releaseDetail",icon:"info"},()=>panels.settings(desktop ? "chatgptAccounts" : "about"),
    "guideTakeMe","guideLater",()=>setPref("releaseSeen",release));
}

function field(label, input, hint) {
  const node = element("label", "field");
  node.append(element("span", "", label), input);
  if (hint) node.append(element("small", "", hint));
  return node;
}

function dialogError() {
  const message = element("p", "run-error");
  message.hidden = true;
  message.setAttribute("role", "alert");
  return message;
}

function showDialogError(node, error) {
  node.textContent = error.message;
  node.hidden = false;
}

function formButtons(label) {
  const actions = element("div", "dialog-actions");
  const submit = element("button", "primary-button", label);
  submit.type = "submit";
  actions.append(actionButton(t("cancel"), "close-dialog"), submit);
  return [actions, submit];
}

function showConnection() {
  if (desktop) { void showDesktopConnection().catch(issue); return; }
  const form = element("form");
  const input = element("input");
  input.type = "password";
  input.required = true;
  input.autocomplete = "off";
  input.spellcheck = false;
  input.placeholder = t("tokenPlaceholder");
  const error = dialogError();
  const [actions, submit] = formButtons(t("connect"));
  form.append(
    element("p", "", t("tokenHelp")),
    field(t("token"), input), error, actions,
  );
  const version = openDialog(t("connectLocal"), form);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const token = input.value.trim();
    if (!token) return;
    submit.disabled = true;
    input.disabled = true;
    try {
      if (await connect(token) && ui.dialog.open && version === state.dialogVersion) ui.dialog.close();
    } catch (failure) {
      showDialogError(error, failure);
    } finally {
      submit.disabled = false;
      input.disabled = false;
    }
  });
  input.focus();
}

function showModel() {
  if (state.connection !== "online") {
    showConnection();
    return;
  }
  const form = element("form");
  const select = element("select");
  const providers = state.health.providers;
  const defaultName = providers.find(item => item.default)?.id;
  select.append(new Option(defaultName ? t("defaultPrefix", { name: defaultName }) : t("useDefault"), ""));
  for (const provider of providers) select.append(new Option(provider.id, provider.id));
  select.value = providers.some(item => item.id === state.model.provider) ? state.model.provider : "";
  const input = element("input");
  input.value = state.model.name ?? "";
  input.placeholder = t("modelPlaceholder");
  input.autocomplete = "off";
  input.spellcheck = false;
  input.maxLength = 160;
  const [actions] = formButtons(t("apply"));
  form.append(field(t("provider"), select), field(t("modelId"), input, t("modelHint")), actions);
  openDialog(t("chooseModel"), form);
  form.addEventListener("submit", event => {
    event.preventDefault();
    state.model = { provider: select.value, name: input.value.trim() };
    saveStorage(localStorage, modelKey, JSON.stringify(state.model));
    updateModel();
    ui.dialog.close();
  });
}

async function showTools() {
  const loading = element("p", "", t("loadingTools"));
  const version = openDialog(t("kernelTools"), loading);
  try {
    const tools = await rpc("tool.list");
    if (version !== state.dialogVersion || !ui.dialog.open) return;
    const list = element("div", "events-list");
    for (const tool of tools) {
      const card = element("details", "event-item");
      const title = element("summary", "", tool.name + (tool.requires_approval ? " · " + t("needsApproval") : ""));
      const text = element("p", "", tool.description);
      const schema = element("pre", "", JSON.stringify(tool.parameters, null, 2));
      card.append(title, text, schema);
      list.append(card);
    }
    ui.dialogContent.replaceChildren(list);
  } catch (error) {
    if (version === state.dialogVersion) loading.textContent = error.message;
  }
}

function showEvents(runId) {
  const list = element("div", "events-list");
  const message = element("p", "", t("loadingLogs"));
  const more = actionButton(t("moreEvents"), "event-page");
  const refresh = actionButton(t("refreshLogs"), "event-page");
  more.hidden = true;
  refresh.hidden = true;
  const actions = element("div", "dialog-actions");
  actions.append(refresh, more);
  const version = openDialog(t("logs"), message, list, actions);
  let cursor = 0;
  const limit = 100;

  async function load() {
    more.disabled = true;
    refresh.disabled = true;
    try {
      const events = await rpc("run.events", { id: runId, after: cursor, limit });
      if (version !== state.dialogVersion || !ui.dialog.open) return;
      for (const event of events) {
        const item = element("details", "event-item");
        const summary = element("summary", "", t(eventLabels[event.kind] ?? event.kind));
        const time = element("time", "", new Date(event.created_at).toLocaleTimeString(localeName(), { hour12: false }));
        time.dateTime = event.created_at;
        summary.append(time);
        item.append(summary, element("pre", "", JSON.stringify(event.payload, null, 2)));
        list.append(item);
        cursor = event.seq;
      }
      message.hidden = Boolean(list.childElementCount);
      if (!message.hidden) message.textContent = t("noEvents");
      more.hidden = events.length < limit;
      refresh.hidden = !more.hidden;
    } catch (error) {
      message.hidden = false;
      message.textContent = error.message;
      refresh.hidden = false;
    } finally {
      more.disabled = false;
      refresh.disabled = false;
    }
  }

  more.addEventListener("click", load);
  refresh.addEventListener("click", load);
  void load();
}

function showDelete() {
  const id = state.selected;
  if (!id || state.runs.some(runActive)) return;
  const text = element("p", "", t("deleteText", { name: ui.title.textContent }));
  const confirm = actionButton(t("deleteSession"), "confirm-delete", "danger-button");
  confirm.dataset.id = id;
  const actions = element("div", "dialog-actions");
  actions.append(actionButton(t("cancel"), "close-dialog"), confirm);
  openDialog(t("deleteTitle"), text, actions);
}

function openRail() {
  if (!mobile.matches) {
    const collapsed = $(".app").classList.toggle("rail-collapsed");
    ui.menu.setAttribute("aria-expanded", String(!collapsed));
    return;
  }
  if (ui.rail.classList.contains("is-open")) { closeRail(); return; }
  ui.rail.classList.add("is-open");
  ui.scrim.hidden = false;
  ui.menu.setAttribute("aria-expanded", "true");
  $(".workspace").inert = true;
  $(".rail-close").focus();
}

function closeRail() {
  if (!ui.rail.classList.contains("is-open")) return;
  ui.rail.classList.remove("is-open");
  ui.scrim.hidden = true;
  ui.menu.setAttribute("aria-expanded", String(!mobile.matches && !$(".app").classList.contains("rail-collapsed")));
  $(".workspace").inert = false;
  if (ui.rail.contains(document.activeElement)) ui.menu.focus();
}

async function fetchMoreSessions(button) {
  button.disabled = true;
  try {
    const page = await rpc("session.list", { limit: sessionPageSize, offset: state.sessions.length });
    const ids = new Set(state.sessions.map(session => session.id));
    state.sessions.push(...page.filter(session => !ids.has(session.id)));
    state.hasMoreSessions = page.length === sessionPageSize;
    renderSessions();
  } finally {
    button.disabled = false;
  }
}

async function fetchMoreRuns(button) {
  const view = state.view;
  const oldHeight = ui.viewport.scrollHeight;
  button.disabled = true;
  state.runLimit += runPageSize;
  clearTimeout(state.pollTimer);
  try {
    await loadRuns(view);
    if (view !== state.view) return;
    renderConversation();
    ui.viewport.scrollTop += ui.viewport.scrollHeight - oldHeight;
    updateControls();
  } catch (error) {
    if (view === state.view) state.runLimit -= runPageSize;
    throw error;
  } finally {
    button.disabled = false;
    if (view === state.view) schedulePoll();
  }
}

async function stopRun() {
  const run = state.runs.findLast(runActive);
  if (!run || state.stopping) return;
  state.stopping = true;
  updateControls();
  try {
    await rpc("run.cancel", { id: run.id });
    schedulePoll();
  } finally {
    state.stopping = false;
    updateControls();
  }
}

async function resolveApproval(button) {
  const card = button.closest(".approval");
  const buttons = [...card.querySelectorAll("button")];
  for (const control of buttons) control.disabled = true;
  try {
    await rpc("approval.resolve", { id: button.dataset.id, approved: button.dataset.approved === "true" });
    card.remove();
    schedulePoll();
  } catch (error) {
    for (const control of buttons) control.disabled = false;
    throw error;
  }
}

async function confirmDelete(button) {
  button.disabled = true;
  const id = button.dataset.id;
  try {
    await rpc("session.delete", { id });
    state.sessions = state.sessions.filter(session => session.id !== id);
    state.navigation = state.navigation.map(item => item === id ? null : item);
    delete state.membership[id];
    saveStorage(localStorage, membershipKey, JSON.stringify(state.membership));
    state.drafts.delete(id);
    if (state.selected === id) await selectSession(null, false);
    else renderSessions();
    ui.dialog.close();
  } finally {
    button.disabled = false;
  }
}

async function connectDesktop(warm) {
  const [current, chatgpt] = await Promise.all([
    rpc("community.status").catch(() => null), rpc("chatgpt.accounts").catch(() => null),
  ]);
  community.setSession(current ?? { connected: false });
  community.setChatGpt(chatgpt);
  await updateAccountScope(current ?? { connected: false });
  const nextScope = chatgpt?.accounts.find(row => row.active && row.connected)?.account_scope ?? null;
  if (state.chatGptAccountScope && state.chatGptAccountScope !== nextScope) {
    studio.hide();
    await selectSession(null, false, false, false);
  }
  state.chatGptAccountScope = nextScope;
  state.desktopInfo = await rpc("desktop.status");
  if (state.desktopInfo.ready) {
    await connect("", warm);
    const recovery = await rpc("plugin.recovery.status").catch(() => null);
    if (recovery?.disabled) showNotice(t("pluginSafeModeActive"));
    else if (recovery?.pending) void showPluginRecoveryDialog();
  }
  else {
    state.health = state.workspaceInfo = null;
    updateModel();
    setConnection("auth");
    await refreshLegacy(undefined, warm);
    try {
      state.sessions = warm?.sessions ?? await rpc("session.list", { limit: sessionPageSize });
      state.hasMoreSessions = state.sessions.length === sessionPageSize;
      const selected = getPref("restore", true) ? storedSession() : "";
      if (selected && selected !== state.selected && state.sessions.some(item => item.id === selected && canSeeSession(item))) await selectSession(selected);
    } catch { /* Empty workspaces may have no existing conversation store. */ }
    renderSessions();
    showNotice(t("setupHint"));
  }
}

async function updateAccountScope(active) {
  const next = active.connected ? active.account_id ?? null : null;
  state.communityLegacySelection = Boolean(next && active.migrated_legacy);
  if (state.communityAccountId === next) return;
  rememberDraft();
  state.drafts.delete(null);
  state.communityAccountId = next;
  studio.hide();
  await selectSession(null, false, false, false);
}

async function refreshLegacy(token, warm) {
  const data = warm ? warm.legacy : await rpc("legacy.layout", {}, token).catch(() => null);
  if (!data) return false;
  studio.restoreLegacy(data);
  for (const node of data.nodes) {
    state.legacyProjects.set(node.ref, node.project);
    if (node.team) state.legacyTeams.set(node.ref,node.team);
  }
  const known = new Set(state.projects.map(project => project.id));
  state.projects.push(...data.projects.filter(project => !known.has(project.id)));
  renderProjects();
  return true;
}

async function showDesktopConnection() {
  await connectDesktop();
  const names = state.desktopInfo.missing_keys;
  if (!names.length) { panels.settings("models"); return; }
  const form = element("form");
  form.append(element("p", "", t("keysHelp")));
  const fields = new Map();
  for (const name of names) {
    const input = element("input");
    input.type = "password";
    input.required = true;
    input.autocomplete = "off";
    fields.set(name, input);
    form.append(field(t("keyField", { name }), input));
  }
  const error = dialogError();
  const [actions, submit] = formButtons(t("connect"));
  form.append(error, actions);
  const version = openDialog(t("supplyKeys"), form);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    submit.disabled = true;
    try {
      await rpc("desktop.start", Object.fromEntries([...fields].map(([name, input]) => [name, input.value])));
      for (const input of fields.values()) input.value = "";
      await connectDesktop();
      if (version === state.dialogVersion) ui.dialog.close();
    } catch (failure) {
      showDialogError(error, failure);
    } finally {
      submit.disabled = false;
    }
  });
}

function closeModelMenu() {modelPicker.close();}

const modelPicker=createAstraComposer({
  t,ready:()=>state.connection==="online",showConnection,
  showSettings:()=>desktop?location.assign("/astra/models/index.html"):showModel(),
  refreshModels:async provider=>{
    if (!desktop) throw new Error(t("desktopOnlyModelRefresh"));
    if (provider==="zhufeng-community") {
      const result=await rpc("community.syncModels");
      const info=state.workspaceInfo?.providers.find(item=>item.id===provider);
      if (info) info.models=result.models;
      updateModel();
      return {models:result.models.map(model=>model.id)};
    }
    const plan = state.health?.providers.find(row => row.id === provider && row.account_scope);
    if (plan) {
      try {
        const result = await rpc("chatgpt.models", { account_id: plan.account_scope.slice("chatgpt:".length) });
        if (result.catalog_error) throw new Error([t(result.catalog_error), result.catalog_diagnostic].filter(Boolean).join(" · "));
        return { models: result.models.map(model => model.slug) };
      } finally {
        await connectDesktop();
      }
    }
    return {models:await rpc("studio.modelList",provider)};
  },
  openPlanUsage:()=>rpc("link.open", {url:"https://chatgpt.com/settings/usage"}),
  onChange(selection) {
    state.model=selection;
    saveStorage(localStorage,modelKey,JSON.stringify(state.model));
  },
});

function trackSelection(id) {
  if (state.navigation[state.navIndex] === id) return;
  state.navigation.splice(state.navIndex + 1, state.navigation.length, id);
  state.navIndex = state.navigation.length - 1;
}

async function stepNavigation(step) {
  const next = state.navIndex + step;
  if (state.sending || next < 0 || next >= state.navigation.length) return;
  state.navIndex = next;
  await selectSession(state.navigation[next], true, false);
}

function sessionGroup(session) {
  if (!session) return null;
  return Object.hasOwn(state.membership, session.id) ? state.membership[session.id] :
    session.metadata?.project_id ?? state.legacyProjects.get(session.id);
}

function renderProjects() {
  const groupButton = (id, label, glyph) => {
    const row = element("div", "project-row");
    row.dataset.selected = String(state.project === id);
    const button = actionButton("", "project", "session-item", glyph);
    button.dataset.id = id ?? "";
    button.append(element("span", "session-label", label));
    row.append(button);
    if (id) {
      const edit = actionButton("", "edit-project", "icon-button", "settings");
      edit.dataset.id = id;
      edit.setAttribute("aria-label", t("renameProject") + " · " + label);
      row.append(edit);
    }
    return row;
  };
  $("#projects").replaceChildren(
    groupButton(null, t("allProjects"), "layers"),
    ...state.projects.map(item => groupButton(item.id, item.name, "folder")),
  );
}

async function setProject(id) {
  if (state.sending) return;
  state.project = id;
  renderProjects();
  if (id != null && state.selected && sessionGroup(state.sessions.find(item => item.id === state.selected)) !== id) {
    await selectSession(null);
  } else {
    closeRail();
    renderSessions();
    updateControls();
  }
}

function projectEditor(id) {
  const project = state.projects.find(item => item.id === id);
  const input = element("input");
  input.required = true;
  input.maxLength = 60;
  input.value = project?.name ?? "";
  const form = element("form");
  const [actions] = formButtons(t("submit"));
  if (project) {
    const remove = element("button", "text-button", t("removeProject"));
    remove.type = "button";
    remove.addEventListener("click", () => {
      const confirm = element("button", "danger-button", t("remove"));
      const buttons = element("div", "dialog-actions");
      buttons.append(actionButton(t("cancel"), "close-dialog"), confirm);
      openDialog(t("removeProject"), element("p", "", t("removeProjectText", { name: project.name })), buttons);
      confirm.addEventListener("click", () => {
        state.projects = state.projects.filter(item => item.id !== id);
        saveProjects();
        void setProject(state.project === id ? null : state.project).catch(issue);
        ui.dialog.close();
      });
    });
    actions.prepend(remove);
  }
  form.append(field(t("projectName"), input, t("projectHelp")), actions);
  openDialog(t(project ? "renameProject" : "addProject"), form);
  form.addEventListener("submit", event => {
    event.preventDefault();
    const name = input.value.trim();
    if (!name) return;
    const saved = project ?? { id: crypto.randomUUID() };
    saved.name = name;
    if (!project) state.projects.push(saved);
    saveProjects();
    void setProject(saved.id).catch(issue);
    ui.dialog.close();
  });
}

function saveProjects() {
  saveStorage(localStorage, projectsKey, JSON.stringify(state.projects));
  renderProjects();
}

function moveProject() {
  const session = state.sessions.find(item => item.id === state.selected);
  if (!session) return;
  const form = element("form");
  const select = element("select");
  select.append(new Option(t("noProject"), ""));
  for (const item of state.projects) select.append(new Option(item.name, item.id));
  select.value = state.projects.some(item => item.id === sessionGroup(session)) ? sessionGroup(session) : "";
  const [actions] = formButtons(t("apply"));
  form.append(field(t("group"), select), actions);
  openDialog(t("group"), form);
  form.addEventListener("submit", event => {
    event.preventDefault();
    state.membership[session.id] = select.value || null;
    saveStorage(localStorage, membershipKey, JSON.stringify(state.membership));
    renderSessions();
    updateControls();
    ui.dialog.close();
  });
}

async function viewJobSession(id) {
  const session = await rpc("session.get", { id });
  if (!state.sessions.some(item => item.id === id)) state.sessions.unshift(session);
  state.project = null;
  renderProjects();
  ui.dialog.close();
  await selectSession(id);
}

function updateLocale() {
  setConnection(state.connection);
  renderProjects();
  renderSessions();
  renderConversation();
  closeModelMenu();
  updateModel();
  renderConversationMode();
  showNotice("");
}

function chooseConversationMode() {
  return new Promise(resolve => {
    const form = element("form", "mode-dialog");
    const picker = $("#conversation-mode-picker").cloneNode(true);
    picker.removeAttribute("id");
    picker.hidden = picker.disabled = false;
    const detail = element("p");
    detail.id = "dialog-mode-detail";
    picker.querySelector("legend").textContent = t("conversationMode");
    for (const radio of picker.querySelectorAll("input")) {
      radio.name = "canvas-conversation-mode";
      radio.setAttribute("aria-describedby", detail.id);
      radio.checked = radio.value === "chat";
    }
    function sync() {
      const mode = picker.querySelector(":checked").value;
      picker.dataset.mode = mode;
      detail.textContent = t(modeLabel(mode) + "Detail");
    }
    picker.addEventListener("change", sync);
    sync();
    const [actions] = formButtons(t("new"));
    form.append(picker, detail, actions);
    let mode = null;
    ui.dialog.addEventListener("close", () => resolve(mode), { once: true });
    form.addEventListener("submit", event => {
      event.preventDefault();
      mode = picker.dataset.mode;
      ui.dialog.close();
    });
    openDialog(t("conversationMode"), form);
  });
}

const community = createCommunity({ rpc, openDialog, dialog: ui.dialog, updateLocale, showStatus,
  onboardAssistant: async name => applyAssistantProfile(await rpc("assistant.onboard", { name })),
  openSettings: section => panels.settings(section || "general"),
  chatGptChanged: () => document.querySelector("#onboarding").hidden ? connectDesktop() : Promise.resolve(),
  openPersonalization: () => panels.customizations("assistantPersonalization"),
  accountChanged: async (active, cause) => {
    if (cause === "identity" || cause === "profile") {
      if (cause === "profile" || state.model.provider === "zhufeng-community" || (!state.model.provider && !state.model.auto)) {
        state.model = active.connected ? { provider: "zhufeng-community", name: active.default_model || "" } : {};
        saveStorage(localStorage, modelKey, JSON.stringify(state.model));
      }
    }
    await updateAccountScope(active);
    await connectDesktop();
  },
});
const studio = createStudio({
  desktop, rpc, state, openDialog, dialog: ui.dialog, runOptions,
  onAssistantChanged: refreshAssistantProfile,
  models: () => availableProviders().flatMap(provider =>
    (provider.models.length ? provider.models : provider.model ? [provider.model] : []).map(model => {
      const id = typeof model === "string" ? model : model.id;
      return { label: `${model.label || model.name || id} · ${provider.name}`,
        options: { provider_id: provider.id, model: id, reasoning: undefined, routing: undefined } };
    }).filter(item => item.options.model)),
  openSession: async (id, draft) => {
    if (!state.sessions.some(item => item.id === id)) state.sessions.push(await rpc("session.get", { id }));
    await selectSession(id);
    if (draft) {
      ui.prompt.value += (ui.prompt.value ? "\n\n" : "") + draft;
      updateControls();
    }
  },
  newChat: async (title = t("new"), extra = {}) => {
    const mode = extra.team ? "work" : await chooseConversationMode();
    if (!mode) return null;
    const session = await rpc("session.create", { title, mode, metadata: { source: "canvas", project_id: state.project, ...extra } });
    state.sessions.unshift(session);
    renderSessions();
    return session;
  },
});
const projectViews = createProjectViews({rpc,state,openDialog,field,desktop,runOptions,viewSession:async (id, runId)=>{
  studio.hide();
  await viewJobSession(id);
  if (runId) {
    const entry = ui.transcript.querySelector('[data-run="' + CSS.escape(runId) + '"]');
    if (entry) {
      entry.tabIndex = -1;
      entry.focus({ preventScroll: true });
      entry.scrollIntoView({ block: "nearest" });
    }
  }
}});
const panels = createPanels({
  rpc, state, desktop, ui, openDialog, field, formButtons, updateLocale, updateModel,
  showConnection, showModel: () => desktop ? panels.settings("models") : showModel(), showTools, viewJobSession,
  showCommunity: () => community.manageAccounts(),
  accountSettings: () => community.accountSettings(),
  showWorkspace: () => {void projectViews.workspace(); featureGuide("workspaceSettings");},
  showCanvasSettings: () => studio.showCanvasSettings().catch(error => openDialog(t("canvasDashboardSettings"), element("p", "", error.message))),
  featureGuide, showRelease, assistantNameEditor,
  forgetSkills: ids => {
    const selected = state.skills.filter(id => !ids.includes(id));
    if (selected.length !== state.skills.length) setSelectedSkills(selected);
  },
  usePrompt: text => {
    ui.dialog.close();
    ui.prompt.value = text;
    updateControls();
    ui.prompt.focus();
  },
  startPluginAuthoring: async () => {
    if (state.connection !== "online") throw new Error(t("configure"));
    const prompt = t("pluginCreatePrompt");
    let session = state.sessions.find(item => item.id === state.selected);
    if (!session || session.metadata?.conversation_mode === "chat") {
      const created = await rpc("session.create", {
        title: t("pluginAuthoringSession"),
        mode: "work",
        metadata: { source: "plugin-authoring", project_id: state.project },
      });
      state.sessions.unshift(created);
      renderSessions();
      await selectSession(created.id);
      ui.prompt.value = prompt;
      updateControls();
      ui.prompt.focus();
      return;
    }
    ui.dialog.close();
    ui.prompt.value = prompt;
    updateControls();
    ui.prompt.focus();
  },
});

async function refreshClientPluginSurface() {
  const root = $("#client-plugin-surface");
  if (!desktop || !root || state.connection !== "online" || state.selected) {
    if (root) root.hidden = true;
    return;
  }
  try {
    const extensions = await rpc("plugin.clientExtensions");
    const accent = extensions.find(item => item.client?.accent)?.client.accent;
    if (accent && /^#[\da-f]{6}$/i.test(accent)) ui.welcome.style.setProperty("--plugin-accent", accent);
    else ui.welcome.style.removeProperty("--plugin-accent");
    const blocks = [];
    for (const plugin of extensions) {
      for (const shortcut of plugin.client?.shortcuts ?? []) {
        const button = element("button", "suggestion client-plugin-shortcut", shortcut.label);
        button.type = "button";
        button.addEventListener("click", () => {
          ui.prompt.value = shortcut.prompt;
          updateControls();
          ui.prompt.focus();
        });
        blocks.push(button);
      }
      for (const panel of plugin.client?.panels ?? []) {
        const article = element("article", "client-plugin-panel");
        article.append(element("strong", "", panel.title), element("p", "", panel.body));
        blocks.push(article);
      }
    }
    root.replaceChildren(...blocks);
    root.hidden = blocks.length === 0;
  } catch {
    root.hidden = true;
  }
}

const handlers = {
  new: async () => {
    studio.hide();
    state.newMode = "chat";
    await selectSession(null);
    ui.prompt.focus();
  },
  session: button => { studio.hide(); return selectSession(button.dataset.id); },
  "handoff-source": async button => {
    const id = button.dataset.id;
    if (!state.sessions.some(item => item.id === id)) state.sessions.push(await rpc("session.get", { id }));
    await selectSession(id);
  },
  canvas: () => { closeRail(); studio.showOverview(); },
  "exit-canvas": () => studio.hide(),
  "pin-session": () => studio.pinSession(),
  images: () => studio.showImages(),
  "studio-config": () => panels.settings("models"),
  skills: () => studio.chooseSkills(setSelectedSkills),
  search: () => {
    const hidden = mobile.matches ? !ui.rail.classList.contains("is-open") : $(".app").classList.contains("rail-collapsed");
    if (hidden) openRail();
    ui.searchField.hidden = !ui.searchField.hidden;
    if (ui.searchField.hidden) {
      ui.search.value = "";
      renderSessions();
    } else ui.search.focus();
  },
  "more-sessions": fetchMoreSessions,
  "more-runs": fetchMoreRuns,
  "more-legacy": async button => {
    const view = state.view, id = state.selected;
    const height = ui.viewport.scrollHeight;
    button.disabled = true;
    try {
      const items = await rpc("legacy.history", { id, limit: legacyPageSize, offset: state.legacy.length });
      if (view !== state.view) return;
      state.moreLegacy = items.length === legacyPageSize;
      state.legacy = [...items, ...state.legacy];
      renderConversation();
      ui.viewport.scrollTop += ui.viewport.scrollHeight - height;
    } finally { button.disabled = false; }
  },
  connection: showConnection,
  dashboard: projectViews.dashboard,
  profile: () => community.openMenu(),
  "run-status": button => {
    const run = state.runs.find(item => item.id === button.dataset.id);
    if (run?.error) showStatus(run.error, () => restoreRunDraft(run), "restoreDraft");
  },
  settings: () => panels.settings(),
  "whats-new": () => showRelease(true),
  automations: () => panels.automations(),
  customizations: () => panels.customizations(),
  back: () => stepNavigation(-1),
  forward: () => stepNavigation(1),
  "add-project": () => projectEditor(),
  "edit-project": button => projectEditor(button.dataset.id),
  project: button => setProject(button.dataset.id || null),
  "move-project": moveProject,
  model: showModel,
  tools: showTools,
  delete: showDelete,
  "confirm-delete": confirmDelete,
  stop: stopRun,
  approval: resolveApproval,
  dismiss: () => showNotice(""),
  "close-dialog": () => ui.dialog.close(),
  "toggle-rail": openRail,
  "close-rail": closeRail,
  copy: async button => {
    const run = state.runs.find(item => item.id === button.dataset.id);
    if (run?.output) {
      await navigator.clipboard.writeText(run.output);
      showNotice(t("copied"));
    }
  },
  "copy-prompt": async button => {
    const run = state.runs.find(item => item.id === button.dataset.id);
    if (run?.input) {
      await navigator.clipboard.writeText(run.input);
      showNotice(t("copied"));
    }
  },
  "jump-latest": () => {
    ui.viewport.scrollTo({top:ui.viewport.scrollHeight,behavior:getPref("motion",true) ? "smooth" : "instant"});
    updateLatestControl();
  },
  events: button => showEvents(button.dataset.id),
  "open-artifact": async button => {
    button.disabled = true;
    try {
      const artifact = await rpc("artifact.open", { path: button.dataset.path });
      openDialog(t("generatedFile"),
        element("p", "", artifact.path), element("pre", "artifact-text", artifact.text));
      ui.dialog.dataset.kind = "large";
    } finally { button.disabled = false; }
  },
  "plugin-market": button => panels.openPluginMarket(button.dataset.path),
};

for (const node of document.querySelectorAll("[data-icon]")) drawIcon(node);
$("#conversation-mode-picker").addEventListener("change", event => {
  if (state.selected || state.sending) return;
  state.newMode = event.target.value;
  updateControls();
});
document.addEventListener("click", event => {
  const link = event.target.closest(".reply a[href]");
  if (link && desktop && event.isTrusted) {
    event.preventDefault();
    void rpc("link.open", { url: link.href }).catch(issue);
    return;
  }
  const suggestion = event.target.closest("[data-prompt]");
  if (suggestion) {
    ui.prompt.value = t(suggestion.dataset.prompt);
    ui.prompt.focus();
    ui.prompt.setSelectionRange(ui.prompt.value.length, ui.prompt.value.length);
    updateControls();
    return;
  }
  const button = event.target.closest("button[data-action]");
  const handler = handlers[button?.dataset.action];
  if (handler) Promise.resolve().then(async () => {
    const action = button.dataset.action;
    if (action === "studio-config" && getPref("featureGuides",true) && !getPref("guide."+action,false)) {
      featureGuide(action,()=>handler(button));
      return;
    }
    await handler(button);
    featureGuide(action);
  }).catch(issue);
});
document.addEventListener("keydown", event => {
  if (!$("#onboarding").hidden || $("#status-dialog").open || $("#community-signin").open) return;
  if (event.key === "Escape" && !ui.dialog.open) {
    closeModelMenu();
    closeRail();
  }
  if ((!event.ctrlKey && !event.metaKey) || event.isComposing || event.repeat || ui.dialog.open) return;
  const shortcut = { n: "new", k: "search", ",": "settings" }[event.key.toLowerCase()];
  if (shortcut) {
    event.preventDefault();
    if (shortcut !== "new" || !state.sending) void Promise.resolve().then(() => handlers[shortcut]()).catch(issue);
  }
});
mobile.addEventListener("change", () => {
  closeRail();
  ui.menu.setAttribute("aria-expanded", String(!mobile.matches && !$(".app").classList.contains("rail-collapsed")));
});
ui.search.addEventListener("input", renderSessions);
ui.viewport.addEventListener("scroll", updateLatestControl, {passive:true});
ui.prompt.addEventListener("input", updateControls);
ui.prompt.addEventListener("keydown", event => {
  const control = event.ctrlKey || event.metaKey;
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229 &&
    (getPref("sendKey", "enter") === "ctrl" ? control : !control)) {
    event.preventDefault();
    void sendMessage();
  }
});
$("#composer").addEventListener("submit", event => {
  event.preventDefault();
  void sendMessage();
});

observeChoices();
mountContextMenus({
  addToPrompt: (text, source) => {
    source.closest("dialog[open]")?.close();
    studio.hide();
    const separator = ui.prompt.value ? "\n\n" : "";
    const available = ui.prompt.maxLength - ui.prompt.value.length - separator.length;
    if (available <= 0) return;
    const insertion = text.slice(0, available).replace(/[\uD800-\uDBFF]$/, "");
    ui.prompt.setRangeText(separator + insertion, ui.prompt.value.length, ui.prompt.value.length, "end");
    rememberDraft();
    updateControls();
    ui.prompt.focus();
  },
  onError: error => openDialog(t("contextMenu"), element("p", "", error.message)),
});
applyLocale();
ui.menu.setAttribute("aria-expanded", String(!mobile.matches));
updateModel();
renderProjects();
renderSessions();
updateControls();
mountChatBackdrop($("#chat-backdrop"));
mountChatBackdrop($("#onboarding-backdrop"));
if (desktop) {
  let lastActivitySignal = -Infinity;
  const signalActivity = event => {
    if (!event.isTrusted || document.hidden || !$("#onboarding").hidden || !$("#astra-boot").hidden) return;
    const now = performance.now();
    if (now - lastActivitySignal < 60_000) return;
    lastActivitySignal = now;
    void rpc("activity.touch").catch(() => {});
  };
  document.addEventListener("pointerdown", signalActivity, { passive: true });
  document.addEventListener("keydown", signalActivity);
  window.addEventListener("message", event => {
    const frame = $(".provider-settings-frame");
    if (event.origin === location.origin && event.source === frame?.contentWindow &&
        event.data === "vesper.providersChanged") void connectDesktop().catch(issue);
  });
  $("#profile-launch").hidden = false;
  $("#image-launch").hidden = false;
  const boot = $("#astra-boot");
  boot.hidden = false;
  watchBreakReminder();
  const finishBoot = async () => {
    if (window.vesperResetPreferencesReady) {
      await rpc("desktop.reset.finish").catch(console.error);
    }
    const recovery = await rpc("plugin.recovery.status").catch(() => null);
    if (recovery?.oobe_required && !recovery?.disabled) {
      try {
        const warning = element("p", "", t("pluginRecoveryDescription", { plugins: recovery.failures.join(", ") || t("plugins") }));
        const actions = element("div", "dialog-actions");
        const safe = actionButton(t("pluginRecoverySafeStart"), "", "danger-button");
        const later = actionButton(t("pluginRecoveryContinue"), "", "text-button");
        safe.addEventListener("click", async () => {
          safe.disabled = later.disabled = true;
          try { await rpc("plugin.recovery.safeStart", { confirmed: true }); }
          catch (error) { warning.textContent = error.message; safe.disabled = later.disabled = false; }
        });
        later.addEventListener("click", async () => {
          try { await rpc("plugin.recovery.dismiss"); }
          finally { ui.dialog.close(); state.pluginRecoveryDialog = false; }
        });
        actions.append(later, safe);
        state.pluginRecoveryDialog = true;
        openDialog(t("pluginRecoveryTitle"), warning, actions);
      } catch { /* OOBE remains available if the recovery notice fails to render. */ }
    }
    boot.hidden = true;
    void community.firstRun(async warm => {
      if (!warm) await rpc("chatgpt.restore").catch(() => {});
      void refreshAssistantProfile().catch(() => {});
      connectDesktop(warm).catch(issue).finally(() => showRelease());
      ui.prompt.focus();
    });
  };
  setTimeout(finishBoot, matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 560);
} else if (state.token) {
  connect(state.token).catch(issue);
} else {
  setConnection("auth");
}
