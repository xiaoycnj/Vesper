import { element, icon } from "./content.js";
import { localeName, t } from "./i18n.js";
import { createCanvasDashboard } from "./canvas-dashboard.js";
import { copyCanvasWindows, readCanvasClipboard, showCanvasMenu } from "./context-menu.js";

const button = (key, action, glyph, css = "text-button") => {
  const node = element("button", css);
  node.type = "button";
  if (glyph) node.append(icon(glyph));
  node.append(t(key));
  node.addEventListener("click", action);
  return node;
};

export function createStudio({ desktop, rpc, state, openDialog, dialog, openSession, newChat, runOptions, models, onAssistantChanged }) {
  const panel = document.querySelector("#canvas-panel");
  const board = document.querySelector("#canvas-dashboard");
  const boardStatus = board.querySelector(".canvas-dashboard-status");
  const surface = document.querySelector("#canvas-surface");
  const world = document.querySelector("#canvas-world");
  const minimap = document.querySelector("#canvas-map");
  const key = "zf.canvas.v1";
  let layout = { x: 42, y: 42, zoom: 1, nodes: [], edges: [], seenLegacy: [] };
  try {
    const saved = JSON.parse(localStorage.getItem(key) || "null");
    if (saved?.nodes instanceof Array) layout = saved;
  } catch { /* new layout */ }
  layout.edges ??= [];
  layout.seenLegacy ??= [];
  const dashboard = createCanvasDashboard({ container: board, rpc, state, openDialog, dialog, runOptions, models, onAssistantChanged, newChat,
    openSession: async (id, draft) => { hide(); await openSession(id, draft); },
    getLayout: () => layout, original: show, hide,
  });
  let memberLibrary = [];
  const svgNs = "http://www.w3.org/2000/svg";
  const ink = document.createElementNS(svgNs, "svg");
  ink.setAttribute("class", "canvas-links");
  ink.setAttribute("aria-hidden", "true");
  const kiteLayer = element("div", "canvas-kite-layer");
  let history = [], nextHistory = [];
  let images = [];
  let pendingPoll;
  let claim = null;
  let selected = new Set();
  let imagePanel = null;

  function save() {
    try { localStorage.setItem(key, JSON.stringify(layout)); } catch { /* layout stays in this window */ }
  }

  function snapshot() {
    history.push(structuredClone(layout));
    if (history.length > 40) history.shift();
    nextHistory = [];
  }

  function undo(reverse) {
    const from = reverse ? nextHistory : history;
    const to = reverse ? history : nextHistory;
    if (!from.length) return;
    to.push(layout);
    layout = from.pop();
    save();
    render();
  }

  function position(node, card) {
    card.style.transform = "translate(" + node.x + "px," + node.y + "px)";
  }

  const widthOf = node => Number.isFinite(node.w) ? Math.max(180, Math.min(4000, node.w)) : 236;
  const heightOf = node => node.collapsed ? 54 : Number.isFinite(node.h) ? Math.max(100, Math.min(3000, node.h)) : (node.kind === "image" ? 260 : 160);

  function renderLinks() {
    const byId = new Map(layout.nodes.map(node => [node.id, node]));
    const paths = [];
    const badges = [];
    for (const edge of layout.edges) {
      const from = byId.get(edge.from), to = byId.get(edge.to);
      if (!from || !to || from.id === to.id) continue;
      const direction = to.x + widthOf(to) / 2 >= from.x + widthOf(from) / 2 ? 1 : -1;
      const x = direction > 0 ? from.x + widthOf(from) : from.x;
      const endX = direction > 0 ? to.x : to.x + widthOf(to);
      const y = from.y + 29, endY = to.y + 29;
      const curve = Math.max(48, Math.abs(endX - x) * .44);
      const path = document.createElementNS(svgNs, "path");
      path.setAttribute("d", `M ${x} ${y} C ${x + direction * curve} ${y}, ${endX - direction * curve} ${endY}, ${endX} ${endY}`);
      path.dataset.kind = edge.kind || "kite";
      paths.push(path);
      const arrow = document.createElementNS(svgNs, "path");
      arrow.setAttribute("d", `M ${endX - 8 * direction} ${endY - 4} L ${endX} ${endY} L ${endX - 8 * direction} ${endY + 4}`);
      arrow.dataset.arrow = "true";
      paths.push(arrow);
      const badge = button("kite", () => showKites(edge.id), null, "canvas-kite-tag");
      badge.title = edge.label || (from.title + " → " + to.title);
      badge.style.left = (x + endX) / 2 + "px";
      badge.style.top = (y + endY) / 2 + "px";
      badges.push(badge);
    }
    ink.replaceChildren(...paths);
    kiteLayer.replaceChildren(...badges);
  }

  function applyCamera() {
    world.style.transform = "translate(" + layout.x + "px," + layout.y + "px) scale(" + layout.zoom + ")";
    surface.style.setProperty("--dot-x", layout.x + "px");
    surface.style.setProperty("--dot-y", layout.y + "px");
    surface.style.setProperty("--dot-size", 24 * layout.zoom + "px");
    document.querySelector("#canvas-zoom").textContent = Math.round(layout.zoom * 100) + "%";
    renderMap();
  }

  function outline() {
    const x = -layout.x / layout.zoom;
    const y = -layout.y / layout.zoom;
    const width = surface.clientWidth / layout.zoom;
    const height = surface.clientHeight / layout.zoom;
    const xs = [x, x + width, ...layout.nodes.flatMap(node => [node.x, node.x + widthOf(node)])];
    const ys = [y, y + height, ...layout.nodes.flatMap(node => [node.y, node.y + heightOf(node)])];
    return { left: Math.min(...xs), top: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs),
      height: Math.max(...ys) - Math.min(...ys), x, y, viewWidth: width, viewHeight: height };
  }

  function renderMap() {
    const bounds = outline();
    const marker = (x, y, width, height, css) => {
      const node = element("span", css);
      node.style.left = (x - bounds.left) / bounds.width * 100 + "%";
      node.style.top = (y - bounds.top) / bounds.height * 100 + "%";
      node.style.width = width / bounds.width * 100 + "%";
      node.style.height = height / bounds.height * 100 + "%";
      return node;
    };
    minimap.replaceChildren(...layout.nodes.map(node => marker(node.x, node.y, widthOf(node), heightOf(node), "map-node")),
      marker(bounds.x, bounds.y, bounds.viewWidth, bounds.viewHeight, "map-view"));
  }

  function addNode(kind, ref, title, at = null, metadata = {}) {
    if (layout.nodes.length >= 400) { openDialog(t("canvas"), element("p", "", t("canvasFull"))); return; }
    snapshot();
    const anchorX = (-layout.x + 34) / layout.zoom;
    const anchorY = (-layout.y + 34) / layout.zoom;
    const columns = Math.max(1, Math.floor((surface.clientWidth / layout.zoom - 48) / 258));
    let fallback = { x: anchorX, y: anchorY };
    if (!at) {
      for (let slot = 0; slot < 1600; slot++) {
        fallback = { x: anchorX + slot % columns * 258, y: anchorY + Math.floor(slot / columns) * 275 };
        if (layout.nodes.every(node => node.x >= fallback.x + 252 || node.x + widthOf(node) + 16 <= fallback.x ||
          node.y >= fallback.y + 255 || node.y + heightOf(node) + 16 <= fallback.y)) break;
      }
    }
    layout.nodes.push({ id: crypto.randomUUID(), kind, ref, title, ...(at || fallback), ...metadata });
    save();
    if (!panel.hidden) render();
  }

  function selectCards(ids) {
    selected = new Set(ids);
    for (const card of world.querySelectorAll(".canvas-card")) {
      card.dataset.canvasSelected = selected.has(card.dataset.node);
    }
  }

  function removeCards(ids) {
    const removed = new Set(ids);
    snapshot();
    layout.nodes = layout.nodes.filter(node => !removed.has(node.id));
    layout.edges = layout.edges.filter(edge => !removed.has(edge.from) && !removed.has(edge.to));
    for (const id of ids) selected.delete(id);
    save();
    render();
  }

  async function pasteCards(at) {
    const { windows, text } = await readCanvasClipboard("freeform");
    if (panel.hidden) return;
    if (!windows) {
      if (text?.trim()) addNode("note", null, t("canvasNote"), at, { text: text.slice(0, 4000) });
      return;
    }
    const { nodes, edges } = windows;
    if (layout.nodes.length + nodes.length > 400) throw new Error(t("canvasFull"));
    const ids = new Map(nodes.map(node => [node.id, crypto.randomUUID()]));
    const left = Math.min(...nodes.map(node => node.x));
    const top = Math.min(...nodes.map(node => node.y));
    snapshot();
    layout.nodes.push(...nodes.map(node => ({ ...node, id: ids.get(node.id), x: at.x + node.x - left, y: at.y + node.y - top })));
    layout.edges.push(...edges.map(edge => ({ ...edge, id: crypto.randomUUID(), from: ids.get(edge.from), to: ids.get(edge.to) })));
    selected = new Set(ids.values());
    save();
    render();
  }

  function pinSession() {
    const session = state.sessions.find(item => item.id === state.selected);
    if (!session) return;
    if (!layout.nodes.some(node => node.kind === "chat" && node.ref === session.id)) {
      addNode("chat", session.id, session.title, null, { team: session.metadata?.team });
    }
    show();
  }

  function pinImage(job) {
    if (layout.nodes.some(node => node.kind === "image" && node.ref === job.id)) return;
    addNode("image", job.id, job.prompt.slice(0, 44));
  }

  function imageBody(job) {
    const body = element("div", "image-body");
    if (job?.status === "ready") {
      const image = element("img", "studio-image");
      image.src = "/generated/" + encodeURIComponent(job.id) + ".png";
      image.alt = job.prompt;
      image.loading = "lazy";
      body.append(image);
    } else {
      const status = job?.status === "failed" ? "imageFailed" : "imageWaiting";
      const placeholder = element("div", "image-placeholder");
      placeholder.dataset.status = job?.status ?? "unavailable";
      placeholder.append(icon("image"), element("span", "", t(job ? status : "imageMissing")));
      if (job?.error) placeholder.append(element("small", "", job.error));
      body.append(placeholder);
    }
    return body;
  }

  function cardFor(node) {
    const card = element("article", "canvas-card");
    card.dataset.node = node.id;
    card.dataset.kind = node.kind;
    card.dataset.canvasSelected = selected.has(node.id);
    card.style.width = widthOf(node) + "px";
    if (node.kind === "chat" && Number.isFinite(node.h) && !node.collapsed) card.style.minHeight = heightOf(node) + "px";
    if (node.collapsed) card.dataset.collapsed = "true";
    const head = element("header", "canvas-card-head");
    head.tabIndex = 0;
    head.append(icon(node.kind === "image" ? "image" : node.kind === "note" ? "log" : "chat"),
      element("strong", "", node.title || t("new")),
      button("canvasRemove", () => removeCards([node.id]), null));
    head.addEventListener("pointerdown", event => {
      if (event.button !== 0 || event.target.closest("button")) return;
      startMove(event, node, card);
    });
    if (node.kind === "chat" && Number.isFinite(node.h)) {
      head.append(button(node.collapsed ? "legacyCollapsed" : "legacyCollapse", () => {
        snapshot();
        node.collapsed = !node.collapsed;
        save();
        render();
      }));
    }
    card.append(head);
    if (node.collapsed) {
      position(node, card);
      return card;
    }
    if (node.kind === "chat") {
      const identity = [node.team?.team, node.team?.codename || node.role?.role].filter(Boolean);
      if (identity.length) card.append(element("span", "canvas-member-tag", identity.join(" · ")));
      card.append(button("canvasOpenChat", async event => {
        event.currentTarget.disabled = true;
        try {
          if (!node.ref) {
            const session = await newChat(node.title);
            if (!session) { render(); return; }
            node.ref = session.id;
            save();
          }
          await openSession(node.ref);
          hide();
        } catch (error) {
          openDialog(t("canvas"), element("p", "", error.message));
          render();
        }
      }, null, "primary-button"));
      if (node.ref) card.append(button("kiteAdd", () => addKite(node.id)));
    } else if (node.kind === "note") {
      const note = element("textarea");
      note.setAttribute("aria-label", t("canvasNote"));
      note.maxLength = 4000;
      note.value = node.text ?? "";
      note.addEventListener("input", () => { node.text = note.value; save(); });
      card.append(note);
    } else if (node.kind === "image") {
      card.append(imageBody(images.find(job => job.id === node.ref)));
    }
    position(node, card);
    return card;
  }

  function render() {
    if (panel.hidden) return;
    world.replaceChildren(ink, ...layout.nodes.map(cardFor), kiteLayer);
    renderLinks();
    applyCamera();
  }

  function hideChat() {
    document.querySelector("#viewport").hidden = true;
    document.querySelector(".composer-area").hidden = true;
    document.querySelector(".workspace").classList.add("canvas-mode");
  }

  function boardError(error) {
    boardStatus.textContent = error.message;
    boardStatus.hidden = false;
  }

  function showOverview() {
    if (!board.hidden) return;
    hideChat();
    panel.hidden = true;
    board.hidden = false;
    boardStatus.hidden = true;
    void dashboard.mount().catch(boardError);
  }

  function show() {
    if (!board.hidden) dashboard.close();
    board.hidden = true;
    if (panel.hidden) {
      panel.hidden = false;
      hideChat();
      surface.focus();
    }
    render();
    if (desktop) void refreshImages();
  }

  function hide() {
    if (!board.hidden) dashboard.close();
    board.hidden = true;
    panel.hidden = true;
    document.querySelector("#viewport").hidden = false;
    document.querySelector(".composer-area").hidden = false;
    document.querySelector(".workspace").classList.remove("canvas-mode");
  }

  function canvasPoint(event) {
    const bounds = surface.getBoundingClientRect();
    return { x: (event.clientX - bounds.left - layout.x) / layout.zoom,
      y: (event.clientY - bounds.top - layout.y) / layout.zoom };
  }

  function startMove(event, node, card) {
    event.preventDefault();
    if (claim) return;
    claim = { id: event.pointerId, x: event.clientX, y: event.clientY, node, card,
      beforeX: node?.x ?? layout.x, beforeY: node?.y ?? layout.y, moved: false };
    surface.setPointerCapture(event.pointerId);
    surface.dataset.moving = "true";
  }

  surface.addEventListener("pointerdown", event => {
    if (event.button === 0 && !event.target.closest(".canvas-card,.canvas-map,.canvas-kite-tag")) {
      if (selected.size) selectCards([]);
      surface.focus({ preventScroll: true });
      startMove(event);
    } else if (event.button === 1) startMove(event);
  });
  surface.addEventListener("pointermove", event => {
    if (!claim || claim.id !== event.pointerId) return;
    const dx = event.clientX - claim.x, dy = event.clientY - claim.y;
    if (!claim.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
    if (claim.node && !claim.moved) snapshot();
    claim.moved = true;
    const factor = claim.node ? layout.zoom : 1;
    const x = claim.beforeX + dx / factor, y = claim.beforeY + dy / factor;
    if (claim.node) {
      Object.assign(claim.node, { x, y });
      position(claim.node, claim.card);
      renderLinks();
      renderMap();
    } else {
      Object.assign(layout, { x, y });
      applyCamera();
    }
  });
  function finish(event) {
    if (claim?.id !== event.pointerId) return;
    claim = null;
    delete surface.dataset.moving;
    save();
  }
  surface.addEventListener("pointerup", finish);
  surface.addEventListener("lostpointercapture", finish);
  surface.addEventListener("auxclick", event => { if (event.button === 1) event.preventDefault(); });
  function zoom(factor, x, y) {
    const old = layout.zoom;
    layout.zoom = Math.max(.12, Math.min(3, old * factor));
    layout.x = x - (x - layout.x) * layout.zoom / old;
    layout.y = y - (y - layout.y) * layout.zoom / old;
    applyCamera();
    save();
  }

  surface.addEventListener("wheel", event => {
    event.preventDefault();
    const bounds = surface.getBoundingClientRect();
    zoom(Math.exp(-Math.max(-120, Math.min(120, event.deltaY)) * .004), event.clientX - bounds.left, event.clientY - bounds.top);
  }, { passive: false });
  const canvasControl = ".canvas-map, .canvas-kite-tag";
  surface.addEventListener("dblclick", event => {
    if (!event.target.closest(`.canvas-card, ${canvasControl}`)) createMenu(canvasPoint(event));
  });
  surface.addEventListener("contextmenu", event => {
    if (event.target.closest(canvasControl)) return;
    const card = event.target.closest(".canvas-card");
    const selectAll = () => selectCards(layout.nodes.map(node => node.id));
    const onError = error => openDialog(t("canvas"), element("p", "", error.message));
    if (card) {
      if (!event.target.closest(".canvas-card-head") || event.target.closest("button")) return;
      const id = card.dataset.node;
      const ids = selected.has(id) ? selected : new Set([id]);
      showCanvasMenu(event, { selectAll, onError,
        copy: () => {
          const nodes = layout.nodes.filter(node => ids.has(node.id));
          const edges = layout.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to));
          return copyCanvasWindows("freeform", structuredClone({ nodes, edges }), nodes.map(node => node.title));
        },
        remove: () => removeCards(ids),
      });
    } else {
      const at = canvasPoint(event);
      showCanvasMenu(event, { selectAll, onError, empty: !layout.nodes.length,
        create: () => createMenu(at), settings: dashboard.showSettings, paste: () => pasteCards(at),
      });
    }
  });
  surface.addEventListener("keydown", event => {
    if (event.target !== surface) return;
    if (event.key === "Enter") createMenu();
    if ((event.ctrlKey || event.metaKey) && ["z", "y"].includes(event.key.toLowerCase())) {
      event.preventDefault();
      undo(event.key.toLowerCase() === "y" || event.shiftKey);
    }
  });
  minimap.addEventListener("click", event => {
    const box = minimap.getBoundingClientRect();
    const bounds = outline();
    layout.x = surface.clientWidth / 2 - layout.zoom * (bounds.left + (event.clientX - box.left) / box.width * bounds.width);
    layout.y = surface.clientHeight / 2 - layout.zoom * (bounds.top + (event.clientY - box.top) / box.height * bounds.height);
    applyCamera();
    save();
  });
  new ResizeObserver(() => { if (!panel.hidden) applyCamera(); }).observe(surface);

  function createMenu(at = null) {
    const choices = element("div", "studio-choices");
    choices.append(
      button("canvasNote", () => { close(); addNode("note", null, t("canvasNote"), at); }, "log"),
      button("new", async () => {
        close();
        try {
          const session = await newChat();
          if (session) addNode("chat", session.id, session.title, at);
        } catch (error) { openDialog(t("canvas"), element("p", "", error.message)); }
      }, "chat"),
    );
    if (desktop) choices.append(button("imageNew", showImages, "image"));
    openDialog(t("canvasAdd"), choices);
  }

  function close() { document.querySelector("#dialog").close(); }

  function renderGallery(list) {
    list.replaceChildren();
    if (!images.length) list.append(element("p", "panel-note", t("imageEmpty")));
    for (const job of images) {
      const item = element("article", "image-job");
      item.dataset.status = job.status;
      item.append(imageBody(job), element("strong", "", job.model), element("p", "", job.prompt),
        button("canvasPin", () => { pinImage(job); close(); show(); }));
      if (job.status !== "running") {
        item.append(
          button("imageReuse", () => {
            const prompt = document.querySelector(".image-request textarea");
            if (prompt) { prompt.value = job.prompt; prompt.focus(); }
          }),
          button("imageRemove", () => {
            const confirm = button("imageRemove", async () => {
              confirm.disabled = true;
              try { await rpc("image.delete", job.id); await showImages(); }
              catch (error) { openDialog(t("imageManager"), element("p", "", error.message)); }
            }, null, "danger-button");
            openDialog(t("imageRemove"), element("p", "", t("imageRemoveWarn")), confirm, button("cancel", showImages));
          }),
        );
      }
      list.append(item);
    }
  }

  async function refreshImages() {
    try {
      images = await rpc("image.list");
      if (imagePanel?.isConnected && document.querySelector("#dialog").open) renderGallery(imagePanel);
      if (!panel.hidden && !claim) {
        for (const node of layout.nodes.filter(item => item.kind === "image")) {
          const card = world.querySelector('[data-node="' + CSS.escape(node.id) + '"]');
          const job = images.find(job => job.id === node.ref);
          const body = card?.querySelector(".image-body");
          if (body && body.dataset.state !== job?.status) {
            const replacement = imageBody(job);
            replacement.dataset.state = job?.status ?? "";
            body.replaceWith(replacement);
          }
        }
      }
    } catch (error) {
      if (imagePanel?.isConnected) imagePanel.replaceChildren(element("p", "run-error", error.message));
    } finally {
      clearTimeout(pendingPoll);
      if (images.some(job => job.status === "running")) pendingPoll = setTimeout(refreshImages, 1300);
    }
  }

  async function showImages() {
    if (!desktop) return;
    const content = element("div", "image-panel");
    const gallery = element("div", "image-gallery");
    imagePanel = gallery;
    const form = element("form", "image-request");
    const feedback = element("p", "run-error");
    feedback.hidden = true;
    const model = element("select");
    model.setAttribute("aria-label", t("imageModel"));
    const size = element("select");
    size.setAttribute("aria-label", t("imageSize"));
    for (const value of ["auto", "1024x1024", "1536x1024", "1024x1536"]) size.add(new Option(value === "auto" ? t("imageAuto") : value, value));
    const prompt = element("textarea");
    prompt.placeholder = t("imagePrompt");
    prompt.setAttribute("aria-label", t("imagePrompt"));
    prompt.required = true;
    prompt.maxLength = 8000;
    const secret = element("input");
    secret.type = "password";
    secret.placeholder = t("imageKey");
    secret.setAttribute("aria-label", t("imageKey"));
    secret.autocomplete = "off";
    secret.hidden = true;
    const submit = element("button", "primary-button", t("imageNew"));
    submit.type = "submit";
    submit.disabled = true;
    const row = element("div", "image-controls");
    row.append(model, size, submit);
    form.append(prompt, row, secret, feedback);
    const config = element("a", "text-button", t("studioConfigure"));
    config.href = "/astra/models/index.html";
    content.append(form, config, gallery);
    openDialog(t("imageManager"), content);
    document.querySelector("#dialog").dataset.kind = "large";
    void refreshImages();
    let profiles;
    try { profiles = await rpc("image.profiles"); }
    catch (error) { feedback.textContent = error.message; feedback.hidden = false; return; }
    if (!profiles.length) {
      model.add(new Option(t("imageNoModel"), ""));
      return;
    }
    profiles.forEach((item, index) => model.add(new Option(item.label + " · " + item.name, String(index))));
    function modelChanged() {
      secret.value = "";
      secret.hidden = !profiles[Number(model.value)].missing_key;
      secret.required = !secret.hidden;
    }
    model.addEventListener("change", modelChanged);
    modelChanged();
    submit.disabled = false;
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const item = profiles[Number(model.value)];
      submit.disabled = true;
      feedback.hidden = true;
      try {
        const job = await rpc("image.create", { provider: item.provider, model: item.model,
          prompt: prompt.value, size: size.value, key: secret.value || null });
        prompt.value = "";
        if (!panel.hidden) pinImage(job);
        await refreshImages();
      } catch (error) { feedback.textContent = error.message; feedback.hidden = false; }
      finally { secret.value = ""; submit.disabled = false; }
    });
  }

  async function chooseSkills(onChange) {
    let available;
    try { available = await rpc("skill.list"); }
    catch (error) { openDialog(t("studioSkills"), element("p", "", error.message)); return; }
    const list = element("div", "studio-skills");
    const enabled = available.filter(entry => entry.enabled !== false);
    const active = new Set(state.skills.filter(id => enabled.some(entry => entry.id === id)));
    if (active.size !== state.skills.length) onChange([...active]);
    const search = element("input", "extension-search");
    search.type = "search";
    search.placeholder = t("search");
    search.setAttribute("aria-label", t("search"));
    list.append(search);
    for (const entry of enabled) {
      const label = element("label");
      const check = element("input");
      check.type = "checkbox";
      check.checked = active.has(entry.id);
      check.addEventListener("change", () => {
        if (check.checked) active.add(entry.id); else active.delete(entry.id);
        onChange([...active]);
      });
      const name = localeName() === "en" ? entry.en : entry.zh;
      const details = element("span");
      details.append(element("strong", "", name), element("small", "", "$" + entry.id));
      if (entry.description) details.append(element("small", "", entry.description));
      label.append(check, details);
      search.addEventListener("input", () => {
        const query = search.value.toLocaleLowerCase().trim();
        label.hidden = ![name, entry.id, entry.description].some(value => value?.toLocaleLowerCase().includes(query));
      });
      list.append(label);
    }
    openDialog(t("studioSkills"), list);
  }

  document.querySelector("#canvas-add").addEventListener("click", () => createMenu());
  const importFile = document.querySelector("#canvas-file");
  document.querySelector("#canvas-import").addEventListener("click", () => importFile.click());
  importFile.addEventListener("change", async () => {
    const file = importFile.files[0];
    importFile.value = "";
    if (!file) return;
    try {
      if (file.size > 2 * 1024 * 1024) throw new Error();
      const data = JSON.parse(await file.text());
      const input = data.chatBoxes ?? data.nodes ?? data.data ?? data;
      if (!Array.isArray(input) || !input.length || input.length + layout.nodes.length > 400) throw new Error();
      const position = value => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 10_000_000;
      const imported = input.map(item => {
        if (!position(item.x) || !position(item.y)) throw new Error();
        const title = typeof item.title === "string" ? item.title.trim().slice(0, 120) : "";
        return { id: crypto.randomUUID(), ref: null, kind: "chat", title: title || t("new"), x: item.x, y: item.y };
      });
      snapshot();
      if (!layout.nodes.length && data.canvas && position(data.canvas.x) && position(data.canvas.y)) {
        const scale = data.canvas.scale;
        Object.assign(layout, { x: data.canvas.x, y: data.canvas.y, zoom: position(scale) ? Math.max(.12, Math.min(3, scale)) : 1 });
      }
      layout.nodes.push(...imported);
      save();
      render();
      openDialog(t("canvas"), element("p", "", t("canvasImported", { count: imported.length })));
    } catch {
      openDialog(t("canvas"), element("p", "run-error", t("canvasInvalid")));
    }
  });
  document.querySelector("#canvas-reset").addEventListener("click", () => {
    Object.assign(layout, { x: 42, y: 42, zoom: 1 });
    applyCamera();
    save();
  });
  document.querySelector("#canvas-fit").addEventListener("click", () => {
    if (!layout.nodes.length) { document.querySelector("#canvas-reset").click(); return; }
    const left = Math.min(...layout.nodes.map(node => node.x));
    const top = Math.min(...layout.nodes.map(node => node.y));
    const width = Math.max(...layout.nodes.map(node => node.x + widthOf(node))) - left;
    const height = Math.max(...layout.nodes.map(node => node.y + heightOf(node))) - top;
    const zoom = Math.max(.12, Math.min(1.4, (surface.clientWidth - 70) / width, (surface.clientHeight - 70) / height));
    Object.assign(layout, { zoom, x: (surface.clientWidth - width * zoom) / 2 - left * zoom,
      y: (surface.clientHeight - height * zoom) / 2 - top * zoom });
    applyCamera();
    save();
  });

  function restoreLegacy(data) {
    memberLibrary = Array.isArray(data.members) ? data.members : [];
    const seen = new Set(layout.seenLegacy);
    const hadNodes = layout.nodes.length > 0;
    let changed = false;
    for (const legacy of data.nodes) {
      if (seen.has(legacy.id)) continue;
      seen.add(legacy.id);
      const existing = layout.nodes.find(node => node.kind === "chat" && node.ref === legacy.ref);
      if (existing) {
        existing.legacyId = legacy.id;
      } else {
        layout.nodes.push(legacy);
      }
      changed = true;
    }
    const ids = new Map(layout.nodes.flatMap(node => [[node.id, node.id], ...(node.legacyId ? [[node.legacyId, node.id]] : [])]));
    for (const edge of data.edges) {
      if (seen.has(edge.id) || !ids.has(edge.from) || !ids.has(edge.to)) continue;
      seen.add(edge.id);
      layout.edges.push({ ...edge, from: ids.get(edge.from), to: ids.get(edge.to) });
      changed = true;
    }
    if (!hadNodes && changed && data.camera) {
      const { x, y, zoom } = data.camera;
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(zoom)) {
        Object.assign(layout, { x, y, zoom: Math.max(.12, Math.min(3, zoom)) });
      }
    }
    if (changed) {
      layout.seenLegacy = [...seen];
      save();
      render();
    }
  }

  function selectField(title, node) {
    const label = element("label", "field");
    label.append(element("span", "", t(title)), node);
    return label;
  }

  function submitButton(label) {
    const submit = element("button", "primary-button", t(label));
    submit.type = "submit";
    return submit;
  }

  function useForm(form, submit, submitTask) {
    const error = element("p", "run-error");
    error.hidden = true;
    error.setAttribute("role", "alert");
    form.append(error, submit);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      submit.disabled = true;
      error.hidden = true;
      try { await submitTask(); }
      catch (failure) { error.textContent = failure.message; error.hidden = false; }
      finally { submit.disabled = false; }
    });
  }

  function showTeam() {
    const section = element("div", "collab-panel");
    const named = new Map();
    for (const node of layout.nodes.filter(item => item.kind === "chat" && item.team)) {
      const group = node.team.team || t("collabTeam");
      if (!named.has(group)) named.set(group, []);
      named.get(group).push(node);
    }
    const add = button("collabAdd", createMember, null, "primary-button");
    add.disabled = state.connection !== "online";
    section.append(add);
    if (!named.size) section.append(element("p", "", t("collabEmpty")));
    for (const [group, members] of named) {
      const list = element("div", "collab-list");
      for (const node of members) {
        list.append(button("canvasOpenChat", () => inspectConversation(node.ref), null));
        list.lastElementChild.prepend(element("strong", "", node.team.codename || node.title));
      }
      section.append(element("h3", "", group), list);
    }
    if (memberLibrary.length) {
      const groupRoles = new Map();
      for (const member of memberLibrary) {
        if (!groupRoles.has(member.group)) groupRoles.set(member.group, []);
        groupRoles.get(member.group).push(member.name);
      }
      const library = element("details", "legacy-tool");
      library.append(element("summary", "", t("collabLibrary") + " · " + memberLibrary.length));
      for (const [group, names] of groupRoles) library.append(element("p", "", group + " · " + names.join("、")));
      section.append(library);
    }
    openDialog(t("collabTitle"), section);
  }

  function createMember() {
    const form = element("form");
    const library = element("select");
    const name = element("input");
    const team = element("input");
    name.required = team.required = true;
    name.maxLength = team.maxLength = 100;
    library.add(new Option(t("collabCustom"), ""));
    memberLibrary.forEach((member, index) => library.add(new Option(member.name + " · " + member.group, String(index))));
    library.addEventListener("change", () => {
      const member = library.value ? memberLibrary[Number(library.value)] : null;
      name.value = member?.name || "";
      if (member) team.value = member.group;
    });
    form.append(selectField("collabLibrary", library), selectField("collabRole", name), selectField("collabGroup", team));
    useForm(form, submitButton("collabNew"), async () => {
      if (!name.value.trim() || !team.value.trim()) return;
      if (layout.nodes.length >= 400) throw new Error(t("canvasFull"));
      const identity = { team: team.value.trim(), codename: name.value.trim() };
      const member = await newChat(identity.codename, { team: identity });
      addNode("chat", member.id, member.title, null, { team: identity });
      close();
      show();
    });
    openDialog(t("collabNew"), form);
  }

  function addKite(sourceId) {
    const chats = layout.nodes.filter(node => node.kind === "chat" && node.ref &&
      state.sessions.find(session => session.id === node.ref)?.metadata?.conversation_mode !== "chat");
    if (chats.length < 2) { openDialog(t("kite"), element("p", "", t("collabNeedChats"))); return; }
    const form = element("form");
    const source = element("select"), target = element("select");
    for (const node of chats) {
      source.add(new Option(node.title || t("new"), node.id));
      target.add(new Option(node.title || t("new"), node.id));
    }
    if (sourceId) source.value = sourceId;
    const filter = () => {
      for (const entry of target.options) entry.disabled = entry.value === source.value;
      if (target.value === source.value) target.value = chats.find(node => node.id !== source.value).id;
    };
    filter();
    source.addEventListener("change", filter);
    form.append(selectField("kiteFrom", source), selectField("kiteTo", target));
    useForm(form, submitButton("kiteAdd"), async () => {
      const duplicate = layout.edges.find(edge => edge.from === source.value && edge.to === target.value);
      if (!duplicate) {
        snapshot();
        layout.edges.push({ id: crypto.randomUUID(), from: source.value, to: target.value, kind: "kite" });
        save();
        render();
      }
      showKites();
    });
    openDialog(t("kiteAdd"), form);
  }

  async function inspectConversation(id, draft) {
    try {
      await openSession(id, draft);
      close();
      hide();
      if (draft) document.querySelector("#prompt").focus();
    } catch {
      openDialog(t("kite"), element("p", "run-error", t("kiteStale")));
    }
  }

  function showKites(focusId) {
    const section = element("div", "collab-panel");
    section.append(button("kiteAdd", () => addKite(), null, "primary-button"));
    if (!layout.edges.length) section.append(element("p", "", t("kiteEmpty")));
    const nodes = new Map(layout.nodes.map(node => [node.id, node]));
    for (const edge of layout.edges) {
      if (focusId && focusId !== edge.id) continue;
      const from = nodes.get(edge.from), to = nodes.get(edge.to);
      if (!from || !to) continue;
      const card = element("article", "collab-item");
      card.append(element("strong", "", (from.title || t("new")) + " → " + (to.title || t("new"))),
        ...(edge.label ? [element("small", "", edge.label)] : []));
      const actions = element("div", "collab-actions");
      actions.append(button("kiteDispatch", () => dispatchKite(edge, from, to)),
        button("kiteOpen", () => inspectConversation(to.ref)),
        button("kiteRemove", () => {
          snapshot();
          layout.edges = layout.edges.filter(item => item.id !== edge.id);
          save();
          render();
          showKites();
        }));
      card.append(actions);
      if (edge.run) {
        const message = element("span", "run-status", t("kitePending"));
        card.append(message);
        rpc("run.get", { id: edge.run }).then(run => {
          if (!message.isConnected) return;
          const label = { completed: "completed", cancelled: "cancelled", failed: "failed", waiting_approval: "waiting", timed_out: "timedOut" }[run.status];
          if (label) message.textContent = t(label);
          if (run.output && run.status === "completed") {
            actions.append(button("kiteDraft", () => inspectConversation(from.ref, run.output)));
          }
        }).catch(() => {});
      }
      section.append(card);
    }
    openDialog(t("kiteView"), section);
  }

  function dispatchKite(edge, from, to) {
    if (state.connection !== "online") {
      openDialog(t("kite"), element("p", "", t("kiteOffline")));
      return;
    }
    const form = element("form");
    const text = element("textarea");
    text.required = true;
    text.maxLength = 16000;
    form.append(element("p", "", from.title + " → " + to.title), selectField("kitePrompt", text));
    useForm(form, submitButton("kiteDispatch"), async () => {
      const input = text.value.trim();
      if (!input) return;
      const run = await rpc("collab.dispatch", { from: from.ref, to: to.ref, input, options: runOptions() });
      edge.run = run.id;
      save();
      await inspectConversation(to.ref);
    });
    openDialog(t("kiteDispatch"), form);
  }
  document.querySelector("#canvas-team").addEventListener("click", showTeam);
  document.querySelector("#canvas-kites").addEventListener("click", () => showKites());
  document.querySelector("#canvas-board-original").addEventListener("click", show);
  document.querySelector("#canvas-board-overview").addEventListener("click", async () => {
    try { await dashboard.enable(); showOverview(); }
    catch (error) { openDialog(t("canvasOverview"), element("p", "", error.message)); }
  });
  document.querySelector("#canvas-board-settings").addEventListener("click", () => void dashboard.showSettings().catch(boardError));
  document.querySelector("#canvas-board-new").addEventListener("click", async event => {
    const trigger = event.currentTarget;
    trigger.disabled = true;
    try { await dashboard.createWindow(); }
    catch (error) { boardError(error); }
    finally { trigger.disabled = false; }
  });
  return { show, showOverview, showCanvasSettings: dashboard.showSettings, hide, pinSession, showImages, chooseSkills, restoreLegacy };
}
