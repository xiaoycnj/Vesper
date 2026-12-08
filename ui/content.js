const paths = {
  person: "M8 7a4 4 0 1 0 8 0 4 4 0 1 0-8 0M4 21a8 8 0 0 1 16 0",
  image: "M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 8h.01",
  canvas: "M3 4h18v16H3zM7 8h4v4H7zm7 4h4v4h-4z",
  plus: "M12 5v14M5 12h14",
  left: "M19 12H5m6 6-6-6 6-6",
  next: "M5 12h14m-6-6 6 6-6 6",
  clock: "M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18Zm0 4v5l3 2",
  "folder-plus": "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Zm9 3v6m-3-3h6",
  right: "m9 18 6-6-6-6",
  chevron: "m6 9 6 6 6-6",
  close: "m6 6 12 12M18 6 6 18",
  search: "M19 11a8 8 0 1 1-4-6.93A8 8 0 0 1 19 11ZM21 21l-4.35-4.35",
  settings: "M10 4 9 7l-3 1-2 3 2 2v3l3 2 2-1 3 1 3-2v-3l2-2-2-3-3-1-1-3Z M14 11a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z",
  terminal: "m5 7 5 5-5 5m8 0h6",
  sidebar: "M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm5 0v14",
  trash: "M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 10v7m4-7v7",
  layers: "m12 3 9 5-9 5-9-5Zm-9 9 9 5 9-5m-18 4 9 5 9-5",
  folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z",
  checklist: "m3 6 2 2 3-4m2 4h10M3 13l2 2 3-4m2 4h10m-10 5h10",
  arrow: "M7 17 17 7M8 7h9v9",
  cpu: "M7 7h10v10H7zM10 10h4v4h-4zM9 4v3m6-3v3M9 17v3m6-3v3M4 9h3m-3 6h3m10-6h3m-3 6h3",
  up: "M12 19V5m-6 6 6-6 6 6",
  down: "m6 9 6 6 6-6",
  stop: "M8 8h8v8H8z",
  lock: "M7 11h10a1 1 0 0 1 1 1v7H6v-7a1 1 0 0 1 1-1Zm2 0V8a3 3 0 0 1 6 0v3",
  key: "M15.5 3a5.5 5.5 0 0 0-4.95 7.9L3 18.5V21h3v-2h3v-2h2l2.1-2.6A5.5 5.5 0 1 0 15.5 3Zm2 4h.01",
  info: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Zm-10 4v-4m0-4v.1",
  chat: "M20 11a8 8 0 0 1-8 8 8 8 0 0 1-3-.6L4 20l1.7-4.4A8 8 0 1 1 20 11Z",
  copy: "M8 8h12v12H8Zm8-4H4v12",
  log: "M6 4h12v16H6Zm3 5h6m-6 3h6m-6 3h4",
};

export function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

export function icon(name) {
  const wrapper = element("span");
  wrapper.dataset.icon = name;
  drawIcon(wrapper);
  return wrapper;
}

export function drawIcon(node) {
  const svgNamespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNamespace, "svg");
  const path = document.createElementNS(svgNamespace, "path");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.7");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  path.setAttribute("d", paths[node.dataset.icon]);
  svg.append(path);
  node.append(svg);
}

function inline(node, text) {
  // Create DOM nodes rather than interpreting HTML from model output.
  const tokens = /\x60([^\x60\n]+)\x60|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let offset = 0;
  for (const match of text.matchAll(tokens)) {
    node.append(text.slice(offset, match.index));
    if (match[1]) node.append(element("code", "", match[1]));
    else if (match[2]) node.append(element("strong", "", match[2]));
    else if (match[3]) node.append(element("em", "", match[3]));
    else {
      const link = element("a", "", match[4]);
      link.href = match[5];
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      node.append(link);
    }
    offset = match.index + match[0].length;
  }
  node.append(text.slice(offset));
}

const fence = /^\s*(\x60{3,}|~{3,})/;
const bullet = /^\s*(?:([-*+])|(\d+)\.)\s+(.+)/;
const heading = /^\s*(#{1,6})\s+(.+)/;
const quote = /^\s*>\s?/;
const cells = line => line.trim().replace(/^\||\|$/g, "").split("|").map(cell => cell.trim());
const separator = line => Boolean(line?.includes("|") && cells(line).every(cell => /^:?-{3,}:?$/.test(cell)));
const isTable = (line, next) => line?.includes("|") && separator(next);

function appendTable(container, headings, rows) {
  const wrapper = element("div", "table-scroll");
  const table = element("table");
  const head = table.createTHead().insertRow();
  for (const title of headings) {
    const cell = element("th");
    cell.scope = "col";
    inline(cell, title);
    head.append(cell);
  }
  const body = table.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    for (let column = 0; column < headings.length; column++) {
      inline(tr.insertCell(), row[column] ?? "");
    }
  }
  wrapper.append(table);
  container.append(wrapper);
}

export function formatReply(text) {
  const output = element("div", "reply");
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let index = 0;
  while (index < lines.length) {
    const line = lines[index++];
    if (!line.trim()) continue;

    const codeFence = line.match(fence)?.[1];
    const header = line.match(heading);
    const item = line.match(bullet);
    if (codeFence) {
      const code = [];
      const closing = new RegExp("^\\s*" + codeFence[0] + "{" + codeFence.length + ",}\\s*$");
      while (index < lines.length && !closing.test(lines[index])) code.push(lines[index++]);
      index++;
      const pre = element("pre");
      pre.append(element("code", "", code.join("\n")));
      output.append(pre);
    } else if (header) {
      const title = element("h" + Math.min(header[1].length + 2, 5));
      inline(title, header[2]);
      output.append(title);
    } else if (item) {
      const ordered = Boolean(item[2]);
      const list = element(ordered ? "ol" : "ul");
      if (ordered) list.start = Number(item[2]);
      let current = item;
      while (current && Boolean(current[2]) === ordered) {
        const li = element("li");
        inline(li, current[3]);
        list.append(li);
        current = lines[index]?.match(bullet);
        if (current && Boolean(current[2]) === ordered) index++;
      }
      output.append(list);
    } else if (quote.test(line)) {
      const block = [line.replace(quote, "")];
      while (lines[index] && quote.test(lines[index])) block.push(lines[index++].replace(quote, ""));
      const node = element("blockquote");
      inline(node, block.join("\n"));
      output.append(node);
    } else if (isTable(line, lines[index])) {
      index++;
      const rows = [];
      while (lines[index]?.includes("|") && lines[index].trim()) rows.push(cells(lines[index++]));
      appendTable(output, cells(line), rows);
    } else {
      const block = [line];
      while (lines[index]?.trim() && !fence.test(lines[index]) && !heading.test(lines[index]) &&
        !bullet.test(lines[index]) && !quote.test(lines[index]) && !isTable(lines[index], lines[index + 1])) {
        block.push(lines[index++]);
      }
      const paragraph = element("p");
      inline(paragraph, block.join("\n"));
      output.append(paragraph);
    }
  }
  return output;
}
