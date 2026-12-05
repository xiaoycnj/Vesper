import { element } from "./content.js";
import { t } from "./i18n.js";
import { normalizeSvg } from "/dsh-visual/normalize.js";
import { chartLayout, parseDshUiChart, relaxJson, withUnit } from "/dsh-visual/chart.js";
import { CARD_LIMITS, parseDshUiCards } from "/dsh-visual/cards.js";

const svgNamespace = "http://www.w3.org/2000/svg";
const colors = ["#537cee", "#1eaa91", "#c98a20", "#d3576a", "#926bd6", "#339bd3"];

function svgNode(name, attrs = {}, text) {
  const node = document.createElementNS(svgNamespace, name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (text != null) node.textContent = text;
  return node;
}

function drawSvg(tree) {
  if (tree.type === "text") return document.createTextNode(tree.value);
  const node = svgNode(tree.name, tree.attrs);
  node.append(...tree.children.map(drawSvg));
  return node;
}

function presentation(type, title) {
  const figure = element("figure", "dsh-visual-card");
  figure.dataset.visualType = type;
  if (title) figure.append(element("figcaption", "", title));
  return figure;
}

function dataDetails(chart) {
  const summary = element("details", "dsh-visual-data");
  summary.append(element("summary", "", t("visualData")));
  summary.append(table([t("visualCategory"), ...chart.series.map((series, i) => series.name || String(i + 1))],
    chart.categories.map((category, i) => [category, ...chart.series.map(series => series.values[i] == null
      ? "—" : withUnit(series.values[i], chart.unit))])));
  return summary;
}

function plot(chart) {
  const layout = chartLayout(chart);
  const { width = layout.size, height = layout.size } = layout;
  const figure = presentation(chart.kind, chart.title);
  const svg = svgNode("svg", { viewBox: `0 0 ${width} ${height}`, role: "img",
    "aria-label": chart.title || t("visualChart") });
  svg.append(svgNode("title", {}, chart.title || t("visualChart")));
  const label = (text, x, y, anchor = "middle") =>
    svg.append(svgNode("text", { x, y, "text-anchor": anchor, class: "dsh-visual-axis" }, text));
  const line = (x1, y1, x2, y2, strong = false) =>
    svg.append(svgNode("line", { x1, y1, x2, y2, class: strong ? "dsh-visual-zero" : "dsh-visual-grid" }));
  const point = (name, attrs, series, index, color) => {
    const mark = svgNode(name, { ...attrs, fill: color });
    const key = [chart.categories[index], chart.series[series].name].filter(Boolean).join(" · ");
    mark.append(svgNode("title", {}, key + " · " + withUnit(chart.series[series].values[index], chart.unit)));
    svg.append(mark);
  };
  const bar = ({ x, y, width, height, series, index }) =>
    point("rect", { x, y, width, height, rx: 2 }, series, index, colors[series]);

  if (layout.kind === "donut") {
    for (const slice of layout.slices) if (slice.path) {
      point("path", { d: slice.path }, 0, slice.index, colors[slice.index % colors.length]);
    }
    label(withUnit(layout.total, chart.unit), width / 2, height / 2 + 4);
  } else if (layout.kind === "hbar") {
    for (const tick of layout.ticks) {
      line(tick.x, layout.top, tick.x, layout.bottom, tick.value === 0);
      if (tick.show) label(tick.label, tick.x, layout.axisY + 14);
    }
    for (const row of layout.rows) {
      label(row.label, layout.x0 - 8, row.y + row.height / 2 + 4, "end");
      row.bars.forEach(bar);
    }
  } else {
    for (const tick of layout.ticks) {
      line(layout.x0, tick.y, layout.x1, tick.y, tick.y === layout.zeroY);
      label(tick.label, layout.x0 - 6, tick.y + 4, "end");
    }
    for (const item of layout.labels) if (item.show) label(item.text, item.x, layout.labelY);
    layout.bars.forEach(bar);
    for (const series of layout.lines) {
      const color = colors[series.series];
      for (const segment of series.segments) svg.append(svgNode("polyline", {
        points: segment.map(pair => pair.join(",")).join(" "), fill: "none", stroke: color,
        "stroke-width": 2.5, "stroke-linejoin": "round",
      }));
      for (const dot of series.dots) point("circle", { cx: dot.cx, cy: dot.cy, r: 3.5 }, dot.series, dot.index, color);
    }
  }
  figure.append(svg);
  const legend = element("ul", "dsh-visual-legend");
  const entries = layout.kind === "donut" ? chart.categories : chart.series.map(series => series.name);
  entries.forEach((entry, index) => {
    if (!entry) return;
    const item = element("li", "", entry);
    item.style.setProperty("--series-color", colors[index % colors.length]);
    legend.append(item);
  });
  if (legend.childElementCount) figure.append(legend);
  figure.append(dataDetails(chart));
  return figure;
}

function table(columns, rows) {
  const wrap = element("div", "dsh-visual-table");
  const node = element("table");
  const fill = (host, entries, tag) => {
    const row = element("tr");
    row.append(...entries.map(value => element(tag, "", value)));
    host.append(row);
  };
  fill(node.createTHead(), columns, "th");
  const body = node.createTBody();
  for (const row of rows) fill(body, row, "td");
  wrap.append(node);
  return wrap;
}

function details(title, nodes) {
  const node = element("details");
  node.append(element("summary", "", title), ...nodes);
  return node;
}

function card(node, depth = 0) {
  if (depth >= 18) return element("small", "", t("visualUnsupported"));
  const render = child => card(child, depth + 1);
  const box = element("div", "dsh-visual-block");
  box.dataset.type = node.type;
  if (node.tone) box.dataset.tone = node.tone;
  switch (node.type) {
    case "stack": case "row": case "group":
      if (node.title) box.append(element("strong", "", node.title));
      box.append(...node.children.map(render));
      break;
    case "chart": return plot(node.chart);
    case "metric":
      box.append(element("span", "", node.label), element("strong", "dsh-visual-metric", node.value));
      if (node.caption) box.append(element("small", "", node.caption));
      break;
    case "text": case "callout":
      if (node.title) box.append(element("strong", "", node.title));
      box.append(element("p", "", node.text));
      break;
    case "steps": case "timeline": case "list": {
      const list = element(node.type === "list" ? "ul" : "ol");
      for (const item of node.items) {
        const row = element("li");
        row.append(element("strong", "", item.label || item.title));
        if (item.status) {
          row.dataset.status = item.status;
          row.append(element("small", "", t("visualStep-" + item.status)));
        }
        if (item.time || item.detail || item.desc || item.trailing) {
          row.append(element("small", "", [item.time, item.detail, item.desc, item.trailing].filter(Boolean).join(" · ")));
        }
        list.append(row);
      }
      box.append(list);
      break;
    }
    case "compare":
      box.append(...node.items.map(item => details([item.title, item.badge].filter(Boolean).join(" · "),
        [table([t("visualCategory"), t("visualValue")], item.rows)])));
      for (const item of box.children) item.open = true;
      break;
    case "table": return table(node.columns, node.rows);
    case "kv": return table([t("visualCategory"), t("visualValue")], node.pairs.map(pair => [pair.k, pair.v]));
    case "progress": {
      const progress = element("progress");
      progress.max = 100;
      progress.value = node.percent;
      const label = node.label || t("visualProgress");
      progress.setAttribute("aria-label", label);
      box.append(element("span", "", label), progress, element("small", "", node.valueLabel || node.percent + "%"));
      break;
    }
    case "tabs": case "accordion":
      box.append(...(node.tabs || node.items).map(item => details(item.title || item.label, item.children.map(render))));
      if (box.firstElementChild) box.firstElementChild.open = true;
      break;
    case "carousel":
      box.append(...node.items.map(render));
      break;
    case "codeBlock": case "broken-json": return element("pre", "", node.code || node.source);
    case "badge": case "tag": case "avatar": box.textContent = node.text || node.initials || node.label; break;
    case "divider": return element("hr");
    case "spacer": return element("div", "dsh-visual-spacer");
    case "image": case "gallery": {
      for (const src of node.items || [node.src]) {
        if (!/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(src)) continue;
        const image = element("img");
        image.src = src;
        image.alt = node.alt || "";
        box.append(image);
      }
      if (box.childElementCount) break;
      return element("small", "", t("visualUnsupported"));
    }
    default: return element("small", "", t("visualUnsupported"));
  }
  return box;
}

export function renderVisualFence(kind, body, info) {
  if (kind === "dsh-visual") {
    let source = body.trim();
    let title = info.trim().slice(0, 160);
    const firstLine = source.indexOf("\n");
    if (firstLine >= 0 && !source.startsWith("<") && source.slice(firstLine + 1).trimStart().startsWith("<")) {
      title = source.slice(0, firstLine).trim().slice(0, 160);
      source = source.slice(firstLine + 1).trimStart();
    }
    const { root } = normalizeSvg(source, crypto.randomUUID());
    const figure = presentation("svg", title || t("visualDiagram"));
    const graphic = drawSvg(root);
    graphic.removeAttribute("width");
    graphic.removeAttribute("height");
    graphic.setAttribute("role", "img");
    graphic.setAttribute("aria-label", title || t("visualDiagram"));
    figure.append(graphic);
    return figure;
  }
  if (kind === "mermaid") {
    const figure = presentation("source", info || t("visualSource"));
    figure.append(element("pre", "", body));
    return figure;
  }
  const chart = parseDshUiChart(body);
  if (chart.status === "ok") return plot(chart.chart);
  const parsed = parseDshUiCards(normalizeDocumentedStack(body));
  if (parsed.status !== "ok") return null;
  const figure = presentation("cards", parsed.node.title);
  figure.append(card({ ...parsed.node, title: null }));
  return figure;
}

function normalizeDocumentedStack(body) {
  // The pinned upstream README uses stack.items while its parser expects stack.children.
  if (body.length > CARD_LIMITS.hardBytes || !/"type"\s*:\s*"stack"/.test(body)) return body;
  try {
    let changed = false;
    const document = JSON.parse(relaxJson(body), (_key, value) => {
      if (value?.type !== "stack" || Array.isArray(value.children) || !Array.isArray(value.items)) return value;
      const { items, ...fields } = value;
      changed = true;
      return { ...fields, children: items };
    });
    return changed ? JSON.stringify(document) : body;
  } catch {
    return body;
  }
}
