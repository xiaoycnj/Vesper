/**
 * dsh-ui component-card fence parsing and normalization for dsh-visual-output.
 *
 * Pure JavaScript: no DOM, no React, no network. The client build inlines this
 * source after the chart source, and imports from './chart.js' are stripped at
 * build time (see scripts/build-client.mjs); direct test imports keep the
 * module syntax. A fence becomes a component card when its body parses to a
 * JSON object whose type is a known component (a top-level chart object stays
 * with the chart layer, which this layer wraps) or to an array, which wraps
 * into a stack. Damaged fields degrade to gray skip rows inside the card; a
 * body that cannot parse at all renders as raw source in the client.
 *
 * The same fence key also carries the genui dialect (@changfenhuang/
 * dsh-genui): a typeless root with an items array, a root naming a
 * genui-only component, a shared component name in the dialect's field shape
 * (text/callout content, row items, steps, chart data), or an array holding a
 * genui-only entry. The three shapes route by content: a dsh-ui card, a
 * genuine chart object (categories, no data field), and a dialect body never
 * claim one another. Dialect components map onto the dsh-ui node vocabulary
 * where one exists (stat to metric, card to a titled group, chart data to an
 * embedded chart) and onto dedicated node types otherwise (list, kv, table,
 * timeline, progress, codeBlock, badge, tag, avatar, tabs, accordion,
 * carousel, gallery, image); interactive widgets aggregate into one
 * interactive tag and undrawable figures fall back to their source.
 */

import { relaxJson, CHART_LIMITS } from './chart.js';

export const CARD_LIMITS = Object.freeze({
  hardBytes: CHART_LIMITS.hardBytes,
  points: 60,
  series: 6,
});

/** Component type words this engine claims at the fence root. */
const CARD_COMPONENTS = new Set([
  'stack', 'row', 'text', 'metric', 'steps', 'callout', 'compare',
]);

/** Matches a fence that names a component object, whatever else is wrong with it. */
const CARD_MARKER = /"type"\s*:\s*"(?:stack|row|text|metric|steps|callout|compare)"/;

/** Component words that only the genui dialect uses (shared names route by shape). */
const GENUI_ONLY = new Set([
  'stat', 'badge', 'progress', 'list', 'table', 'keyvalue', 'avatar', 'image', 'json',
  'code', 'icon', 'blocks', 'plot', 'echart', 'button', 'input', 'select', 'checkbox',
  'radio', 'switch', 'slider', 'textarea', 'submit', 'quiz', 'hero', 'card', 'col',
  'grid', 'carousel', 'timeline', 'image-group', 'copy', 'link', 'breadcrumb', 'divider',
  'spacer', 'arrow', 'tabs', 'accordion', 'diff', 'mermaid', 'diagram', 'svg', 'scene3d',
  'file-tree', 'map', 'audio', 'video',
]);

/** Matches a fence that names a genui-only component, whatever else is wrong with it. */
const GENUI_TYPE_MARKER = new RegExp('"type"\\s*:\\s*"(?:' + Array.from(GENUI_ONLY).join('|') + ')"');

/** A fence naming a chart with a data field: the dialect's chart shape, not a plain chart. */
const CHART_TYPE_MARKER = /"type"\s*:\s*"chart"/;
const GENUI_DATA_MARKER = /"data"\s*:/;
const GENUI_ITEMS_MARKER = /"items"\s*:/;

/** Interactive widgets that aggregate into one interactive tag. */
const GENUI_INTERACTIVE = new Set([
  'button', 'input', 'select', 'checkbox', 'radio', 'switch', 'slider', 'textarea', 'submit', 'quiz',
]);

/** Figure components the desktop build cannot draw; they try the chart mapping first. */
const GENUI_FIGURE = new Set([
  'echart', 'plot', 'svg', 'diagram', 'blocks', 'mermaid', 'scene3d', 'file-tree', 'map', 'audio', 'video',
]);

/** Badge tone words of the dialect mapped onto the display tones. */
const GENUI_BADGE_TONES = new Map([
  ['success', 'good'],
  ['warn', 'warn'],
  ['danger', 'bad'],
]);

/** Avatar colors must be plain hex; anything else falls back to the theme color. */
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** Model-facing tone words mapped onto the five display tones. */
const TONES = new Map([
  ['good', 'good'],
  ['success', 'good'],
  ['positive', 'good'],
  ['warn', 'warn'],
  ['warning', 'warn'],
  ['caution', 'warn'],
  ['bad', 'bad'],
  ['danger', 'bad'],
  ['error', 'bad'],
  ['negative', 'bad'],
  ['info', 'info'],
  ['note', 'info'],
  ['muted', 'muted'],
  ['secondary', 'muted'],
]);

