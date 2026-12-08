import { element, icon } from "./content.js";
import { currentLocaleChoice, setLocale, t } from "./i18n.js";
import { applyTheme, getPref, setPref, privacyTerms, PRIVACY_VERSION } from "./panels.js";
import { accountBadge, chatGptAccounts, providerIcon } from "./chatgpt-login.js";

function button(label, action, variant = "text-button") {
  const node = element("button", variant, t(label));
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

function notice() {
  const node = element("p", "community-feedback");
  node.setAttribute("role", "status");
  return node;
}

function showError(message, error) {
  message.textContent = error.message?.startsWith("community") ? t(error.message) : t("communityRequest");
  message.dataset.error = "true";
}

function loginField(name, label, type) {
  const labelNode = element("label", "field");
  const input = element("input");
  input.name = name;
  input.type = type;
  input.autocomplete = type === "password" ? "current-password" : "username";
  input.required = true;
  input.spellcheck = false;
  input.maxLength = type === "password" ? 1024 : 160;
  labelNode.append(element("span", "", t(label)), input);
  return labelNode;
}

function loginForm(rpc, onConnected, afterButton, onIssue, target, canAuthorize = () => true) {
  const form = element("form", "community-login");
  const message = notice();
  const controls = element("div", "setup-actions");
  const submit = element("button", "primary-button", t("communitySignIn"));
  submit.type = "submit";
  controls.append(submit);
  if (afterButton) controls.append(afterButton);
  form.append(
    loginField("username", "communityUser", "text"),
    loginField("password", "communityPassword", "password"),
    message, controls,
  );
  if (target) form.elements.namedItem("username").value = target.username;
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (!canAuthorize()) return;
    const username = form.elements.namedItem("username");
    const password = form.elements.namedItem("password");
    const credentials = { username: username.value.trim(), password: password.value,
      account_id: target?.account_id };
    if (!credentials.username) { showError(message, new Error("communityFields")); return; }
    message.textContent = t("communityBusy");
    delete message.dataset.error;
    const inputs = [username, password, submit, afterButton].filter(Boolean);
    for (const control of inputs) control.disabled = true;
    password.value = "";
    try {
      const request = rpc("community.login", credentials);
      credentials.password = "";
      const value = await request;
      await onConnected(value);
    } catch (error) {
      if (form.isConnected) {
        showError(message, error);
        onIssue?.(error.message, () => password.focus());
      }
    } finally {
      for (const control of inputs) control.disabled = false;
      if (form.isConnected && !document.querySelector("#status-dialog").open) password.focus();
    }
  });
  return form;
}

function crystal() {
  const art = element("aside", "setup-art");
  art.setAttribute("aria-hidden", "true");
  const brand = element("div", "setup-brand");
  brand.append(element("span", "setup-infinity", "∞"), element("span", "", t("app")));
  const trace = element("div", "setup-trace");
  const prism = element("div", "setup-prism");
  prism.append(element("span", "prism-face prism-crown"), element("span", "prism-face prism-body"),
    element("span", "prism-face prism-side"), element("span", "prism-face prism-glass"));
  art.append(brand, element("div", "setup-rays"), trace, prism);
  return art;
}

function themeChoices() {
  const container = element("fieldset", "setup-swatches");
  container.append(element("legend", "sr-only", t("oobeTheme")));
  const active = getPref("theme", "system");
  for (const [value, label] of [["system", "system"], ["light", "oobeLight"], ["dark", "oobeDark"]]) {
    const choice = element("label", "setup-swatch");
    const option = element("input");
    option.type = "radio";
    option.name = "setup-theme";
    option.value = value;
    option.checked = active === value;
    option.addEventListener("change", () => {
      setPref("theme", value);
      applyTheme();
    });
    const sample = element("span", "swatch-preview");
    sample.dataset.mode = value;
    sample.setAttribute("aria-hidden", "true");
    sample.append(element("i"), element("i"), element("i"));
    choice.append(option, sample, element("span", "", t(label)));
    container.append(choice);
  }
  return container;
}

