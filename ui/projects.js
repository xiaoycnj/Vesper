import { element } from "./content.js";
import { t } from "./i18n.js";
import { getPref, setPref } from "./panels.js";

function control(key, click, style = "text-button") {
  const node = element("button", style, t(key));
  node.type = "button";
  node.addEventListener("click", click);
  return node;
}

export function createProjectViews({ rpc, state, openDialog, field, viewSession, desktop, runOptions }) {
  async function workspace() {
    const form = element("form");
    const feedback = element("p", "panel-note", t("loading"));
    feedback.setAttribute("role", "status");
    form.append(feedback);
    openDialog(t("workspaceSettings"), form);
    try {
      const policy = await rpc("studio.workspace");
      if (!form.isConnected) return;
      const directory = element("input");
      directory.required = true;
      directory.value = policy.workspace_root;
      form.prepend(field(t("workspaceRoot"), directory, t("workspaceRootHelp")));
      const options = {};
      for (const [key, label] of [["allow_write","workspaceWrite"],["allow_shell","workspaceShell"]]) {
        const row = element("label","setting-row");
        const option = element("input");
        option.type = "checkbox";
        option.checked = policy[key];
        options[key] = option;
        row.append(t(label),option);
        form.insertBefore(row,feedback);
      }
      const save = element("button","primary-button",t("submit"));
      save.type = "submit";
      form.append(save);
      feedback.textContent = t("workspaceRestart");
      form.addEventListener("submit", async event => {
        event.preventDefault();
        save.disabled = true;
        try {
          await rpc("studio.saveWorkspace", {workspace_root:directory.value.trim(),allow_write:options.allow_write.checked,allow_shell:options.allow_shell.checked});
          feedback.textContent = t("workspaceSaved");
        } catch (error) { feedback.textContent = error.message === "workspaceFolderMissing" ? t(error.message) : error.message; }
        finally {save.disabled = false;}
      });
    } catch (error) { feedback.textContent = error.message; }
  }

  async function dashboard() {
    const section = element("section");
    const bar = element("div", "dashboard-bar");
    const project = element("select");
    project.setAttribute("aria-label",t("projects"));
    project.add(new Option(t("allProjects"),""));
    for (const item of state.projects) project.add(new Option(item.name,item.id));
    project.value = state.project || "";
    const body = element("div");
    const tabs = element("div","setup-actions");
    const dialog = document.querySelector("#dialog");
    const live = new Set(["waiting_approval", "running", "queued"]);
    const statusLabels = { waiting_approval: "waiting", running: "running", queued: "queued",
      completed: "completed", failed: "failed", timed_out: "timedOut", cancelled: "cancelled" };
    let tab = "projectSupervision", rows = [], loaded = false, expanded = false;
    let filter = "all", supervisor, timer, request = 0, snapshotKey = "", dispatching = false;
    const attached = () => section.isConnected && dialog.open;
    const visibleRows = () => rows.filter(row =>
      (!row.community_account_id || row.community_account_id === state.communityAccountId) &&
      (!row.provider_account_scope || row.provider_account_scope === state.chatGptAccountScope));
    const scopedRows = () => visibleRows().filter(row => !project.value || project.value === (
      Object.hasOwn(state.membership,row.id) ? state.membership[row.id] : row.project ?? state.legacyProjects.get(row.id)));
    const workRows = () => scopedRows().filter(row => row.mode !== "chat");
    const buttons = new Map();
    const refresh = control("refresh",load);
    bar.append(project,refresh);
    if (desktop) bar.append(control("workspaceSettings",workspace));
    for (const key of ["projectSupervision","projectData","collabTeam",...(desktop ? ["metricBoard"] : [])]) {
      const button = control(key, () => { tab = key; draw(); });
      buttons.set(key,button);
      tabs.append(button);
    }
    project.addEventListener("change",()=>{expanded = false; if (loaded) draw();});
    section.append(bar,tabs,body);
    openDialog(t("projectDashboard"),section);
    dialog.dataset.kind = "large";
    dialog.addEventListener("close", () => { clearTimeout(timer); request++; }, { once: true });
    await load();

    async function load() {
      clearTimeout(timer);
      request++;
      refresh.disabled = true;
      body.replaceChildren(element("p","panel-note",t("loading")));
      try {
        rows = await rpc("project.activity");
        loaded = true;
        if (section.isConnected) draw();
      } catch (error) { body.replaceChildren(element("p","run-error",error.message)); }
      finally { refresh.disabled = false; }
    }

    function drawSupervision() {
      supervisor = element("div", "supervision");
      const filters = element("div", "setup-actions");
      for (const [id, label] of [["all","supervisionAll"],["attention","supervisionAttention"],["live","supervisionActive"],["finished","supervisionFinished"]]) {
        const button = control(label, () => {
          filter = id;
          for (const sibling of filters.children) {
            sibling.setAttribute("aria-pressed", String(sibling.dataset.filter === filter));
          }
          snapshotKey = "";
          void refreshRuns();
        });
        button.dataset.filter = id;
        button.setAttribute("aria-pressed", String(id === filter));
        filters.append(button);
      }
      body.append(filters, supervisor);
      supervisor.append(element("p","panel-note",t("loading")));
      void refreshRuns();
    }

    async function refreshRuns() {
      clearTimeout(timer);
      const generation = ++request;
      const target = supervisor;
      const current = () => generation === request && attached() && tab === "projectSupervision" && target.isConnected;
      const scope = scopedRows();
      if (!scope.length) {
        target.replaceChildren(element("p","panel-note",t("supervisionEmpty")));
        return;
      }
      try {
        const result = await rpc("project.supervision", { sessions:scope.slice(0,4000).map(row=>row.id) });
        if (!current()) return;
        const visible = new Map(visibleRows().map(row=>[row.id,row]));
        const runs = result.runs.filter(run=>visible.has(run.session_id));
        const key = JSON.stringify([filter, runs]);
        if (key !== snapshotKey) {
          snapshotKey = key;
          renderRuns(target, visible, runs, result.truncated || scope.length > 4000);
        }
      } catch (error) {
        if (current()) {
          target.replaceChildren(element("p","run-error",error.message));
          snapshotKey = "";
        }
      } finally {
        if (current()) timer = setTimeout(refreshRuns, 1800);
      }
    }

    function renderRuns(target, sessions, runs, truncated) {
      const focused = document.activeElement?.closest(".supervision-row button");
      const focusKey = target.contains(focused) ? focused.dataset.focusKey : null;
      const summary = element("div","profile-stats");
      const reviewable = run => run.status === "completed" && run.handoff_from;
      const attention = run => run.pending > 0 || ["failed","timed_out"].includes(run.status)
        || (reviewable(run) && run.review !== "accepted");
      for (const [label, count] of [
        ["supervisionActive",runs.filter(run=>live.has(run.status)).length],
        ["supervisionAttention",runs.filter(attention).length],
        ["supervisionFinished",runs.filter(run=>!live.has(run.status)).length],
      ]) {
        const tile = element("div");
        tile.append(element("strong","",count),element("small","",t(label)));
        summary.append(tile);
      }
      const list = element("div","dashboard-list");
      const shown = runs.filter(run=>filter === "all" ||
        (filter === "attention" && attention(run)) ||
        (filter === "live" && live.has(run.status)) || (filter === "finished" && !live.has(run.status)));
      for (const run of shown.slice(0,100)) {
        const session = sessions.get(run.session_id);
        const source = sessions.get(run.handoff_from);
        const row = element("article","supervision-row");
        row.dataset.status = run.status;
        const info = element("div");
        info.append(element("strong","",session.member ? session.member + " · " + session.title : session.title));
        if (source) info.append(element("small","",t("kiteRelation", {name:source.title})));
        const date = new Date(run.started_at || run.created_at);
        info.append(element("small","",date.toLocaleString(document.documentElement.lang)));
        const status = element("span","supervision-status",t(statusLabels[run.status] ?? run.status));
        if (run.pending) status.append(element("small","",t("supervisionPending", {count:run.pending})));
        if (reviewable(run)) {
          status.append(element("small","",t(run.review === "accepted" ? "teamAccepted" :
            run.review === "needs_changes" ? "teamNeedsChanges" : "teamAwaitReview")));
        }
        const actions = element("div","setup-actions");
        const open = control(run.pending ? "supervisionReview" : "supervisionOpen",
          () => viewSession(run.session_id, run.id).catch(error=>info.append(element("p","run-error",error.message))));
        open.dataset.focusKey = run.id + ":open";
        actions.append(open);
        if (live.has(run.status)) {
          const stop = control("stop", async () => {
            stop.disabled = true;
            try { await rpc("run.cancel", {id:run.id}); snapshotKey = ""; await refreshRuns(); }
            catch (error) { info.append(element("p","run-error",error.message)); stop.disabled = false; }
          });
          stop.dataset.focusKey = run.id + ":stop";
          actions.append(stop);
        }
        if (reviewable(run)) {
          for (const [verdict,key] of [["accepted","teamAccept"],["needs_changes","teamRequestChanges"]]) {
            if (run.review === verdict) continue;
            const review = control(key,async () => {
              review.disabled = true;
              try {
                await rpc("project.review",{id:run.id,verdict});
                snapshotKey = "";
                await refreshRuns();
              } catch(error) {
                info.append(element("p","run-error",error.message));
                review.disabled = false;
              }
            });
            review.dataset.focusKey = run.id + ":" + verdict;
            actions.append(review);
          }
        }
        row.append(info,status,actions);
        list.append(row);
      }
      if (!shown.length) list.append(element("p","panel-note",t("supervisionEmpty")));
      target.replaceChildren(summary,list);
      if (truncated || shown.length > 100) target.append(element("p","panel-note",t("supervisionLimited")));
      if (focusKey) [...target.querySelectorAll("button")].find(node => node.dataset.focusKey === focusKey)?.focus();
    }

    function dispatchTeam() {
      const available = workRows();
      const members = available.filter(row=>row.member || state.legacyTeams.get(row.id)?.codename);
      const form = element("form","supervision-dispatch");
      const source = element("select");
      for (const row of available) source.add(new Option(row.title,row.id));
      if (available.some(row=>row.id === state.selected)) source.value = state.selected;
      const recipients = element("fieldset","supervision-members");
      recipients.append(element("legend","",t("teamRecipients")));
      const choices = members.map(row => {
        const label = element("label","setting-row");
        const input = element("input");
        input.type = "checkbox";
        input.value = row.id;
        label.append(t("teamRecipient", {member:row.member ?? state.legacyTeams.get(row.id)?.codename, title:row.title}),input);
        recipients.append(label);
        return input;
      });
      const sync = () => {
        for (const input of choices) {
          input.disabled = input.value === source.value;
          if (input.disabled) input.checked = false;
        }
      };
      source.addEventListener("change",sync);
      sync();
      const task = element("textarea");
      task.required = true;
      task.maxLength = 16000;
      task.rows = 4;
      const send = element("button","primary-button",t("teamDispatch"));
      send.type = "submit";
      const feedback = element("div","panel-note");
      feedback.setAttribute("role","status");
      form.append(field(t("kiteFrom"),source),recipients,field(t("kitePrompt"),task),
        send,control("cancel",draw),feedback);
      form.addEventListener("submit",async event => {
        event.preventDefault();
        if (dispatching) return;
        const targets = choices.filter(input=>input.checked && input.value !== source.value);
        const input = task.value.trim();
        if (!input || !targets.length || targets.length > 12) {
          feedback.textContent = t("teamDispatchLimit");
          return;
        }
        const from = source.value;
        const options = runOptions();
        const currentAccount = [state.communityAccountId,state.chatGptAccountScope];
        dispatching = true;
        const disabled = new Map([...form.elements].map(el=>[el,el.disabled]));
        for (const el of disabled.keys()) el.disabled = true;
        feedback.replaceChildren();
        try {
          for (const target of targets) {
            if (!attached() || !form.isConnected || state.communityAccountId !== currentAccount[0] ||
                state.chatGptAccountScope !== currentAccount[1]) break;
            const title = members.find(row=>row.id === target.value)?.title ?? "";
            try {
              await rpc("collab.dispatch",{from,to:target.value,input,options});
              target.checked = false;
              feedback.append(element("p","",t("teamDispatched",{title})));
            } catch (error) {
              feedback.append(element("p","run-error",title + " · " + error.message));
            }
          }
          if (attached() && form.isConnected) {
            feedback.append(control("projectSupervision",()=>{tab = "projectSupervision";draw();}));
          }
        } finally {
          dispatching = false;
          for (const [el, before] of disabled) el.disabled = before;
        }
      });
      body.replaceChildren(form);
    }

    function drawMetrics() {
      const scope = project.value;
      const records = () => getPref("projectMetricPins",[]);
      const edit = (pin = {}) => {
        const form = element("form");
        const inputs = {};
        for (const [key,label,initial,limit] of [["title","metricTitle","",60],["url","metricAddress","",1024],["selector","metricCss","",500],["attr","metricAttribute","text",64]]) {
          const input = element("input");
          input.value = pin[key] ?? initial;
          input.required = true;
          input.maxLength = limit;
          inputs[key] = input;
          form.append(field(t(label),input));
        }
        const save = element("button","primary-button",t("submit"));
        save.type = "submit";
        const feedback = element("p","panel-note");
        form.append(save,control("cancel",draw),feedback);
        form.addEventListener("submit",async event => {
          event.preventDefault();
          const source = Object.fromEntries(Object.entries(inputs).map(([key,input])=>[key,input.value.trim()]));
          save.disabled = true;
          try {
            const result = await rpc("studio.readMetric",source);
            if (!form.isConnected) return;
            const all = records().filter(item=>item.id !== pin.id);
            all.push({...source,id:pin.id ?? crypto.randomUUID(),project:pin.project ?? scope,value:result.value,updated:Date.now()});
            setPref("projectMetricPins",all);
            draw();
          } catch (error) { feedback.textContent = error.message.startsWith("metric") ? t(error.message) : error.message; }
          finally { save.disabled = false; }
        });
        body.replaceChildren(form);
      };
      body.append(control("metricAdd",()=>edit()),element("p","panel-note",t("metricHelp")));
      for (const pin of records().filter(item=>!scope || item.project === scope)) {
        const card = element("article","line-card");
        const label = element("strong","",pin.title);
        const output = element("p","",pin.value);
        const stamp = element("small","",new Date(pin.updated).toLocaleString());
        const controls = element("div","setup-actions");
        const refreshPin = control("refresh",async()=>{
          refreshPin.disabled = true;
          try {
            const result = await rpc("studio.readMetric",pin);
            const list = records();
            const current = list.find(item=>item.id === pin.id);
            if (current && current.updated === pin.updated) {
              Object.assign(current,{value:result.value,updated:Date.now()});
              setPref("projectMetricPins",list);
            }
            if (card.isConnected) draw();
          } catch (error) { stamp.textContent = error.message.startsWith("metric") ? t(error.message) : error.message; }
          finally {refreshPin.disabled = false;}
        });
        controls.append(refreshPin,control("metricEdit",()=>edit(pin)),control("remove",()=>{
          setPref("projectMetricPins",records().filter(item=>item.id !== pin.id));
          draw();
        }));
        card.append(label,output,stamp,controls);
        body.append(card);
      }
    }

    function draw() {
      clearTimeout(timer);
      request++;
      snapshotKey = "";
      for (const [key,button] of buttons) {
        button.className = key === tab ? "primary-button" : "text-button";
        button.setAttribute("aria-pressed",String(key === tab));
      }
      const selected = scopedRows();
      body.replaceChildren();
      if (tab === "projectSupervision") { drawSupervision(); return; }
      if (tab === "metricBoard") { drawMetrics(); return; }
      if (tab === "collabTeam" && workRows().length > 1 && workRows().some(row=>row.member || state.legacyTeams.get(row.id)?.codename)) {
        body.append(control("teamDispatch",dispatchTeam,"primary-button"));
      }
      if (tab === "projectData") {
        const tiles = element("div","profile-stats");
        for (const [key,label] of [["sessions","sessionScope"],["runs","dashboardRuns"],["completed","completed"],["waiting","waiting"],["failed","failed"],["calls","dashboardTools"]]) {
          const value = key === "sessions" ? selected.length : selected.reduce((sum,row)=>sum+row[key],0);
          const tile = element("div");
          tile.append(element("strong","",value),element("small","",t(label)));
          tiles.append(tile);
        }
        body.append(tiles,element("h3","",t("recent")));
      }
      const visible = selected.filter(row=>tab === "projectData" || row.member || state.legacyTeams.get(row.id)?.codename);
      const pins = new Set(getPref("dashboardPins",[]));
      visible.sort((a,b)=>Number(pins.has(b.id))-Number(pins.has(a.id)));
      const list = element("div","dashboard-list");
      if (!visible.length) list.append(element("p","panel-note",t(tab === "projectData" ? "dashboardEmpty" : "collabEmpty")));
      for (const row of expanded ? visible : visible.slice(0,24)) {
        const item = element("div","setting-row");
        const open = element("button","text-button",tab === "collabTeam" ? [row.team ?? state.legacyTeams.get(row.id)?.team,row.member ?? state.legacyTeams.get(row.id)?.codename].filter(Boolean).join(" · ") : row.title);
        open.type = "button";
        open.addEventListener("click",()=>viewSession(row.id).catch(error=>body.append(element("p","run-error",error.message))));
        const meta = element("small","",new Date(row.updated).toLocaleDateString(document.documentElement.lang));
        const pin = control(pins.has(row.id) ? "dashboardUnpin" : "dashboardPin",()=>{
          if (pins.has(row.id)) pins.delete(row.id); else pins.add(row.id);
          setPref("dashboardPins",[...pins]);
          draw();
        });
        item.append(open,meta,pin);
        list.append(item);
      }
      body.append(list);
      if (!expanded && visible.length > 24) body.append(control("dashboardMore",()=>{expanded=true;draw();}));
    }
  }
  return {workspace, dashboard};
}