/** Chart kind words mapped onto the four drawable kinds (chart.js keeps its own private map). */
const CARD_CHART_KINDS = new Map([
  ['bar', 'bar'],
  ['column', 'bar'],
  ['columns', 'bar'],
  ['hbar', 'hbar'],
  ['barh', 'hbar'],
  ['horizontal', 'hbar'],
  ['horizontalbar', 'hbar'],
  ['line', 'line'],
  ['area', 'line'],
  ['spline', 'line'],
  ['donut', 'donut'],
  ['pie', 'donut'],
  ['doughnut', 'donut'],
  ['ring', 'donut'],
]);

/**
 * Whether a fence body names a card this layer might claim: a dsh-ui
 * component, a genui-only component, a body with an items field, or a chart
 * in the dialect's data shape. The exact routing happens after the parse;
 * this gate only decides whether parsing is worth the attempt.
 * @param {string} code the fence body
 * @returns {boolean} true when the body names a claimable shape
 */
export function looksLikeCard(code) {
  if (typeof code !== 'string') return false;
  if (CARD_MARKER.test(code) || GENUI_TYPE_MARKER.test(code) || GENUI_ITEMS_MARKER.test(code)) {
    return true;
  }
  return CHART_TYPE_MARKER.test(code) && GENUI_DATA_MARKER.test(code);
}

function toneOf(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') return null;
  return TONES.get(raw.toLowerCase()) || null;
}

function cardUtf8Bytes(value) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(value).length;
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index);
    if (code > 0xffff) index += 1;
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

function clip(text, max) {
  const value = typeof text === 'string' ? text : String(text);
  return value.length > max ? value.slice(0, Math.max(0, max - 1)) + '…' : value;
}

/** A finite number with thousands grouping and at most two decimals. */
function formatMetricNumber(value) {
  const rounded = Math.round(value * 100) / 100;
  const sign = rounded < 0 ? '-' : '';
  const absolute = String(Math.abs(rounded));
  if (absolute.includes('e') || absolute.includes('E')) return sign + absolute;
  const split = absolute.split('.');
  const grouped = split[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return sign + grouped + (split.length > 1 ? '.' + split[1] : '');
}

/**
 * The metric display value: a finite number gains thousands grouping, a
 * string is cut to 40 characters, a boolean maps to 是/否, and null maps to —.
 * @param {unknown} value the raw metric value
 * @returns {string|null} the display text, or null when the field is damaged
 */
export function formatMetricValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return formatMetricNumber(value);
  if (typeof value === 'string') return clip(value, 40);
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (value === null || value === undefined) return '—';
  return null;
}

/**
 * Parse one dsh-ui fence body into a component-card tree.
 * @param {string} source the fence body
 * @param {{streaming?: boolean}} [options] whether the document still streams
 * @returns {{status: 'ok', node: object, notes: object[]} | {status: 'incomplete'} | {status: 'pass'}}
 *   pass returns the fence to the next inner layer; a body that cannot parse
 *   yields status ok with a broken-json node carrying the raw source.
 */
export function parseDshUiCards(source, options = {}) {
  if (typeof source !== 'string' || source.trim() === '') return { status: 'pass' };
  if (!looksLikeCard(source)) return { status: 'pass' };
  if (cardUtf8Bytes(source) > CARD_LIMITS.hardBytes) return { status: 'pass' };
  const trimmed = source.trim();
  let json;
  try {
    json = JSON.parse(trimmed);
  } catch (error) {
    const relaxed = relaxJson(trimmed);
    let repaired = false;
    if (relaxed !== trimmed) {
      try {
        json = JSON.parse(relaxed);
        repaired = true;
      } catch (retryError) {
        // The original failure decides the outcome.
      }
    }
    if (!repaired) {
      return options.streaming
        ? { status: 'incomplete' }
        : { status: 'ok', node: { type: 'broken-json', source: trimmed }, notes: [] };
    }
  }
  if (json === null || typeof json !== 'object') return { status: 'pass' };
  if (isGenuiJson(json)) {
    const node = genuiToView(json);
    if (node === null) return { status: 'pass' };
    return { status: 'ok', node, notes: collectNotes(node.children) };
  }
  if (Array.isArray(json)) {
    const children = json.map((item) => itemNode(item));
    if (children.length === 0) return { status: 'pass' };
    return { status: 'ok', node: { type: 'stack', title: null, children }, notes: collectNotes(children) };
  }
  const type = json.type;
  if (type === 'chart') return { status: 'pass' };
  if (typeof type !== 'string' || !CARD_COMPONENTS.has(type)) return { status: 'pass' };
  const title = typeof json.title === 'string' && json.title.trim() !== '' ? json.title : null;
  const children = type === 'stack' || type === 'row' ? containerChildren(json) : [itemNode(json)];
  if (children.length === 0 && title === null) return { status: 'pass' };
  return { status: 'ok', node: { type: 'stack', title, children }, notes: collectNotes(children) };
}

