/**
 * dsh-ui chart fence parsing and geometry for dsh-visual-output.
 *
 * Pure JavaScript: no DOM, no React, no network. The client build inlines this
 * source beside the SVG normalizer; tests import it directly. A fence renders
 * as a chart only when its body parses to exactly one chart object; every
 * other body, broken or not, stays with the original code-block renderer.
 */

export const CHART_LIMITS = Object.freeze({
  hardBytes: 16 * 1024,
  series: 6,
  points: 60,
});

/** Matches a fence that mentions a chart object, whatever else is wrong with it. */
const CHART_MARKER = /"type"\s*:\s*"chart"/;

/** Model-facing kind words mapped onto the four drawable kinds. */
const CHART_KINDS = new Map([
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
 * Whether a fence body mentions a chart object at all.
 * @param {string} code the fence body
 * @returns {boolean} true when the body names a chart type
 */
export function looksLikeChart(code) {
  return typeof code === 'string' && CHART_MARKER.test(code);
}

function chartUtf8Bytes(value) {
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

/**
 * Remove line and block comments and trailing commas outside string literals.
 * Only repairs that cannot change a value are applied.
 * @param {string} text JSON text
 * @returns {string} the repaired text, or the original when nothing changed
 */
export function relaxJson(text) {
  let out = '';
  let i = 0;
  let changed = false;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      out += c;
      i += 1;
      while (i < n) {
        const d = text[i];
        out += d;
        i += 1;
        if (d === '\\') {
          if (i < n) {
            out += text[i];
            i += 1;
          }
          continue;
        }
        if (d === '"') break;
      }
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      changed = true;
      while (i < n && text[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      changed = true;
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      out += ' ';
      continue;
    }
    if (c === ',') {
      let j = i + 1;
      while (j < n && /\s/.test(text[j])) j += 1;
      if (text[j] === ']' || text[j] === '}') {
        changed = true;
        out += ' ';
        i = j;
        continue;
      }
    }
    out += c;
    i += 1;
  }
  return changed ? out : text;
}

/**
 * Parse one dsh-ui fence body into a chart.
 * @param {string} source the fence body
 * @param {{streaming?: boolean}} [options] whether the document still streams
 * @returns {{status: 'ok', chart: object} | {status: 'incomplete'} | {status: 'pass'}}
 *   pass returns the fence to the original code-block renderer.
 */
export function parseDshUiChart(source, options = {}) {
  if (typeof source !== 'string' || source.trim() === '') return { status: 'pass' };
  if (!looksLikeChart(source)) return { status: 'pass' };
  if (chartUtf8Bytes(source) > CHART_LIMITS.hardBytes) return { status: 'pass' };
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
    if (!repaired) return options.streaming ? { status: 'incomplete' } : { status: 'pass' };
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return { status: 'pass' };
  if (json.type !== 'chart') return { status: 'pass' };
  const chart = chartFromJson(json);
  return chart === null ? { status: 'pass' } : { status: 'ok', chart };
}

/** Validate one decoded chart object, or null when the data does not hold. */
function chartFromJson(json) {
  const rawKind = json.kind;
  let kind = 'bar';
  if (rawKind !== undefined && rawKind !== null) {
    if (typeof rawKind !== 'string') return null;
    const alias = CHART_KINDS.get(rawKind.toLowerCase());
    if (alias === undefined) return null;
    kind = alias;
  }
  const title = json.title;
  if (title !== undefined && title !== null && typeof title !== 'string') return null;
  const unit = json.unit;
  if (unit !== undefined && unit !== null && typeof unit !== 'string') return null;
  const rawCategories = json.categories;
  if (!Array.isArray(rawCategories) || rawCategories.length === 0 || rawCategories.length > CHART_LIMITS.points) return null;
  const categories = [];
  for (const category of rawCategories) {
    if (typeof category === 'string') categories.push(category);
    else if (typeof category === 'number' && Number.isFinite(category)) categories.push(String(category));
    else return null;
  }
  const rawSeries = json.series;
  if (!Array.isArray(rawSeries) || rawSeries.length === 0 || rawSeries.length > CHART_LIMITS.series) return null;
  if (kind === 'donut' && rawSeries.length > 1) return null;
  const series = [];
  for (const item of rawSeries) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
    const name = item.name;
    if (name !== undefined && name !== null && typeof name !== 'string') return null;
    const rawValues = item.values;
    if (!Array.isArray(rawValues) || rawValues.length !== categories.length) return null;
    const values = [];
    for (const value of rawValues) {
      if (value === null) {
        values.push(null);
        continue;
      }
      if (typeof value !== 'number' || !Number.isFinite(value)) return null;
      values.push(value);
    }
    series.push({ name: name === undefined || name === null ? undefined : name, values });
  }
  if (kind === 'donut') {
    let total = 0;
    for (const value of series[0].values) {
      if (value === null || value < 0) return null;
      total += value;
    }
    if (!(total > 0)) return null;
  }
  return { kind, title, unit, categories, series };
}

/** A tick or tooltip number: no separators, at most two decimals. */
export function formatChartNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return String(Math.round(value * 100) / 100);
}

/**
 * A value with its unit; a percent unit stays attached to the number.
 * @param {number|null} value the data value
 * @param {string} [unit] the chart unit
 * @returns {string} the display text
 */
export function withUnit(value, unit) {
  if (value === null || value === undefined) return '—';
  const number = formatChartNumber(value);
  if (unit === undefined || unit === null || unit === '') return number;
  return unit === '%' ? number + '%' : number + ' ' + unit;
}

/** One display label, cut with an ellipsis when it is too long. */
export function clipLabel(text, max) {
  const value = typeof text === 'string' ? text : '';
  return value.length > max ? value.slice(0, Math.max(0, max - 1)) + '…' : value;
}

/**
 * About four tidy ticks covering low..high with 1, 2, 2.5, and 5 times a power
 * of ten. Non-finite input, zero span, and extreme magnitude never loop or throw.
 * @param {number} low the lower bound
 * @param {number} high the upper bound
 * @returns {number[]} tick values, ascending
 */
export function niceTicks(low, high) {
  if (!Number.isFinite(low) || !Number.isFinite(high)) return [0, 1];
  let lo = low;
  let hi = high;
  if (lo === hi) {
    lo = Math.min(0, lo);
    hi = hi === 0 ? 1 : Math.max(0, hi);
  }
  if (lo === hi) hi = lo + 1;
  if (lo > hi) {
    const swap = lo;
    lo = hi;
    hi = swap;
  }
  const raw = (hi - lo) / 4;
  if (!Number.isFinite(raw) || raw <= 0) return [lo, hi];
  const magnitude = Math.pow(10, Math.floor(Math.log10(raw)));
  if (!Number.isFinite(magnitude) || magnitude <= 0) return [lo, hi];
  let step = 10 * magnitude;
  for (const scale of [1, 2, 2.5, 5, 10]) {
    if (scale * magnitude >= raw * (1 - 1e-12)) {
      step = scale * magnitude;
      break;
    }
  }
  const start = Math.floor(lo / step + 1e-9) * step;
  const end = Math.ceil(hi / step - 1e-9) * step;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return [lo, hi];
  const ticks = [];
  for (let i = 0; i < 24; i++) {
    const value = start + step * i;
    if (value > end + step / 2) break;
    ticks.push(Number(value.toPrecision(12)));
  }
  return ticks.length < 2 ? [lo, hi] : ticks;
}

/**
 * The value axis for one chart: bars and rows include zero; lines pad ten percent.
 * @param {number[]} values the finite data values
 * @param {boolean} zero whether zero must be on the axis
 * @returns {number[]} tick values, ascending
 */
export function chartValueAxis(values, zero) {
  const finite = [];
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) finite.push(value);
  }
  if (finite.length === 0) return niceTicks(0, 1);
  let low = Infinity;
  let high = -Infinity;
  for (const value of finite) {
    if (value < low) low = value;
    if (value > high) high = value;
  }
  if (zero) return niceTicks(Math.min(0, low), Math.max(0, high));
  let pad = (high - low) * 0.1;
  if (pad === 0 || !Number.isFinite(pad)) pad = Math.abs(high) * 0.1;
  if (pad === 0 || !Number.isFinite(pad)) pad = 1;
  return niceTicks(low - pad, high + pad);
}

