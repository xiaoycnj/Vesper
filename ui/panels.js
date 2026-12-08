import { element, icon } from "./content.js";
import { currentLocaleChoice, localeName, setLocale, t } from "./i18n.js";

const prefPrefix = "zf.workbench.pref.";
const systemDark = matchMedia("(prefers-color-scheme: dark)");

export function getPref(key, fallback) {
  try { return JSON.parse(localStorage.getItem(prefPrefix + key)) ?? fallback; }
  catch { return fallback; }
}

export function setPref(key, value) {
  try { localStorage.setItem(prefPrefix + key, JSON.stringify(value)); } catch { /* optional preference storage */ }
}

export const PRIVACY_VERSION = 1;

export function privacyTerms() {
  const notice = element("details", "privacy-terms");
  notice.append(element("summary", "", t("oobePrivacyDocument") + " · " + t("oobePrivacyVersion") + " " + PRIVACY_VERSION));
  for (const key of ["oobePrivacyLocal", "oobePrivacyModels", "oobePrivacyActivityTerms"]) {
    notice.append(element("p", "", t(key)));
  }
  return notice;
}

export function applyTheme() {
  const mode = getPref("theme", "system");
  const root = document.documentElement;
  root.dataset.theme = mode === "dark" || (mode === "system" && systemDark.matches) ? "dark" : "light";
  root.dataset.palette = getPref("palette","prism");
  root.dataset.ambient = getPref("ambient","blue");
  root.dataset.motion = getPref("motion",true) ? "on" : "off";
  const suffix = "." + root.dataset.theme;
  for (const [key,variable] of [["accentColor","--person-accent"],["backgroundColor","--person-bg"],["textColor","--person-ink"]]) {
    const value = getPref(key+suffix,"");
    if (/^#[0-9a-f]{6}$/i.test(value)) root.style.setProperty(variable,value);
    else root.style.removeProperty(variable);
  }
  const accent = root.style.getPropertyValue("--person-accent");
  if (accent) {
    const linear = index => {
      const channel = parseInt(accent.slice(index,index+2),16)/255;
      return channel <= .04045 ? channel/12.92 : ((channel+.055)/1.055)**2.4;
    };
    const luminance=linear(1)*.2126+linear(3)*.7152+linear(5)*.0722;
    root.style.setProperty("--person-accent-text",luminance > .179 ? "#000" : "#fff");
  } else root.style.removeProperty("--person-accent-text");
  const fonts = {system:"",inter:'Inter, "Segoe UI", sans-serif',serif:'"Songti SC", Georgia, serif',mono:'"Cascadia Mono", Consolas, monospace'};
  root.style.fontFamily = fonts[getPref("font","system")] || "";
  for (const [key,min,max,fallback] of [["uiSize",11,20,13],["chatSize",12,26,14],["codeSize",10,22,12]]) {
    const size = Number(getPref(key,fallback));
    root.style.setProperty("--" + key,(size >= min && size <= max ? size : fallback) + "px");
  }
}

applyTheme();
systemDark.addEventListener("change", applyTheme);

function button(label, click, className = "text-button", glyph) {
  const node = element("button", className);
  node.type = "button";
  if (glyph) node.append(icon(glyph));
  node.append(label);
  node.addEventListener("click", click);
  return node;
}

function textInput(placeholder, type = "text") {
  const node = element("input");
  node.type = type;
  node.placeholder = placeholder;
  node.autocomplete = "off";
  return node;
}

function listText(list, message, isError = false) {
  list.replaceChildren(element("p", isError ? "run-error" : "panel-note", message));
}

function settingRow(label, help, value) {
  const row = element("div", "setting-row");
  const copy = element("div");
  copy.append(element("strong", "", label));
  if (help) copy.append(element("small", "", help));
  if (typeof value === "string") value = element("span", "setting-value", value);
  else if (["INPUT", "SELECT"].includes(value.tagName)) value.setAttribute("aria-label", label);
  row.append(copy, value);
  return row;
}

function selection(options, current, change) {
  const select = element("select");
  for (const [value, label] of options) select.append(new Option(label, value));
  select.value = current;
  select.addEventListener("change", () => change(select.value));
  return select;
}

function toggle(name, fallback) {
  const input = element("input");
  input.type = "checkbox";
  input.checked = getPref(name, fallback);
  input.addEventListener("change", () => setPref(name, input.checked));
  return input;
}

function contentCard(title, body, meta) {
  const card = element("article", "line-card");
  if (title) card.append(element("strong", "", title));
  if (body) card.append(element("p", "", body));
  if (meta) card.append(element("div", "item-meta", meta));
  return card;
}

export function createPanels(api) {
  const { rpc, state, ui, openDialog, field, formButtons } = api;
  let settingsTab = getPref("settingsTab", "general");
  let customTab = "templates";
  let memoryQuery = "";
  let pluginMarketView = null;

  function current(version) {
    return state.dialogVersion === version && ui.dialog.open;
  }

  function panel(title, container) {
    const version = openDialog(title, container);
    ui.dialog.dataset.kind = "large";
    return version;
  }

  function settings(section = settingsTab) {
    const categories = [
      ["settingsScope", ["general", "application", ...(api.desktop ? ["workspaceSettings", "chatgptAccounts"] : []), "appearance", "shortcuts", "notifications", "models", "studioSkills", "plugins", "browser"]],
      ["sessionScope", ["conversations"]],
      [null, ["about"]],
    ];
    const keys = categories.flatMap(([, tabs]) => tabs);
    settingsTab = keys.includes(section) ? section : "general";
    const shell = element("div", "settings-shell");
    const nav = element("aside", "settings-nav");
    const search = textInput(t("settingsSearch"), "search");
    search.setAttribute("aria-label", t("settingsSearch"));
    const items = element("nav");
    const main = element("section", "settings-main");
    nav.append(search, items);
    shell.append(nav, main);
    openDialog(t("settings"), shell);
    ui.dialog.dataset.kind = "settings";

    function draw() {
      const query = search.value.trim().toLocaleLowerCase();
      const matches = key => !query || t(key).toLocaleLowerCase().includes(query) || settingsTerms(key).some(term => t(term).toLocaleLowerCase().includes(query));
      items.replaceChildren();
      for (const [group, tabs] of categories) {
        const visible = tabs.filter(matches);
        if (!visible.length) continue;
        if (group) items.append(element("h3", "", t(group)));
        for (const key of visible) {
          const entry = button(t(key), () => {
            settingsTab = key;
            setPref("settingsTab", key);
            draw();
            api.featureGuide(key);
            items.querySelector('[aria-current="page"]')?.focus();
          });
          if (key === settingsTab) entry.setAttribute("aria-current", "page");
          items.append(entry);
        }
      }
      const shown = matches(settingsTab) ? settingsTab : keys.find(matches);
      if (!shown) { main.replaceChildren(element("p", "", t("settingsEmpty"))); return; }
      if (shown === "about") { renderAbout(main); return; }
      if (shown === "chatgptAccounts") {
        main.replaceChildren(element("h3", "", t(shown)), api.accountSettings());
        return;
      }
      if (shown === "studioSkills" || shown === "plugins") {
        const content = element("div");
        main.replaceChildren(element("h3", "", t(shown)), content);
        void extensions(content, shown === "plugins" ? "plugin" : "skill");
        return;
      }
      if (shown === "models" && api.desktop) {
        if (main.querySelector(".provider-settings-frame")) return;
        const frame = element("iframe", "provider-settings-frame");
        frame.title = t("studioConfigure");
        frame.src = "/astra/models/index.html?embed=1";
        main.replaceChildren(frame);
        return;
      }
      const card = element("div", "settings-card");
      card.append(...settingRows(shown));
      main.replaceChildren(element("h3", "", t(shown)), card);
    }
    search.addEventListener("input", draw);
    draw();
  }

  function settingsTerms(key) {
    return ({
      general: ["language", "kernelState", ...(api.desktop ? ["communityAccount", "communitySignIn", "activityStats", "messageLocalTime"] : [])], application: ["configFile", "version", "location"],
      appearance: ["theme","palette","ambient","motion","accentColor","textColor","backgroundColor","fontChoice"], shortcuts: ["sendKey", "new", "search"], notifications: ["runAlerts"],
      models: ["provider", "modelId"], browser: ["desktop", "web", "address"], conversations: ["restore"],
      about: ["app", "productVersion", "releaseTitle"],
    })[key] ?? [];
  }

  function activityControls() {
    const input = element("input");
    input.type = "checkbox";
    input.disabled = true;
    const feedback = element("span", "setting-value");
    feedback.setAttribute("role", "status");
    const control = element("div", "activity-control");
    control.append(input, feedback);
    input.setAttribute("aria-label", t("activityStats"));
    let saved;
    function update(status) {
      saved = status.enabled;
      input.checked = saved;
      const label = !saved ? "activityOff" : !status.key_configured ? "activityMissingKey" :
        status.reported_today ? "activityReported" : status.failed ? "activityRetry" : "activityWaiting";
      feedback.textContent = t(label);
    }
    void rpc("activity.status").then(status => { update(status); input.disabled = false; })
      .catch(() => { feedback.textContent = t("activityUnavailable"); });
    input.addEventListener("change", async () => {
      input.disabled = true;
      try {
        const status = await rpc("activity.set", { enabled: input.checked });
        update(status);
        if (status.enabled && status.key_configured) void rpc("activity.touch").then(latest => {
          if (saved) update(latest);
        }).catch(() => {});
      } catch {
        input.checked = saved;
        feedback.textContent = t("activityUnavailable");
      } finally {
        input.disabled = false;
      }
    });
    return control;
  }

  function renderAbout(main) {
    const brand = element("div", "about-brand");
    const logo = element("img");
    logo.src = "/brand/vesper.png";
    logo.alt = "";
    logo.width = logo.height = 56;
    const copy = element("div");
    const version = element("span", "about-version", !api.desktop && state.health?.version
      ? t("productVersion", { version: state.health.version }) : "");
    copy.append(element("strong", "", t("app")), version);
    brand.append(logo, copy);
    const card = element("div", "settings-card");
    const platform = element("span", "", api.desktop ? "Windows · WebView2" : t("web"));
    card.append(settingRow(t("runtimeEnvironment"), "", platform));
    if (state.health?.version) card.append(settingRow(t("version"), "", state.health.version));
    card.append(settingRow(t("releaseTitle"), "", button(t("showReleaseNotes"), () => api.showRelease(true))));
    const children = [element("h3", "", t("about")), brand, card];
    if (api.desktop) children.push(privacyTerms());
    if (api.desktop) {
      const reset = button(t("resetAllSettings"), () => confirmReset(), "danger-button");
      const section = element("section", "about-reset");
      section.append(element("h4", "", t("resetAllSettings")),
        element("p", "", t("resetAllSettingsHelp")), reset);
      children.push(section);
    }
    main.replaceChildren(...children);
    if (api.desktop) {
      void rpc("desktop.info").then(info => {
        const arch = { x86_64: "x64", aarch64: "ARM64", x86: "x86" }[info.arch] ?? info.arch;
        version.textContent = t("productVersion", { version: info.version });
        platform.textContent = `Windows ${arch} · WebView2`;
      }).catch(() => { version.textContent = t("versionUnavailable"); });
    }
  }

  function confirmReset() {
    const form = element("div", "reset-confirm");
    form.append(element("p", "", t("resetAllSettingsDetail")));
    const confirm = element("label", "reset-confirm-check");
    const checked = element("input");
    checked.type = "checkbox";
    confirm.append(checked, element("span", "", t("resetAllSettingsConfirm")));
    const feedback = element("p", "community-feedback");
    feedback.setAttribute("role", "status");
    const actions = element("div", "dialog-actions");
    const cancel = button(t("cancel"), () => ui.dialog.close());
    const apply = button(t("resetAndRestart"), async () => {
      apply.disabled = true;
      checked.disabled = true;
      cancel.disabled = true;
      feedback.textContent = t("resetWorking");
      try {
        await rpc("desktop.reset", { confirmed: checked.checked });
        feedback.textContent = t("resetRestarting");
      } catch (error) {
        feedback.textContent = t(error.message);
        feedback.dataset.error = "true";
        checked.disabled = false;
        apply.disabled = !checked.checked;
        cancel.disabled = false;
      }
    }, "danger-button");
    apply.disabled = true;
    checked.addEventListener("change", () => { apply.disabled = !checked.checked; });
    actions.append(cancel, apply);
    form.append(confirm, feedback, actions);
    openDialog(t("resetAllSettings"), form);
    ui.dialog.dataset.kind = "confirm";
    checked.focus();
  }

  function settingRows(section) {
    const row = (name, value, hint) => settingRow(t(name), hint ? t(hint) : "", value);
    switch (section) {
      case "general":
        return [
          row("language", selection([["system", t("system")], ["zh-CN", "简体中文"], ["en", "English"]], currentLocaleChoice(), language => {
            setLocale(language);
            api.updateLocale();
            settings("general");
            requestAnimationFrame(()=>ui.dialogContent.querySelector(".choice-trigger")?.focus());
          }), "languageHelp"),
          ...(api.desktop ? [row("communityAccount", button(t("communityManage"), api.showCommunity))] : []),
          ...(api.desktop ? [
            row("messageLocalTime", toggle("messageLocalTime", true), "messageLocalTimeHelp"),
            row("activityStats", activityControls(), "activityHelp"),
          ] : []),
          row("kernelState", ui.status.textContent),
        ];
      case "application":
        return [
          row("layout", t(api.desktop ? "desktop" : "web")),
          row("canvas", button(t("canvasDashboardSettings"), api.showCanvasSettings)),
          row("version", state.health?.version ?? "—"),
          row("location", state.workspaceInfo?.workspace ?? state.desktopInfo?.workspace ?? "—"),
          ...(api.desktop ? [row("configFile", state.desktopInfo?.config_path ?? "—")] : []),
        ];
      case "workspaceSettings":
        return [row("workspaceRoot", state.desktopInfo?.workspace ?? "—"), row("workspaceSettings",button(t("workspaceEdit"), api.showWorkspace), "workspaceRestart")];
      case "appearance":
        return appearanceRows(row,()=>settings("appearance"));
      case "shortcuts":
        return [
          row("sendKey", selection([["enter", "Enter"], ["ctrl", "Ctrl+Enter"]], getPref("sendKey", "enter"), value => {
            setPref("sendKey", value);
            api.updateModel();
          }), "sendKeyHelp"),
          row("new", "Ctrl+N"), row("search", "Ctrl+K"), row("settings", "Ctrl+,"),
        ];
      case "notifications":
        return [row("runAlerts", toggle("runAlerts", false), "runAlertsHelp"),
          row("guideToggle",toggle("featureGuides",true)),row("releaseTitle",button(t("releaseTitle"),()=>api.showRelease(true)))];
      case "models":
        return [
          row("provider", button(t(state.connection === "online" ? "chooseModel" : "configure"), state.connection === "online" ? api.showModel : api.showConnection, "primary-button"), "modelSettingsHelp"),
          ...(state.connection === "online" ? [row("tools", button(t("viewTools"), api.showTools))] : []),
        ];
      case "browser":
        return api.desktop ? [embeddedBrowser()] : [row("layout", location.origin, "webRuntimeHelp")];
      default:
        return [row("restore", toggle("restore", true), "restoreHelp")];
    }
  }

  function embeddedBrowser() {
    const section = element("section", "embedded-browser");
    const feedback = element("p", "community-feedback");
    feedback.setAttribute("role", "status");
    const open = button(t("openBrowser"), async () => {
      open.disabled = true;
      feedback.textContent = "";
      try {
        await rpc("browser.open", {
          locale: localeName(),
          dark: document.documentElement.dataset.theme === "dark",
        });
      } catch (error) {
        feedback.textContent = t(error.message);
        feedback.dataset.error = "true";
      } finally { open.disabled = false; }
    }, "primary-button");
    section.append(element("p", "browser-note", t("browserEmbedNote")), open, feedback);
    return section;
  }

  function appearanceRows(row, redraw) {
    const save = (key,value) => { setPref(key,value); applyTheme(); };
    const choices = (key, options, fallback) => selection(options,getPref(key,fallback),value=>save(key,value));
    const swatches = element("div","appearance-swatches");
    swatches.setAttribute("role","group");
    swatches.setAttribute("aria-label",t("theme"));
    for (const mode of ["system","light","dark"]) {
      const swatch = button(t(mode),()=>{
        save("theme",mode);
        for (const item of swatches.children) item.setAttribute("aria-pressed",String(item === swatch));
        redraw();
      },"appearance-swatch");
      swatch.dataset.mode = mode;
      swatch.setAttribute("aria-pressed",String(getPref("theme","system") === mode));
      swatch.prepend(element("span","swatch-preview"));
      swatches.append(swatch);
    }
    const colors = [["accentColor","--accent"],["backgroundColor","--canvas"],["textColor","--ink"]].map(([key,variable])=>{
      const input = element("input");
      input.type = "color";
      const pref = key + "." + document.documentElement.dataset.theme;
      const computed = getComputedStyle(document.documentElement).getPropertyValue(variable).trim();
      input.value = getPref(pref,computed).match(/^#[\da-f]{6}$/i)?.[0] ?? "#6484de";
      input.addEventListener("input",()=>save(pref,input.value));
      return row(key,input);
    });
    const motion = toggle("motion",true);
    motion.addEventListener("change",applyTheme);
    const advanced = element("details","appearance-advanced");
    advanced.append(element("summary","",t("appearanceAdvanced")));
    for (const [key,min,max,fallback] of [["uiSize",11,20,13],["chatSize",12,26,14],["codeSize",10,22,12]]) {
      const input=element("input");
      input.type="number"; input.min=min; input.max=max; input.value=getPref(key,fallback);
      input.addEventListener("change",()=>{
        const value = Math.max(min,Math.min(max,Number(input.value)||fallback));
        input.value=value;
        save(key,value);
      });
      advanced.append(row(key,input));
    }
    const reset=button(t("appearanceReset"),()=>{
      for (const key of ["theme","palette","ambient","motion","font","uiSize","chatSize","codeSize",
        ...["accentColor","backgroundColor","textColor"].flatMap(key=>["light","dark"].map(mode=>key+"."+mode))]) {
        setPref(key,null);
      }
      applyTheme(); redraw();
    });
    return [
      row("assistantName", api.assistantNameEditor(), "assistantNameHelp"),
      row("theme",swatches,"themeHelp"),
      row("palette",selection([["prism",t("palettePrism")],["graphite",t("paletteGraphite")],["sea",t("paletteSea")]],getPref("palette","prism"),value=>{
        save("palette",value);
        redraw();
        requestAnimationFrame(()=>ui.dialogContent.querySelector('.choice-trigger[aria-label^="'+t("palette")+'"]')?.focus());
      })),
      ...colors,
      row("fontChoice",choices("font",[["system",t("system")],["inter","Inter"],["serif",t("fontSerif")],["mono",t("fontMono")]],"system")),
      row("ambient",choices("ambient",[["off",t("ambientOff")],["blue",t("ambientBlue")],["rose",t("ambientRose")]],"blue")),
      row("motion",motion),advanced,row("appearanceReset",reset),
    ];
  }

  function reportOn(parent, failure) {
    parent.querySelector(".run-error")?.remove();
    const message = element("p", "run-error", failure.message ?? String(failure));
    message.setAttribute("role", "alert");
    parent.append(message);
  }

  function editor(title, fields, save, returnTo) {
    const form = element("form");
    const [actions, submit] = formButtons(t("submit"));
    form.append(...fields, actions);
    const version = openDialog(title, form);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      submit.disabled = true;
      try {
        await save();
        if (current(version)) returnTo();
      } catch (failure) { reportOn(form, failure); }
      finally { submit.disabled = false; }
    });
  }

  function confirm(title, message, label, action, returnTo) {
    const controls = element("div", "dialog-actions");
    const danger = button(label, async () => {
      danger.disabled = true;
      try {
        await action();
        if (current(version)) returnTo();
      } catch (failure) { reportOn(ui.dialogContent, failure); }
      finally { danger.disabled = false; }
    }, "danger-button");
    controls.append(button(t("cancel"), returnTo), danger);
    const version = openDialog(title, element("p", "", message), controls);
  }

  function automations() {
    const body = element("div");
    const toolbar = element("div", "panel-toolbar");
    const list = element("div", "panel-list");
    body.append(element("p", "", t("automationSubtitle")), toolbar, list);
    const version = panel(t("automations"), body);
    if (state.connection !== "online") { listText(list, t("noData")); return; }
    toolbar.append(
      button(t("addAutomation"), addAutomation, "primary-button", "plus"),
      button(t("refresh"), () => void refresh()),
    );
    listText(list, t("loading"));
    let previous;
    let loading = false;

    async function refresh() {
      if (!current(version) || loading) return;
      loading = true;
      try {
        const jobs = await rpc("automation.list");
        if (!current(version)) return;
        const snapshot = JSON.stringify(jobs);
        if (previous === snapshot) return;
        previous = snapshot;
        if (!jobs.length) { listText(list, t("jobNoItems")); return; }
        list.replaceChildren(...jobs.map(job => {
          const statusLabel = { pending: "jobPending", running: "running", completed: "completed", failed: "failed", cancelled: "cancelled" }[job.state];
          const timing = job.kind.type === "interval" ? t("jobRepeats", { minutes: job.kind.seconds / 60 }) : t("jobTiming");
          const card = contentCard(job.name, job.payload.prompt, t(statusLabel) + " · " + timing);
          if (job.next_run_at && job.state === "pending") {
            const time = new Intl.DateTimeFormat(localeName(), { dateStyle: "short", timeStyle: "short" }).format(new Date(job.next_run_at));
            card.append(element("div", "item-meta", t("jobNext", { time })));
          }
          if (job.last_error) card.append(element("p", "run-error", job.last_error));
          const actions = element("div", "item-actions");
          actions.append(button(t("jobView"), () => api.viewJobSession(job.payload.session_id).catch(failure => reportOn(card, failure))));
          if (job.state === "pending" || job.state === "running") {
            actions.append(button(t("jobStop"), () => confirm(t("jobStop"), t("jobStopHelp"), t("jobStop"),
              () => rpc("automation.cancel", { id: job.id }), automations)));
          }
          card.append(actions);
          return card;
        }));
      } catch (failure) {
        if (current(version)) { previous = undefined; listText(list, failure.message, true); }
      } finally { loading = false; }
    }

    async function poll() {
      await refresh();
      if (current(version)) setTimeout(poll, 1600);
    }
    void poll();
  }

  function addAutomation() {
    const name = textInput("");
    const prompt = element("textarea");
    const interval = textInput("", "number");
    name.required = true;
    name.maxLength = 40;
    prompt.required = true;
    prompt.maxLength = 16000;
    interval.min = "1";
    interval.max = "43200";
    editor(t("addAutomation"), [
      field(t("jobName"), name), field(t("jobPrompt"), prompt), field(t("jobInterval"), interval),
    ], () => rpc("automation.add", {
      name: name.value, prompt: prompt.value, interval_minutes: interval.value ? Number(interval.value) : null,
    }), automations);
  }

  function customizations(section = customTab) {
    customTab = section;
    const body = element("div");
    const tabs = element("div", "panel-tabbar");
    for (const key of ["assistantPersonalization", "templates", "memory", "studioSkills", "plugins"]) {
      const entry = button(t(key), () => customizations(key));
      entry.setAttribute("aria-pressed", String(key === section));
      tabs.append(entry);
    }
    const content = element("div");
    body.append(tabs, content);
    const version = panel(t("customizations"), body);
    if (section === "assistantPersonalization") {
      content.append(element("h3", "", t("assistantName")), element("p", "", t("assistantNameHelp")), api.assistantNameEditor());
    }
    if (section === "templates") templates(content);
    if (section === "memory") memory(content, version);
    if (section === "plugins" || section === "studioSkills") void extensions(content, section === "plugins" ? "plugin" : "skill");
    if (["plugins","memory"].includes(section)) api.featureGuide(section,()=>{
      if (section === "plugins") {
        const hint = element("p","line-card",t("startPlugins"));
        hint.tabIndex = -1;
        content.prepend(hint);
        hint.focus();
      } else content.querySelector("input, button")?.focus();
    });
  }

  function templates(content) {
    const items = getPref("templates", []);
    const title = element("p", "", t("templatesHelp"));
    const toolbar = element("div", "panel-toolbar");
    toolbar.append(button(t("templateAdd"), () => {
      const name = textInput("");
      const prompt = element("textarea");
      name.required = true;
      name.maxLength = 60;
      prompt.required = true;
      prompt.maxLength = 16000;
      editor(t("templateAdd"), [field(t("templateName"), name), field(t("templateText"), prompt)], async () => {
        if (!name.value.trim() || !prompt.value.trim()) throw new Error(t("unfinished"));
        setPref("templates", [...items, { id: crypto.randomUUID(), name: name.value.trim(), prompt: prompt.value }]);
      }, () => customizations("templates"));
    }, "primary-button", "plus"));
    const list = element("div", "panel-list");
    content.append(title, toolbar, list);
    if (!items.length) { listText(list, t("templateNone")); return; }
    for (const item of items) {
      const card = contentCard(item.name, item.prompt);
      const actions = element("div", "item-actions");
      actions.append(
        button(t("templateUse"), () => api.usePrompt(item.prompt)),
        button(t("remove"), () => {
          setPref("templates", items.filter(value => value.id !== item.id));
          customizations("templates");
        }),
      );
      card.append(actions);
      list.append(card);
    }
  }

  function memory(content, version) {
    content.append(element("p", "", t("memoryHelp")));
    if (state.connection !== "online") { content.append(element("p", "", t("noData"))); return; }
    const search = textInput(t("memorySearch"), "search");
    search.className = "panel-search";
    search.value = memoryQuery;
    search.setAttribute("aria-label", t("memorySearch"));
    const toolbar = element("form", "panel-toolbar");
    const lookup = element("button", "text-button", t("memorySearch"));
    lookup.type = "submit";
    toolbar.append(search, lookup, button(t("memoryAdd"), () => {
      const text = element("textarea");
      const tags = textInput("");
      text.required = true;
      text.maxLength = 16000;
      tags.maxLength = 240;
      editor(t("memoryAdd"), [field(t("memoryText"), text), field(t("tags"), tags)], async () => {
        await rpc("memory.add", { content: text.value, tags: tags.value.split(/[,，]/).map(value => value.trim()).filter(Boolean) });
        memoryQuery = "";
      }, () => customizations("memory"));
    }, "primary-button", "plus"));
    const list = element("div", "panel-list");
    content.append(toolbar, list);
    let queryId = 0;
    async function load() {
      const id = ++queryId;
      memoryQuery = search.value.trim();
      listText(list, t("loading"));
      try {
        const items = await (memoryQuery ? rpc("memory.search", { query: memoryQuery }) : rpc("memory.list"));
        if (!current(version) || id !== queryId) return;
        if (!items.length) { listText(list, t("memoryNone")); return; }
        list.replaceChildren(...items.map(item => {
          const card = contentCard("", item.content, item.tags.join(" · "));
          card.append(button(t("remove"), () => confirm(t("memoryDelete"), item.content, t("remove"),
            () => rpc("memory.delete", { id: item.id }), () => customizations("memory"))));
          return card;
        }));
      } catch (failure) {
        if (current(version) && id === queryId) listText(list, failure.message, true);
      }
    }
    toolbar.addEventListener("submit", event => { event.preventDefault(); void load(); });
    void load();
  }

  async function extensions(content, type) {
    const plugins = type === "plugin";
    if (plugins) pluginMarketView = null;
    const help = element("p", "", t(plugins ? "pluginHelp" : "skillLibraryHelp"));
    const location = element("p", "panel-note");
    const search = textInput(t("search"), "search");
    search.setAttribute("aria-label", t("search"));
    const actions = element("div", "extension-actions");
    const reload = button(t("extensionRefresh"), load);
    actions.append(search, reload);
    const status = element("p", "panel-note");
    status.setAttribute("role", "status");
    const list = element("div", "panel-list");
    content.append(help, location, actions, status, list);
    if (plugins && api.desktop) {
      const author = button(t("pluginCreateFromAgent"), async () => {
        try { await api.startPluginAuthoring(); }
        catch (error) { status.textContent = error.message; }
      }, "primary-button");
      content.prepend(author);
    }
    if (plugins && api.desktop) {
      const safe = await rpc("plugin.recovery.status").catch(() => null);
      if (safe?.disabled) {
        const resume = button(t("pluginResumeSystem"), async () => {
          resume.disabled = true;
          try {
            await rpc("plugin.recovery.resume", { confirmed: true });
            await load();
            status.textContent = t("pluginResumeReady");
          } catch (error) {
            status.textContent = error.message;
          } finally { resume.disabled = false; }
        }, "primary-button");
        content.prepend(element("p", "run-error", t("pluginSafeModeActive")), resume);
      }
    }
    if (plugins && api.desktop) {
      const marketArea = element("section", "plugin-market");
      marketArea.hidden = true;
      const marketButton = button(t("marketOpen"), () => {
        marketArea.hidden = !marketArea.hidden;
        marketButton.setAttribute("aria-expanded", String(!marketArea.hidden));
        if (!marketArea.hidden && !marketArea.hasChildNodes()) pluginMarketView = pluginMarket(marketArea, load);
      });
      marketButton.setAttribute("aria-expanded", "false");
      marketButton.dataset.pluginMarketOpen = "true";
      content.prepend(marketButton, marketArea);
    }
    let items = [];

    async function load() {
      if (reload.disabled) return;
      reload.disabled = true;
      status.textContent = t("loading");
      try {
        if (plugins) {
          const { root, entries, errors = [] } = await rpc("plugin.list");
          location.textContent = root;
          items = entries;
          status.textContent = errors.length ? t("pluginInvalid") + " " + errors.join(" · ") : "";
        } else {
          const [entries, { root }] = await Promise.all([rpc("skill.list"), rpc("skill.info")]);
          items = entries;
          location.textContent = root;
          status.textContent = "";
        }
        draw();
      } catch (error) {
        status.textContent = error.message;
      } finally {
        reload.disabled = false;
      }
    }

    function draw() {
      const query = search.value.trim().toLocaleLowerCase();
      const cards = [];
      for (const item of items) {
        const { manifest, enabled, description } = item;
        const id = plugins ? manifest.id : item.id;
        const name = plugins ? manifest.name : (localeName() === "en" ? item.en : item.zh);
        const script = plugins ? item.skills.map(skill => "$" + skill.id).join(" · ") : "$" + id;
        const origin = plugins ? [{codex:"Codex",zplug:".zplug"}[manifest.type] ?? "Rust", manifest.version].filter(Boolean).join(" · ") :
          t({ builtin: "extensionBuiltin", workspace: "extensionWorkspace", original: "extensionOriginal", plugin: "plugins" }[item.source]);
        if (query && ![name, id, description, script, origin].some(value => value?.toLocaleLowerCase().includes(query))) continue;
        const card = contentCard(name, description, origin + " · " + t(enabled || manifest?.python_enabled ? "enabled" : "disabled"));
        if (script) card.append(element("p", "extension-command", script));
        if (plugins && item.unsupported.length) {
          const native = !["codex", "zplug"].includes(manifest.type);
          card.append(element("p", "", native ? t("pluginNative") : t("pluginUnsupported") + " " + item.unsupported.join(" · ")));
          if (native && manifest.capabilities.length) card.append(element("p", "", manifest.capabilities.join(" · ")));
        }
        if (plugins && manifest.type === "zplug" && item.client) {
          card.append(element("p", "panel-note", t("pluginClientExtension") + " · " +
            t(manifest.client_enabled ? "enabled" : "disabled")));
        }
        if (plugins && manifest.type === "zplug" && api.desktop) {
          const revoke = button(t("pluginRevokeAll"), async () => {
            const control = revoke;
            control.disabled = true;
            try {
              await rpc("plugin.market.revoke", { id: manifest.id, digest: manifest.digest, permission: "all" });
              api.forgetSkills(item.skills.map(skill => skill.id));
              await load();
            } catch (error) { status.textContent = error.message; }
            finally { control.disabled = false; }
          });
          card.append(revoke);
        }
        if (!plugins || item.manageable || (enabled && manifest.type === "codex")) {
          const control = button(t(enabled ? "extensionDisable" : "extensionEnable"), async () => {
            control.disabled = true;
            try {
              await rpc(type + ".setEnabled", { id, enabled: !enabled });
              if (enabled) api.forgetSkills(plugins ? item.skills.map(skill => skill.id) : [id]);
              await load();
              Array.from(list.querySelectorAll("button[data-extension-id]")).find(entry => entry.dataset.extensionId === id)?.focus();
            } catch (error) {
              status.textContent = error.message;
            } finally {
              control.disabled = false;
            }
          });
          control.dataset.extensionId = id;
          control.setAttribute("aria-label", control.textContent + " " + name);
          card.append(control);
        }
        cards.push(card);
      }
      if (cards.length) list.replaceChildren(...cards);
      else listText(list, t(query ? "settingsEmpty" : (plugins ? "pluginNone" : "noData")));
    }

    search.addEventListener("input", draw);
    await load();
  }

  function pluginMarket(content, refreshPlugins) {
    const status = element("p", "panel-note");
    status.setAttribute("role", "status");
    const location = element("p", "panel-note");
    const search = textInput(t("marketSearch"), "search");
    search.setAttribute("aria-label", t("marketSearch"));
    const picker = element("input");
    picker.type = "file";
    picker.accept = ".zplug";
    picker.hidden = true;
    const refresh = button(t("extensionRefresh"), () => perform(load));
    const upload = button(t("marketImport"), () => picker.click());
    const toolbar = element("div", "extension-actions");
    toolbar.append(search, refresh, upload, picker);
    const review = element("section", "plugin-review line-card");
    review.hidden = true;
    const installedList = element("div", "panel-list");
    const offerList = element("div", "panel-list");
    content.append(element("h3", "", t("marketTitle")), toolbar, status, location, review,
      element("h4", "", t("marketInstalled")), installedList, element("h4", "", t("marketAvailable")), offerList);
    const catalogue = { installed: [], offers: [] };
    let busy = false;
    let activeReview = null;
    let selectedDraft = "";

    async function perform(action) {
      if (busy) return;
      busy = true;
      content.setAttribute("aria-busy", "true");
      status.textContent = t("loading");
      try { await action(); }
      catch (error) { status.textContent = error.message; }
      finally { busy = false; content.setAttribute("aria-busy", "false"); }
    }

    async function load() {
      const data = await rpc("plugin.market.list");
      catalogue.installed = data.installed;
      catalogue.offers = data.offers;
      catalogue.safeMode = Boolean(data.safe_mode);
      upload.disabled = Boolean(data.safe_mode);
      location.textContent = t("marketFolder") + " " + data.root;
      status.textContent = data.errors.length ? t("marketInvalid") + " " + data.errors.join(" · ") : "";
      draw();
      if (selectedDraft) {
        const source = selectedDraft.split(/[\\/]/).pop();
        const offer = catalogue.offers.find(item => item.source === source);
        if (offer) {
          selectedDraft = "";
          await openReview(await rpc("plugin.market.preview", { source, digest: offer.package.info.digest }));
        }
      }
    }

    async function reviewDraft(path) {
      if (!path || path.split(/[\\/]/).includes("..")) throw new Error(t("pluginDraftInvalid"));
      selectedDraft = path;
      const source = path.split(/[\\/]/).pop();
      const offer = catalogue.offers.find(item => item.source === source);
      if (offer) {
        selectedDraft = "";
        await openReview(await rpc("plugin.market.preview", { source, digest: offer.package.info.digest }));
      } else {
        status.textContent = t("pluginDraftWaiting");
        await perform(load);
      }
    }

    function draw() {
      const query = search.value.trim().toLocaleLowerCase();
      const matches = ({info}) => [info.name, info.id, info.description, info.version]
        .some(value => value.toLocaleLowerCase().includes(query));
      const installed = new Map(catalogue.installed.map(item => [item.info.id.toLowerCase(), item]));
      const installedCards = catalogue.installed.filter(matches).map(item => {
        const { info, skills, grant_skills: allowed } = item;
        const states = [];
        if (allowed) states.push(t("marketAllowed"));
        if (item.python_grants.register_tools) states.push(t("marketPythonActive"));
        const card = contentCard(info.name, info.description, [info.id, info.version, ...(states.length ? states : [t("marketInactive")])].filter(Boolean).join(" · "));
        card.append(permissionList(item));
        const controls = element("div", "plugin-market-actions");
        if (item.python_configurable) {
          const configurePython = button(t("marketPythonConfigure"), () => perform(async () =>
            openReview(await rpc("plugin.market.review", {id:info.id,action:"python"}))));
          configurePython.disabled = catalogue.safeMode;
          controls.append(configurePython);
          if (item.python_grants.register_tools) controls.append(button(t("marketPythonProbe"), () => perform(async () => {
            const tools = await rpc("plugin.market.probePython", {id:info.id});
            status.textContent = t("marketPythonTools") + " " + tools.map(tool => tool.name).join(" · ");
          })));
        }
        if (item.info.client && !item.grant_client) {
          const grantClient = button(t("pluginClientGrant"), () => perform(async () =>
            openReview(await rpc("plugin.market.review", {id:info.id,action:"client"}))));
          grantClient.disabled = catalogue.safeMode;
          controls.append(grantClient);
        }
        if (item.info.client && item.grant_client) controls.append(button(t("pluginClientRevoke"), () => perform(async () => {
          await rpc("plugin.market.revoke", {id:info.id,digest:info.digest,permission:"ui.mount"});
          await load();
          await refreshPlugins();
        })));
        if (skills.length) {
          const skillPermission = button(t(allowed ? "marketRevoke" : "marketGrant"), () => perform(async () => {
          if (allowed) {
            await rpc("plugin.market.revoke", { id: info.id, digest: info.digest });
            api.forgetSkills(skills);
            await load();
            await refreshPlugins();
          } else {
            await openReview(await rpc("plugin.market.review", { id:info.id, action:"grant" }));
          }
          }));
          skillPermission.disabled = catalogue.safeMode && !allowed;
          controls.append(skillPermission);
        }
        controls.append(button(t("marketUninstall"), () => perform(async () =>
          openReview(await rpc("plugin.market.review", { id:info.id, action:"remove" })))));
        card.append(controls);
        return card;
      });
      const offerCards = catalogue.offers.filter(({package: item}) => matches(item)).map(({source,package: item}) => {
        const { info } = item;
        const current = installed.get(info.id.toLowerCase());
        const card = contentCard(info.name, info.description, [info.id, info.version, source].filter(Boolean).join(" · "));
        const same = current?.info.digest === info.digest;
        const action = button(t(same ? "marketInstalled" : current ? "marketUpdate" : "marketInstall"), () => perform(async () =>
          openReview(await rpc("plugin.market.preview", {source,digest:info.digest}))));
        action.disabled = same || catalogue.safeMode;
        card.append(action);
        return card;
      });
      if (installedCards.length) installedList.replaceChildren(...installedCards);
      else listText(installedList, t("marketNoInstalled"));
      if (offerCards.length) offerList.replaceChildren(...offerCards);
      else listText(offerList, t("marketNoOffers"));
    }

    function permissionList(item) {
      const permissions = element("ul", "plugin-permissions");
      for (const { id, supported } of item.permissions) {
        const key = "marketPermission." + id;
        const label = t(key);
        const text = label === key ? id : label + " (" + id + ")";
        permissions.append(element("li", "", text + (supported ? "" : " · " + t("marketUnavailable"))));
      }
      if (item.info.python) permissions.append(element("li", "", t(item.python_configurable ? "marketPython" : "marketPythonUnavailable")));
      if (!permissions.childNodes.length) permissions.append(element("li", "", t("marketNoPermissions")));
      return permissions;
    }

    async function openReview(data) {
      if (activeReview) await rpc("plugin.market.cancel", {token:activeReview.token});
      activeReview = data;
      const { token, kind, package: item, previous } = data;
      const heading = element("h4", "", t("marketReview." + kind));
      heading.tabIndex = -1;
      review.replaceChildren(heading, element("strong","",item.info.name),
        element("p", "", previous ? previous.version + " → " + item.info.version : item.info.version));
      for (const skill of item.skill_previews ?? []) {
        const preview = element("details", "plugin-skill-preview");
        preview.append(element("summary", "", skill.name + " · " + skill.id));
        if (skill.description) preview.append(element("p", "panel-note", skill.description));
        review.append(preview);
      }
      if (item.client) {
        review.append(element("p", "panel-note", t("pluginClientPreview")));
        for (const shortcut of item.client.shortcuts ?? []) {
          review.append(element("p", "", t("pluginClientShortcutPreview", {label:shortcut.label,prompt:shortcut.prompt})));
        }
        for (const panel of item.client.panels ?? []) {
          review.append(element("p", "", t("pluginClientPanelPreview", {title:panel.title,body:panel.body})));
        }
      }
      if (data.python_source_preview) {
        review.append(element("p", "panel-note", t("marketPythonSource")));
        review.append(element("pre", "plugin-source-preview", data.python_source_preview));
      }
      const allow = element("input");
      allow.type = "checkbox";
      const allowClient = element("input");
      allowClient.type = "checkbox";
      const updateGrant = () => {
        confirm.disabled = kind === "grant" ? !allow.checked :
          kind === "client" ? !allowClient.checked : false;
      };
      let pythonControls;
      if (kind === "remove") {
        review.append(element("p", "", t("marketTrash")));
      } else {
        review.append(element("p", "", t("marketPermissionHeading")), permissionList(item));
        if (kind !== "grant") review.append(element("p", "", t("marketChecksum")));
        if (item.skills.length && ["install", "update", "grant"].includes(kind)) {
          const consent = element("label", "plugin-consent");
          const skillAllow = kind === "grant" ? null : element("input");
          const checkbox = skillAllow ?? allow;
          checkbox.type = "checkbox";
          consent.append(checkbox, element("span", "", t("marketConsent")));
          review.append(consent);
          if (kind === "grant") allow.checked = false;
          allow.checked = checkbox.checked;
          checkbox.addEventListener("change", () => { allow.checked = checkbox.checked; updateGrant(); });
        }
        if (item.info.client && ["install", "update", "client"].includes(kind)) {
          const consent = element("label", "plugin-consent");
          allowClient.checked = false;
          consent.append(allowClient, element("span", "", t("pluginClientConsent")));
          review.append(consent);
        }
        if (item.python_configurable && kind !== "grant") pythonControls = pythonPermissionFields(review, item, kind);
      }
      const controls = element("div", "plugin-market-actions");
      const confirm = button(t("marketConfirm." + kind), () => {
        void perform(async () => {
          await rpc("plugin.market.apply", {
            token,
            grant_skills:allow.checked,
            ...(item.info.client && ["install", "update", "client"].includes(kind) ? {grant_client:allowClient.checked} : {}),
            ...(pythonControls ? {python_grants:pythonControls()} : {}),
          });
          api.forgetSkills(item.skills.concat(catalogue.installed.find(entry => entry.info.id === item.info.id)?.skills ?? []));
          activeReview = null;
          review.hidden = true;
          await load();
          await refreshPlugins();
          if (!status.textContent) status.textContent = t("marketSaved");
          refresh.focus();
        });
      });
      confirm.disabled = ["grant", "client"].includes(kind) && !(kind === "client" ? allowClient.checked : allow.checked);
      allow.addEventListener("change", updateGrant);
      allowClient.addEventListener("change", updateGrant);
      const cancel = button(t("marketCancel"), () => perform(async () => {
        await rpc("plugin.market.cancel", {token});
        activeReview = null;
        review.hidden = true;
        status.textContent = "";
        refresh.focus();
      }));
      controls.append(confirm, cancel);
      review.append(controls);
      review.hidden = false;
      status.textContent = "";
      heading.focus();
    }

    function pythonPermissionFields(review, item, kind) {
      const fields = element("fieldset", "plugin-python-grants");
      fields.append(element("legend", "", t("marketPythonConfigure")));
      const current = kind === "python" ? item.python_grants : {};
      function choice(key, checked) {
        const label = element("label", "plugin-consent");
        const input = element("input");
        input.type = "checkbox";
        input.checked = Boolean(checked);
        label.append(input, element("span", "", t(key)));
        fields.append(label);
        return input;
      }
      const register = choice("marketPythonRegister", current.register_tools);
      const supportsRead = item.permissions.some(permission => permission.id === "file.read" && permission.supported);
      const supportsWrite = item.permissions.some(permission => permission.id === "file.write" && permission.supported);
      const read = supportsRead ? choice("marketPythonRead", current.file_read) : null;
      const write = supportsWrite ? choice("marketPythonWrite", current.file_write) : null;
      fields.append(element("p", "", t("marketPythonScope", {folder:"plugin-files/" + item.info.id.toLowerCase() + "/"})));
      const hosts = textInput("example.com", "text");
      const hasNetwork = item.permissions.some(permission => permission.id === "net.fetch" && permission.supported);
      const network = hasNetwork ? choice("marketPythonNetwork", current.network_hosts?.length) : null;
      if (network) {
        const label = element("label", "plugin-hostnames");
        label.append(element("span", "", t("marketPythonHosts")), hosts);
        hosts.value = current.network_hosts?.join(", ") ?? "";
        fields.append(label);
        network.addEventListener("change", update);
      }
      function update() {
        if (read) read.disabled = !register.checked;
        if (write) write.disabled = !register.checked;
        if (network) network.disabled = !register.checked;
        hosts.disabled = !register.checked || !network?.checked;
      }
      register.addEventListener("change", update);
      update();
      review.append(fields);
      return () => ({
        register_tools:register.checked,
        file_read:Boolean(register.checked && read?.checked),
        file_write:Boolean(register.checked && write?.checked),
        network_hosts:register.checked && network?.checked ? hosts.value.split(/[,\s]+/).filter(Boolean) : [],
      });
    }

    picker.addEventListener("change", () => {
      const file = picker.files[0];
      picker.value = "";
      if (!file) return;
      void perform(async () => {
        if (file.size > 10 * 1024 * 1024) throw Error(t("marketTooLarge"));
        const reply = await fetch("/plugin-package", {method:"POST", headers:{"Content-Type":"application/octet-stream"}, body:file});
        if (!reply.ok) throw Error(reply.status === 413 ? t("marketTooLarge") : t("marketImportError"));
        const data = await reply.json();
        if (data.error) throw Error(data.error.message);
        await openReview(data.result);
      });
    });
    search.addEventListener("input", draw);
    void perform(load);
    return { reviewDraft };
  }

  async function openPluginMarket(path) {
    settings("plugins");
    let button;
    for (let attempt = 0; attempt < 40 && !button; attempt++) {
      button = ui.dialogContent.querySelector("button[data-plugin-market-open]");
      if (!button) await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!button) return;
    const marketArea = button.nextElementSibling;
    if (marketArea?.hidden) button.click();
    for (let attempt = 0; attempt < 40 && path && !pluginMarketView; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (path && pluginMarketView) await pluginMarketView.reviewDraft(path);
  }

  return { settings, automations, customizations, openPluginMarket };
}