/** Gather every embedded-chart truncation note from the tree, depth first. */
function collectNotes(children) {
  const notes = [];
  const walk = (nodes) => {
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      if (node.type === 'chart') {
        for (const note of node.notes) notes.push(note);
      } else if (node.type === 'stack' || node.type === 'row' || node.type === 'group') {
        walk(node.children);
      } else if (node.type === 'tabs') {
        for (const tab of node.tabs) walk(tab.children);
      } else if (node.type === 'accordion') {
        for (const item of node.items) walk(item.children);
      } else if (node.type === 'carousel') {
        walk(node.items);
      }
    }
  };
  walk(children);
  return notes;
}

/** The children of a stack or row: only an array field counts; damage degrades to empty. */
function containerChildren(raw) {
  if (!Array.isArray(raw.children)) return [];
  return raw.children.map((item) => itemNode(item));
}

/**
 * Normalize one node inside the tree. Unknown components and non-object
 * entries become gray skip rows; damaged required fields become gray rows
 * naming the component.
 * @param {unknown} raw one child value from the source JSON
 * @returns {object} the normalized node
 */
function itemNode(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { type: 'unknown', name: null };
  }
  const type = raw.type;
  if (typeof type !== 'string') return { type: 'unknown', name: null };
  switch (type) {
    case 'stack':
    case 'row':
      return { type, children: containerChildren(raw) };
    case 'text':
      return {
        type: 'text',
        text: String(raw.text === null || raw.text === undefined ? '' : raw.text),
        tone: toneOf(raw.tone),
      };
    case 'metric':
      return metricNode(raw);
    case 'chart':
      return chartNode(raw);
    case 'steps':
      return stepsNode(raw);
    case 'callout':
      return calloutNode(raw);
    case 'compare':
      return compareNode(raw);
    default:
      return { type: 'unknown', name: type };
  }
}

function metricNode(raw) {
  if (raw.label === null || raw.label === undefined) return { type: 'broken', name: 'metric' };
  const value = formatMetricValue(raw.value);
  if (value === null) return { type: 'broken', name: 'metric' };
  return {
    type: 'metric',
    label: clip(String(raw.label), 40),
    value,
    tone: toneOf(raw.tone),
    caption: raw.caption === null || raw.caption === undefined ? null : clip(String(raw.caption), 40),
  };
}