const chartRound1 = (value) => Math.round(value * 10) / 10;

const XY_FRAME = { width: 640, height: 312, x0: 44, x1: 624, y0: 16, y1: 272, labelY: 292 };
const HBAR_FRAME = { width: 640, x0: 116, x1: 624, y0: 14, rowMax: 26, rowMin: 14, rowBudget: 560 };
const DONUT_FRAME = { size: 200, outer: 82, inner: 54 };

function chartPoint(cx, cy, r, angle) {
  return [cx + r * Math.cos(angle), cy + r * Math.sin(angle)];
}

function chartCoord(value) {
  return String(Math.round(value * 100) / 100);
}

/** One donut ring segment as a path, from a0 over sweep radians. */
function donutSlicePath(a0, sweep) {
  const frame = DONUT_FRAME;
  const c = frame.size / 2;
  const a1 = a0 + sweep;
  const large = sweep > Math.PI ? 1 : 0;
  const [x0o, y0o] = chartPoint(c, c, frame.outer, a0);
  const [x1o, y1o] = chartPoint(c, c, frame.outer, a1);
  const [x1i, y1i] = chartPoint(c, c, frame.inner, a1);
  const [x0i, y0i] = chartPoint(c, c, frame.inner, a0);
  return 'M' + chartCoord(x0o) + ' ' + chartCoord(y0o) +
    'A' + frame.outer + ' ' + frame.outer + ' 0 ' + large + ' 1 ' + chartCoord(x1o) + ' ' + chartCoord(y1o) +
    'L' + chartCoord(x1i) + ' ' + chartCoord(y1i) +
    'A' + frame.inner + ' ' + frame.inner + ' 0 ' + large + ' 0 ' + chartCoord(x0i) + ' ' + chartCoord(y0i) +
    'Z';
}

