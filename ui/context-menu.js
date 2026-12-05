import { t } from "./i18n.js";

let active;

function closeMenu(restoreFocus = false) {
  if (!active) return;
  const { menu, focus } = active;
  active = null;
  menu.remove();
  if (restoreFocus && focus?.isConnected) focus.focus({ preventScroll: true });
}

function openMenu(event, kind, items, onError) {
  closeMenu();
  const focus = document.activeElement;
  const menu = document.createElement("div");
  menu.className = "context-menu";
  menu.dataset.kind = kind;
  menu.setAttribute("popover", "manual");
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", t("contextMenu"));
  const buttons = items.map(([key, action, disabled = false]) => {
    const button = document.createElement("button");
    button.type = "button";
    button.tabIndex = -1;
    button.disabled = disabled;
    button.setAttribute("role", "menuitem");
    button.textContent = t(key);
    button.addEventListener("click", async () => {
      closeMenu(true);
      try { await action(); } catch (error) { onError(error); }
    });
    return button;
  });
  menu.append(...buttons);
  // Keep the menu interactive when the source is inside a modal dialog.
  (event.target.closest("dialog[open]") || document.body).append(menu);
  menu.showPopover();
  const inset = 6;
  const target = event.target.getBoundingClientRect();
  const keyboard = event.button === -1 || (!event.clientX && !event.clientY);
  const x = keyboard ? target.left + inset : event.clientX;
  const y = keyboard ? target.bottom : event.clientY;
  menu.style.left = Math.max(inset, Math.min(x, innerWidth - menu.offsetWidth - inset)) + "px";
  menu.style.top = Math.max(inset, Math.min(y, innerHeight - menu.offsetHeight - inset)) + "px";
  active = { menu, focus };
  menu.addEventListener("pointerdown", event => event.preventDefault());
  menu.addEventListener("keydown", event => {
    const entries = buttons.filter(button => !button.disabled);
    const current = entries.indexOf(document.activeElement);
    let next;
    switch (event.key) {
      case "Escape":
      case "Tab":
        if (event.key === "Escape") event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
        return;
      case "ArrowDown": next = (current + 1) % entries.length; break;
      case "ArrowUp": next = (current - 1 + entries.length) % entries.length; break;
      case "Home": next = 0; break;
      case "End": next = entries.length - 1; break;
      default: return;
    }
    event.preventDefault();
    entries[next]?.focus({ preventScroll: true });
  });
  buttons.find(button => !button.disabled)?.focus({ preventScroll: true });
}

function selectedText(event) {
  const target = event.target;
  if (target.matches("input, textarea")) {
    if (target.matches('input[type="password"]')) return null;
    const { selectionStart, selectionEnd } = target;
    if (selectionStart == null || selectionStart === selectionEnd) return null;
    return { text: target.value.slice(selectionStart, selectionEnd), selectAll: () => target.select() };
  }
  const selection = document.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (event.button !== -1 && (event.clientX || event.clientY)) {
    const overText = [...range.getClientRects()].some(rect =>
      event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom);
    if (!overText) return null;
  } else if (!range.intersectsNode(target)) return null;
  const text = selection.toString();
  if (!text.trim()) return null;
  const anchor = selection.anchorNode.nodeType === Node.ELEMENT_NODE ? selection.anchorNode : selection.anchorNode.parentElement;
  const scope = anchor.closest("[contenteditable], .user-message, .reply, .reply-live, .zf-row, .zf-artifact-body")
    || anchor.closest("p, li, pre")
    || (range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE ? range.commonAncestorContainer : anchor);
  return { text, selectAll: () => selection.selectAllChildren(scope) };
}

export function mountContextMenus({ addToPrompt, onError }) {
  let pointerSelection;
  const dismiss = event => { if (active && !active.menu.contains(event.target)) closeMenu(); };
  document.addEventListener("pointerdown", event => {
    dismiss(event);
    // WebView2 may change the selection while processing a right click.
    pointerSelection = event.button === 2 && event.target instanceof Element
      ? { target: event.target, picked: selectedText(event) } : null;
    if (pointerSelection?.picked) event.preventDefault();
  }, true);
  document.addEventListener("contextmenu", event => {
    event.preventDefault();
    closeMenu();
    if (!(event.target instanceof Element)) return;
    const fromPointer = event.button === 2 && pointerSelection?.target === event.target;
    const picked = fromPointer ? pointerSelection.picked : selectedText(event);
    pointerSelection = null;
    if (!picked) return;
    event.stopPropagation();
    openMenu(event, "text", [
      ["contextCopy", () => clipboard(() => navigator.clipboard.writeText(picked.text))],
      ["contextSelectAll", picked.selectAll],
      ["contextAddToPrompt", () => addToPrompt(picked.text, event.target)],
    ], onError);
  }, true);
  document.addEventListener("wheel", dismiss, { capture: true, passive: true });
  window.addEventListener("resize", () => closeMenu());
  window.addEventListener("blur", () => closeMenu());
}

export function showCanvasMenu(event, { copy, remove, create, settings, selectAll, paste, empty, onError }) {
  const selection = ["contextSelectAll", selectAll, empty];
  openMenu(event, copy ? "window" : "canvas", copy ? [
    ["contextCopy", copy], ["contextDelete", remove], selection,
  ] : [
    ["contextNewWindow", create], ["canvasDashboardSettings", settings], selection, ["contextPaste", paste],
  ], onError);
}

const canvasFormat = "web application/x-vesper-canvas-windows";
let canvasClipboard;

async function clipboard(action) {
  try { return await action(); } catch { throw new Error(t("contextClipboardError")); }
}

export async function copyCanvasWindows(view, windows, titles) {
  const token = crypto.randomUUID();
  const entry = new ClipboardItem({
    "text/plain": new Blob([titles.join("\n")], { type: "text/plain" }),
    [canvasFormat]: new Blob([token], { type: "application/x-vesper-canvas-windows" }),
  });
  await clipboard(() => navigator.clipboard.write([entry]));
  canvasClipboard = { token, view, windows };
}

export async function readCanvasClipboard(view) {
  return clipboard(async () => {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      if (item.types.includes(canvasFormat)) {
        const token = await (await item.getType(canvasFormat)).text();
        if (canvasClipboard?.token === token && canvasClipboard.view === view) return { windows: canvasClipboard.windows };
      }
      if (item.types.includes("text/plain")) return { text: await (await item.getType("text/plain")).text() };
    }
    return {};
  });
}