export function createCommunity({ rpc, openDialog, dialog, updateLocale, accountChanged, chatGptChanged, showStatus, onboardAssistant, openSettings, openPersonalization }) {
  let session = { connected: false };
  let chatGptAccount;
  let step = "welcome";
  let openModelsAfterSetup = false;
  let assistantDraft = "";
  let setupAccepted = false;
  let setupActivity = false;
  let warmedWorkspace = null;
  let forceSetup = false;
  const signin = document.querySelector("#community-signin");
  const menu = document.querySelector("#community-account-menu");
  const trigger = document.querySelector("#profile-launch");
  let menuBusy = false;

  function setSession(value) {
    session = value;
    renderIdentity();
  }

  function setChatGpt(value) {
    chatGptAccount = value?.accounts?.find(row => row.active && row.connected);
    renderIdentity();
  }

  function renderIdentity() {
    const label = element("span");
    const identity = chatGptAccount
      ? { title: chatGptAccount.name || chatGptAccount.email || "ChatGPT", provider: "openai" }
      : session.account_id ? { title: session.display_name || session.username, provider: "zhufeng" } : null;
    trigger.classList.toggle("has-account", Boolean(identity));
    trigger.title = identity?.title || "";
    if (identity) {
      delete label.dataset.i18n;
      label.textContent = identity.title;
    } else {
      label.dataset.i18n = session.has_accounts ? "communitySwitchAccount" : "signIn";
      label.textContent = t(label.dataset.i18n);
    }
    trigger.replaceChildren(identity ? accountBadge(identity.title, identity.provider) : icon("person"), label);
  }

  function oauthForm(onConnected, live, target, canAuthorize = () => true) {
    const area = element("div", "oauth-form");
    const feedback = notice();
    const helps = element("p", "", t("signInOAuthHelp"));
    const options = element("div", "oauth-options");
    let pending;
    let cancelled = false;
    let buttons = [];
    const cancel = button("signInOAuthCancel", () => {
      cancelled = true;
      if (pending) void rpc("community.oauth.cancel", { id: pending }).catch(() => {});
    });
    cancel.hidden = true;
    area.append(helps, options, feedback, cancel);

    async function start(provider) {
      if (!canAuthorize()) return;
      cancelled = false;
      for (const item of buttons) item.node.disabled = true;
      cancel.hidden = false;
      feedback.textContent = t("signInOAuthWaiting");
      delete feedback.dataset.error;
      try {
        pending = (await rpc("community.oauth.start", { provider, account_id: target?.account_id })).id;
        while (live() && !cancelled) {
          const value = await rpc("community.oauth.poll", { id: pending });
          if (value.connected) {
            pending = null;
            await onConnected(value);
            return;
          }
          await new Promise(resolve => setTimeout(resolve, 600));
        }
        feedback.textContent = "";
      } catch (error) {
        if (live() && !cancelled) showError(feedback, error);
      } finally {
        if (pending) void rpc("community.oauth.cancel", { id: pending }).catch(() => {});
        pending = null;
        cancel.hidden = true;
        for (const item of buttons) item.node.disabled = !item.enabled;
      }
    }

    void rpc("community.oauth.providers").then(providers => {
      if (!area.isConnected) return;
      buttons = providers.map(({ id, enabled }) => {
        const node = button(id === "github" ? "signInGithub" : "signInCommunityOAuth",
          () => void start(id), "oauth-provider");
        node.disabled = !enabled;
        return { node, enabled };
      });
      options.replaceChildren(...buttons.map(item => item.node));
      if (buttons.some(item => !item.enabled)) feedback.textContent = t("communityOAuthUnavailable");
    }).catch(error => { if (area.isConnected) showError(feedback, error); });
    return { area, cancel: () => {
      cancelled = true;
      if (pending) void rpc("community.oauth.cancel", { id: pending }).catch(() => {});
    } };
  }

  function signInMethods(onConnected, afterButton, live, target, canAuthorize) {
    const section = element("div", "signin-methods");
    const tabs = element("div", "signin-tabs");
    tabs.setAttribute("role", "group");
    tabs.setAttribute("aria-label", t("signIn"));
    const pane = element("div", "signin-pane");
    const password = loginForm(rpc, onConnected, null, showStatus, target, canAuthorize);
    const oauth = oauthForm(onConnected, live, target, canAuthorize);
    const modes = [button("signInPassword", () => select(0)), button("signInOAuth", () => select(1))];
    function select(index) {
      modes.forEach((control, position) => control.setAttribute("aria-pressed", String(index === position)));
      if (index === 0) oauth.cancel();
      password.hidden = index !== 0;
      oauth.area.hidden = index !== 1;
    }
    tabs.append(...modes);
    pane.append(password, oauth.area);
    section.append(tabs, pane);
    if (afterButton) {
      afterButton.classList.add("signin-skip");
      section.append(afterButton);
    }
    select(0);
    return section;
  }

  function accountCenter({ onCommunity, onChatGpt, authorize, canAuthorize, onApi, compact = false } = {}) {
    const center = element("section", "vesper-account-center");
    const methods = element("div", "vesper-account-methods");
    const form = element("div", "vesper-community-form");
    form.hidden = true;
    const google = button("accountContinueGoogle", () => {}, "account-method");
    google.prepend(providerIcon("google"));
    google.disabled = true;
    google.title = t("accountGooglePending");
    google.setAttribute("aria-label", `${t("accountContinueGoogle")} · ${t("accountGooglePending")}`);
    const useCommunity = button("accountContinueCommunity", () => {
      const open = () => {
        form.hidden = !form.hidden;
        useCommunity.setAttribute("aria-expanded", String(!form.hidden));
        if (!form.hidden) form.querySelector("input")?.focus();
      };
      if (authorize) authorize(open);
      else open();
    }, "account-method");
    useCommunity.setAttribute("aria-expanded", String(!form.hidden));
    useCommunity.prepend(providerIcon("zhufeng"));
    form.append(signInMethods(onCommunity, null, () => center.isConnected && !form.hidden &&
      (!center.closest("dialog") || center.closest("dialog").open), undefined, canAuthorize));
    const chatgpt = chatGptAccounts(rpc, { compact, onChanged: onChatGpt, authorize });
    methods.append(chatgpt, google, useCommunity, form);
    if (onApi) {
      const key = button("accountConnectKey", onApi, "account-method");
      key.prepend(icon("key"));
      methods.append(element("div", "vesper-account-divider", t("accountOrApi")), key);
    }
    center.append(methods);
    return center;
  }

  function showLogin({ target, add = false, after } = {}) {
    if (!target && !add) { void manageAccounts(); return; }
    if (signin.open) return;
    const art = element("div", "status-art signin-art");
    art.setAttribute("aria-hidden", "true");
    const preview = element("div", "signin-illustration");
    const brand = element("img", "vesper-account-logo");
    brand.src = "/brand/vesper.png";
    brand.alt = "";
    preview.append(element("div", "signin-illustration-bar"), brand);
    art.append(preview);
    const close = button("close", () => signin.close(), "icon-button status-close");
    close.textContent = "";
    close.setAttribute("aria-label", t("close"));
    close.append(icon("close"));
    const title = element("h2", "", t(target ? "communityReauthAccount" : add ? "communityAddAccount" : "signInTitle"));
    title.id = "community-signin-title";
    const section = element("div", "status-copy signin-copy");
    const methods = signInMethods(async value => {
      setSession(value);
      if (signin.open) signin.close();
      await accountChanged(value, "identity");
      await after?.();
    }, null, () => signin.open && section.isConnected, target);
    section.append(title, methods, element("p", "signin-help", t("communityPrivacy")));
    signin.replaceChildren(art, close, section);
    signin.showModal();
  }

  function accountTitle(account) {
    return account.display_name || account.username;
  }

  function accountHeader(account) {
    const row = element("div", "account-identity");
    const title = account ? accountTitle(account) : t("communityNoActiveAccount");
    const avatar = account ? accountBadge(title, "zhufeng") : element("span", "account-initial");
    avatar.setAttribute("aria-hidden", "true");
    if (!account) avatar.append(icon("person"));
    const info = element("div", "account-text");
    info.append(element("strong", "", title),
      element("small", "", account?.expired ? t("communityAccountUnavailable") : account?.username || t("communityAccounts")));
    row.append(avatar, info);
    return row;
  }

  function accountButton(key, glyph, action) {
    const node = button(key, action, "account-menu-button");
    node.prepend(icon(glyph));
    return node;
  }

  function accountError(feedback, error) {
    showError(feedback, error);
  }

  async function changeAccount(id) {
    const value = await rpc("community.switch", { id });
    setSession(value);
    await accountChanged(value, "identity");
  }

  async function signOut(id) {
    const value = await rpc("community.logout", { id });
    setSession(value);
    await accountChanged(value, "identity");
  }

  function hideMenu() {
    if (menu.matches(":popover-open")) menu.hidePopover();
  }

  function positionMenu() {
    const bounds = trigger.getBoundingClientRect();
    menu.style.left = Math.max(12, Math.min(bounds.left, innerWidth - menu.offsetWidth - 12)) + "px";
    menu.style.bottom = Math.max(12, innerHeight - bounds.top + 8) + "px";
  }
  menu.addEventListener("toggle", event => {
    trigger.setAttribute("aria-expanded", String(event.newState === "open"));
    if (event.newState === "open") positionMenu();
  });
  window.addEventListener("resize", () => { if (menu.matches(":popover-open")) positionMenu(); });
  menu.addEventListener("keydown", event => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const choices = [...menu.querySelectorAll("button:not(:disabled)")];
    if (!choices.length) return;
    event.preventDefault();
    const index = choices.indexOf(document.activeElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1 :
      (index + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length;
    choices[next].focus();
  });

  function showMenu(snapshot, switching = false) {
    const current = snapshot.accounts.find(account => account.account_id === snapshot.active_id);
    const feedback = notice();
    const panel = element("div", "account-menu-panel");
    if (!switching) {
      const header = accountButton("communitySwitchAccount", "right", () => showMenu(snapshot, true));
      header.classList.add("account-menu-current");
      header.prepend(accountHeader(current));
      panel.append(header, element("hr"));
      if (current?.connected) panel.append(accountButton("profilePage", "person", () => { hideMenu(); void manage(); }));
      if (current?.expired) panel.append(accountButton("communityReauthAccount", "person", () => { hideMenu(); showLogin({ target: current }); }));
      panel.append(accountButton("assistantPersonalization", "layers", () => { hideMenu(); openPersonalization(); }),
        accountButton("communityManageAccounts", "folder", () => { hideMenu(); void manageAccounts(); }),
        accountButton("settings", "settings", () => { hideMenu(); openSettings(); }));
      if (current) panel.append(element("hr"), accountButton("communityRemoveAccount", "left", () => {
        hideMenu();
        void manageAccounts(current.account_id);
      }));
    } else {
      panel.append(accountButton("back", "left", () => showMenu(snapshot)));
      const list = element("div", "account-menu-list");
      for (const account of snapshot.accounts) {
        const active = account.account_id === snapshot.active_id;
        const option = element("button", "account-menu-button account-choice");
        option.type = "button";
        if (active) option.setAttribute("aria-current", "true");
        option.append(accountHeader(account));
        if (active) option.append(element("span", "account-current-indicator", "✓"));
        option.addEventListener("click", async () => {
          if (account.expired) { hideMenu(); showLogin({ target: account }); return; }
          if (active) { hideMenu(); return; }
          panel.inert = true;
          try {
            await changeAccount(account.account_id);
            hideMenu();
          } catch (error) {
            accountError(feedback, error);
          } finally {
            panel.inert = false;
          }
        });
        list.append(option);
      }
      panel.append(list, element("hr"), accountButton("communityAddAccount", "plus", () => { hideMenu(); void manageAccounts(); }));
    }
    menu.replaceChildren(panel, feedback);
    if (!menu.matches(":popover-open")) menu.showPopover();
    positionMenu();
    panel.querySelector("button")?.focus({ preventScroll: true });
  }

  async function openMenu() {
    if (menu.matches(":popover-open")) { hideMenu(); return; }
    if (menuBusy) return;
    menuBusy = true;
    try {
      if (chatGptAccount) { await manageAccounts(); return; }
      const snapshot = await rpc("community.accounts");
      if (snapshot.accounts.length === 0) { showLogin(); return; }
      setSession(snapshot.accounts.find(account => account.account_id === snapshot.active_id) ?? { connected: false, has_accounts: true });
      showMenu(snapshot, !snapshot.active_id);
    } catch (error) {
      showStatus(error.message);
    } finally {
      menuBusy = false;
    }
  }

  function buildAccountManager(confirmId) {
    const body = element("div", "community-panel community-accounts-panel");
    const list = element("div", "account-management-list");
    const feedback = notice();
    body.append(accountCenter({
      onCommunity: async value => {
        setSession(value);
        await accountChanged(value, "identity");
        await reload();
      },
      onChatGpt: value => {
        if (value) setChatGpt(value);
        return chatGptChanged();
      },
      onApi: () => openSettings("models"),
    }), list, feedback);
    let confirmation = confirmId;

    async function reload() {
      try {
        const snapshot = await rpc("community.accounts");
        if (!dialog.open || !body.isConnected) return;
        const active = snapshot.accounts.find(row => row.account_id === snapshot.active_id);
        setSession(active ?? { connected: false, has_accounts: snapshot.accounts.length > 0 });
        const rows = snapshot.accounts.map(account => {
          const row = element("div", "account-management-row");
          const actions = element("div", "account-management-actions");
          const id = account.account_id;
          if (confirmation === id) {
            actions.append(button("communityRemoveAccount", () => submit(() => signOut(id)), "danger-button"),
              button("cancel", () => { confirmation = null; void reload(); }));
          } else {
            if (id === active?.account_id) actions.append(element("span", "account-current-label", "✓ " + t("communityCurrentAccount")));
            if (account.expired) actions.append(button("communityReauthAccount", () => showLogin({ target: account, after: reload })));
            else if (id !== active?.account_id) actions.append(button("communitySwitchAccount", () => submit(() => changeAccount(id))));
            actions.append(button("communityRemoveAccount", () => { confirmation = id; void reload(); }));
          }
          row.append(accountHeader(account), actions);
          return row;
        });
        if (!rows.length) rows.push(element("p", "", t("communityNoActiveAccount")));
        list.replaceChildren(...rows);
      } catch (error) {
        accountError(feedback, error);
      }
    }
    async function submit(action) {
      list.inert = true;
      feedback.textContent = "";
      delete feedback.dataset.error;
      try {
        await action();
        confirmation = null;
        await reload();
      } catch (error) {
        accountError(feedback, error);
      } finally { list.inert = false; }
    }
    return { body, reload };
  }

  function accountSettings() {
    const { body, reload } = buildAccountManager();
    queueMicrotask(() => { if (body.isConnected) void reload(); });
    return body;
  }

  async function manageAccounts(confirmId) {
    const { body, reload } = buildAccountManager(confirmId);
    openDialog(t("accountsCenter"), body);
    await reload();
  }

  function drawOnboarding(onFinish, focus = true) {
    const root = document.querySelector("#onboarding");
    let layout = root.querySelector(".setup-layout");
    if (!layout) {
      layout = element("div", "setup-layout");
      layout.append(crystal(), element("section", "setup-content"));
      root.append(layout);
    }
    root.dataset.step = step;
    const content = layout.querySelector(".setup-content");
    const top = element("div", "setup-top");
    const steps = element("ol", "setup-steps");
    steps.setAttribute("aria-label", t("oobeGuide"));
    const stepsList = [["welcome", "accountsCenter"], ["language", "oobeLanguageStep"],
      ["check", "oobeCheckStep"], ["intro", "oobeIntroStep"]];
    for (const [id, label] of stepsList) {
      const item = element("li", "", t(label));
      if (step === id) item.setAttribute("aria-current", "step");
      steps.append(item);
    }
    const language = element("select", "setup-language");
    language.setAttribute("aria-label", t("oobeLanguage"));
    language.append(new Option(t("system"), "system"), new Option("简体中文", "zh-CN"), new Option("English", "en"));
    language.value = currentLocaleChoice();
    language.addEventListener("change", () => {
      setLocale(language.value);
      updateLocale();
      drawOnboarding(onFinish, false);
      requestAnimationFrame(()=>root.querySelector(".setup-language + .choice-trigger")?.focus());
    });
    top.append(steps);
    if (step === "language") top.append(language);
    const copy = element("div", "setup-copy");
    const page = {
      language: ["oobeLanguageTitle", "oobeLanguageHelp"],
      welcome: ["accountWelcome", "accountWelcomeDetail"],
      check: ["oobeCheckTitle", "oobeCheckHelp"],
      intro: ["oobeIntroTitle", "oobeIntroHelp"],
    }[step];
    const heading = element("h1", "", t(page[0]));
    heading.id = "setup-title";
    heading.tabIndex = -1;
    copy.append(heading, element("p", "setup-lead", t(page[1])));
    content.replaceChildren(top, copy);
    root.setAttribute("aria-labelledby", heading.id);
    const next = () => {
      step = stepsList[stepsList.findIndex(([id]) => id === step) + 1]?.[0] || "intro";
      drawOnboarding(onFinish);
    };
    if (step === "welcome") {
      const brand = element("img", "vesper-account-logo");
      brand.src = "/brand/vesper.png";
      brand.alt = "";
      copy.prepend(brand);
      const feedback = notice();
      const checks = element("div", "setup-consents welcome-consents");
      const consent = element("input");
      consent.type = "checkbox";
      consent.checked = setupAccepted;
      const consentLabel = element("label", "setup-consent");
      consentLabel.append(consent, element("span", "", t("oobePrivacyConsent")));
      consent.addEventListener("change", () => { setupAccepted = consent.checked; feedback.textContent = ""; });
      checks.append(privacyTerms(), consentLabel, feedback);
      const canAuthorize = () => {
        if (setupAccepted) return true;
        feedback.textContent = t("oobeAcceptBeforeContinuing");
        consent.focus();
        return false;
      };
      const authorize = action => { if (canAuthorize()) action(); };
      const advance = (models = false) => {
        openModelsAfterSetup = models;
        next();
      };
      const account = accountCenter({ compact: true, authorize, canAuthorize, onApi: () => authorize(() => advance(true)),
        onCommunity: value => { if (copy.isConnected) { setSession(value); advance(); } },
        onChatGpt: value => {
          if (!copy.isConnected) return;
          setChatGpt(value);
          if (chatGptAccount) advance();
        },
      });
      const continueAccount = button("oobeContinue", () => authorize(() => advance()), "primary-button");
      continueAccount.hidden = !chatGptAccount && !session.connected;
      copy.append(checks, account, continueAccount,
        button("oobeSkip", () => authorize(() => advance()), "text-button vesper-skip"));
      const theme = button("oobeTheme", () => {
        setPref("theme", document.documentElement.dataset.theme === "dark" ? "light" : "dark");
        applyTheme();
      });
      const locale = button("oobeLanguage", () => {
        setLocale(t("accountLocaleToggle") === "EN" ? "en" : "zh-CN");
        updateLocale();
        drawOnboarding(onFinish, false);
        root.querySelector(".vesper-welcome-locale")?.focus();
      }, "text-button vesper-welcome-locale");
      locale.setAttribute("aria-label", t("oobeLanguage"));
      locale.textContent = t("accountLocaleToggle");
      top.replaceChildren(theme, locale);
    } else if (step === "language") {
      const actions = element("div", "setup-actions");
      actions.append(button("oobeContinue", next, "primary-button"), button("oobeBack", () => { step = "welcome"; drawOnboarding(onFinish); }));
      copy.append(themeChoices(), actions);
    } else if (step === "check") {
      const status = element("div", "setup-checks");
      status.setAttribute("role", "status");
      status.setAttribute("aria-live", "polite");
      for (const key of ["oobeCheckRuntime", "oobeCheckWorkspace", "oobeCheckModels"]) {
        const row = element("div", "setup-check-row");
        row.dataset.check = key;
        row.append(element("span", "setup-check-mark", "…"), element("span", "", t(key)),
          element("span", "setup-check-result", t("oobeCheckWorking")));
        status.append(row);
      }
      const actions = element("div", "setup-actions");
      const continueButton = button("oobeContinue", next, "primary-button");
      continueButton.disabled = true;
      const retry = button("oobeRetry", () => drawOnboarding(onFinish));
      const back = button("oobeBack", () => { step = "language"; drawOnboarding(onFinish); });
      const later = button("oobeCheckContinueAnyway", next);
      const feedback = notice();
      retry.hidden = later.hidden = true;
      actions.append(continueButton, retry, later, back);
      copy.append(status, feedback, actions);
      void preloadWorkspace(copy, status, feedback, continueButton, retry, later);
    } else {
      const highlights = element("ul", "setup-highlights");
      for (const feature of ["oobeIntroCanvas", "oobeIntroBrowser"]) highlights.append(element("li", "", t(feature)));
      copy.append(highlights);
      const name = element("input");
      name.maxLength = 24;
      name.autocomplete = "off";
      name.value = assistantDraft;
      name.placeholder = t("assistantNamePlaceholder");
      name.addEventListener("input", () => { assistantDraft = name.value; });
      const field = element("label", "field setup-assistant-name");
      field.append(element("span", "", t("assistantName")), name, element("small", "", t("assistantNameOptional")));
      const message = notice();
      const actions = element("div", "setup-actions");
      const enter = button("oobeFinish", async () => {
        enter.disabled = true;
        back.disabled = true;
        try {
          await onboardAssistant(name.value.trim() || null);
          if (setupActivity) await rpc("activity.set", { enabled: true });
          setPref("privacyAcceptedVersion", PRIVACY_VERSION);
          setPref("onboarded", true);
          if (forceSetup) await rpc("plugin.recovery.finishOobe");
          root.dataset.leaving = "";
          await Promise.allSettled(root.getAnimations().map(animation => animation.finished));
          root.hidden = true;
          delete root.dataset.leaving;
          document.querySelector(".app").inert = false;
          onFinish(warmedWorkspace);
          if (openModelsAfterSetup) openSettings("models");
        } catch (error) {
          message.textContent = t(error.message.replace(/^invalid request: /, ""));
          message.dataset.error = "true";
          name.focus();
        } finally {
          enter.disabled = false;
          back.disabled = false;
        }
      }, "primary-button");
      const back = button("oobeBack", () => {
          step = "check";
          drawOnboarding(onFinish);
      });
      actions.append(enter, back);
      const activity = element("input");
      activity.type = "checkbox";
      activity.checked = setupActivity;
      activity.addEventListener("change", () => { setupActivity = activity.checked; });
      const activityLabel = element("label", "setup-consent");
      activityLabel.append(activity, element("span", "", t("oobeActivityConsent")));
      copy.append(field, activityLabel, message, actions);
    }
    if (focus) heading.focus();
  }

  async function preloadWorkspace(container, status, feedback, next, retry, later) {
    const mark = (key, state) => {
      const row = status.querySelector('[data-check="' + key + '"]');
      row.dataset.state = state;
      row.querySelector(".setup-check-mark").textContent = { done: "✓", neutral: "–", error: "!" }[state];
      row.querySelector(".setup-check-result").textContent =
        t({ done: "oobeCheckReady", neutral: "oobeCheckLocalOnly", error: "oobeCheckFailed" }[state]);
    };
    warmedWorkspace = null;
    const check = (key, request) => request.then(value => {
      mark(key, "done");
      return value;
    }).catch(error => {
      mark(key, "error");
      throw error;
    });
    const wait = new Promise(resolve => setTimeout(resolve, 1100));
    const runtime = check("oobeCheckRuntime", rpc("desktop.info"));
    const workspace = check("oobeCheckWorkspace", Promise.all([
      rpc("desktop.preload"), rpc("session.list", { limit: 100 }), rpc("legacy.layout"),
    ]));
    const [runtimeResult, workspaceResult] = await Promise.allSettled([runtime, workspace, wait]);
    if (!container.isConnected) return;
    if (workspaceResult.status === "fulfilled") {
      const [configuration, sessions, legacy] = workspaceResult.value;
      mark("oobeCheckModels", { ready: "done", missing: "neutral", error: "error" }[configuration.model_state] ?? "error");
      warmedWorkspace = { sessions, legacy };
    } else {
      mark("oobeCheckModels", "error");
    }
    const ready = runtimeResult.status === "fulfilled" && workspaceResult.status === "fulfilled";
    next.disabled = !ready;
    retry.hidden = ready;
    later.hidden = ready || runtimeResult.status !== "fulfilled";
    if (!ready) {
      const failure = runtimeResult.status === "rejected" ? runtimeResult : workspaceResult;
      feedback.textContent = t(failure.reason.message);
      feedback.dataset.error = "true";
    }
  }

  async function firstRun(onFinish) {
    const recovery = await rpc("plugin.recovery.status").catch(() => null);
    forceSetup = recovery?.oobe_required === true;
    if (getPref("onboarded", false) && !forceSetup) {
      void rpc("community.status").then(setSession).catch(() => {});
      onFinish();
      return;
    }
    const root = document.querySelector("#onboarding");
    step = "welcome";
    setupAccepted = false;
    setupActivity = false;
    document.querySelector(".app").inert = true;
    root.hidden = false;
    drawOnboarding(onFinish);
    try {
      const [current, chatgpt] = await Promise.allSettled([rpc("community.status"), rpc("chatgpt.accounts")]);
      if (current.status === "fulfilled") setSession(current.value);
      if (chatgpt.status === "fulfilled") setChatGpt(chatgpt.value);
      if (!root.hidden && step === "welcome" && (session.connected || chatGptAccount)) {
        const control = root.querySelector(".setup-copy > .primary-button");
        if (control) control.hidden = false;
      }
    } catch { /* The welcome form can replace an unreadable saved session. */ }
  }

  async function manage(signIn = false) {
    try {
      setSession(await rpc("community.status"));
    } catch (error) {
      showStatus(error.message);
      return;
    }
    if (signIn || !session.connected) { showLogin({ target: session.expired ? session : undefined }); return; }
    const body = element("div", "community-panel");
    const message = notice();
    const content = element("div");
    body.append(content, message);
    openDialog(t("profilePage"), body);
    const live = () => dialog.open && body.isConnected;
    async function load() {
      try {
        setSession(await rpc("community.status"));
        if (!live()) return;
        if (!session.connected) { dialog.close(); return; }
        const profile = await rpc("community.profile");
        if (live()) renderProfile(profile);
      } catch (error) {
        if (live()) {
          showError(message, error);
          showStatus(error.message, load);
        }
      }
    }

    function renderProfile(profile) {
      const prefs = profile.preferences;
      const title = element("div", "profile-heading");
      const identity = element("div");
      identity.append(element("strong", "", prefs.display_name || profile.username),
        element("small", "", [profile.username, profile.uid && "#" + profile.uid, profile.group].filter(Boolean).join(" · ")));
      if (profile.verified_at) {
        const verified = element("small", "", t("communityVerifiedAt") + " · " +
          new Date(profile.verified_at).toLocaleString(document.documentElement.lang));
        identity.append(verified);
      }
      title.append(element("span", "profile-avatar", Array.from(prefs.display_name || profile.username)[0]), identity);
      const form = element("form");
      const name = element("input");
      name.maxLength = 80;
      name.value = prefs.display_name;
      const model = element("select");
      model.add(new Option(t("communityDefault"), ""));
      for (const entry of profile.models) model.add(new Option(entry.name, entry.id));
      model.value = profile.models.some(m => m.id === prefs.default_model) ? prefs.default_model : "";
      const instructions = element("textarea");
      instructions.rows = 3;
      instructions.maxLength = 2000;
      instructions.value = prefs.instructions;
      for (const [label, input] of [["profileName",name],["profileModel",model],["profileInstructions",instructions]]) {
        const field = element("label", "field");
        field.append(t(label),input);
        form.append(field);
      }
      form.append(element("small","panel-note",t("profileLocal")));
      const save = element("button","primary-button",t("submit"));
      save.type = "submit";
      const actions = element("div","setup-actions");
      actions.append(save);
      if (profile.has_key) actions.append(button("communitySync", () => action("community.syncModels")));
      form.append(actions);
      form.addEventListener("submit", event => {
        event.preventDefault();
        void action("community.saveProfile",{display_name:name.value.trim(),default_model:model.value,instructions:instructions.value.trim()});
      });
      const stats = element("div","profile-stats");
      for (const [key,label] of [["points","profilePoints"],["continuous_days","profileStreak"],["total_days","profileDays"]]) {
        const tile = element("div");
        tile.append(element("strong","",profile.stats?.[key] ?? "—"),element("small","",t(label)));
        stats.append(tile);
      }
      const services = element("div","setup-actions");
      const checkin = button(profile.stats?.checked_today ? "alreadyChecked" : "dailyCheckin", () => action("community.checkin"));
      checkin.disabled = !!profile.stats?.checked_today;
      services.append(checkin,button("communityRefresh",() => action("community.refresh")),
        button("accountBalance",()=>action("community.balance")),button("accountRecharge",()=>action("community.recharge")),
        button("communityManageAccounts",()=>void manageAccounts()));
      content.replaceChildren(title,form,stats,services);
      if (profile.catalog_source === "public") form.prepend(element("p","panel-note",t("communityPublicCatalog")));
      if (!profile.models.length) form.prepend(element("p","panel-note",t(!profile.has_key ? "communityMissingKey" : profile.catalog_error ? "communityCatalog" : "communityNoModels")));
    }

    async function action(method, params) {
      if (!live() || content.inert) return;
      content.inert = true;
      message.textContent = t("loading");
      delete message.dataset.error;
      try {
        const value = await rpc(method, { ...params, account_id: session.account_id });
        if (["community.balance","community.recharge"].includes(method)) { message.textContent = ""; return; }
        if (method === "community.checkin") await rpc("community.refresh", { account_id: session.account_id }).catch(() => {});
        if (live()) await load();
        const cause = method === "community.saveProfile" ? "profile" : "refresh";
        await accountChanged(session, cause);
        if (value.expired) showStatus("communityExpired");
        if (live()) {
          const expired = value.connected === false && method !== "community.logout";
          message.textContent = t(method === "community.saveProfile" ? "profileSaved" : expired ? "communityExpired" : "profileUpdated");
          if (expired) showStatus("communityExpired");
        }
      } catch (error) {
        if (live()) {
          showError(message,error);
          showStatus(error.message, method === "community.checkin" ? undefined : () => action(method, params));
        }
      }
      finally { content.inert = false; }
    }
    void load();
  }

  return { firstRun, manage, openMenu, manageAccounts, accountSettings, setSession, setChatGpt };
}