function xyLayout(chart) {
  const frame = XY_FRAME;
  const values = [];
  for (const series of chart.series) {
    for (const value of series.values) if (value !== null) values.push(value);
  }
  const ticks = chartValueAxis(values, chart.kind !== 'line');
  const yMin = ticks[0];
  const yMax = ticks[ticks.length - 1];
  const span = yMax - yMin !== 0 ? yMax - yMin : 1;
  const yOf = (value) => chartRound1(frame.y1 - ((value - yMin) / span) * (frame.y1 - frame.y0));
  const n = chart.categories.length;
  const bandW = (frame.x1 - frame.x0) / n;
  const centers = [];
  for (let i = 0; i < n; i++) centers.push(chartRound1(frame.x0 + bandW * (i + 0.5)));
  const count = chart.series.length;
  const inner = Math.min(bandW * 0.7, 48);
  const slot = inner / count;
  const gap = count > 1 && slot > 4 ? 1 : 0;
  const barW = Math.max(1, chartRound1(slot - gap));
  const bars = [];
  if (chart.kind === 'bar') {
    const zeroY = yOf(Math.min(Math.max(0, yMin), yMax));
    for (let i = 0; i < n; i++) {
      for (let s = 0; s < count; s++) {
        const value = chart.series[s].values[i];
        if (value === null) continue;
        const y = yOf(value);
        const top = Math.min(y, zeroY);
        const height = Math.abs(zeroY - y);
        if (!(height > 0)) continue;
        bars.push({
          series: s,
          index: i,
          x: chartRound1(centers[i] - inner / 2 + s * slot + gap / 2),
          y: chartRound1(top),
          width: barW,
          height: chartRound1(height),
        });
      }
    }
  }
  const lines = [];
  if (chart.kind === 'line') {
    for (let s = 0; s < count; s++) {
      const segments = [];
      const dots = [];
      let current = [];
      for (let i = 0; i < n; i++) {
        const value = chart.series[s].values[i];
        if (value === null) {
          if (current.length > 0) segments.push(current);
          current = [];
          continue;
        }
        const point = [centers[i], yOf(value)];
        current.push(point);
        dots.push({ series: s, index: i, cx: point[0], cy: point[1] });
      }
      if (current.length > 0) segments.push(current);
      lines.push({ series: s, segments, dots });
    }
  }
  const step = bandW < 34 ? Math.ceil(34 / bandW) : 1;
  const labels = [];
  for (let i = 0; i < n; i++) {
    labels.push({ index: i, x: centers[i], text: clipLabel(chart.categories[i], 10), show: i % step === 0 });
  }
  const hotspots = [];
  for (let i = 0; i < n; i++) {
    hotspots.push({ index: i, x: chartRound1(frame.x0 + bandW * i), y: frame.y0, width: chartRound1(bandW), height: frame.y1 - frame.y0 });
  }
  return {
    kind: chart.kind,
    width: frame.width,
    height: frame.height,
    x0: frame.x0,
    y0: frame.y0,
    x1: frame.x1,
    y1: frame.y1,
    labelY: frame.labelY,
    ticks: ticks.map((value) => ({ value, y: yOf(value), label: formatChartNumber(value) })),
    zeroY: yMin <= 0 && yMax >= 0 && chart.kind === 'bar' ? yOf(0) : null,
    labels,
    bars,
    lines,
    hotspots,
  };
}

