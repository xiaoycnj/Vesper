import { element } from "./content.js";
import { t } from "./i18n.js";

const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function action(label, handler, style = "text-button") {
  const button = element("button", style, label);
  button.type = "button";
  button.addEventListener("click", handler);
  return button;
}

export function providerIcon(provider) {
  const image = element("img", `provider-icon provider-${provider}`);
  image.alt = "";
  image.src = `/brand/providers/${provider}.svg`;
  return image;
}

export function accountBadge(title, provider) {
  const avatar = element("span", "account-initial provider-avatar", [...title][0] || "?");
  avatar.setAttribute("aria-hidden", "true");
  avatar.append(providerIcon(provider));
  return avatar;
}

export function chatGptAccounts(rpc, { compact = false, onChanged, onConnected, authorize } = {}) {
  const panel = element("section", "chatgpt-accounts");
  const list = element("div", "chatgpt-registry");
  const status = element("p", "community-feedback");
  status.setAttribute("role", "status");
  const controls = element("div", "setup-actions");
  let attemptId;
  let busy = false;
  let accounts = [];
  let retryAccount;

  const isLive = () => {
    const dialog = panel.closest("dialog");
    return panel.isConnected && (!dialog || dialog.open);
  };

  const update = (key = "", failed = false) => {
    if (!isLive()) return;
    status.textContent = key ? t(key) : "";
    status.toggleAttribute("data-error", failed);
    add.disabled = busy;
    cancel.hidden = !attemptId;
    reportBrowserError.hidden = !attemptId;
    retry.hidden = retryAccount === undefined;
    retry.disabled = busy;
    list.inert = busy;
  };

  const gated = act => () => authorize ? authorize(act) : act();
  const add = action(t("accountContinueChatGPT"), gated(() => void start()), "chatgpt-signin account-method");
  add.prepend(providerIcon("openai"));
  add.setAttribute("data-oai-siwc-button", "");
  function stopWaiting(message) {
    const id = attemptId;
    attemptId = undefined;
    retryAccount = undefined;
    update(message);
    if (id) void rpc("chatgpt.cancel", {attempt_id: id}).catch(() => {});
  }
  const cancel = action(t("cancel"), () => stopWaiting("chatgptCancelled"));
  const reportBrowserError = action(t("chatgptBrowserRejected"), () => stopWaiting("chatgptBrowserRejectedHelp"));
  const retry = action(t("chatgptRetry"), gated(() => void start(retryAccount ?? undefined, true)));
  cancel.hidden = retry.hidden = reportBrowserError.hidden = true;

  function render(value) {
    if (!isLive()) return;
    accounts = value.accounts ?? [];
    list.replaceChildren();
    for (const row of accounts) {
      const item = element("article", "chatgpt-account");
      const identity = element("div", "chatgpt-identity");
      const title = row.email || row.name || "ChatGPT";
      const info = element("div", "account-text");
      info.append(element("strong", "", title),
        element("small", "", [row.name && row.name !== title ? row.name : "", row.id.slice(-8),
          t(row.active && row.connected ? "chatgptActive" : row.connected ? "chatgptSaved" : "chatgptSignedOut"),
          row.connected && t(row.plan_usage ? "chatgptPlanModels" : "chatgptIdentityOnly")]
          .filter(Boolean).join(" · ")));
      identity.append(accountBadge(title, "openai"), info);
      const options = element("div", "chatgpt-account-actions");
      if (!row.active || !row.connected) {
        options.append(row.connected
          ? action(t("communitySwitchAccount"), gated(() => void change("chatgpt.select", row.id)))
          : action(t("chatgptContinueAccount"), gated(() => void start(row.id))));
      }
      if (row.active && row.connected && !row.plan_usage && !compact) {
        options.append(action(t("chatgptGrantPlan"), () => void start(row.id, false, true)));
      }
      if (row.active && row.plan_usage && !compact) {
        options.append(action(t("chatgptRefreshCatalog"), () => void change("chatgpt.models", row.id)),
          action(t("chatgptUsage"), () => void rpc("link.open", { url: "https://chatgpt.com/settings/usage" }).catch(error => update(error.message, true))));
      }
      if (row.signed_in && !compact) {
        options.append(action(t("chatgptSignOut"), () => void signOut(row.id)));
      }
      item.append(identity, options);
      list.append(item);
    }
    if (accounts.some(row => row.active && row.connected)) onConnected?.();
  }

  function reportCatalog(value, fallback = "") {
    update(value.catalog_error || fallback, Boolean(value.catalog_error));
    if (value.catalog_diagnostic && isLive()) status.append(` · ${value.catalog_diagnostic}`);
  }

  async function start(account, reuse = false, consent = false) {
    if (busy) return;
    busy = true;
    retryAccount = undefined;
    update("chatgptOpening");
    let id;
    try {
      const started = await rpc("chatgpt.start", {account_id: account, retry: reuse, consent});
      id = attemptId = started.attempt_id;
      update("chatgptWaiting");
      while (attemptId === id && isLive()) {
        await pause(650);
        if (attemptId !== id || !isLive()) break;
        const result = await rpc("chatgpt.poll", {attempt_id: id});
        if (attemptId !== id) return;
        if (!result.pending) {
          attemptId = undefined;
          render(result);
          reportCatalog(result, "chatgptConnected");
          await onChanged?.(result);
          return;
        }
      }
    } catch (error) {
      if (!id || attemptId === id) {
        attemptId = undefined;
        if (error.message === "chatgptFreshCode") retryAccount = account ?? null;
        update(error.message, true);
      }
    } finally {
      if (id && attemptId === id) {
        attemptId = undefined;
        void rpc("chatgpt.cancel", {attempt_id: id}).catch(() => {});
      }
      busy = false;
      if (isLive()) {
        add.disabled = false;
        retry.disabled = false;
        list.inert = false;
        cancel.hidden = reportBrowserError.hidden = true;
      }
    }
  }

  async function change(method, id) {
    if (busy) return;
    busy = true;
    update("loading");
    try {
      const result = await rpc(method, { account_id: id });
      const snapshot = result.accounts ? result : await rpc("chatgpt.accounts");
      render(snapshot);
      await onChanged?.(snapshot);
      reportCatalog(result);
    } catch (error) {
      await Promise.resolve(onChanged?.()).catch(() => {});
      update(error.message, true);
    } finally {
      busy = false;
      add.disabled = false;
      list.inert = false;
    }
  }

  async function signOut(id) {
    if (busy) return;
    busy = true;
    update("loading");
    try {
      const result = await rpc("chatgpt.signOut", {account_id: id});
      render(result);
      await onChanged?.(result);
      update(result.revocation_confirmed ? "chatgptSignedOut" : "chatgptRevocationUnconfirmed",
        !result.revocation_confirmed);
    } catch (error) {
      update(error.message, true);
    } finally {
      busy = false;
      add.disabled = false;
      list.inert = false;
    }
  }

  controls.append(add, retry, cancel, reportBrowserError);
  panel.append(controls, list, status);
  queueMicrotask(async () => {
    try {
      const snapshot = await rpc("chatgpt.accounts");
      render(snapshot);
      if (!busy) reportCatalog(snapshot);
    } catch (error) {
      if (!busy && isLive()) {
        update(error.message, true);
        if (error.message === "chatgptReauthenticate") render(await rpc("chatgpt.accounts").catch(() => ({accounts})));
      }
    }
  });
  return panel;
}
