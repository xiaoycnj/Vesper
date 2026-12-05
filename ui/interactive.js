import { element } from "./content.js";
import { mount } from "/astra/iui.mjs";
import { t } from "./i18n.js";
import { renderVisualFence } from "./visual-output.js";

function text(value, max = 4000) {
  if (typeof value !== "string" || value.length > max) throw new Error("Invalid interactive card text");
  return value;
}

function block(raw, index) {
  const base = { id: "b" + index, type: raw.type, title: text(raw.title ?? "", 160), text: text(raw.text ?? "") };
  switch (raw.type) {
    case "text": return base;
    case "checklist":
    case "choices":
    case "metrics":
    case "cards":
      if (!Array.isArray(raw.items) || raw.items.length > 32) throw new Error("Invalid items");
      return { ...base, items: raw.items.map((item, index) => ({
        id: "i" + index, label: text(item.label, 160), description: text(item.description ?? ""),
        value: typeof item.value === "number" && Number.isFinite(item.value) ? item.value : text(item.value ?? ""),
      })) };
    case "table": {
      if (!Array.isArray(raw.columns) || !raw.columns.length || raw.columns.length > 12 ||
          !Array.isArray(raw.rows) || raw.rows.length > 100) throw new Error("Invalid table");
      return { ...base, columns: raw.columns.map(value => text(value, 160)), rows: raw.rows.map(row => {
        if (!Array.isArray(row) || row.length !== raw.columns.length) throw new Error("Invalid table row");
        return row.map(cell => typeof cell === "number" && Number.isFinite(cell) ? cell : text(cell ?? ""));
      }) };
    }
    default: throw new Error("Unsupported interactive block");
  }
}

export function renderInteractive(host, content, saveId, onDraft, format) {
  const fences = /^[ \t]*(\x60{3,}|~{3,})([^\r\n]*)\r?(?:\n|$)/gm;
  let open, start = 0, index = -1;
  function appendText(value) { if (value.trim()) host.append(format(value)); }
  for (const match of content.matchAll(fences)) {
    const [, fence, info] = match;
    if (!open) {
      const [language, ...title] = info.trim().split(/\s+/);
      open = { fence, language: language.toLowerCase(), title: title.join(" "),
        start: match.index, body: match.index + match[0].length };
      continue;
    }
    if (info.trim() || fence[0] !== open.fence[0] || fence.length < open.fence.length) continue;
    const closed = open;
    open = null;
    if (!["iui", "dsh-ui", "dsh-visual", "mermaid"].includes(closed.language)) continue;
    const end = match.index + match[0].length;
    appendText(content.slice(start, closed.start));
    const part = content.slice(closed.body, match.index);
    start = end;
    if (closed.language !== "iui") {
      try {
        const visual = renderVisualFence(closed.language, part, closed.title);
        if (visual) { host.append(visual); continue; }
      } catch { /* Invalid visual output remains readable as code. */ }
      appendText(content.slice(closed.start, end));
      continue;
    }
    index += 2;
    try {
      if (part.length > 64000) throw new Error("Card is too large");
      const raw = JSON.parse(part);
      if (!Array.isArray(raw.blocks) || !raw.blocks.length || raw.blocks.length > 20) throw new Error("Invalid blocks");
      const document = { title: text(raw.title, 160), description: text(raw.description ?? ""),
        purpose: "display", layout: "stack", blocks: raw.blocks.map(block) };
      const key = "zf.astra.iui." + saveId + "." + index;
      let values = {};
      try { values = JSON.parse(localStorage.getItem(key) || "{}") ?? {}; } catch { /* fresh state */ }
      const target = element("div", "studio-iui");
      host.append(target);
      mount(target, { document, revision: 0, state: values, outputs: {} }, {
        onChange: patch => {
          values = { ...values, ...patch };
          try { localStorage.setItem(key, JSON.stringify(values)); } catch { /* retain current DOM state */ }
        },
        onDraft,
      });
    } catch {
      host.append(element("p", "run-status", t("invalidCard")), element("pre", "", part));
    }
  }
  appendText(content.slice(start));
}