function hbarLayout(chart) {
  const frame = HBAR_FRAME;
  const n = chart.categories.length;
  const count = chart.series.length;
  const values = [];
  for (const series of chart.series) {
    for (const value of series.values) if (value !== null) values.push(value);
  }
  const ticks = chartValueAxis(values, true);
  const xMin = ticks[0];
  const xMax = ticks[ticks.length - 1];
  const span = xMax - xMin !== 0 ? xMax - xMin : 1;
  const xOf = (value) => chartRound1(frame.x0 + ((value - xMin) / span) * (frame.x1 - frame.x0));
  const rowH = Math.max(frame.rowMin, Math.min(frame.rowMax, frame.rowBudget / n));
  const slotH = (rowH - 4) / count;
  const barH = Math.max(2, Math.min(18, slotH - (slotH > 5 ? 1 : 0)));
  const zeroX = xOf(Math.min(Math.max(0, xMin), xMax));
  const rows = [];
  for (let i = 0; i < n; i++) {
    const rowY = chartRound1(frame.y0 + i * rowH);
    const bars = [];
    for (let s = 0; s < count; s++) {
      const value = chart.series[s].values[i];
      if (value === null) continue;
      const xValue = xOf(value);
      bars.push({
        series: s,
        index: i,
        value,
        x: chartRound1(Math.min(xValue, zeroX)),
        y: chartRound1(rowY + 2 + s * slotH + (slotH - barH) / 2),
        width: chartRound1(Math.abs(zeroX - xValue)),
        height: chartRound1(barH),
        end: xValue,
      });
    }
    rows.push({ index: i, y: rowY, height: chartRound1(rowH), label: clipLabel(chart.categories[i], 9), bars });
  }
  const axisY = chartRound1(frame.y0 + n * rowH + 6);
  const tickStep = Math.max(1, Math.ceil(ticks.length / ((frame.x1 - frame.x0) / 40)));
  return {
    kind: 'hbar',
    width: frame.width,
    height: chartRound1(axisY + 30),
    x0: frame.x0,
    x1: frame.x1,
    top: frame.y0,
    bottom: chartRound1(axisY - 6),
    axisY,
    zeroX,
    single: count === 1,
    ticks: ticks.map((value, i) => ({ value, x: xOf(value), label: formatChartNumber(value), show: i % tickStep === 0 })),
    rows,
    hotspots: rows.map((row) => ({ index: row.index, x: frame.x0, y: row.y, width: frame.x1 - frame.x0, height: chartRound1(rowH) })),
  };
}

function donutLayout(chart) {
  const values = chart.series[0].values;
  let total = 0;
  for (const value of values) total += value === null ? 0 : value;
  let angle = -Math.PI / 2;
  const slices = [];
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    const share = value === null || total <= 0 ? 0 : value / total;
    const sweep = share <= 0 ? 0 : Math.min(share * Math.PI * 2, Math.PI * 2 - 1e-6);
    slices.push({
      index: i,
      value,
      percent: share * 100,
      path: sweep > 0 ? donutSlicePath(angle, sweep) : null,
    });
    angle += sweep;
  }
  return { kind: 'donut', size: DONUT_FRAME.size, total, slices };
}

/**
 * Compute the drawing geometry for one parsed chart.
 * @param {object} chart a chart from parseDshUiChart
 * @returns {object} kind-specific geometry for the client renderer
 */
export function chartLayout(chart) {
  if (chart.kind === 'donut') return donutLayout(chart);
  if (chart.kind === 'hbar') return hbarLayout(chart);
  return xyLayout(chart);
}