/** A chart value: finite numbers pass, numeric strings are coerced, the rest is null. */
function toChartNumber(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const parsed = parseFloat(value.replace(/[,_]/g, '').replace(/%$/, '').trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * One chart embedded in a card, normalized onto the chart.js shape so the
 * client's ChartView renders it directly. Over-limit data is truncated with a
 * note instead of rejecting the card (the fence-level chart keeps its
 * whole-block pass-back behavior; this is the dsh-go card semantics).
 * @param {object} raw the chart component object
 * @returns {object} the chart node, or a broken row when the data does not hold
 */
function chartNode(raw) {
  let kind = 'bar';
  if (raw.kind !== null && raw.kind !== undefined) {
    const alias = typeof raw.kind === 'string' ? CARD_CHART_KINDS.get(raw.kind.toLowerCase()) : undefined;
    if (alias !== undefined) kind = alias;
  }
  const rawCategories = raw.categories;
  if (!Array.isArray(rawCategories) || rawCategories.length === 0) return { type: 'broken', name: 'chart' };
  const notes = [];
  const totalPoints = rawCategories.length;
  let categories = rawCategories.map((category) =>
    category === null || category === undefined ? '' : clip(String(category), 40));
  if (categories.length > CARD_LIMITS.points) {
    categories = categories.slice(0, CARD_LIMITS.points);
    notes.push({ kind: 'points', kept: CARD_LIMITS.points, total: totalPoints });
  }
  let rawSeries = raw.series;
  if (!Array.isArray(rawSeries) && rawSeries !== null && typeof rawSeries === 'object') rawSeries = [rawSeries];
  if (Array.isArray(rawSeries) && rawSeries.length > 0
    && rawSeries.every((entry) => entry === null || typeof entry === 'number' || typeof entry === 'string')) {
    rawSeries = [{ values: rawSeries }];
  }
  if ((rawSeries === null || rawSeries === undefined) && Array.isArray(raw.values)) rawSeries = [{ values: raw.values }];
  if (!Array.isArray(rawSeries) || rawSeries.length === 0) return { type: 'broken', name: 'chart' };
  let series = [];
  for (const item of rawSeries) {
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      if (!Array.isArray(item.values)) continue;
      series.push({
        name: item.name === null || item.name === undefined ? undefined : clip(String(item.name), 40),
        values: item.values,
      });
    } else if (Array.isArray(item)) {
      series.push({ name: undefined, values: item });
    }
  }
  if (series.length === 0) return { type: 'broken', name: 'chart' };
  const totalSeries = series.length;
  if (kind === 'donut' && totalSeries > 1) {
    series = series.slice(0, 1);
    notes.push({ kind: 'series', kept: 1, total: totalSeries });
  } else if (totalSeries > CARD_LIMITS.series) {
    series = series.slice(0, CARD_LIMITS.series);
    notes.push({ kind: 'series', kept: CARD_LIMITS.series, total: totalSeries });
  }
  series = series.map((entry) => {
    const values = [];
    for (let index = 0; index < categories.length; index += 1) {
      values.push(toChartNumber(entry.values[index]));
    }
    return { name: entry.name, values };
  });
  if (kind === 'donut') {
    const first = series[0];
    let positive = 0;
    const cleaned = first.values.map((value) => {
      if (typeof value === 'number' && value > 0) {
        positive += 1;
        return value;
      }
      return null;
    });
    if (positive === 0) return { type: 'broken', name: 'chart' };
    series[0] = { name: first.name, values: cleaned };
  }
  const unit = raw.unit === null || raw.unit === undefined ? undefined : clip(String(raw.unit), 12);
  return {
    type: 'chart',
    chart: { kind, title: undefined, unit, categories, series },
    notes,
  };
}

function stepsNode(raw) {
  if (!Array.isArray(raw.items) || raw.items.length === 0) return { type: 'broken', name: 'steps' };
  const items = [];
  for (const item of raw.items) {
    const source = item !== null && typeof item === 'object' ? item : {};
    const status = ['done', 'current', 'todo', 'failed'].includes(source.status) ? source.status : 'todo';
    items.push({
      label: clip(String(source.label === null || source.label === undefined ? (source.title === null || source.title === undefined ? '' : source.title) : source.label), 60),
      status,
      detail: source.detail === null || source.detail === undefined
        ? (source.desc === null || source.desc === undefined ? null : clip(String(source.desc), 80))
        : clip(String(source.detail), 80),
    });
  }
  if (items.length === 0) return { type: 'broken', name: 'steps' };
  return { type: 'steps', items };
}

function calloutNode(raw) {
  let tone = toneOf(raw.tone);
  if (tone !== 'good' && tone !== 'warn' && tone !== 'bad' && tone !== 'info') tone = 'info';
  const text = raw.text !== null && raw.text !== undefined
    ? String(raw.text)
    : (raw.content !== null && raw.content !== undefined ? String(raw.content) : '');
  return {
    type: 'callout',
    tone,
    title: raw.title === null || raw.title === undefined ? null : String(raw.title),
    text,
  };
}

function compareNode(raw) {
  if (!Array.isArray(raw.items) || raw.items.length === 0) return { type: 'broken', name: 'compare' };
  const items = [];
  for (const item of raw.items) {
    const source = item !== null && typeof item === 'object' ? item : {};
    const rows = [];
    if (Array.isArray(source.rows)) {
      for (const row of source.rows) {
        if (Array.isArray(row)) rows.push([String(row[0]), String(row[1])]);
        else if (row !== null && typeof row === 'object') {
          rows.push([String(row.label === null || row.label === undefined ? '' : row.label), String(row.value === null || row.value === undefined ? '' : row.value)]);
        }
      }
    }
    items.push({
      title: clip(String(source.title === null || source.title === undefined ? '' : source.title), 30),
      badge: source.badge === null || source.badge === undefined ? null : clip(String(source.badge), 16),
      rows,
    });
  }
  if (items.length === 0) return { type: 'broken', name: 'compare' };
  return { type: 'compare', items };
}

/**
 * Split dsh-ui text into paragraphs of inline tokens: images and links reduce
 * to their text, **bold**, `code`, and ==mark== become their token kinds, and
 * single newlines stay inside the text runs for the renderer to break.
 * @param {string} text the component text
 * @returns {{tokens: {kind: 'text'|'bold'|'code'|'mark', text: string}[]}[]} paragraphs
 */
export function textParagraphs(text) {
  const value = String(text === null || text === undefined ? '' : text).replace(/\r\n/g, '\n');
  return value.split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== '')
    .map((paragraph) => ({ tokens: textInlineTokens(paragraph) }));
}

const INLINE_STARTERS = new Set(['!', '[', '*', '`', '=']);

function textInlineTokens(text) {
  const tokens = [];
  let plain = '';
  let i = 0;
  const n = text.length;
  const flush = () => {
    if (plain !== '') {
      tokens.push({ kind: 'text', text: plain });
      plain = '';
    }
  };
  while (i < n) {
    const character = text[i];
    if (INLINE_STARTERS.has(character)) {
      const rest = text.slice(i);
      let match = rest.match(/^!\[([^\]\n]*)\]\([^)\n]*\)/) || rest.match(/^\[([^\]\n]+)\]\([^)\n]*\)/);
      if (match) {
        flush();
        tokens.push({ kind: 'text', text: match[1] });
        i += match[0].length;
        continue;
      }
      match = rest.match(/^\*\*([^\n]+?)\*\*/);
      if (match) {
        flush();
        tokens.push({ kind: 'bold', text: match[1] });
        i += match[0].length;
        continue;
      }
      match = rest.match(/^`([^`\n]+)`/);
      if (match) {
        flush();
        tokens.push({ kind: 'code', text: match[1] });
        i += match[0].length;
        continue;
      }
      match = rest.match(/^==([^\n]+?)==/);
      if (match) {
        flush();
        tokens.push({ kind: 'mark', text: match[1] });
        i += match[0].length;
        continue;
      }
    }
    plain += character;
    i += 1;
  }
  flush();
  return tokens;
}

/* ------------------------------------------------------------------ *
 * genui dialect mapping
 * ------------------------------------------------------------------ */

/**
 * Whether a parsed fence body is the genui dialect: an array holding a
 * genui-only entry, a typeless root with an items array, a root naming a
 * genui-only component, or a shared component name in the dialect's field
 * shape.
 * @param {unknown} json the parsed fence body
 * @returns {boolean} true when the body is dialect input
 */
function isGenuiJson(json) {
  if (Array.isArray(json)) {
    return json.some((entry) => entry !== null && typeof entry === 'object' && GENUI_ONLY.has(entry.type));
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return false;
  const type = json.type;
  if (type === null || type === undefined) return Array.isArray(json.items);
  if (typeof type !== 'string') return false;
  if (GENUI_ONLY.has(type)) return true;
  if ((type === 'text' || type === 'callout') && typeof json.content === 'string'
    && (json.text === null || json.text === undefined)) return true;
  if (type === 'row' && Array.isArray(json.items)
    && (json.children === null || json.children === undefined)) return true;
  if (type === 'steps' && Array.isArray(json.steps)
    && (json.items === null || json.items === undefined)) return true;
  if (type === 'chart' && Array.isArray(json.data)
    && (json.categories === null || json.categories === undefined)) return true;
  return false;
}

/** The children of a dialect container; damage degrades to empty. */
function genuiChildren(items) {
  if (!Array.isArray(items)) return [];
  const children = [];
  for (const item of items) {
    const node = genuiNode(item);
    if (node !== null) children.push(node);
  }
  return children;
}

/** One inline data: URI image src, or null when the src is not an inline image. */
function inlineImageSrc(value) {
  return typeof value === 'string' && value.slice(0, 11) === 'data:image/' ? value : null;
}

/**
 * The source fallback for a component the desktop build cannot draw: the
 * component's own code field when it has one, the whole node as JSON
 * otherwise.
 * @param {object} raw the dialect component object
 * @param {string} type the component word, for the language chip
 * @returns {object} a codeBlock node
 */
function genuiSourceNode(raw, type) {
  if (typeof raw.code === 'string' && raw.code !== '') {
    const lang = typeof raw.lang === 'string' && raw.lang !== '' ? clip(raw.lang, 12) : type;
    return { type: 'codeBlock', lang, code: raw.code };
  }
  return { type: 'codeBlock', lang: 'json', code: JSON.stringify(raw, null, 2) };
}

/**
 * The chart mapping shared by the dialect's chart and figure components:
 * data entries become one single series, an explicit series array wins, and
 * missing categories fall back to the series index. Returns null when the
 * component holds no chart data at all, and a broken row when the shape is
 * present but does not hold.
 * @param {object} raw the dialect component object
 * @returns {object|null} the chart node, or null
 */
function genuiChartNode(raw) {
  const categories = [];
  const values = [];
  if (Array.isArray(raw.data)) {
    for (const entry of raw.data) {
      if (entry !== null && typeof entry === 'object') {
        categories.push(String(entry.label === null || entry.label === undefined
          ? (entry.name === null || entry.name === undefined ? '' : entry.name) : entry.label));
        values.push(entry.value);
      } else {
        categories.push('');
        values.push(entry);
      }
    }
  }
  let series = null;
  if (Array.isArray(raw.series) && raw.series.length > 0) {
    series = [];
    for (const item of raw.series) {
      const source = item !== null && typeof item === 'object' && !Array.isArray(item) ? item : {};
      const data = Array.isArray(source.data) ? source.data
        : (Array.isArray(source.values) ? source.values : []);
      const name = source.name === null || source.name === undefined
        ? (source.label === null || source.label === undefined ? null : clip(String(source.label), 40))
        : clip(String(source.name), 40);
      series.push({
        name,
        values: data.map((entry) => (entry !== null && typeof entry === 'object' ? entry.value : entry)),
      });
    }
    if (categories.length === 0 && series.length > 0) {
      for (let index = 0; index < series[0].values.length; index += 1) {
        categories.push(String(index + 1));
      }
    }
  } else if (values.length > 0 || Array.isArray(raw.data)) {
    series = [{ name: null, values }];
  }
  if (series === null) return null;
  return chartNode({
    kind: raw.kind === 'bars' ? 'bar' : raw.kind,
    categories,
    series,
    unit: raw.unit,
  });
}

/** One display text for a table cell: objects give their text/value/label. */
function tableCellText(cell) {
  if (cell === null || cell === undefined) return '';
  if (typeof cell === 'object') {
    return String(cell.text === null || cell.text === undefined
      ? (cell.value === null || cell.value === undefined
        ? (cell.label === null || cell.label === undefined ? '' : cell.label)
        : cell.value) : cell.text);
  }
  return String(cell);
}

/** The unified-diff text of a diff component, from code or record entries. */
function genuiDiffText(raw) {
  if (typeof raw.code === 'string') return raw.code;
  if (!Array.isArray(raw.diffs)) return '';
  const lines = [];
  for (const entry of raw.diffs) {
    const source = entry !== null && typeof entry === 'object' ? entry : {};
    const path = String(source.path === null || source.path === undefined ? '' : source.path);
    lines.push('--- ' + path);
    lines.push('+++ ' + path);
    lines.push('-' + String(source.oldText === null || source.oldText === undefined ? '' : source.oldText));
    lines.push('+' + String(source.newText === null || source.newText === undefined ? '' : source.newText));
  }
  return lines.join('\n');
}

/** The metric approximation of a stat or hero: delta becomes caption and tone. */
function genuiStatNode(raw, name) {
  const labelMissing = (raw.label === null || raw.label === undefined)
    && (raw.title === null || raw.title === undefined);
  if (labelMissing) return { type: 'broken', name };
  const value = formatMetricValue(raw.value);
  if (value === null) return { type: 'broken', name };
  const label = clip(String(raw.label === null || raw.label === undefined ? raw.title : raw.label), 40);
  const delta = raw.delta === null || raw.delta === undefined ? null : String(raw.delta);
  return {
    type: 'metric',
    label,
    value,
    tone: delta === null ? null : (delta.charAt(0) === '-' ? 'bad' : 'good'),
    caption: delta === null ? null : clip(delta, 40),
  };
}

/** The steps of the dialect: statuses derive from the current index. */
function genuiStepsNode(raw) {
  const steps = Array.isArray(raw.steps) ? raw.steps : null;
  if (steps === null || steps.length === 0) return { type: 'broken', name: 'steps' };
  const current = typeof raw.current === 'number' && Number.isFinite(raw.current) ? raw.current : -1;
  const items = steps.map((step, index) => {
    const source = step !== null && typeof step === 'object' ? step : {};
    return {
      label: clip(String(source.title === null || source.title === undefined ? '' : source.title), 60),
      status: index < current ? 'done' : index === current ? 'current' : 'todo',
      detail: source.desc === null || source.desc === undefined ? null : clip(String(source.desc), 80),
    };
  });
  return { type: 'steps', items };
}

/**
 * Normalize one dialect component onto the view vocabulary. Unknown
 * components become gray skip rows, damaged required fields become broken
 * rows naming the component, and an entry without a component word
 * contributes nothing at all.
 * @param {unknown} raw one child value from the dialect JSON
 * @returns {object|null} the normalized node, or null when it skips
 */
function genuiNode(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const type = raw.type;
  if (typeof type !== 'string') return null;
  switch (type) {
    case 'text':
      return {
        type: 'text',
        text: String(raw.content === null || raw.content === undefined ? '' : raw.content),
        tone: toneOf(raw.tone),
      };
    case 'row':
    case 'col':
    case 'grid':
      return { type: 'row', children: genuiChildren(raw.items) };
    case 'card':
      return {
        type: 'group',
        title: typeof raw.title === 'string' && raw.title.trim() !== '' ? raw.title : null,
        children: genuiChildren(raw.items),
      };
    case 'hero':
    case 'stat':
      return genuiStatNode(raw, type);
    case 'callout': {
      let tone = toneOf(raw.tone);
      if (tone !== 'good' && tone !== 'warn' && tone !== 'bad' && tone !== 'info') tone = 'info';
      return {
        type: 'callout',
        tone,
        title: raw.title === null || raw.title === undefined ? null : String(raw.title),
        text: raw.content === null || raw.content === undefined ? '' : String(raw.content),
      };
    }
    case 'steps':
      return genuiStepsNode(raw);
    case 'chart': {
      const node = genuiChartNode(raw);
      return node === null ? { type: 'broken', name: 'chart' } : node;
    }
    case 'list': {
      const entries = Array.isArray(raw.items) ? raw.items : null;
      if (entries === null || entries.length === 0) return { type: 'broken', name: 'list' };
      const items = entries.map((entry) => {
        const source = entry !== null && typeof entry === 'object' ? entry : {};
        const title = source.title === null || source.title === undefined
          ? (source.label === null || source.label === undefined
            ? (source.name === null || source.name === undefined ? '' : source.name)
            : source.label)
          : source.title;
        return {
          title: clip(String(title), 60),
          desc: source.desc === null || source.desc === undefined
            ? (source.description === null || source.description === undefined ? null : clip(String(source.description), 160))
            : clip(String(source.desc), 160),
          trailing: source.trailing === null || source.trailing === undefined ? null : clip(String(source.trailing), 40),
          icon: source.icon === null || source.icon === undefined ? null : clip(String(source.icon), 24),
        };
      });
      return { type: 'list', items };
    }
    case 'keyvalue': {
      const holder = raw.pairs !== null && raw.pairs !== undefined ? raw.pairs
        : (raw.items !== null && raw.items !== undefined ? raw.items
          : (raw.rows !== null && raw.rows !== undefined ? raw.rows
            : (raw.entries !== null && raw.entries !== undefined ? raw.entries : null)));
      const entries = Array.isArray(holder) ? holder : null;
      if (entries === null || entries.length === 0) return { type: 'broken', name: 'keyvalue' };
      const pairs = entries.map((entry) => {
        const source = entry !== null && typeof entry === 'object' ? entry : {};
        return {
          k: clip(String(source.key === null || source.key === undefined
            ? (source.label === null || source.label === undefined ? '' : source.label) : source.key), 60),
          v: clip(String(source.value === null || source.value === undefined ? '' : source.value), 120),
        };
      });
      return { type: 'kv', pairs };
    }
    case 'table': {
      const rawColumns = raw.columns !== null && raw.columns !== undefined ? raw.columns : raw.headers;
      const rawRows = raw.rows !== null && raw.rows !== undefined ? raw.rows
        : (raw.data !== null && raw.data !== undefined ? raw.data : raw.items);
      if (!Array.isArray(rawColumns) || rawColumns.length === 0
        || !Array.isArray(rawRows) || rawRows.length === 0) return { type: 'broken', name: 'table' };
      const columns = rawColumns.map((column) => clip(String(column === null || column === undefined ? '' : column), 40));
      const rows = rawRows.map((row) => {
        const cells = Array.isArray(row) ? row : [row];
        return cells.map((cell) => clip(tableCellText(cell), 200));
      });
      return { type: 'table', columns, rows };
    }
    case 'timeline': {
      const entries = Array.isArray(raw.items) ? raw.items : null;
      if (entries === null || entries.length === 0) return { type: 'broken', name: 'timeline' };
      const items = entries.map((entry) => {
        const source = entry !== null && typeof entry === 'object' ? entry : {};
        return {
          time: source.time === null || source.time === undefined ? null : clip(String(source.time), 24),
          title: clip(String(source.title === null || source.title === undefined ? '' : source.title), 60),
          desc: source.desc === null || source.desc === undefined ? null : clip(String(source.desc), 160),
        };
      });
      return { type: 'timeline', items };
    }
    case 'progress': {
      const candidate = raw.percent !== null && raw.percent !== undefined ? raw.percent : raw.value;
      const parsed = typeof candidate === 'number' ? candidate : parseFloat(String(candidate));
      const percent = Number.isFinite(parsed) ? Math.max(0, Math.min(100, parsed)) : 0;
      return {
        type: 'progress',
        percent,
        label: raw.label === null || raw.label === undefined ? null : clip(String(raw.label), 60),
        valueLabel: raw.valueLabel === null || raw.valueLabel === undefined ? null : clip(String(raw.valueLabel), 40),
        shape: raw.variant === 'ring' ? 'ring' : 'bar',
      };
    }
    case 'code':
      return {
        type: 'codeBlock',
        lang: typeof raw.lang === 'string' && raw.lang !== '' ? clip(raw.lang, 12) : 'text',
        code: String(raw.code !== null && raw.code !== undefined ? raw.code
          : (raw.content !== null && raw.content !== undefined ? raw.content
            : (raw.text !== null && raw.text !== undefined ? raw.text : ''))),
      };
    case 'copy':
      return {
        type: 'codeBlock',
        lang: typeof raw.lang === 'string' && raw.lang !== '' ? clip(raw.lang, 12) : 'text',
        code: String(raw.text !== null && raw.text !== undefined ? raw.text
          : (raw.code !== null && raw.code !== undefined ? raw.code
            : (raw.content !== null && raw.content !== undefined ? raw.content : ''))),
      };
    case 'json': {
      const value = raw.value !== null && raw.value !== undefined ? raw.value : raw.data;
      return { type: 'codeBlock', lang: 'json', code: JSON.stringify(value, null, 2) };
    }
    case 'diff':
      return { type: 'codeBlock', lang: 'diff', code: genuiDiffText(raw), diff: true };
    case 'badge':
      return {
        type: 'badge',
        text: clip(String(raw.label === null || raw.label === undefined ? '' : raw.label), 24),
        tone: typeof raw.tone === 'string' ? (GENUI_BADGE_TONES.get(raw.tone.toLowerCase()) || null) : null,
      };
    case 'arrow': {
      const label = raw.label === null || raw.label === undefined ? null : String(raw.label);
      return { type: 'tag', text: label !== null ? label : (raw.dir === 'down' ? '↓' : '→') };
    }
    case 'icon': {
      const label = raw.label === null || raw.label === undefined ? null : String(raw.label);
      return { type: 'tag', text: label !== null ? label : '◆' };
    }
    case 'avatar':
      return {
        type: 'avatar',
        name: clip(String(raw.name === null || raw.name === undefined ? '' : raw.name), 40),
        color: typeof raw.color === 'string' && HEX_COLOR.test(raw.color) ? raw.color : null,
      };
    case 'link':
      return {
        type: 'text',
        text: String(raw.label === null || raw.label === undefined
          ? (raw.text === null || raw.text === undefined ? '' : raw.text) : raw.label),
        tone: null,
      };
    case 'breadcrumb': {
      const entries = Array.isArray(raw.items) ? raw.items : [];
      const parts = [];
      for (const entry of entries) {
        if (entry === null || entry === undefined) continue;
        const label = typeof entry === 'object'
          ? String(entry.label === null || entry.label === undefined ? '' : entry.label)
          : String(entry);
        if (label !== '') parts.push(label);
      }
      return { type: 'text', text: parts.join(' / '), tone: null };
    }
    case 'divider':
      return { type: 'divider' };
    case 'spacer':
      return { type: 'spacer', h: 8 };
    case 'tabs': {
      const holders = Array.isArray(raw.tabs) ? raw.tabs : (Array.isArray(raw.items) ? raw.items : null);
      if (holders === null || holders.length === 0) return { type: 'broken', name: 'tabs' };
      const tabs = holders.map((holder) => {
        const source = holder !== null && typeof holder === 'object' ? holder : {};
        const label = source.label === null || source.label === undefined
          ? (source.title === null || source.title === undefined ? '' : source.title)
          : source.label;
        const items = source.items !== null && source.items !== undefined ? source.items : source.content;
        return { label: clip(String(label), 24), children: genuiChildren(items) };
      });
      return { type: 'tabs', tabs };
    }
    case 'accordion': {
      const holders = Array.isArray(raw.items) ? raw.items : null;
      if (holders === null || holders.length === 0) return { type: 'broken', name: 'accordion' };
      const items = holders.map((holder) => {
        const source = holder !== null && typeof holder === 'object' ? holder : {};
        const title = source.title === null || source.title === undefined
          ? (source.desc === null || source.desc === undefined ? '' : source.desc)
          : source.title;
        return { title: clip(String(title), 60), children: genuiChildren(source.items) };
      });
      return { type: 'accordion', items };
    }
    case 'carousel': {
      const entries = Array.isArray(raw.items) ? raw.items : null;
      if (entries === null || entries.length === 0) return { type: 'broken', name: 'carousel' };
      const items = [];
      for (const entry of entries) {
        const node = genuiNode(entry);
        if (node !== null) items.push(node);
      }
      return { type: 'carousel', items };
    }
    case 'image': {
      const src = inlineImageSrc(raw.src);
      if (src === null) return genuiSourceNode(raw, 'image');
      return {
        type: 'image',
        src,
        alt: raw.alt === null || raw.alt === undefined ? '' : clip(String(raw.alt), 80),
      };
    }
    case 'image-group': {
      const entries = Array.isArray(raw.items) ? raw.items : [];
      const images = [];
      for (const entry of entries) {
        const candidate = entry !== null && typeof entry === 'object' ? entry.src : entry;
        const src = inlineImageSrc(candidate);
        if (src !== null) images.push(src);
      }
      if (images.length === 0) return genuiSourceNode(raw, 'image-group');
      return { type: 'gallery', items: images };
    }
    default:
      break;
  }
  if (GENUI_INTERACTIVE.has(type)) return { type: 'interactiveTag' };
  if (GENUI_FIGURE.has(type)) {
    const node = genuiChartNode(raw);
    if (node !== null && node.type !== 'broken') return node;
    return genuiSourceNode(raw, type);
  }
  return { type: 'unknown', name: type };
}

/**
 * Assemble the dialect root into a view stack: an array is its item list, a
 * typeless root contributes title and items, a typed root is one component.
 * Runs of interactive widgets aggregate into single interactive tags. A
 * view with neither content nor a title hands the fence back.
 * @param {object} json the parsed dialect body
 * @returns {object|null} the stack node, or null when nothing is drawable
 */
function genuiToView(json) {
  let title = null;
  let items;
  if (Array.isArray(json)) {
    items = json;
  } else if (json.type === null || json.type === undefined) {
    items = Array.isArray(json.items) ? json.items : [];
    title = typeof json.title === 'string' && json.title.trim() !== '' ? json.title : null;
  } else {
    items = [json];
  }
  const children = [];
  let pendingInteractive = false;
  for (const raw of items) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const node = genuiNode(raw);
    if (node === null) continue;
    if (node.type === 'interactiveTag') {
      pendingInteractive = true;
      continue;
    }
    if (pendingInteractive) {
      children.push({ type: 'interactiveTag' });
      pendingInteractive = false;
    }
    children.push(node);
  }
  if (pendingInteractive) children.push({ type: 'interactiveTag' });
  if (children.length === 0 && title === null) return null;
  return { type: 'stack', title, children };
}
