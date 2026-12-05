// zf-in-dsh 0.1.0 (MIT). Component source imported from the supplied archive, adapted to the Zhufeng host.
const React = globalThis.React
let PLUGIN_CTX = null
// 10-util.js
/**
 * 基础工具与设置存储。
 *
 * 设置存 localStorage：它是纯前端视觉偏好，和 dsh-dream-skin 同一取舍
 * （Host 的 settings wire 只暴露白名单命名空间，第三方命名空间会答
 * settings-not-exposed）。关掉开关 = 立即下线画布的全部注册。
 */

/** 本地化的共享命名空间。 */
const NS = 'zf'

/** localStorage 键。 */
const SETTINGS_KEY = 'zf-in-dsh/settings-v2'

/** 默认设置。 */
const DEFAULT_SETTINGS = {
  /** 画布总开关；关闭后除设置页外不注册任何渲染物。 */
  enabled: true,
  /** 是否显示父子连线。 */
  showLinks: true,
  /** 连线按类型分色；关闭后统一用中性色（喜欢干净画布的人用）。 */
  colorLinks: true,
  /** 是否显示空白会话（没有首条消息的会话）。 */
  showBlank: false,
  /** 文件改动窗停留秒数。 */
  fileWindowTtl: 0,
  /** 终端窗停留秒数。 */
  terminalWindowTtl: 0,
  /** 终端窗展示的最大行数。 */
  terminalLines: 18,
  /** 同时展开内容的会话卡片上限（其余只显示标题，点开才加载）。 */
  liveCards: 6,
}

/** 深合并读取设置；损坏的值回退到默认值。 */
function readSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY)
    if (!raw) return { ...DEFAULT_SETTINGS }
    const parsed = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return { ...DEFAULT_SETTINGS }
    const next = { ...DEFAULT_SETTINGS }
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (!(key in parsed)) continue
      next[key] = typeof parsed[key] === typeof DEFAULT_SETTINGS[key] ? parsed[key] : DEFAULT_SETTINGS[key]
    }
    return next
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

/** 插件设置的可观察存储：同步快照 + 变更通知 + 落盘。 */
const settingsStore = (() => {
  let value = readSettings()
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(patch) {
      const next = { ...value, ...patch }
      let changed = false
      for (const key of Object.keys(next)) {
        if (next[key] !== value[key]) changed = true
      }
      if (!changed) return
      value = next
      try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(value))
      } catch {
        /* 隐私模式下写入可能失败：内存态仍然生效 */
      }
      for (const listener of listeners) {
        try {
          listener()
        } catch (error) {
          console.error('[zf-in-dsh] settings listener failed', error)
        }
      }
    },
  }
})()

/** 画布局部状态（平移、缩放、卡片手放位置），按 Workspace 无关的单一视图存。 */
const VIEW_KEY = 'zf-in-dsh/view-v2'

/** 读取已保存的画布视图；损坏即空。 */
function readSavedView() {
  try {
    const raw = localStorage.getItem(VIEW_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return null
    return parsed
  } catch {
    return null
  }
}

/** 保存画布视图（节流由调用方负责）。 */
function writeSavedView(view) {
  try {
    localStorage.setItem(VIEW_KEY, JSON.stringify(view))
  } catch {
    /* 同上 */
  }
}

/**
 * 跨挂载的会话运行时状态。
 *
 * 为什么需要：画布开关一关，CanvasSurface 整个卸载，组件内的 state 全部丢失，
 * 再打开就是「全新的空画布」——窗口全没了、位置全重置。用户看到的正是
 * 「打开关闭画布会全部被重置」。
 *
 * 所以把需要跨开关存活的东西放模块级：产物窗记录、物理坐标、被用户关掉的集合。
 * 注意这是内存态（刷新页面仍会重建，因为真正的历史来自会话事件重放）。
 */
/**
 * 运行时状态键。
 *
 * 版本号是**语义版本**：只要持久化结构或其中数值的含义变了就升一号，
 * 旧数据自然失效（不会被读进新逻辑）。v1 曾保存连线约束的 restLen，
 * 但那个值依赖当时的窗口尺寸与序号，尺寸一改就变成脏数据、把窗口拉到
 * 屏幕外，所以 v2 起只存产物记录与坐标。
 */
const RUNTIME_KEY = 'zf-in-dsh/runtime-v3'

/**
 * 跨挂载、跨页面刷新的画布运行时状态。
 *
 * 为什么必须持久化：早先只放在模块级变量里，热重载会让模块重新求值、
 * 变量归零；关掉再打开画布也会因为组件卸载而丢。用户看到的就是
 * 「每次关闭画布都重置」。
 *
 * 存的内容：窗口记录、物理坐标、物理世界的锚定关系（自然长度与角度）。
 * 这些是**派生数据**，真正的历史来自会话事件重放，所以清掉也不会丢真相。
 */
function readRuntime() {
  try {
    const raw = localStorage.getItem(RUNTIME_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null ? parsed : null
  } catch {
    return null
  }
}

/** 节流写入运行时状态（避免每帧写盘）。 */
let runtimeWriteTimer = 0
function scheduleRuntimeSave() {
  if (runtimeWriteTimer) return
  runtimeWriteTimer = window.setTimeout(() => {
    runtimeWriteTimer = 0
    try {
      const payload = {
        artifacts: Object.fromEntries(Object.entries(runtimeStore.artifacts)
          .filter(([, item]) => !item.manual)
          .map(([id, item]) => [id, {
            ...item,
            entries: (item.entries ?? []).map(({ callId, done, errored, at, finishedAt }) => ({
              callId, done, errored, at, finishedAt, output: [], lines: [], removed: [],
            })),
          }])),
        positions: Object.fromEntries(Object.entries(runtimeStore.positions)
          .filter(([id]) => !id.includes('manual:'))),
        // links 不再持久化：它依赖当前尺寸，恢复旧值会把窗口拉走。
      }
      localStorage.setItem(RUNTIME_KEY, JSON.stringify(payload))
    } catch {
      /* 配额满或隐私模式：内存态仍然生效 */
    }
  }, 500)
}

const persisted = readRuntime()

const runtimeStore = {
  /** { [key]: 产物窗记录 }，key = `${sessionId}::${artifactKey}`。 */
  artifacts: persisted?.artifacts ?? {},
  /** { [bodyId]: { x, y } }，物理坐标的镜像。 */
  positions: persisted?.positions ?? {},
  /** 用户手动关闭过的窗口 key 集合。 */
  closed: new Set(),
  /** 物理世界：跨挂载复用，否则重开画布后质点全重建、连线角度全部丢失。 */
  physics: null,
  /** 写盘入口。 */
  save: scheduleRuntimeSave,
}

/** 设定画布开关（唯一写入口，组件与设置页共用）。 */
function setCanvasEnabled(enabled) {
  settingsStore.set({ enabled })
}

/**
 * 把保存过的窗口尺寸规整到合理范围。
 *
 * 历史数据里可能残留异常值（实测出现过 781×801 的会话卡片，正常应为
 * 300×240）。尺寸异常会让碰撞检测按错误矩形计算，也会让卡片撑爆画布。
 */
function sanitizeSize(size, fallbackW, fallbackH) {
  const w = Number(size?.w)
  const h = Number(size?.h)
  if (!Number.isFinite(w) || !Number.isFinite(h)) return undefined
  return {
    w: Math.min(1200, Math.max(180, Math.round(w))),
    h: Math.min(1000, Math.max(120, Math.round(h))),
  }
}

/** 元素尺寸安全读数。 */
function rectOf(el) {
  const r = el.getBoundingClientRect()
  return { x: r.left, y: r.top, w: r.width, h: r.height }
}

/** 限幅。 */
function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value
}

/** 稳定排序：先按 updatedAt 降序，再按 id 字典序。 */
function byRecency(a, b) {
  if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
  return String(a.id) < String(b.id) ? -1 : 1
}

// 15-i18n.js
/**
 * 词典。文案走 ctx.locale，跟随 DSH 的语言切换。
 */
const DICT_ZH = {
  'panel.title': '画布',
  'panel.hint': '全部会话铺成一张画布',
  'canvas.empty': '当前工作区里还没有会话。',
  'canvas.close': '关闭画布',
  'launcher.open': '打开画布',
  'canvas.locate': '定位会话',
  'canvas.noMatch': '没有匹配的会话',
  'card.expand': '展开',
  'card.hide': '从画布移除',
  'card.collapse': '收起',
  'canvas.loading': '正在读取会话…',
  'canvas.zoomIn': '放大',
  'canvas.zoomOut': '缩小',
  'canvas.reset': '复位',
  'canvas.open': '在会话里打开',
  'card.blank': '空白会话',
  'card.loading': '读取中…',
  'card.error': '读取失败',
  'card.you': '你',
  'card.thinking': '思考',
  'card.tool': '工具',
  'card.send': '发送',
  'card.sending': '发送中…',
  'card.stop': '停止',
  'card.placeholder': '给这个会话发消息…',
  'settings.title': '画布',
  'settings.enable': '启用会话画布',
  'settings.enableHint': '关闭后从侧栏打开自由画布。',
  'settings.showLinks': '显示父子连线',
  'settings.showLinksHint': '子代理与父代理之间的箭头。',
  'settings.colorLinks': '连线按类型分色',
  'settings.colorLinksHint': '委派=品牌色实线，终端=绿实线，文件=橙长虚线，交互=红短虚线。关闭后统一为中性色。',
  'settings.showBlank': '显示空白会话',
  'settings.showBlankHint': '打开过但还没有第一条消息的会话。',
  'settings.liveCards': '同时展开的会话窗',
  'settings.liveCardsHint': '只有展开的会话窗才会加载内容；数量越少越流畅。',
  'settings.terminalLines': '终端窗口行数',
  'settings.terminalLinesHint': '命令输出窗口最多显示的行数。',
  'settings.ttl': '浮动窗口停留秒数',
  'settings.ttlHint': '文件与终端窗口完成后的保留秒数，0 表示手动关闭。',
  'card.model': '跟随工作台模型',
  'window.exitCode': '退出码',
  'window.truncated': '输出已截断',
  'window.approvePlan': '通过计划',
  'window.revisePlan': '要求修改',
  'toolbar.measuring': '测量中',
  'toolbar.windows': '窗口',
  'toolbar.pending': '待处理',
  'toolbar.artifacts': '产物窗口',
  'settings.saved': '已保存',
  'legend.title': '连线图例',
  'legend.delegate': '委派',
  'legend.terminal': '终端',
  'legend.file': '文件',
  'legend.interaction': '交互',
  'legend.show': '显示连线图例',
  'file.open': '打开文件预览',
  'file.openAction': '打开',
  'file.cancel': '取消',
  'file.pathPlaceholder': '输入文件路径，相对工作目录',
  'file.loading': '读取中…',
  'file.readFailed': '读取失败',
  'toolbar.openFile': '打开文件预览',
  'toolbar.manual': '手动',
  'toolbar.fps': '物理循环实时帧率',
  'window.file': '文件',
  'window.noOutput': '（无输出）',
  'window.running': '执行中…',
  'window.failed': '失败',
  'window.close': '关闭窗口',
  'window.terminal': '命令',
  'window.approval': '需要确认',
  'window.question': '等待回答',
  'window.plan': '计划审阅',
  'window.allow': '允许一次',
  'window.reject': '拒绝',
  'window.submit': '提交',
  'window.other': '其他',
  'window.multiselect': '可多选',
}

const DICT_EN = {
  'panel.title': 'Canvas',
  'panel.hint': 'Every session laid out on one canvas',
  'canvas.empty': 'No sessions in the current workspace yet.',
  'canvas.close': 'Close canvas',
  'launcher.open': 'Open canvas',
  'canvas.locate': 'Find a session',
  'canvas.noMatch': 'No matching sessions',
  'card.expand': 'Expand',
  'card.hide': 'Remove from canvas',
  'card.collapse': 'Collapse',
  'canvas.loading': 'Reading sessions…',
  'canvas.zoomIn': 'Zoom in',
  'canvas.zoomOut': 'Zoom out',
  'canvas.reset': 'Reset view',
  'canvas.open': 'Open in conversation',
  'card.blank': 'Blank session',
  'card.loading': 'Loading…',
  'card.error': 'Failed to load',
  'card.you': 'You',
  'card.thinking': 'Thinking',
  'card.tool': 'Tool',
  'card.send': 'Send',
  'card.sending': 'Sending…',
  'card.stop': 'Stop',
  'card.placeholder': 'Message this session…',
  'settings.title': 'Canvas',
  'settings.enable': 'Enable the session canvas',
  'settings.enableHint': 'When disabled, the sidebar opens the freeform canvas.',
  'settings.showLinks': 'Show parent/child links',
  'settings.showLinksHint': 'Arrows from a parent agent to its subagents.',
  'settings.colorLinks': 'Color links by type',
  'settings.colorLinksHint': 'Delegation = brand solid, terminal = green solid, file = orange long-dash, interaction = red short-dash. Off uses one neutral color.',
  'settings.showBlank': 'Show blank sessions',
  'settings.showBlankHint': 'Sessions that were opened but have no first message yet.',
  'settings.liveCards': 'Expanded session windows',
  'settings.liveCardsHint': 'Only expanded windows load content; fewer is smoother.',
  'settings.terminalLines': 'Terminal window lines',
  'settings.terminalLinesHint': 'Maximum lines a command window renders.',
  'settings.ttl': 'Floating window linger seconds',
  'settings.ttlHint': 'Seconds to keep file and terminal windows after completion. 0 keeps them open.',
  'card.model': 'Workbench model',
  'window.exitCode': 'Exit code',
  'window.truncated': 'Output truncated',
  'window.approvePlan': 'Approve',
  'window.revisePlan': 'Request changes',
  'toolbar.measuring': 'Measuring',
  'toolbar.windows': 'windows',
  'toolbar.pending': 'Pending',
  'toolbar.artifacts': 'Artifact windows',
  'settings.saved': 'Saved',
  'legend.title': 'Link legend',
  'legend.delegate': 'Delegation',
  'legend.terminal': 'Terminal',
  'legend.file': 'File',
  'legend.interaction': 'Interaction',
  'legend.show': 'Show link legend',
  'file.open': 'Open file preview',
  'file.openAction': 'Open',
  'file.cancel': 'Cancel',
  'file.pathPlaceholder': 'File path, relative to the working directory',
  'file.loading': 'Reading…',
  'file.readFailed': 'Failed to read',
  'toolbar.openFile': 'Open file preview',
  'toolbar.manual': 'manual',
  'toolbar.fps': 'Live frame rate of the physics loop',
  'window.file': 'File',
  'window.noOutput': '(no output)',
  'window.running': 'running…',
  'window.failed': 'failed',
  'window.close': 'Close window',
  'window.terminal': 'Command',
  'window.approval': 'Needs approval',
  'window.question': 'Waiting for an answer',
  'window.plan': 'Plan review',
  'window.allow': 'Allow once',
  'window.reject': 'Reject',
  'window.submit': 'Submit',
  'window.other': 'Other',
  'window.multiselect': 'Multi-select',
}

// 20-layout.js
/**
 * 布局引擎：把「当前工作区的会话 + 它们的子代理」折成树，再摊成画布坐标。
 *
 * 刻意简单：父在上、子在下，工作组左右排开。没有力导向、没有碰撞求解，
 * 只在集合变化时重算一次；用户拖过的卡片用保存的位置覆盖。
 */

/** 画布内卡片的基础尺寸（缩放由外层 transform 负责）。 */
const CARD = {
  session: { w: 300, h: 240 },
  /** 子代理卡片：比主会话更宽更高（用户指定 600×800），便于看清子任务。 */
  child: { w: 600, h: 800 },
  artifact: { w: 300, h: 210 },
}

/** 组与组、行与行之间的间距。 */
const GAP = { x: 56, y: 44, childX: 20, childY: 22 }

/** 画布内容相对世界的留白：任何卡片都不贴着画布边缘。 */
const PAD = { x: 144, y: 128 }

/**
 * 会话列表 → 树，根限定在当前工作区。
 *
 * 子代理通常不属于任何工作区（它们的 parentId 指向工作区里的父会话），
 * 所以按「根 + 全部后代」收集，而不是只按工作区成员过滤。
 *
 * @param list - SessionListState 快照。
 * @param options - { rootIds: Set<SessionId>|null, showBlank: boolean }
 * @returns 根节点数组，子节点挂在 children 上。
 */
function buildSessionTree(list, options) {
  const rows = []
  for (const id of list.ids) {
    const row = list.byId[id]
    if (!row) continue
    if (row.blank && !options.showBlank) continue
    rows.push(row)
  }
  const byId = new Map(rows.map((row) => [row.id, row]))
  const childrenOf = new Map()
  for (const row of rows) {
    if (row.parentId === undefined) continue
    if (!byId.has(row.parentId)) continue
    const bucket = childrenOf.get(row.parentId)
    if (bucket) bucket.push(row)
    else childrenOf.set(row.parentId, [row])
  }
  for (const bucket of childrenOf.values()) bucket.sort(byRecency)

  const roots = rows
    .filter((row) => row.parentId === undefined || !byId.has(row.parentId))
    .filter((row) => options.rootIds === null || options.rootIds.has(row.id))
    .sort(byRecency)
    .map((row) => makeNode(row, childrenOf, 0))
  return roots
}

/** 递归建节点；深度设上限，防御异常的父子链。 */
function makeNode(row, childrenOf, depth) {
  const children = depth >= 8 ? [] : (childrenOf.get(row.id) ?? []).map((child) => makeNode(child, childrenOf, depth + 1))
  return { row, children, depth }
}

/**
 * 计算一次完整布局。
 * @param roots - buildSessionTree 的结果。
 * @param manual - 保存过的手放位置 { [sessionId]: {x, y} }。
 * @param availableWidth - 画布可视宽度（画布坐标），用于决定每行放几组。
 * @returns { nodes: Map<id, {x,y,w,h,row}>, links: [], bounds }。
 */
function layoutSessions(roots, manual, availableWidth) {
  const nodes = new Map()
  const links = []
  /** 每个会话只允许摆一次：同一 id 被多个父节点收进来时就地跳过。 */
  const placed = new Set()

  /**
   * 一个父节点占的宽度。
   *
   * 子代理卡片现在是 600×800，一行放两个就是 1220px，会把画布撑得极宽。
   * 所以子代理按**每行 2 个**折行（600*2 + 间距 ≈ 1220），超过就换行，
   * 组高相应增加。
   */
  /**
   * 一个父节点（含其环绕的子代理）占的外接矩形尺寸。
   *
   * 子代理按黄金角环绕，所以最坏情况是它们分布在整个圆环上：直径约
   * 2*(父半径 + 子半径 + 余量 + 序号增量)。用**最大环半径**估算，
   * 保证相邻两组不会互相压住。
   */
  const parentRadius = Math.sqrt(CARD.session.w ** 2 + CARD.session.h ** 2) / 2
  const childRadius = Math.sqrt(CARD.child.w ** 2 + CARD.child.h ** 2) / 2
  const orbitRadius = (childCount) =>
    childCount === 0 ? 0 : parentRadius + childRadius + 28 + (childCount - 1) * 26 + childRadius

  const groupWidth = (node) => {
    const childCount = node.children.length
    if (childCount === 0) return CARD.session.w
    return Math.max(CARD.session.w, orbitRadius(childCount) * 2)
  }
  const groupHeight = (node) => {
    if (node.children.length === 0) return CARD.session.h
    return Math.max(CARD.session.h, orbitRadius(node.children.length) * 2)
  }

  // 贪心分行：同一行的组宽度不超过可用宽度。
  const lines = []
  let current = []
  let currentWidth = 0
  for (const node of roots) {
    const w = groupWidth(node)
    const next = current.length === 0 ? w : currentWidth + GAP.x + w
    if (current.length > 0 && next > availableWidth) {
      lines.push({ groups: current, width: currentWidth })
      current = []
      currentWidth = 0
    }
    currentWidth = current.length === 0 ? w : currentWidth + GAP.x + w
    current.push(node)
  }
  if (current.length > 0) lines.push({ groups: current, width: currentWidth })

  let y = PAD.y
  for (const line of lines) {
    const tallest = line.groups.reduce((max, node) => Math.max(max, groupHeight(node)), 0)
    let x = PAD.x
    for (const node of line.groups) {
      if (placed.has(node.row.id)) continue
      placed.add(node.row.id)
      nodes.set(node.row.id, {
        x,
        y,
        w: CARD.session.w,
        h: CARD.session.h,
        row: node.row,
        hasChildren: node.children.length > 0,
      })
      const childRowWidth = node.children.length * CARD.child.w + Math.max(0, node.children.length - 1) * GAP.childX
      let childX = x + Math.max(0, (CARD.session.w - childRowWidth) / 2)
      /**
       * 子代理由**按黄金角环绕父卡片**摆放，不再排成行列。
       *
       * 黄金角 137.5° 让任意数量的子节点都均匀散开、互不重叠，也不会像
       * 等分那样一动就整圈跳位；半径按子卡片尺寸外扩，保证不压住父卡片。
       */
      const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5))
      const parentCx = x + CARD.session.w / 2
      const parentCy = y + CARD.session.h / 2
      node.children.forEach((child, childIndex) => {
        if (placed.has(child.row.id)) return
        placed.add(child.row.id)
        const angle = childIndex * GOLDEN_ANGLE - Math.PI / 2
        const parentRadius = Math.sqrt(CARD.session.w ** 2 + CARD.session.h ** 2) / 2
        const childRadius = Math.sqrt(CARD.child.w ** 2 + CARD.child.h ** 2) / 2
        const radius = parentRadius + childRadius + 28 + childIndex * 26
        const cx2 = parentCx + Math.cos(angle) * radius - CARD.child.w / 2
        const cy2 = parentCy + Math.sin(angle) * radius - CARD.child.h / 2
        nodes.set(child.row.id, {
          x: cx2,
          y: cy2,
          w: CARD.child.w,
          h: CARD.child.h,
          row: child.row,
        })
        links.push({
          fromId: node.row.id,
          toId: child.row.id,
          from: { x: parentCx, y: y + CARD.session.h },
          to: { x: cx2 + CARD.child.w / 2, y: cy2 },
        })
      })
      x += groupWidth(node) + GAP.x
    }
    y += tallest + GAP.y
  }

  // 手放位置覆盖自动布局；连线端点跟着动。
  for (const [id, pos] of Object.entries(manual ?? {})) {
    const node = nodes.get(id)
    if (!node) continue
    if (typeof pos?.x !== 'number' || typeof pos?.y !== 'number') continue
    const dx = pos.x - node.x
    const dy = pos.y - node.y
    node.x = pos.x
    node.y = pos.y
    for (const link of links) {
      if (link.fromId === id) {
        link.from.x += dx
        link.from.y += dy
      }
      if (link.toId === id) {
        link.to.x += dx
        link.to.y += dy
      }
    }
  }

  let maxX = 0
  let maxY = 0
  for (const node of nodes.values()) {
    maxX = Math.max(maxX, node.x + node.w)
    maxY = Math.max(maxY, node.y + node.h)
  }
  // 边界包含四周留白，滚动/缩放时有「退出画布」的余地。
  return { nodes, links, bounds: { w: maxX + PAD.x, h: maxY + PAD.y } }
}

// 25-physics.js
/**
 * 物理引擎：极坐标约束的弹簧质点系统。
 *
 * 设计要点（每一条都是和需求逐句对齐的结果）：
 *
 * 1. **径向弹簧**：有连线的两端，距离有弹力。拉远会被拽回自然长度。
 * 2. **切向弹簧**：角度被约束在初始角度附近——锚定的是「连线的相对角度」，
 *    不是「窗口的绝对位置」。窗口会绕着会话晃，但不会跑到别人的方向上。
 * 3. **碰撞**：**没有连线**的窗口之间才碰撞，沿最小分离轴推开。
 *    有连线的交给弹簧，否则两套力会打架。
 * 4. **空间哈希**：碰撞只在同格 + 相邻 8 格里两两检测，不做全量 O(n²)。
 * 5. **休眠**：全部速度低于阈值且无人拖动时，彻底停掉循环。
 *
 * 坐标系：世界坐标（画布缩放由外层 transform 负责，物理内部不感知）。
 */

/** 物理参数；全部可被设置覆盖。 */
const PHYSICS_DEFAULTS = {
  /**
   * 径向弹簧刚度。
   *
   * 太小时拉不动远处的窗口：0.06 的刚度每帧只给出 0.45px/frame² 的加速度，
   * 对 500px 的偏差要十几秒才收得回来。默认值按「几百 px 偏差 1 秒内收敛」
   * 反推，同时留出可配置空间。
   */
  radialK: 0.7,
  /** 切向弹簧刚度：角度偏离初始角度时的扭转力。 */
  angleK: 0.35,
  /** 碰撞刚度：重叠推开的速度系数。 */
  collideK: 0.3,
  /** 全局摩擦：每帧速度衰减。 */
  friction: 0.86,
  /** 休眠阈值：所有速度低于它就停止计算。 */
  sleepV: 0.35,
  /**
   * 单个质点最大速度（**像素/秒**），防止数值爆炸。
   *
   * 早期写成 42，本意是 px/帧，但速度单位是 px/s，于是每帧位移被限成
   * 42/60 ≈ 0.7px ——500px 的偏差要 700 帧（约 12 秒）才走完，表现为
   * 「弹簧有拉力但窗口几乎不动」。现在按真正需要的速度上限给值。
   */
  maxV: 2600,
}

/** 一个质点的状态。 */
function createBody(id, x, y, kind) {
  return {
    id,
    kind, // 'card' | 'artifact'
    x,
    y,
    vx: 0,
    vy: 0,
    w: 0,
    h: 0,
    /** 用户正拿着它：不参与受力，位置由指针决定。 */
    held: false,
    /** 会话卡片才有：位置锚点（卡片是根节点，用位置而不是角度约束）。 */
    anchorX: x,
    anchorY: y,
  }
}

/**
 * 物理世界。
 *
 * 只负责「给定当前约束，算出下一帧的坐标」；渲染、命中、拖动都不在这里。
 */
class PhysicsWorld {
  constructor(params) {
    this.params = { ...PHYSICS_DEFAULTS, ...(params ?? {}) }
    /** @type {Map<string, ReturnType<typeof createBody>>} */
    this.bodies = new Map()
    /** 连线：{ a, b, restLen, restAngle }。restAngle 是锚定的相对角度。 */
    this.links = []
    /** 每次 tick 后置 true，表示还有运动。 */
    this.awake = true
  }

  /** 取或建一个质点。 */
  body(id, kind) {
    let body = this.bodies.get(id)
    if (body === undefined) {
      body = createBody(id, 0, 0, kind)
      this.bodies.set(id, body)
    }
    return body
  }

  /**
   * 登记一条连线并锁定它的相对角度。
   *
   * `restAngle` 在这里算一次就固定：这就是「锚定相对角度」的含义。
   * 之后两端怎么动，角度基准都不会自己漂移。
   */
  /**
   * 连线自然长度的合理上限。
   *
   * 窗口尺度在几百像素量级，超过这个值一定是脏数据（历史尺寸、异常序号）。
   * 不做保护的话弹簧会持续把窗口往远处拉，表现为连线横跨整个屏幕。
   */
  static MAX_REST_LEN = 2600

  link(aId, bId, restLen, restAngle) {
    const safeLen = Math.min(PhysicsWorld.MAX_REST_LEN, Math.max(120, restLen))
    restLen = safeLen
    const existing = this.links.find(
      (link) => (link.a === aId && link.b === bId) || (link.a === bId && link.b === aId),
    )
    if (existing) {
      existing.restLen = restLen
      existing.restAngle = restAngle
      return existing
    }
    const created = { a: aId, b: bId, restLen, restAngle }
    this.links.push(created)
    return created
  }

  /** 用户拖动窗口：改角度基准（明确的用户意图），并标记为拿着。 */
  retargetAngle(aId, bId, restAngle, restLen) {
    const link = this.links.find(
      (candidate) => (candidate.a === aId && candidate.b === bId) || (candidate.a === bId && candidate.b === aId),
    )
    if (!link) return
    if (restAngle !== undefined) link.restAngle = restAngle
    if (restLen !== undefined) link.restLen = restLen
  }

  /** 移除一条连线（窗口被关掉）。 */
  unlink(aId, bId) {
    this.links = this.links.filter(
      (link) => !((link.a === aId && link.b === bId) || (link.a === bId && link.b === aId)),
    )
  }

  /** 移除一个质点及其全部连线。 */
  remove(id) {
    this.bodies.delete(id)
    this.links = this.links.filter((link) => link.a !== id && link.b !== id)
  }

  /**
   * 空间哈希：把每个质点按它覆盖的格子登记，碰撞只在邻域里查。
   *
   * 格子边长取最大窗口边长，所以一个窗口最多覆盖 2×2 格，邻域 3×3
   * 已经足够覆盖所有可能的重叠对。
   */
  buildGrid(cellSize) {
    const grid = new Map()
    const key = (cx, cy) => `${cx},${cy}`
    for (const body of this.bodies.values()) {
      const minX = Math.floor(Math.min(body.x, body.x + body.w) / cellSize)
      const maxX = Math.floor(Math.max(body.x, body.x + body.w) / cellSize)
      const minY = Math.floor(Math.min(body.y, body.y + body.h) / cellSize)
      const maxY = Math.floor(Math.max(body.y, body.y + body.h) / cellSize)
      for (let cx = minX; cx <= maxX; cx += 1) {
        for (let cy = minY; cy <= maxY; cy += 1) {
          const cell = key(cx, cy)
          const bucket = grid.get(cell)
          if (bucket) bucket.push(body)
          else grid.set(cell, [body])
        }
      }
    }
    return { grid, cellSize, key }
  }

  /** 一帧物理积分。 */
  step(dt) {
    const { radialK, angleK, collideK, friction, maxV, sleepV } = this.params
    const bodies = [...this.bodies.values()]
    if (bodies.length === 0) {
      this.awake = false
      return false
    }

    const force = new Map(bodies.map((body) => [body.id, { x: 0, y: 0 }]))
    const linkedPairs = new Set()

    // ---- 1. 弹簧（径向 + 切向）----
    for (const link of this.links) {
      const a = this.bodies.get(link.a)
      const b = this.bodies.get(link.b)
      if (!a || !b) continue
      linkedPairs.add(`${link.a}|${link.b}`)
      linkedPairs.add(`${link.b}|${link.a}`)

      const ax = a.x + a.w / 2
      const ay = a.y + a.h / 2
      const bx = b.x + b.w / 2
      const by = b.y + b.h / 2
      const dx = bx - ax
      const dy = by - ay
      const dist = Math.hypot(dx, dy) || 0.0001
      const ux = dx / dist
      const uy = dy / dist

      // 径向：距离偏离自然长度
      /**
       * 径向弹簧。
       *
       * 符号推导（早期在这里搞反过，导致窗口被越推越远）：
       *   ux 指向 a → b，dist 是当前距离，restLen 是静止长度。
       *   距离**偏大**时应把 a 拉向 b，即力沿 +ux 方向。
       *   而 (dist − restLen) 在偏大时为正 → 用 >0 的系数即可。
       *
       * 之前写成 (restLen − dist)，偏大时为负，力就朝向 -ux（把 a 推远），
       * 于是两个窗口互相推开、弹簧失效。
       */
      // 刚度按「每秒加速度」标定，再乘以距离偏差；与 dt 配合一次积分到位。
      const radial = radialK * (dist - link.restLen) * 60
      let fx = ux * radial
      let fy = uy * radial

      // 切向：角度偏离初始角度。用「当前角度 − 锚定角度」的差做扭转，
      // 乘 dist 是因为角度差 × 半径才是弧长，才是真正的力。
      if (link.restAngle !== undefined) {
        /**
         * 切向力只在**距离大致回到位**时才施加。
         *
         * 为什么：距离还很远时，角度修正会让窗口沿一个大圆弧甩过去，
         * 180° 的情况下左右两侧都"合法"，容易倒向反侧（实测从 -90° 收敛到
         * +90°）。先让径向把距离拉回，再修角度，轨迹是稳定的小弧。
         */
        const radialError = Math.abs(dist - link.restLen) / Math.max(1, link.restLen)
        const gate = Math.max(0, Math.min(1, 1 - radialError * 2))
        if (gate <= 0.01) {
          // 距离尚未收敛，只保留径向力
        } else {
        const current = Math.atan2(dy, dx)
        let delta = current - link.restAngle
        // 归一到 [-π, π]，否则绕圈时角度会突然翻 2π
        while (delta > Math.PI) delta -= Math.PI * 2
        while (delta < -Math.PI) delta += Math.PI * 2
        // 切向单位向量 = 径向逆时针旋转 90°
        const tx = -uy
        const ty = ux
        /**
         * 切向力必须**限制幅值**。
         *
         * 原式是 -angleK * delta * dist：dist 很大时（比如窗口被拖到 2000px 外）
         * 力也线性放大，窗口会被甩过头、直接飞到对侧（实测从 -90° 收敛到
         * +90°，正好反了 180°）。
         *
         * 现在按 dist 归一，只保留角度误差本身的作用；再对单个分量的加速度
         * 设上限，保证任何距离下都只是"扭回去"而不是"发射出去"。
         */
        /**
         * 符号推导（这里曾经搞反，导致窗口总是收敛到目标的**反方向**）：
         *   t = (-uy, ux) 是径向的逆时针切线，也就是"角度增大"的方向。
         *   delta = current - restAngle 为正，说明当前角度偏大，需要**减小**角度，
         *   即沿 -t 方向施力 → 系数必须为负 → `+angleK * delta` 配上 `-t`，
         *   等价于 `tangential = -angleK * delta * ...` 再乘到 `tx (= +(-uy))`。
         *
         * 之前写成 `fx += tx * (-angleK*delta)`，等于"越偏越往外转"，
         * 实测每个方向都稳定停在目标 +180° 处。
         */
        const MAX_TANGENTIAL_ACC = 900
        const raw = angleK * delta * dist * 60 * gate
        const tangential = Math.max(-MAX_TANGENTIAL_ACC, Math.min(MAX_TANGENTIAL_ACC, raw))
        fx += tx * tangential
        fy += ty * tangential
        }
      }

      /**
       * 施加力。
       *
       * fx/fy 是「a 应受的力」：距离偏远时它指向 b（把 a 拉过去）。
       * 所以：
       * - a 直接用 fx/fy；
       * - b 用**相反方向**，但不是简单的 -fx —— 必须先按 b 指向 a 的单位向量
       *   重新算，否则弹簧一端被拉向另一端、另一端却被推远（早期就是这里
       *   导致窗口越拉越远）。
       */
      if (!a.held) {
        const acc = force.get(a.id)
        acc.x += fx
        acc.y += fy
      }
      if (!b.held) {
        const acc = force.get(b.id)
        // b 受的力与 a 等大反向：直接取负即可，因为作用力与反作用力同轴。
        acc.x -= fx
        acc.y -= fy
      }
    }

    // 每帧重置碰撞标记；本次 tick 里真正接触到的会被置位。
    for (const body of bodies) body.pinnedByCollision = false
    /** 本帧需要分离的配对；积分之后统一硬解。 */
    const pendingCollisions = []

    /**
     * ---- 2. 碰撞（只对没有连线的配对）----
     *
     * 这一阶段只记录「需要分离」，真正的位移在积分之后作为**硬约束**执行——
     * 碰撞高于一切：既不能被锚点拽回，也不能被弹簧抵消。
     */
    if (bodies.length <= 64) {
      const cellSize = Math.max(320, ...bodies.map((body) => Math.max(body.w, body.h)))
      const { grid, key } = this.buildGrid(cellSize)
      const seen = new Set()
      for (const [cell, bucket] of grid) {
        const [cx, cy] = cell.split(',').map(Number)
        for (let dx = -1; dx <= 1; dx += 1) {
          for (let dy = -1; dy <= 1; dy += 1) {
            const neighbor = grid.get(key(cx + dx, cy + dy))
            if (!neighbor) continue
            for (const a of bucket) {
              for (const b of neighbor) {
                if (a === b) continue
                const pairKey = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`
                if (seen.has(pairKey)) continue
                seen.add(pairKey)
                /**
                 * 碰撞对所有窗口生效，**包括主会话卡片**。
                 *
                 * 早期把「有连线的配对」排除在碰撞之外（让弹簧独自负责），结果
                 * 主会话卡片之间永远叠在一起、也无法撞开产物窗——用户看到的
                 * 就是「只有产物窗会撞」。
                 *
                 * 现在碰撞高于一切：只要两个矩形重叠就分离。弹簧负责距离，
                 * 碰撞负责不重叠，两者同时作用，由硬解保证结果一定不重叠。
                 */
                /**
                 * 拖动中的窗口**也参与碰撞**。
                 *
                 * 之前这里 `if (a.held || b.held) continue`，而用户能主动制造
                 * 重叠的唯一方式就是拖动——等于碰撞永远不生效。正确语义是：
                 * 被拖的那个窗口不位移（用户的手在控制它），**但另一个必须让开**。
                 */
                pendingCollisions.push({ a, b })
              }
            }
          }
        }
      }
    }

    /**
     * ---- 3. 卡片的位置锚点 ----
     *
     * 卡片是根节点，必须守住自己的位置：它被产物窗拽着走会让整个画布漂移。
     * 所以这里用**硬约束**而不是弹簧——每帧直接把位置钉回锚点，只保留极小
     * 的位移余量供"被拽的一瞬间"有点手感。
     *
     * 早期写成 (anchor - pos) * 0.02 的弹簧力，结果和产物窗的弹簧形成拉锯：
     * 卡片被拉到 37px、窗口停在 862px，距离永远收不到 400（就是实测那个
     * 「一直震荡、距离不变」的现象）。
     */
    for (const body of bodies) {
      if (body.kind !== 'card' || body.held) continue
      /**
       * 卡片归位，但**不能和碰撞对抗**。
       *
       * 之前每帧硬钉 0.55，碰撞刚推开一点就被拽回原位，两张卡片永远完全
       * 重叠（实测重叠 200px 纹丝不动，用户看到的就是"窗口直接折叠"）。
       *
       * 现在：推力还在时（pin 标志由碰撞设置）先不归位，让它们真正分开；
       * 一旦分开、没有接触，再用较强的系数把卡片慢慢带回锚点。
       */
      if (body.pinnedByCollision) {
        body.vx *= 0.6
        body.vy *= 0.6
        continue
      }
      const pull = 0.12
      body.x += (body.anchorX - body.x) * pull
      body.y += (body.anchorY - body.y) * pull
      body.vx *= 0.5
      body.vy *= 0.5
    }

    /**
     * 记录积分前的位置，用于**扫掠检测**。
     *
     * 高速移动时，一帧就可能从对方一侧跳到另一侧：积分后检测会发现"完全不
     * 重叠"，于是漏检、下一帧又穿回来，表现为「极短时间的重叠」。
     * 用运动前后围成的包围盒一起参与检测，就能抓住这种穿透。
     */
    const previous = new Map()
    for (const body of bodies) previous.set(body.id, { x: body.x, y: body.y })

    // ---- 4. 积分 ----
    let maxSpeed = 0
    for (const body of bodies) {
      if (body.held) {
        body.vx = 0
        body.vy = 0
        continue
      }
      /**
       * 半隐式欧拉。
       *
       * 这里把「力」直接当**加速度**用：v += a·dt，再 x += v·dt。
       * `acc` 的数量级是按像素/秒²调的，所以 dt 只出现一次——
       * 早期写成 v += a·dt 之后又 x += v·dt·dt，等于把位移二次缩小，
       * 表现为「力一直存在但窗口几乎不动」。
       */
      const acc = force.get(body.id)
      body.vx = (body.vx + acc.x * dt) * friction
      body.vy = (body.vy + acc.y * dt) * friction
      const speed = Math.hypot(body.vx, body.vy)
      if (speed > maxV) {
        body.vx = (body.vx / speed) * maxV
        body.vy = (body.vy / speed) * maxV
      }
      // 单帧位移上限：偏差极大时也不会一帧跳过去（视觉上是"弹"回来而不是瞬移）。
      const maxStep = 60
      const stepX = Math.max(-maxStep, Math.min(maxStep, body.vx * dt))
      const stepY = Math.max(-maxStep, Math.min(maxStep, body.vy * dt))
      body.x += stepX
      body.y += stepY
      if (Math.hypot(body.vx, body.vy) > maxSpeed) maxSpeed = Math.hypot(body.vx, body.vy)
    }

    /**
     * ---- 5. 碰撞硬解 ----
     *
     * 放在积分之后、迭代若干轮：直接把重叠推到零，而不是给一点速度等它慢慢
     * 分开。理由：速度会被摩擦和锚点吃掉（实测每帧挪 0.1px，看起来就是
     * 「撞不开、直接叠住」）。位移解算则一两帧就能分开。
     *
     * 同时把被推开的**卡片锚点一起推走**——否则下一帧锚点又把它拽回去，
     * 形成周而复始的拉锯。
     */
    /**
     * 扫掠补检：把「上一帧位置」与「当前位置」的并集当作碰撞盒再查一遍。
     *
     * 只对速度明显的质点做，避免静止时无谓开销。
     */
    for (const body of bodies) {
      const prev = previous.get(body.id)
      if (!prev) continue
      if (Math.hypot(body.x - prev.x, body.y - prev.y) < 6) continue
      body.sweptX = Math.min(prev.x, body.x)
      body.sweptY = Math.min(prev.y, body.y)
      body.sweptW = body.w + Math.abs(body.x - prev.x)
      body.sweptH = body.h + Math.abs(body.y - prev.y)
    }
    for (const body of bodies) {
      if (body.sweptW === undefined) continue
      for (const other of bodies) {
        if (body === other) continue
        if (body.id > other.id) continue
        // 用扫掠盒去撞对方的当前盒
        const ax0 = body.sweptX
        const ay0 = body.sweptY
        const ax1 = ax0 + body.sweptW
        const ay1 = ay0 + body.sweptH
        const bx0 = other.x
        const by0 = other.y
        const bx1 = bx0 + other.w
        const by1 = by0 + other.h
        if (ax1 <= bx0 || bx1 <= ax0 || ay1 <= by0 || by1 <= ay0) continue
        const exists = pendingCollisions.some(
          (pair) =>
            (pair.a === body && pair.b === other) || (pair.a === other && pair.b === body),
        )
        if (!exists) pendingCollisions.push({ a: body, b: other })
      }
    }

    let solvedAny = false
    for (let iteration = 0; iteration < 8; iteration += 1) {
      let moved = false
      for (const { a, b } of pendingCollisions) {
        if (this.separateHard(a, b)) moved = true
      }
      if (!moved) break
      solvedAny = true
    }
    if (solvedAny) {
      for (const body of bodies) {
        if (!body.pinnedByCollision) continue
        // 锚点跟随被推开的卡片，避免下一帧又被拽回重叠位置。
        if (body.kind === 'card' && !body.held) {
          body.anchorX = body.x
          body.anchorY = body.y
        }
        /**
         * 碰撞解算把速度清零，但**不能因此判定系统静止**。
         *
         * 之前这里写 maxSpeed = 0，于是只要有碰撞，本帧就判为休眠、rAF 循环
         * 立刻停掉——弹簧再也没机会把窗口拉回自然距离（实测只跑了 1 帧，
         * 距离停在 566 永远不动）。
         *
         * 现在保留一个「还需要继续解算」的信号，让循环至少再跑几帧；
         * 真正的静止由后面的速度阈值判断。
         */
        body.vx = 0
        body.vy = 0
      }
      /**
       * 碰撞解算之后的速度清零不能等同于"系统静止"。
       *
       * 但也不能因为"这帧发生过碰撞"就一直唤醒：拥挤时每帧都有轻微接触，
       * rAF 永不停机、画面持续细微抖动（用户看到的多窗口震荡）。
       *
       * 判据用**连续帧的总位移**：连续若干帧几乎不动就休眠，与是否发生过
       * 碰撞无关。阈值放宽到 3px，避免弹簧的亚像素微调永远达不到静止。
       */
      this.lastSettlePos = this.lastSettlePos ?? new Map()
      let totalMove = 0
      for (const body of bodies) {
        const prev = this.lastSettlePos.get(body.id)
        if (prev) totalMove += Math.hypot(body.x - prev.x, body.y - prev.y)
      }
      this.lastSettlePos = new Map(bodies.map((body) => [body.id, { x: body.x, y: body.y }]))
      this.stillFrames = totalMove < 3 ? (this.stillFrames ?? 0) + 1 : 0
      /**
       * 连续 10 帧几乎不动 → 判定稳定，**直接休眠**。
       *
       * 这里必须 return false 而不是继续往下走：下面的判据是 maxSpeed，
       * 而碰撞解算刚把速度清零/重置，maxSpeed 不可靠；continue 下去会被
       * 弹簧残留速度判成"还在动"，于是永不休眠（实测 stillFrames 涨到 637
       * 仍 awake=true，多窗口持续抖动）。
       */
      if (this.stillFrames >= 10) {
        this.awake = false
        this.wakeFrames = 0
        return false
      }
      this.awake = true
      return true
    } else {
      this.settleFrames = 0
    }

    /**
     * 唤醒后的**保活帧**。
     *
     * 刚被唤醒（新窗口出现、拖动结束）时，弹簧力还没积累成速度，
     * maxSpeed 仍是 0 —— 如果直接按速度阈值判休眠，循环会在第一帧就退出，
     * 窗口从此永远停在错误位置（实测「窗口不回到自然距离」就是这个）。
     *
     * 所以唤醒后至少跑 20 帧，让力有时间变成位移。
     */
    this.wakeFrames = (this.wakeFrames ?? 0) + 1
    const keepAlive = this.wakeFrames < 20

    this.awake = keepAlive || maxSpeed > sleepV || bodies.some((body) => body.held)
    if (!this.awake) this.wakeFrames = 0
    return this.awake
  }

  /** 外部唤醒：同步约束变化后调用，重置保活计数。 */
  wake() {
    this.awake = true
    this.wakeFrames = 0
    this.settleFrames = 0
  }

  /**
   * 硬碰撞分离：把矩形重叠**直接推到零**。
   *
   * 这是「碰撞高于一切」的实现点：
   * - 用位移而不是速度解算，不受摩擦/锚点影响；
   * - 沿重叠较浅的轴分离，位移最小；
   * - 各让一半（一方被 held 时另一方承担全部）。
   *
   * @returns 是否真的移动过（用于外层提前结束迭代）。
   */
  separateHard(a, b) {
    const overlapX = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
    const overlapY = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
    if (overlapX <= 0 || overlapY <= 0) return false

    // 浅轴优先：位移最小、视觉最自然。
    const axis = overlapX < overlapY ? 'x' : 'y'
    const depth = axis === 'x' ? overlapX : overlapY
    // 多加一点点，避免浮点误差让两者停在"刚好相切"又被判定重叠。
    const total = depth + 0.5

    /**
     * 份额分配：被拖的一端不动（手在控制），另一端承担全部位移。
     *
     * 先分离到"刚好不重叠"（total 含 0.5px 余量），保证即使高速穿入也能在
     * 一帧内彻底分开，不会出现"贴着走"的粘滞。
     */
    const aFixed = a.held
    const bFixed = b.held
    const aShare = aFixed ? 0 : bFixed ? 1 : 0.5
    const bShare = bFixed ? 0 : aFixed ? 1 : 0.5

    /**
     * 推开方向：按"从哪边进来"判断，而不是中心相对位置。
     *
     * 高速穿入时中心可能已经越过对方，用中心比较会得出反方向，静止端被
     * 往同向推走、窗口直接穿过。这里用**进入深度**：
     *   a 从左边撞进来 → a 的右边界越过 b 的左边界 → 深度 = a.x1 - b.x0
     * 深度较小的那一侧，就是它进来的方向，沿反方向推回去。
     */
    let dir
    if (axis === 'x') {
      const fromLeft = a.x + a.w - b.x // 从左侧进入的深度
      const fromRight = b.x + b.w - a.x // 从右侧进入的深度
      dir = fromLeft < fromRight ? -1 : 1
      if (aShare) a.x += dir * total * aShare
      if (bShare) b.x -= dir * total * bShare
    } else {
      const fromTop = a.y + a.h - b.y
      const fromBottom = b.y + b.h - a.y
      dir = fromTop < fromBottom ? -1 : 1
      if (aShare) a.y += dir * total * aShare
      if (bShare) b.y -= dir * total * bShare
    }

    a.pinnedByCollision = true
    b.pinnedByCollision = true
    return true
  }
}

// 30-canvas-data.js
/**
 * 画布的数据层：会话事件窗 → 可渲染行 / 可渲染产物，以及「当前工作区」判定。
 *
 * 注意事件结构：DSH 的会话事件是 `{ type, seq, time, data }`——
 * 事件的载荷在 `data` 里（`data.message`、`data.name`、`data.arguments`、
 * `data.callId`），顶层的 `event.name` 永远是 undefined。上一版就是这里读错，
 * 所以每个工具行都显示成「工具 · undefined」。
 *
 * 这些函数都是纯函数，不碰 React。
 */

/** 事件载荷：兼容 `{data:{...}}` 与直接平铺两种形状。 */
function payloadOf(event) {
  if (!event) return null
  return event.data && typeof event.data === 'object' ? event.data : event
}

/** 从一个消息的内容块里取纯文本。 */
function textOf(blocks) {
  return (blocks ?? [])
    .filter((block) => block && block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n')
}

/** 从一个消息的内容块里取思考文本。 */
function reasoningOf(blocks) {
  return (blocks ?? [])
    .filter((block) => block && block.type === 'reasoning')
    .map((block) => block.text ?? '')
    .join('\n')
}

/** 会话事件窗 → 可渲染的行（用户 / 思考 / 输出 / 工具一行）。 */
function rowsFromWindow(window) {
  const rows = []
  let live = null
  const flush = () => {
    if (live && (live.text || live.reasoning)) rows.push(live)
    live = null
  }
  for (const entry of window.entries) {
    if (entry.type === 'transient') {
      const chunk = entry.event?.data?.chunk
      if (!chunk) continue
      if (!live) live = { kind: 'assistant', text: '', reasoning: '' }
      if (chunk.type === 'text-delta') live.text += chunk.text ?? ''
      else if (chunk.type === 'reasoning-delta') live.reasoning += chunk.text ?? ''
      continue
    }
    const event = entry.event
    const data = payloadOf(event)
    if (!data) continue
    if (event.type === 'user/message') {
      flush()
      const text = textOf(data.message?.content ?? data.content)
      if (text) rows.push({ kind: 'user', text })
    } else if (event.type === 'assistant/message') {
      flush()
      const content = data.message?.content ?? data.content ?? []
      const text = textOf(content)
      const reasoning = reasoningOf(content)
      if (text || reasoning) rows.push({ kind: 'assistant', text, reasoning })
      for (const tool of content.filter((block) => block && block.type === 'tool-call')) {
        rows.push({ kind: 'tool', name: tool.name ?? 'tool' })
      }
    } else if (event.type === 'tool/call') {
      flush()
      rows.push({ kind: 'tool', name: data.label ?? data.name ?? 'tool' })
    }
  }
  flush()
  return rows
}

/** 只认 DSH 自带工具的常见叫法，不猜未知工具。 */
/**
 * 会打开文件窗的工具。
 *
 * `read` 必须在内：用户明确要求「编辑读取过的文件就弹出来」，只认 write/edit
 * 会漏掉所有纯读取（实测读了好几个文件，一个窗口都没出现）。
 */
const FILE_TOOLS = new Set(['write', 'edit', 'read'])
const SHELL_TOOLS = new Set(['bash'])

/** 工具参数是模型产出的 JSON 字符串，可能不完整。 */
function parseArgs(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  try {
    const parsed = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null ? parsed : null
  } catch {
    return null
  }
}

/**
 * 会话事件窗 → 常驻产物。
 *
 * 与上一版的根本区别：**不再是一次性窗口**。
 *
 * - **终端窗**：每个会话固定一个，累积所有命令与输出，可向上翻看；
 * - **文件窗**：**一个文件一个窗口**，同一文件的多次读/写/编辑累积在同一窗里；
 * - 产物不再按 TTL 消失，只能由用户手动关闭。
 *
 * 返回的是「该会话当前的全部常驻产物」，画布据此增删窗口。
 *
 * @param window - 会话事件窗。
 * @param sinceTime - 只考虑这个时刻之后的调用（画布打开时刻），防历史回闪。
 *   传 `null` 表示不过滤时间（默认行为）。
 * @returns 产物数组，每项带 `key`（稳定身份）与 `entries`（累积内容）。
 */
function artifactsFromWindow(window, sinceTime) {
  const terminals = new Map() // callId -> entry
  const commands = [] // 有序命令列表（终端窗累积）
  const files = new Map() // path -> { path, entries: [] }
  const callIndex = new Map() // callId -> { kind, path }

  for (const entry of window.entries) {
    if (entry.type !== 'event') continue
    const event = entry.event
    const data = payloadOf(event)
    if (!data) continue

    if (event.type === 'tool/call') {
      const args = parseArgs(data.arguments)
      const callId = String(data.callId ?? '')
      if (!callId) continue
      /**
       * 时间闸门已经**移除**。
       *
       * 原本想用它挡住「画布打开前的历史调用」，但 event.time 是 **Host 的
       * 时间戳**，而 sinceTime 来自浏览器的 Date.now()——两个时钟不同源
       * （时区、NTP 偏差都可能差几分钟）。任何偏差都会把所有**新**事件
       * 误判成历史并丢弃，表现就是「读写文件不弹新窗口」。
       *
       * 正确做法是不比时间，只靠「同一个 callId 只建一次窗 + 用户可手动关闭」
       * 来控制窗口数量；历史窗口最多在首次打开时出现一次，不会反复冒。
       */

      if (SHELL_TOOLS.has(data.name)) {
        const command = typeof args?.command === 'string' ? args.command : ''
        commands.push({ callId, command, output: [], at: event.time ?? Date.now(), done: false })
        callIndex.set(callId, { kind: 'terminal', path: null })
      } else if (FILE_TOOLS.has(data.name)) {
        const path = String(args?.path ?? args?.file_path ?? args?.filename ?? '') || '(unknown)'
        /**
         * read 只有路径没有内容：内容在 tool/result 里（文件正文）。
         * write 有 content；edit 有 old_string/new_string。三种都要能落进窗口。
         */
        const content =
          typeof args?.content === 'string'
            ? args.content
            : typeof args?.new_string === 'string'
              ? args.new_string
              : ''
        const removed = typeof args?.old_string === 'string' ? args.old_string : ''
        let bucket = files.get(path)
        if (!bucket) {
          bucket = { path, entries: [] }
          files.set(path, bucket)
        }
        bucket.entries.push({
          callId,
          kind: data.name,
          lines: content ? content.split('\n') : [],
          removed: removed ? removed.split('\n') : [],
          at: event.time ?? Date.now(),
          done: false,
        })
        callIndex.set(callId, { kind: 'file', path })
      }
      continue
    }

    if (event.type === 'tool/result') {
      const message = data.message ?? {}
      const callId = String(message.toolCallId ?? '')
      if (!callId) continue
      const target = callIndex.get(callId)
      if (!target) continue
      const content = textOf(message.content)
      const errored = message.isError === true
      const result = data.result
      if (target.kind === 'terminal') {
        const command = commands.find((item) => item.callId === callId)
        if (command) {
          command.output = content ? content.split('\n') : []
          if (result?.kind === 'terminal') {
            command.output = [result.stdout && '[stdout]\n' + result.stdout,
              result.stderr && '[stderr]\n' + result.stderr].filter(Boolean).join('\n').split('\n').filter(Boolean)
            command.exitCode = result.exit_code
            command.truncated = result.stdout_truncated || result.stderr_truncated
          }
          command.done = true
          command.errored = errored
          command.finishedAt = event.time ?? Date.now()
        }
      } else {
        const bucket = files.get(target.path)
        const item = bucket?.entries.find((candidate) => candidate.callId === callId)
        if (item) {
          if (result?.diff) {
            const diff = result.diff.split('\n')
            item.lines = diff.filter(line => line.startsWith('+') && !line.startsWith('+++ ')).map(line => line.slice(1))
            item.removed = diff.filter(line => line.startsWith('-') && !line.startsWith('--- ')).map(line => line.slice(1))
          } else if (!item.lines.length && content) item.lines = content.split('\n')
          item.done = true
          item.errored = errored
          item.truncated = result?.diff_truncated
          item.finishedAt = event.time ?? Date.now()
        }
      }
    }
  }

  const result = []

  // ---- 终端窗：一个会话一个，累积全部命令 ----
  if (commands.length > 0) {
    result.push({
      key: 'terminal',
      kind: 'terminal',
      title: 'terminal',
      entries: commands,
    })
  }

  // ---- 文件窗：一个文件一个 ----
  for (const bucket of files.values()) {
    result.push({
      key: `file:${bucket.path}`,
      kind: 'file',
      title: bucket.path,
      entries: bucket.entries,
    })
  }

  return result
}

/**
 * 从「主视图会话」反推当前工作区；主视图看不出来时退到最近活跃会话
 * 所在的工作区，最后退到第一个工作区。
 *
 * @param workspaceSnapshot - useWorkspaces 的快照。
 * @param sessionSnapshot - useSessions 的快照。
 * @returns 当前工作区视图，或 null。
 */
function currentWorkspace(workspaceSnapshot, sessionSnapshot) {
  const items = workspaceSnapshot?.items ?? []
  if (items.length === 0) return null
  for (const id of sessionSnapshot.ids) {
    const row = sessionSnapshot.byId[id]
    if (!row) continue
    if ((row.retainedBy?.mainView ?? 0) > 0) {
      const owner = items.find((item) => item.sessionIds.includes(id))
      if (owner) return owner
    }
  }
  const ordered = [...sessionSnapshot.ids].map((id) => sessionSnapshot.byId[id]).filter(Boolean).sort(byRecency)
  for (const row of ordered) {
    const owner = items.find((item) => item.sessionIds.includes(row.id))
    if (owner) return owner
  }
  return items[0]
}


/**
 * 极简 Markdown → React 元素。
 *
 * 只做会话卡片里真用得上的几种：标题、粗体、行内代码、代码块、列表、链接。
 * 刻意不追求完整 CommonMark——卡片只有几百像素宽，把整段渲染得好看比
 * 支持所有语法更重要。
 *
 * @param text - 原始 markdown 文本。
 * @param h - React.createElement。
 * @returns React 节点数组。
 */
function renderMarkdown(text, h) {
  if (typeof text !== 'string' || text === '') return null
  const out = []
  const lines = text.split('\n')
  let i = 0
  let key = 0

  /** 行内：`code`、**bold**、[text](url)。 */
  const inline = (line) => {
    const nodes = []
    const pattern = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\[[^\]]+\]\([^)\s]+\))/
    let rest = line
    let guard = 0
    while (rest !== '' && guard++ < 200) {
      const match = pattern.exec(rest)
      if (!match) {
        nodes.push(rest)
        break
      }
      if (match.index > 0) nodes.push(rest.slice(0, match.index))
      const token = match[0]
      if (token.startsWith('`')) {
        nodes.push(h('code', { key: `c${key++}`, className: 'zf-md-code' }, token.slice(1, -1)))
      } else if (token.startsWith('**')) {
        nodes.push(h('strong', { key: `b${key++}` }, token.slice(2, -2)))
      } else {
        const label = token.slice(1, token.indexOf(']'))
        const url = token.slice(token.indexOf('(') + 1, -1)
        nodes.push(/^https?:\/\//i.test(url)
          ? h('a', { key: `a${key++}`, href: url, target: '_blank', rel: 'noreferrer noopener', className: 'zf-md-link' }, label)
          : label)
      }
      rest = rest.slice(match.index + token.length)
    }
    return nodes
  }

  while (i < lines.length) {
    const line = lines[i]

    // 代码块
    if (line.trimStart().startsWith('```')) {
      const body = []
      i += 1
      while (i < lines.length && !lines[i].trimStart().startsWith('```')) {
        body.push(lines[i])
        i += 1
      }
      i += 1
      out.push(h('pre', { key: `pre${key++}`, className: 'zf-md-pre' }, h('code', null, body.join('\n'))))
      continue
    }

    // 标题
    const heading = /^(#{1,4})\s+(.*)$/.exec(line)
    if (heading) {
      const level = Math.min(4, heading[1].length)
      out.push(h(`h${level}`, { key: `h${key++}`, className: `zf-md-h zf-md-h${level}` }, inline(heading[2])))
      i += 1
      continue
    }

    // 表格：本行有 |，下一行是分隔行（---|---）
    if (line.includes('|') && /^\s*\|?[\s:-]*-[\s:|-]*\|?\s*$/.test(lines[i + 1] ?? '')) {
      const cellsOf = (row) =>
        row
          .replace(/^\s*\||\|\s*$/g, '')
          .split('|')
          .map((cell) => cell.trim())
      const header = cellsOf(line)
      i += 2
      const body = []
      while (i < lines.length && lines[i].includes('|')) {
        body.push(cellsOf(lines[i]))
        i += 1
      }
      out.push(
        h(
          'div',
          { key: `tbl${key++}`, className: 'zf-md-table-wrap' },
          h(
            'table',
            { className: 'zf-md-table' },
            h('thead', null, h('tr', null, header.map((cellText, ci) => h('th', { key: ci }, inline(cellText))))),
            h(
              'tbody',
              null,
              body.map((row, ri) =>
                h(
                  'tr',
                  { key: ri },
                  row.map((cellText, ci) => h('td', { key: ci }, inline(cellText))),
                ),
              ),
            ),
          ),
        ),
      )
      continue
    }

    // 无序列表
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line)
    if (bullet) {
      const items = []
      while (i < lines.length) {
        const next = /^\s*[-*+]\s+(.*)$/.exec(lines[i])
        if (!next) break
        items.push(h('li', { key: `li${key++}` }, inline(next[1])))
        i += 1
      }
      out.push(h('ul', { key: `ul${key++}`, className: 'zf-md-ul' }, items))
      continue
    }

    // 有序列表
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line)
    if (numbered) {
      const items = []
      while (i < lines.length) {
        const next = /^\s*\d+[.)]\s+(.*)$/.exec(lines[i])
        if (!next) break
        items.push(h('li', { key: `oli${key++}` }, inline(next[1])))
        i += 1
      }
      out.push(h('ol', { key: `ol${key++}`, className: 'zf-md-ol' }, items))
      continue
    }

    // 空行
    if (line.trim() === '') {
      i += 1
      continue
    }

    // 普通段落：把连续非空行并成一段
    const para = []
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !lines[i].trimStart().startsWith('```') &&
      !(lines[i].includes('|') && /^\s*\|?[\s:-]*-[\s:|-]*\|?\s*$/.test(lines[i + 1] ?? ''))
    ) {
      para.push(lines[i])
      i += 1
    }
    out.push(h('p', { key: `p${key++}`, className: 'zf-md-p' }, inline(para.join('\n'))))
  }
  return out
}

// 32-card.js
/**
 * 会话卡片。
 *
 * 交互边界（每一处都是踩过的坑）：
 * - 拖动只认标题栏；卡片身体要正常滚动、正常选中文字；
 * - 右下角有缩放手柄，尺寸按会话记住；
 * - **卡片内的滚轮不冒泡**：否则滚消息会顺带缩放画布；
 * - 入场动画不能碰 transform，否则会盖掉定位（之前所有卡都堆在左上角）。
 *
 * `expanded` 为 false 时只画标题栏，**不 retain 会话**。
 */

/**
 * 卡片拖动：直接改 DOM transform，拖拽过程不触发整张画布重渲染。
 *
 * 关键：指针位移是**屏幕像素**，卡片坐标是**世界坐标**，画布缩放后两者
 * 差一个 zoom 倍率。不除掉就会「不跟手」——缩得越小，手和卡片偏得越远。
 */
function startCardDrag(cardEl, event, base, zoom, onEnd, onLiveMove) {
  if (event.button !== 0) return
  if (event.target?.closest?.('[data-zf-nodrag]')) return
  event.stopPropagation()
  event.preventDefault()
  cardEl.classList.add('is-dragging')
  cardEl.setPointerCapture?.(event.pointerId)
  const startX = event.clientX
  const startY = event.clientY
  const scale = zoom > 0 ? zoom : 1
  let latest = { x: base.x, y: base.y }
  let frame = 0
  const paint = () => {
    frame = 0
    // 拖动时轻微抬起（scale 1.02），给"拿起来了"的手感。
    cardEl.style.transform = `translate3d(${latest.x}px, ${latest.y}px, 0) scale(1.02)`
    /**
     * 把位置喂给物理世界——**这是连线的唯一数据源**。
     *
     * 物理循环的 paintBodies 会读质点的实时坐标重绘两端，所以这里不需要
     * 也不应该再自己写 path（早期双写导致拖动时线脱节、松手才追上）。
     */
    onLiveMove?.(latest)
  }
  /**
   * 拖动时**不再自己更新连线**。
   *
   * P4 之后连线由物理循环的 paintBodies 统一重绘（它读物理质点的实时坐标）。
   * 这里再写一次就成了双写：两边用的坐标源不同（dataset 缓存 vs 物理真值），
   * 必然打架——之前"拖动时线脱节、一秒后才追上"正是这个原因。
   *
   * 现在只需要把位置喂给物理世界（onLiveMove），连线自然会跟。
   */
  const move = (moveEvent) => {
    latest = {
      x: base.x + (moveEvent.clientX - startX) / scale,
      y: base.y + (moveEvent.clientY - startY) / scale,
    }
    if (!frame) frame = requestAnimationFrame(paint)
  }
  const up = () => {
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
    if (frame) cancelAnimationFrame(frame)
    // 松手：先落回原位（scale 1），带一点回弹过渡，再交回 React 接管坐标。
    cardEl.classList.remove('is-dragging')
    cardEl.classList.add('is-settling')
    cardEl.style.transform = `translate3d(${latest.x}px, ${latest.y}px, 0) scale(1)`
    window.setTimeout(() => cardEl.classList.remove('is-settling'), 220)
    onEnd(latest)
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
}

/** 右下角缩放：同样换算成世界坐标，松手再落盘。 */
function startCardResize(cardEl, event, base, zoom, onEnd) {
  if (event.button !== 0) return
  event.stopPropagation()
  event.preventDefault()
  cardEl.setPointerCapture?.(event.pointerId)
  const startX = event.clientX
  const startY = event.clientY
  const scale = zoom > 0 ? zoom : 1
  let latest = { w: base.w, h: base.h }
  const apply = () => {
    cardEl.style.width = `${latest.w}px`
    cardEl.style.height = `${latest.h}px`
  }
  const move = (moveEvent) => {
    latest = {
      w: Math.max(220, base.w + (moveEvent.clientX - startX) / scale),
      h: Math.max(140, base.h + (moveEvent.clientY - startY) / scale),
    }
    apply()
  }
  const up = () => {
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
    apply()
    onEnd(latest)
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
}

/** 一张会话卡片。 */
function SessionCard({ ctx, node, pos, t, expanded, size, zoom, gate, selected, initialDraft, onDraft, onToggle, onDragEnd, onDragLive, onResize, onArtifacts, onOpen, onHide }) {
  const row = node.row
  const cardRef = React.useRef(null)
  const bodyRef = React.useRef(null)
  const activityHost = React.useRef(null)
  const activityLine = React.useRef(null)
  const [live, setLive] = React.useState(null)
  const [draft, setDraft] = React.useState(initialDraft ?? '')
  const updateDraft = React.useCallback((value) => {
    setDraft(value)
    onDraft?.(row.id, value)
  }, [onDraft, row.id])
  const [busy, setBusy] = React.useState(false)
  const [sendError, setSendError] = React.useState('')
  const isChild = row.parentId !== undefined
  const activity = live?.snapshot?.activity
  const hasActivity = Boolean(expanded && activity)
  React.useEffect(() => {
    if (!hasActivity || !activityHost.current) return
    const line = ctx.get('activity')?.()
    if (!line) return
    activityLine.current = line
    activityHost.current.append(line.node)
    return () => {
      line.dispose()
      line.node.remove()
      activityLine.current = null
    }
  }, [ctx, hasActivity])
  React.useEffect(() => {
    if (hasActivity) activityLine.current?.update(activity.task, activity.mode)
  }, [activity, hasActivity])

  /**
   * 无论卡片是否展开，都要 retain 会话。
   *
   * 早期这里 `if (!expanded) { setLive(null); return }`，于是收起的卡片不再
   * 订阅事件流、也就**不会上报任何产物**——新窗口永远不出现。
   *
   * 但「展开」只影响**渲染多少内容**，不应影响「是否在监听」。现在所有卡片
   * 都订阅，只是展开时才渲染消息流（见下面的 rows 使用处）。
   * 开销上可接受：liveCards 上限控制的是渲染，订阅本身只是一次事件回调。
   */
  React.useEffect(() => {
    const sessions = ctx.get('sessions')
    if (!sessions) return
    let ref
    try {
      ref = sessions.retain(row.id, { source: 'gateway', expanded })
    } catch (error) {
      setLive({ error: String(error?.message ?? error) })
      return
    }
    let alive = true
    const publish = () => {
      if (!alive) return
      try {
        setLive({ window: ref.binding.eventSource.getSnapshot(), snapshot: ref.binding.session.getSnapshot() })
      } catch (error) {
        setLive({ error: String(error?.message ?? error) })
      }
    }
    const offs = []
    ref.ready
      .then(() => {
        if (!alive) return
        offs.push(ref.binding.eventSource.subscribe(publish))
        offs.push(ref.binding.session.subscribe(publish))
        publish()
      })
      .catch((error) => {
        if (alive) setLive({ error: String(error?.message ?? error) })
      })
    return () => {
      alive = false
      for (const off of offs) {
        try {
          off()
        } catch {}
      }
      try {
        ref.release()
      } catch {}
    }
  }, [expanded, ctx, row.id])

  // 只有展开时才计算消息行；收起时省掉这部分开销。
  const rows = React.useMemo(
    () => (expanded && live?.window ? rowsFromWindow(live.window) : []),
    [expanded, live?.window],
  )

  const artifactJournal = live?.window?.artifactJournal ?? live?.window
  React.useEffect(() => {
    if (!onArtifacts || !artifactJournal) return
    onArtifacts(row.id, artifactsFromWindow(artifactJournal, gate))
  }, [artifactJournal, onArtifacts, row.id, gate])

  React.useEffect(() => {
    const el = bodyRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [rows.length])

  const submit = React.useCallback(() => {
    const text = draft.trim()
    if (!text || busy) return
    const binding = ctx.get('sessions')?.binding?.(row.id)
    if (!binding) return
    setBusy(true)
    setSendError('')
    updateDraft('')
    const mode = live?.snapshot?.running ? 'steer' : 'queue'
    binding.session
      .prompt([{ type: 'text', text }], mode)
      .then((result) => {
        if (result && result.ok === false) updateDraft(text)
      })
      .catch(error => {
        updateDraft(text)
        setSendError(String(error?.message ?? error))
      })
      .finally(() => setBusy(false))
  }, [draft, busy, ctx, row.id, live?.snapshot?.running, updateDraft])

  const statusColor = live?.error
    ? 'var(--dsw-alias-state-error-primary)'
    : live?.snapshot?.running || row.running
      ? 'var(--dsw-alias-state-success-primary)'
      : 'var(--dsw-alias-state-idle-primary)'

  const width = size?.w ?? node.w
  const height = expanded ? (size?.h ?? node.h) : 42

  // 展开/收起时给高度一条过渡：只对这一张卡生效，同时展开数量本就有上限，
  // 所以不会出现整屏卡片同时做布局动画的掉帧风险。
  const prevExpanded = React.useRef(expanded)
  React.useEffect(() => {
    if (prevExpanded.current === expanded) return
    prevExpanded.current = expanded
    const el = cardRef.current
    if (!el) return
    el.classList.add('is-resizing-height')
    const timer = window.setTimeout(() => el.classList.remove('is-resizing-height'), 240)
    return () => window.clearTimeout(timer)
  }, [expanded])

  return React.createElement(
    'div',
    {
      ref: cardRef,
      className: `zf-card${isChild ? ' zf-card-child' : ''}${expanded ? ' is-expanded' : ''}`,
      style: {
        position: 'absolute',
        left: 0,
        top: 0,
        width,
        height,
        transform: `translate3d(${pos.x}px, ${pos.y}px, 0)`,
      },
      'data-zf-session': row.id,
      'data-canvas-selected': selected || undefined,
    },
    React.createElement(
      'header',
      {
        className: 'zf-card-head zf-drag-handle',
        tabIndex: 0,
        onPointerDown: (event) =>
          cardRef.current &&
            startCardDrag(
              cardRef.current,
              event,
              pos,
              zoom,
              (end) => onDragEnd(row.id, end),
              (live) => onDragLive?.(row.id, live),
            ),
      },
      React.createElement('span', {
        className: `zf-dot${live?.snapshot?.running || row.running ? ' is-running' : ''}`,
        style: { background: statusColor, color: statusColor },
      }),
      React.createElement('span', { className: 'zf-card-title', title: row.displayTitle }, row.displayTitle || t('card.blank')),
      row.blank ? React.createElement('span', { className: 'zf-card-tag' }, t('card.blank')) : null,
      React.createElement(
        'button',
        {
          className: 'zf-icon-btn',
          type: 'button',
          'data-zf-nodrag': 'true',
          title: expanded ? t('card.collapse') : t('card.expand'),
          onClick: () => onToggle(row.id),
        },
        expanded ? '▾' : '▸',
      ),
      React.createElement(
        'button',
        { className: 'zf-icon-btn', type: 'button', 'data-zf-nodrag': 'true', title: t('canvas.open'), onClick: () => onOpen(row.id) },
        '↗',
      ),
      React.createElement(
        'button',
        {
          className: 'zf-icon-btn zf-icon-close',
          type: 'button',
          'data-zf-nodrag': 'true',
          title: t('card.hide'),
          onClick: () => onHide?.(row.id),
        },
        '✕',
      ),
    ),
    expanded
      ? React.createElement(
          'div',
          { className: 'zf-card-body', ref: bodyRef },
          live === null
            ? React.createElement('p', { className: 'zf-hint' }, t('card.loading'))
            : live.error
              ? React.createElement('p', { className: 'zf-hint zf-error' }, t('card.error'))
              : rows.length === 0
                ? React.createElement('p', { className: 'zf-hint' }, '—')
                : rows.slice(-40).map((item, index) =>
                    React.createElement(
                      'div',
                      { key: index, className: `zf-row zf-row-${item.kind}` },
                      item.reasoning
                        ? React.createElement(
                            'details',
                            { className: 'zf-reasoning' },
                            React.createElement('summary', null, t('card.thinking')),
                            React.createElement('p', null, item.reasoning),
                          )
                        : null,
                      item.kind === 'tool'
                        ? React.createElement('span', { className: 'zf-tool-line' }, `${t('card.tool')} · ${item.name}`)
                        : null,
                      item.text
                        ? item.kind === 'user'
                          ? React.createElement('p', { className: 'zf-text' }, item.text)
                          : React.createElement(
                              'div',
                              { className: 'zf-text zf-md' },
                              renderMarkdown(item.text, React.createElement),
                            )
                        : null,
                    ),
                  ),
          hasActivity ? React.createElement('div', { ref: activityHost }) : null,
        )
      : null,
    expanded
      ? React.createElement(
          'footer',
          { className: 'zf-card-foot', 'data-zf-nodrag': 'true' },
          sendError ? React.createElement('p', { className: 'zf-send-error', role: 'alert' }, sendError) : null,
          // 一体化输入面板：发送按钮**嵌在**输入框内部右侧，共用一块底。
          React.createElement(
            'div',
            { className: 'zf-composer' },
            React.createElement('textarea', {
              className: 'zf-composer-field',
              value: draft,
              rows: 1,
              placeholder: t('card.placeholder'),
              ref: (el) => {
                if (!el) return
                // 高度自适应：先归零再按内容撑开，最多 5 行。
                el.style.height = 'auto'
                const line = 18
                el.style.height = `${Math.min(line * 5, Math.max(line, el.scrollHeight))}px`
              },
              onChange: (event) => {
                updateDraft(event.target.value)
                const el = event.target
                el.style.height = 'auto'
                const line = 18
                el.style.height = `${Math.min(line * 5, Math.max(line, el.scrollHeight))}px`
              },
              onKeyDown: (event) => {
                // Enter 发送，Shift+Enter 换行。
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  submit()
                }
              },
              maxLength: 16000,
            }),
            live?.snapshot?.running
              ? React.createElement(
                  'button',
                  {
                    className: 'zf-composer-action is-stop',
                    type: 'button',
                    title: t('card.stop'),
                    onClick: () => ctx.get('sessions')?.binding?.(row.id)?.session.cancel().catch(() => {}),
                  },
                  '■',
                )
              : React.createElement(
                  'button',
                  {
                    className: 'zf-composer-action',
                    type: 'button',
                    title: busy ? t('card.sending') : t('card.send'),
                    disabled: busy || draft.trim() === '',
                    onClick: submit,
                  },
                  '↑',
                ),
          ),
          React.createElement(
            'details', { className: 'zf-model-picker' },
            React.createElement('summary', null, live?.snapshot?.model?.model ?? t('card.model')),
            React.createElement('div', { className: 'zf-model-choices' },
              [{ label: t('card.model'), options: null }, ...(ctx.get('models')?.choices() ?? [])].map(({ label, options }) =>
                React.createElement('button', {
                  key: options ? options.provider_id + ':' + options.model : '',
                  className: 'zf-model-btn', type: 'button',
                  onClick: event => {
                    ctx.get('models')?.select(row.id, options)
                    event.currentTarget.closest('details').open = false
                  },
                }, label),
              ),
            ),
          ),
        )
      : null,
    expanded
      ? React.createElement('div', {
          className: 'zf-resize',
          'data-zf-nodrag': 'true',
          onPointerDown: (event) =>
            cardRef.current && startCardResize(cardRef.current, event, { w: width, h: height }, zoom, (end) => onResize(row.id, end)),
        })
      : null,
  )
}

// 34-windows.js
/**
 * 常驻浮动窗：终端窗与文件窗。
 *
 * 与上一版最大的区别是**不那么快消失**：
 * - 终端窗累积该会话所有命令与输出，可向上翻看历史；
 * - 文件窗**一个文件一个**，同一文件的多次读写累积在同一窗里；
 * - 只有用户点 ✕ 才会关，关了之后再操作会带着历史重新出现。
 */

/** 终端窗：累积所有命令。 */
function TerminalBody({ entries, t, lineLimit }) {
  const bodyRef = React.useRef(null)
  const stickRef = React.useRef(true)

  // 新内容进来时贴底；但用户手动上翻后不抢滚动位置。
  React.useEffect(() => {
    const el = bodyRef.current
    if (!el || !stickRef.current) return
    el.scrollTop = el.scrollHeight
  }, [entries])

  return React.createElement(
    'div',
    {
      className: 'zf-artifact-body',
      ref: bodyRef,
      onScroll: (event) => {
        const el = event.currentTarget
        stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
      },
    },
    entries.map((entry, index) =>
      React.createElement(
        'div',
        { key: entry.callId ?? index, className: 'zf-term-block' },
        React.createElement(
          'div',
          { className: entry.errored ? 'zf-term-cmd is-error' : 'zf-term-cmd' },
          React.createElement('span', { className: 'zf-term-prompt' }, '$'),
          React.createElement('span', null, entry.command || '(command)'),
        ),
        entry.output.length
          ? React.createElement(
              'pre',
              { className: 'zf-pre zf-term' },
          entry.output.slice(-lineLimit).map((line, lineIndex) =>
                React.createElement('div', { key: lineIndex }, line || ' '),
              ),
            )
          : entry.done
            ? React.createElement('div', { className: 'zf-hint' }, t('window.noOutput'))
            : React.createElement('div', { className: 'zf-hint' }, t('window.running')),
        entry.exitCode != null ? React.createElement('div', { className: 'zf-hint' }, `${t('window.exitCode')} ${entry.exitCode}`) : null,
        entry.truncated || entry.output.length > lineLimit ? React.createElement('div', { className: 'zf-hint' }, t('window.truncated')) : null,
      ),
    ),
  )
}

/** 文件窗：同一文件的多次操作累积展示，最新在上。 */
function FileBody({ entries, t }) {
  const ordered = [...entries].reverse()
  return React.createElement(
    'div',
    { className: 'zf-artifact-body' },
    ordered.map((entry, index) =>
      React.createElement(
        'div',
        { key: entry.callId ?? index, className: 'zf-file-block' },
        React.createElement(
          'div',
          { className: 'zf-file-block-head' },
          React.createElement('span', { className: 'zf-file-op' }, entry.kind),
          entry.errored ? React.createElement('span', { className: 'zf-file-err' }, t('window.failed')) : null,
          !entry.done ? React.createElement('span', { className: 'zf-hint' }, t('window.running')) : null,
        ),
        React.createElement(
          'pre',
          { className: 'zf-pre' },
          entry.removed.map((line, lineIndex) =>
            React.createElement('div', { key: `r${lineIndex}`, className: 'zf-del' }, `- ${line}`),
          ),
          entry.lines.length
            ? entry.lines.slice(0, 120).map((line, lineIndex) =>
                React.createElement('div', { key: `a${lineIndex}`, className: entry.kind === 'read' || entry.errored ? '' : 'zf-add' },
                  entry.kind === 'read' || entry.errored ? line : `+ ${line}`),
              )
            : React.createElement('div', { className: 'zf-hint' }, entry.done ? '—' : '…'),
        ),
        entry.truncated || entry.lines.length > 120 ? React.createElement('div', { className: 'zf-hint' }, t('window.truncated')) : null,
      ),
    ),
  )
}

/**
 * 一个常驻浮动窗（终端或文件）。
 *
 * 拖动时把物理质点标记为 held（位置跟手），松手时由画布重锚定角度基准。
 */
function ArtifactWindow({ item, pos, t, lines, physics, zoom, size, selected, onDrop, onClose, onResize, onWake }) {
  const el = React.useRef(null)
  const width = size?.w ?? CARD.artifact.w
  const height = size?.h ?? CARD.artifact.h

  /**
   * 右下角缩放，与会话卡片同款。
   *
   * 位移按 zoom 换算成世界坐标，否则画布缩放后拖拽会不跟手（卡片那边
   * 踩过同样的坑）。
   */
  const onResizePointerDown = (event) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    const node = el.current
    if (!node) return
    node.setPointerCapture?.(event.pointerId)
    const startX = event.clientX
    const startY = event.clientY
    const scale = zoom > 0 ? zoom : 1
    let latest = { w: width, h: height }
    const apply = () => {
      node.style.width = `${latest.w}px`
      node.style.height = `${latest.h}px`
    }
    const move = (moveEvent) => {
      latest = {
        w: Math.max(220, width + (moveEvent.clientX - startX) / scale),
        h: Math.max(120, height + (moveEvent.clientY - startY) / scale),
      }
      apply()
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      apply()
      onResize?.(item, latest)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  /**
   * 进场：从会话卡片方向轻微飘入。
   *
   * 必须自己驱动 transform —— CSS animation 里的 scale 会覆盖内联的
   * translate3d 定位，所有窗口会瞬间堆到原点（早期踩过的坑）。
   */
  React.useEffect(() => {
    const node = el.current
    if (!node) return
    const base = `translate3d(${pos.x}px, ${pos.y}px, 0)`
    node.style.transition = 'none'
    node.style.transform = `translate3d(${pos.x}px, ${pos.y + 10}px, 0) scale(.96)`
    node.style.opacity = '0'
    void node.offsetWidth
    node.style.transition = 'transform var(--zf-base) var(--zf-ease-in), opacity var(--zf-base) var(--zf-ease-in)'
    node.style.transform = base
    node.style.opacity = '1'
    // 仅在首次挂载时播放
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const onHeadPointerDown = (event) => {
    if (event.button !== 0) return
    if (event.target?.closest?.('[data-zf-nodrag]')) return
    const world = physics?.current
    const body = world?.bodies.get(`art:${item.id}`)
    if (!world || !body) return
    event.preventDefault()
    event.stopPropagation()
    body.held = true
    /**
     * **必须唤醒物理循环**。
     *
     * 循环会在静止后休眠（省 CPU）。休眠时拖动窗口只改了 body 坐标和 DOM，
     * 没有人去更新连线、也没有人跑碰撞——用户看到的就是「拖动产物窗口
     * 线条不跟着动、碰撞也失效」。
     *
     * wake() 负责重置保活计数，onWake 让画布重启 rAF。
     */
    world.wake()
    onWake?.()
    const startX = event.clientX
    const startY = event.clientY
    const baseX = body.x
    const baseY = body.y
    const scale = zoom > 0 ? zoom : 1
    let latest = { x: baseX, y: baseY }
    let frame = 0
    const paint = () => {
      frame = 0
      body.x = latest.x
      body.y = latest.y
      if (el.current) el.current.style.transform = `translate3d(${body.x}px, ${body.y}px, 0)`
      // 拖动期间每一帧都保持唤醒，否则中途再次休眠会断开连线跟随。
      world.awake = true
    }
    const move = (moveEvent) => {
      latest = {
        x: baseX + (moveEvent.clientX - startX) / scale,
        y: baseY + (moveEvent.clientY - startY) / scale,
      }
      world.awake = true
      if (!frame) frame = requestAnimationFrame(paint)
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      if (frame) cancelAnimationFrame(frame)
      body.held = false
      body.vx = 0
      body.vy = 0
      onDrop?.(item, body)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  return React.createElement(
    'div',
    {
      ref: el,
      className: `zf-artifact zf-artifact-${item.kind}`,
      // 供物理循环在同一帧内直接定位窗口 DOM（避免线与本体错位一帧）。
      'data-zf-art': item.id,
      'data-canvas-selected': selected || undefined,
      style: {
        position: 'absolute',
        left: 0,
        top: 0,
        width,
        height,
        transform: `translate3d(${pos.x}px, ${pos.y}px, 0)`,
      },
    },
    React.createElement(
      'header',
      { className: 'zf-artifact-head zf-drag-handle', tabIndex: 0, onPointerDown: onHeadPointerDown },
      React.createElement('span', { className: 'zf-artifact-kind' }, item.kind === 'file' ? t('window.file') : t('window.terminal')),
      React.createElement('code', { className: 'zf-artifact-path' }, item.title),
      React.createElement(
        'button',
        {
          className: 'zf-artifact-close',
          type: 'button',
          'data-zf-nodrag': 'true',
          title: t('window.close'),
          onClick: () => onClose(item),
        },
        '✕',
      ),
    ),
    item.kind === 'terminal'
      ? React.createElement(TerminalBody, { entries: item.entries, t, lineLimit: lines })
      : React.createElement(FileBody, { entries: item.entries, t }),
    React.createElement('div', {
      className: 'zf-resize',
      'data-zf-nodrag': 'true',
      onPointerDown: onResizePointerDown,
    }),
  )
}

/** 审批 / 问询窗：办完即消失，与常驻窗不同。 */
function InteractionWindow({ interaction, pos, t }) {
  const [pending, setPending] = React.useState(false)
  const [custom, setCustom] = React.useState({})
  const [selected, setSelected] = React.useState({})
  const [error, setError] = React.useState('')
  const send = action => {
    setPending(true)
    setError('')
    action().catch(error => {
      setError(String(error?.message ?? error))
      setPending(false)
    })
  }

  if (interaction.kind === 'approval') {
    return React.createElement(
      'div',
      {
        className: 'zf-artifact zf-interaction',
        style: { position: 'absolute', left: 0, top: 0, width: CARD.artifact.w, transform: `translate3d(${pos.x}px, ${pos.y}px, 0)` },
        'data-zf-nodrag': 'true',
      },
      React.createElement(
        'header',
        { className: 'zf-artifact-head' },
        React.createElement('span', null, t('window.approval')),
        React.createElement('code', { className: 'zf-artifact-path' }, interaction.toolName),
      ),
      React.createElement(
        'div',
        { className: 'zf-artifact-body' },
        interaction.reason ? React.createElement('pre', { className: 'zf-pre' }, interaction.reason) : null,
        error ? React.createElement('p', { role: 'alert', className: 'zf-error' }, error) : null,
        React.createElement(
          'div',
          { className: 'zf-actions' },
          React.createElement(
            'button',
            {
              className: 'zf-send',
              type: 'button',
              disabled: pending,
              onClick: () => send(() => interaction.answer('allowed-once')),
            },
            t('window.allow'),
          ),
          React.createElement(
            'button',
            {
              className: 'zf-model-btn',
              type: 'button',
              disabled: pending,
              onClick: () => send(() => interaction.answer('rejected')),
            },
            t('window.reject'),
          ),
        ),
      ),
    )
  }

  const questions = interaction.questions ?? []
  return React.createElement(
    'div',
    {
      className: 'zf-artifact zf-interaction',
      style: { position: 'absolute', left: 0, top: 0, width: CARD.artifact.w + 40, transform: `translate3d(${pos.x}px, ${pos.y}px, 0)` },
      'data-zf-nodrag': 'true',
    },
    React.createElement(
      'header',
      { className: 'zf-artifact-head' },
      React.createElement('span', null, interaction.kind === 'plan-review' ? t('window.plan') : t('window.question')),
    ),
    React.createElement(
      'div',
      { className: 'zf-artifact-body' },
      questions.map((question) =>
        React.createElement(
          'div',
          { key: question.id, className: 'zf-question' },
          React.createElement('p', { className: 'zf-text' }, question.question),
          question.detail ? React.createElement('pre', { className: 'zf-pre' }, question.detail) : null,
          (question.options ?? []).map((option) =>
            React.createElement(
              'button',
              {
                key: option.label,
                type: 'button',
                'aria-pressed': (selected[question.id] ?? []).includes(option.label),
                disabled: pending,
                className: `zf-option${(selected[question.id] ?? []).includes(option.label) ? ' is-on' : ''}`,
                onClick: () =>
                  setSelected((current) => {
                    const chosen = current[question.id] ?? []
                    if (question.multiSelect) {
                      return {
                        ...current,
                        [question.id]: chosen.includes(option.label)
                          ? chosen.filter((label) => label !== option.label)
                          : [...chosen, option.label],
                      }
                    }
                    return { ...current, [question.id]: [option.label] }
                  }),
              },
              interaction.kind === 'plan-review'
                ? t(option.label === 'Approve' ? 'window.approvePlan' : 'window.revisePlan')
                : option.label,
            ),
          ),
          question.multiSelect ? React.createElement('span', { className: 'zf-card-tag' }, t('window.multiselect')) : null,
          React.createElement('input', { className: 'zf-input', value: custom[question.id] ?? '',
            maxLength: 2000, 'aria-label': question.question, placeholder: t('window.other'),
            onChange: (event) => setCustom({ ...custom, [question.id]: event.target.value }) }),
        ),
      ),
      error ? React.createElement('p', { role: 'alert', className: 'zf-error' }, error) : null,
      React.createElement(
        'div',
        { className: 'zf-actions' },
        React.createElement(
          'button',
          {
            className: 'zf-send',
            type: 'button',
            disabled: pending || questions.some(question => !(selected[question.id]?.length || custom[question.id]?.trim())),
            onClick: () => send(() => interaction.answer({
                  answers: questions.map((question) => ({
                    id: question.id,
                    selected: selected[question.id] ?? [],
                    custom: custom[question.id]?.trim() || undefined,
                  })),
                })),
          },
          t('window.submit'),
        ),
        React.createElement('button', { className: 'zf-model-btn', type: 'button', disabled: pending,
          onClick: () => send(interaction.dismiss) }, t('window.reject')),
      ),
    ),
  )
}

// 36-panel.js
/**
 * 画布主面板：占用中央 main 列，**不覆盖左侧边栏**。
 *
 * 交互约定（这一版补齐）：
 * - 画布空白处按住拖动 = 平移画面；
 * - 滚轮 = 缩放（不需要按 Ctrl）；
 * - 卡片只在标题栏按住才移动，避免和画布平移抢手势；
 * - 没有展开的卡片不加载会话历史。
 */
/** 世界层在布局边界外额外留出的空间：给环绕在卡片外的产物窗用。 */
const WORLD_MARGIN = 1280

/**
 * 两个连线图层的固定画布尺寸。
 *
 * 必须是**常量**：一旦随布局变化，SVG 会在会话增删时被重建，重建瞬间
 * path 的 d 还在旧坐标系，表现为横跨屏幕的错误直线。
 *
 * 取一个**够用但不过大**的定值：路径坐标是绝对世界坐标，能画到元素框
 * 外面（靠 overflow: visible）；但过大的 width/height 会让浏览器为图层
 * 分配超大内存、缩放时更卡（曾是缩放掉帧的一部分原因）。
 * 8000 足以覆盖常见布局，超出部分仍靠 overflow 显示。
 */
const LINK_CANVAS = 8000

function CanvasSurface({ ctx, useSessions, useWorkspaces }) {
  const [settings, setSettings] = React.useState(() => settingsStore.getSnapshot())
  React.useEffect(() => settingsStore.subscribe(() => setSettings(settingsStore.getSnapshot())), [])

  const t = ctx.locale.bind(NS)
  const list = useSessions((snapshot) => snapshot)
  const workspaces = useWorkspaces((snapshot) => snapshot)

  const [view, setView] = React.useState(() => {
    const saved = readSavedView()
    return { zoom: saved?.zoom ?? 1, pan: saved?.pan ?? { x: 48, y: 48 } }
  })
  const [manual, setManual] = React.useState(() => readSavedView()?.manual ?? {})
  const [sized, setSized] = React.useState(() => {
    const raw = readSavedView()?.sized ?? {}
    const clean = {}
    for (const [id, value] of Object.entries(raw)) {
      const safe = sanitizeSize(value)
      if (safe) clean[id] = safe
    }
    return clean
  })
  const [expanded, setExpanded] = React.useState(() => new Set(readSavedView()?.expanded ?? []))
  /** 产物窗尺寸：与会话卡片一样按窗口记住。 */
  const [artSized, setArtSized] = React.useState(() => readSavedView()?.artSized ?? {})
  /**
   * 被用户从画布移除的会话。
   *
   * 注意语义：这只影响**画布显示**，不会归档、不会停止会话、不动侧边栏。
   * 用户随时可以在侧边栏重新打开它们；后续有新活动时也会自动回到画布
   * （见下面的复活逻辑）。
   */
  const [hidden, setHidden] = React.useState(() => new Set(readSavedView()?.hidden ?? []))
  const [artifacts, setArtifacts] = React.useState(() => ({ ...runtimeStore.artifacts }))
  /** 手动打开的文件窗内容：{ [key]: { lines, state } }。 */
  const [manualFiles, setManualFiles] = React.useState({})
  const [dialogOpen, setDialogOpen] = React.useState(false)
  const [selected, setSelected] = React.useState(() => new Set())
  const [locatorQuery, setLocatorQuery] = React.useState('')
  const [focusedCard, setFocusedCard] = React.useState(null)
  const hiddenActivity = React.useRef(new Map())
  const pastedDrafts = React.useRef(new Map())
  const updatePastedDraft = React.useCallback((id, text) => {
    if (text) pastedDrafts.current.set(id, text)
    else pastedDrafts.current.delete(id)
  }, [])
  const [frame, setFrame] = React.useState({ w: 1200, h: 800 })
  const [renderView, setRenderView] = React.useState(view)
  const renderViewRef = React.useRef(view)
  const windowedRef = React.useRef(false)
  const updateRenderView = React.useCallback((camera) => {
    if (!windowedRef.current) return
    const previous = renderViewRef.current
    if (Math.hypot(camera.pan.x - previous.pan.x, camera.pan.y - previous.pan.y) < 200 &&
        Math.abs(camera.zoom - previous.zoom) < 0.13) return
    const next = { zoom: camera.zoom, pan: { ...camera.pan } }
    renderViewRef.current = next
    setRenderView(next)
  }, [])
  React.useEffect(() => {
    renderViewRef.current = view
    setRenderView(view)
  }, [view])
  /**
   * 滚轮缩放期间的权威视图值。
   *
   * 缩放直接写 DOM，state 只在停下来后同步；这个 ref 保证连续滚动时
   * 每一步都基于最新值累加，而不是每次从旧的 state 出发。
   */
  const liveViewRef = React.useRef({ zoom: view.zoom, pan: { ...view.pan } })
  React.useEffect(() => {
    /**
     * React 确认后的值回写到权威 ref。
     *
     * 注意这是**单向**的：scroll 期间自己改 ref 并直接写 DOM，停下来才
     * setView；这个 effect 再把最终值确认一次。反过来（每帧读 state）
     * 会重新引入"每格都重渲染"的开销。
     */
    /**
     * React 提交后把值确认到 ref。
     *
     * 这里不能无条件覆盖：如果用户在 setView 之后的 180ms 内又开始缩放，
     * 一次迟到的 render 会用**旧值**覆盖 ref，缩放就会跳。所以只在
     * React 的值确实更新了（比 ref 新）时才写。
     */
    const current = liveViewRef.current
    if (current.zoom !== view.zoom || current.pan.x !== view.pan.x || current.pan.y !== view.pan.y) {
      liveViewRef.current = { zoom: view.zoom, pan: { ...view.pan } }
    }
  }, [view.zoom, view.pan])

  // ---- 物理世界 ----
  /** 当前产物列表的引用副本，供物理同步读取（避免把 syncPhysics 绑到 items 上）。 */
  const artifactItemsRef = React.useRef([])
  const physics = React.useRef(null)
  if (!physics.current) {
    if (!runtimeStore.physics) {
      const world = new PhysicsWorld()
      /**
       * 不再恢复历史连线数据。
       *
       * 恢复的是 localStorage 里的 restLen/restAngle，但它们对应的是**上次
       * 的窗口尺寸与序号**。一旦尺寸或序号变了（比如子代理卡片从 232 改成
       * 600，或序号钳制前留下的大序号），restLen 可能是几千像素——弹簧
       * 会把窗口持续拉向那个距离，表现就是"线越拉越长、横跨屏幕"。
       *
       * 这些关系本来就能从当前布局即时重建（首次摆放时按黄金角算），
       * 不需要持久化。丢掉旧数据即可。
       */
      runtimeStore.physics = world
    }
    physics.current = runtimeStore.physics
  }
  /** 物理算出的坐标；用 state 驱动重渲染，但只在真正移动时更新。 */
  const [positions, setPositions] = React.useState(() => ({ ...runtimeStore.positions }))
  /** 最新物理坐标的引用副本（syncPhysics 落盘时用，避免把它绑到 positions 上）。 */
  const positionsRef = React.useRef(positions)
  React.useEffect(() => {
    positionsRef.current = positions
  }, [positions])
  const rafRef = React.useRef(0)
  const lastTickRef = React.useRef(0)
  /** body id → DOM 节点缓存（每帧直写用，避免每帧 querySelector）。 */
  const nodeCacheRef = React.useRef(new Map())
  /**
   * 实时帧率。
   *
   * 在物理 rAF 里统计（那是唯一常驻的循环）；物理休眠时没有帧循环，
   * 就退化为"空闲"显示，不算低帧率。每 500ms 更新一次 state，
   * 避免为了显示 FPS 本身引入重渲染开销。
   */
  const [fps, setFps] = React.useState(null)

  /**
   * 独立的帧率测量循环。
   *
   * 不能挂在物理 rAF 上：物理静止后会休眠，那个循环就停了，帧率永远算不出来
   * （用户看到的就是"没有帧率显示"）。这里起一条自己的 rAF，只要画布在
   * 就持续测量浏览器整体的帧节奏，与物理是否运行无关。
   */
  React.useEffect(() => {
    let handle = 0
    let frames = 0
    let since = 0
    const measure = (time) => {
      if (since === 0) since = time
      frames += 1
      if (time - since >= 500) {
        setFps(Math.round((frames * 1000) / (time - since)))
        frames = 0
        since = time
      }
      handle = requestAnimationFrame(measure)
    }
    handle = requestAnimationFrame(measure)
    return () => cancelAnimationFrame(handle)
  }, [])

  /** 最新 syncPhysics 的引用（供 effect 调用，规避声明顺序问题）。 */
  const syncPhysicsRef = React.useRef(null)

  /**
   * 把物理结果直接画到 DOM 上。
   *
   * 用 `positions` 之外的一条通路：只查询一次节点并缓存在 ref 里，
   * 每帧只改 `transform` 与 `d`，不触发任何 React 渲染。
   */
  const paintBodies = React.useCallback((world) => {
    const nodes = nodeCacheRef.current
    for (const body of world.bodies.values()) {
      const entry = nodes.get(body.id)
      if (!entry) continue
      const el = entry.el
      if (!el || !el.isConnected) {
        // 节点被重建了：丢掉缓存，让下一次渲染重新登记。
        nodes.delete(body.id)
        continue
      }
      // 用户正在拖的那个由指针控制，不能覆盖。
      if (body.held) continue
      el.style.transform = `translate3d(${body.x}px, ${body.y}px, 0)`
    }

    for (const entry of nodes.values()) {
      if (entry.kind === 'parentLink') {
        const from = world.bodies.get(entry.fromBodyId)
        const to = world.bodies.get(entry.toBodyId)
        if (!from || !to) continue
        const x1 = from.x + from.w / 2
        const y1 = from.y + from.h
        const x2 = to.x + to.w / 2
        const y2 = to.y
        entry.el.setAttribute(
          'd',
          `M ${x1} ${y1} C ${x1} ${(y1 + y2) / 2}, ${x2} ${(y1 + y2) / 2}, ${x2} ${y2}`,
        )
        continue
      }
      if (entry.kind !== 'link') continue
      const el = entry.el
      if (!el || !el.isConnected) continue
      const card = world.bodies.get(entry.cardBodyId)
      const art = world.bodies.get(entry.artBodyId)
      if (!card || !art) continue
      const sx = card.x + card.w / 2
      const sy = card.y + card.h / 2
      const tx = art.x + art.w / 2
      const ty = art.y + art.h / 2
      if (el.tagName === 'path') {
        el.setAttribute('d', `M ${sx} ${sy} L ${tx} ${ty}`)
      } else if (el.tagName === 'circle') {
        el.setAttribute('cx', tx)
        el.setAttribute('cy', ty)
      } else if (el.tagName === 'rect') {
        el.setAttribute('x', tx - 4)
        el.setAttribute('y', ty - 4)
      }
    }
  }, [])

  const startPhysics = React.useCallback(() => {
    if (rafRef.current) return
    const tick = (time) => {
      const world = physics.current
      const dt = lastTickRef.current === 0 ? 1 / 60 : Math.min(2 / 60, (time - lastTickRef.current) / 1000)
      lastTickRef.current = time

      const awake = world.step(dt)
      /**
       * P4：坐标**只走 DOM**，不再每帧 setState。
       *
       * 边界划分（唯一规则：每帧变的归 DOM，其余归 React）：
       *   窗口 transform / 连线 d  → 这里直写（每帧变）
       *   窗口尺寸 / 存在性 / 展开 → React（低频）
       * 两者不碰对方的属性，所以不存在覆盖问题——上次出错正是因为
       * 「直写 DOM」和「React 渲染」同时写 `transform`。
       */
      paintBodies(world)

      if (awake) {
        rafRef.current = requestAnimationFrame(tick)
      } else {
        /**
         * 物理休眠：循环停止，帧率不再有意义。
         * 显示为「空闲」而不是停在最后那个数字，否则看起来像画面冻住了。
         */
        rafRef.current = 0
        lastTickRef.current = 0
      }
    }
    rafRef.current = requestAnimationFrame(tick)
  }, [])


  /** 卡片当前世界坐标：用户拖过就用拖过的位置。 */
  const posOf = React.useCallback(
    (sessionId, node) => manual[sessionId] ?? { x: node.x, y: node.y },
    [manual],
  )
  const surfaceRef = React.useRef(null)
  const worldRef = React.useRef(null)
  /** 画布打开的时刻：早于它的工具调用不再弹窗，避免加载时历史窗口爆发。 */
  const openedAt = React.useRef(Date.now())
  // 当前工作区：从主视图会话反推，退路是最近活跃会话所在的工作区。
  const workspace = React.useMemo(() => currentWorkspace(workspaces, list), [workspaces, list])
  const rootIds = React.useMemo(() => new Set(workspace?.sessionIds ?? []), [workspace])

  const roots = React.useMemo(() => {
    const tree = buildSessionTree(list, { rootIds: workspace ? rootIds : null, showBlank: settings.showBlank })
    if (hidden.size === 0) return tree
    const filterNode = (node) => ({
      ...node,
      children: node.children.map(filterNode).filter((child) => !hidden.has(child.row.id)),
    })
    return tree.map(filterNode).filter((node) => !hidden.has(node.row.id))
  }, [list, rootIds, workspace, settings.showBlank, hidden])
  /**
   * 布局**不依赖 zoom**。
   *
   * 之前把 view.zoom 放进依赖，于是滚轮每滚一格就重算整张布局、所有卡片
   * 全部重渲染——缩放掉帧的根源。缩放本身只影响世界层的外层 transform，
   * 与"卡片摆在哪"无关，所以这里用固定可用宽度（按 1.0 缩放基准）即可。
   */
  const layout = React.useMemo(
    () => layoutSessions(roots, manual, Math.max(700, frame.w - 100)),
    [roots, manual, frame.w],
  )

  /**
   * 手动打开一个文件预览窗。
   *
   * 通过 ctx.fs 读文本；读不到就把错误写进窗口内容，而不是静默失败——
   * 用户需要知道是路径错了还是权限问题。
   */
  const openFilePreview = React.useCallback(async (rawPath) => {
    // 挂在**当前正在看的会话**上，而不是列表里第一个——否则窗口会跑到
    // 画布另一端，线横穿半个屏幕（截图里那个孤立窗口就是这么来的）。
    let sessionId = null
    for (const id of list.ids) {
      const row = list.byId[id]
      if (row && (row.retainedBy?.mainView ?? 0) > 0 && layout.nodes.has(id)) {
        sessionId = id
        break
      }
    }
    if (!sessionId) sessionId = [...layout.nodes.keys()][0]
    const path = String(rawPath).trim()
    const key = `${sessionId ?? 'preview'}::manual:${path}`
    setDialogOpen(false)

    // 先建窗（显示加载态），再读内容。
    setArtifacts((current) => ({
      ...current,
      [key]: {
        id: key,
        key: `file:${path}`,
        kind: 'file',
        title: path,
        sessionId,
        order: Object.values(current).filter(item => item.sessionId === sessionId && !item.closed).length,
        closed: false,
        manual: true,
        createdAt: Date.now(),
        entries: [{ callId: `manual:${path}`, kind: 'read', lines: [], removed: [], done: false, at: Date.now() }],
      },
    }))

    let lines = []
    let errorMessage = null
    try {
      // 客户端没有 ctx.fs：文件读取必须走 Remote。
      const remote = ctx.get('remote')
      const workspaceFiles = remote?.workspaceFiles
      if (!workspaceFiles) throw new Error('workspaceFiles remote unavailable')
      const node = layout.nodes.get(sessionId)
      const cwd = node?.row?.cwd
      const scope = { sessionId, cwd }
      const controller = new AbortController()
      const result = await workspaceFiles.read(scope, path, { offset: 0, limit: 400 }, controller.signal)
      lines = String(result?.text ?? result?.content ?? '').split('\n').slice(0, 400)
    } catch (error) {
      errorMessage = String(error?.message ?? error)
    }

    setManualFiles((current) => ({ ...current, [key]: { lines, error: errorMessage } }))
    setArtifacts((current) => {
      const existing = current[key]
      if (!existing) return current
      return {
        ...current,
        [key]: {
          ...existing,
          entries: [
            {
              callId: `manual:${path}`,
              kind: 'read',
              lines: errorMessage ? [errorMessage] : lines,
              removed: [],
              done: true,
              errored: Boolean(errorMessage),
              error: errorMessage,
              at: Date.now(),
            },
          ],
        },
      }
    })
  }, [ctx, layout])

  React.useEffect(() => {
    const el = surfaceRef.current
    if (!el) return
    const measure = () => {
      const rect = el.getBoundingClientRect()
      setFrame({ w: Math.max(560, rect.width), h: Math.max(360, rect.height) })
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])

  // 滚轮缩放：必须用非被动监听，否则 preventDefault 无效、页面会跟着滚。
  // 规则：Ctrl/⌘+滚轮 一律放给浏览器（页面缩放）；卡片内的滚动放给卡片；
  // 其余才当作画布缩放。
  React.useEffect(() => {
    const el = surfaceRef.current
    if (!el) return
    /**
     * 滚轮缩放**直接写世界层 transform**，不经过 React。
     *
     * 之前每滚一格都 setView：view 变化 → layout 重算 → 所有卡片重渲染，
     * 缩放必然掉帧。缩放只影响整层 transform，本质是一行 CSS，不该触发
     * 任何组件树更新。
     *
     * 做法：本地累积 zoom/pan 并立刻写 DOM；停止滚动 180ms 后把最终值
     * 同步进 React（用于落盘和工具栏百分比显示）。
     */
    /**
     * 缩放状态的**唯一权威**放在 ref 上。
     *
     * 之前用 effect 闭包里的局部变量 `live`：effect 只跑一次，局部变量
     * 永远停在初始值，连续滚轮之间不会累积，于是每次缩放都从旧值重来，
     * 表现为页面莫名其妙跳动。
     */
    /**
     * 不缓存对象引用，每次通过 ref 取当前值。
     *
     * 之前 `const live = liveViewRef.current` 捕获的是对象引用；而 effect 里
     * `liveViewRef.current = {...}` 会**替换成新对象**，闭包里的 live 就
     * 永远指向那个旧对象，后续缩放在旧值上累加——平移后缩放会跳回原位的
     * 另一半原因。
     */
    const currentView = () => liveViewRef.current
    const live = { get zoom() { return currentView().zoom }, get pan() { return currentView().pan } }
    let settleTimer = 0
    let interactionTimer = 0
    const markInteracting = () => {
      const shell = el.closest('.zf-shell')
      if (!shell) return
      shell.classList.add('is-interacting')
      window.clearTimeout(interactionTimer)
      interactionTimer = window.setTimeout(() => shell.classList.remove('is-interacting'), 220)
    }
    const applyWorld = () => {
      const world = worldRef.current
      if (!world) return
      const now = currentView()
      world.style.transform = `translate3d(${now.pan.x}px, ${now.pan.y}px, 0) scale(${now.zoom})`
    }
    const onWheel = (event) => {
      // Ctrl/⌘+滚轮是浏览器页面缩放，永远放行。
      if (event.ctrlKey || event.metaKey) return

      /**
       * 画布内**所有**滚轮都不许冒泡到页面。
       *
       * 之前看到卡片就直接 return，没调 preventDefault——滚轮逃逸到外层
       * 滚动容器，于是"缩放时页面乱跳"。正确做法是先吃掉事件，再决定
       * 由谁消费：卡片内交给卡片自己滚内容，其余用于缩放。
       */
      /**
       * 只调 preventDefault，**不** stopPropagation。
       *
       * preventDefault 已经能阻止页面滚动；再停掉传播会影响宿主页面自己的
       * 滚轮逻辑（比如它内部的滚动容器记账），属于越界。画布只负责自己的
       * 一亩三分地。
       */
      event.preventDefault()

      const overCard = event.target.closest?.('.zf-card, .zf-artifact')
      if (overCard) {
        // 交给卡片自己的滚动容器：手动转发一次，保持滚动可用。
        const scroller = overCard.querySelector('.zf-card-body, .zf-artifact-body')
        if (scroller) scroller.scrollTop += event.deltaY
        return
      }

      const rect = el.getBoundingClientRect()
      const pointerX = event.clientX - rect.left
      const pointerY = event.clientY - rect.top
      const factor = event.deltaY < 0 ? 1.1 : 1 / 1.1
      const before = currentView()
      const zoom = clamp(Number((before.zoom * factor).toFixed(3)), 0.3, 2.2)
      if (zoom === before.zoom) return
      const ratio = zoom / before.zoom
      // 直接写权威 ref（live 是 getter 视图，赋值会静默失败）。
      const base = currentView()
      liveViewRef.current = {
        zoom,
        pan: {
          x: pointerX - (pointerX - base.pan.x) * ratio,
          y: pointerY - (pointerY - base.pan.y) * ratio,
        },
      }
      applyWorld()
      updateRenderView(liveViewRef.current)
      markInteracting()
      // 停止滚动后一次性同步给 React（用于落盘与百分比显示）。
      window.clearTimeout(settleTimer)
      settleTimer = window.setTimeout(() => {
        const now = currentView()
        setView({ zoom: now.zoom, pan: { ...now.pan } })
      }, 180)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [updateRenderView])

  // 自动展开运行中的会话，总数不超过上限。
  React.useEffect(() => {
    setExpanded((current) => {
      const next = new Set(current)
      const candidates = list.ids
        .map((id) => list.byId[id])
        .filter((row) => row && row.running)
        .sort(byRecency)
        .slice(0, settings.liveCards)
      for (const row of candidates) next.add(row.id)
      if (next.size <= settings.liveCards) return next
      return new Set([...next].slice(-settings.liveCards))
    })
  }, [list, settings.liveCards])

  const toggle = React.useCallback((sessionId) => {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(sessionId)) next.delete(sessionId)
      else next.add(sessionId)
      return next
    })
  }, [])

  /** 卡片拖动过程中：同步物理质点，让产物窗被弹性拖拽。 */
  const dragLive = React.useCallback((sessionId, pos) => {
    const body = physics.current?.bodies.get(`card:${sessionId}`)
    if (!body) return
    body.x = pos.x
    body.y = pos.y
    body.vx = 0
    body.vy = 0
    body.held = true
    physics.current.wake()
    startPhysics()
  }, [startPhysics])

  const dragEnd = React.useCallback((sessionId, pos) => {
    // 松手：解除 held，锚点更新为新位置。
    const body = physics.current?.bodies.get(`card:${sessionId}`)
    if (body) {
      body.held = false
      body.anchorX = pos.x
      body.anchorY = pos.y
      physics.current.wake()
      startPhysics()
    }
    setManual((current) => {
      const next = { ...current, [sessionId]: pos }
      // 松手后连线由 React 重新按新坐标渲染一次，保证端点与卡片严格对齐。
      return next
    })
  }, [])

  /** 产物窗缩放：按窗口 id 记住尺寸，并同步给物理。 */
  const artResizeEnd = React.useCallback((item, size) => {
    const safe = sanitizeSize(size)
    if (!safe) return
    setArtSized((current) => ({ ...current, [item.id]: safe }))
  }, [])

  const hideSession = React.useCallback((sessionId) => {
    const row = list.byId[sessionId]
    if (row) hiddenActivity.current.set(sessionId, row)
    setHidden((current) => {
      const next = new Set(current)
      next.add(sessionId)
      return next
    })
  }, [list])

  /**
   * 被移出的会话一旦有新活动就自动回到画布。
   *
   * 否则用户关掉一个正在干活的会话后、它就再也看不到了，容易误以为丢了。
   */
  React.useEffect(() => {
    if (hidden.size === 0) return
    const revived = []
    for (const id of hidden) {
      const row = list.byId[id]
      if (!row) continue
      const previous = hiddenActivity.current.get(id)
      const resumed = row.running && (!previous?.running || row.lastActiveAt > previous.lastActiveAt)
      const opened = (row.retainedBy?.mainView ?? 0) > (previous?.retainedBy?.mainView ?? 0)
      if (resumed || opened) revived.push(id)
    }
    if (revived.length === 0) return
    for (const id of revived) hiddenActivity.current.delete(id)
    setHidden((current) => {
      const next = new Set(current)
      for (const id of revived) next.delete(id)
      return next
    })
  }, [list, hidden])

  const resizeEnd = React.useCallback((sessionId, size) => {
    const safe = sanitizeSize(size)
    if (!safe) return
    setSized((current) => ({ ...current, [sessionId]: safe }))
  }, [])

  // 视图状态节流落盘。
  React.useEffect(() => {
    const timer = window.setTimeout(() => {
      writeSavedView({ zoom: view.zoom, pan: view.pan, manual, sized, artSized, expanded: [...expanded], hidden: [...hidden] })
    }, 400)
    return () => window.clearTimeout(timer)
  }, [view.zoom, view.pan, manual, sized, artSized, expanded, hidden])

  // 给卡片提供时间闸门，历史产物一律不弹。
  const artifactGate = openedAt.current

  /**
   * 产物窗位置：绕会话卡片按黄金角环绕。
   *
   * 返回的是**相对卡片自动布局位置的偏移**，不是绝对世界坐标。
   * 这一点很关键：布局留白、窗口尺寸这些一改，卡片会被重排到新坐标；
   * 如果产物窗记忆的是绝对坐标，它就会留在旧位置，跟卡片彻底失联
   * （截图里那条横穿半个屏幕的长线就是这么来的）。
   *
   * 而卡片被**用户手动拖动**时，产物窗仍然不动——因为偏移是相对
   * 「自动布局位置」算的，手动位置不参与。
   */
  const artifactOffset = React.useCallback(
    (sessionId, index) => {
      const node = layout.nodes.get(sessionId)
      if (!node) return { dx: 0, dy: 0 }
      const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5))
      const w = sized[sessionId]?.w ?? node.w
      const h = sized[sessionId]?.h ?? node.h
      const aw = CARD.artifact.w
      const ah = CARD.artifact.h
      // 以卡片对角线半径 + 窗口对角线半径 + 间隙为基准，任何尺寸都不压卡片。
      const cardRadius = Math.sqrt(w * w + h * h) / 2
      const baseRadius = cardRadius + Math.sqrt(aw * aw + ah * ah) / 2 + 24
      /**
       * 序号钳制：半径只允许在有限圈内增长。
       *
       * 序号一旦失控（历史数据、异常累加），半径会线性膨胀到几千像素，
       * 所有连线都指向屏幕外的同一点。钳到 0..11 保证位置始终在卡片附近。
       */
      const safeIndex = Math.max(0, Math.min(11, Number.isFinite(index) ? index : 0))
      const radius = baseRadius + safeIndex * 46
      const angle = safeIndex * GOLDEN_ANGLE - Math.PI / 2
      // 偏移 = 环绕点到卡片自动位置中心的向量，再减去窗口半宽高。
      return {
        dx: node.x + w / 2 + Math.cos(angle) * radius - aw / 2 - node.x,
        dy: node.y + h / 2 + Math.sin(angle) * radius - ah / 2 - node.y,
      }
    },
    [layout, sized],
  )


  React.useEffect(() => () => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current)
    rafRef.current = 0
  }, [])

  // 运行时诊断：把物理世界的真实状态挂到 window 上，便于直接查看为什么没碰撞。
  React.useEffect(() => {
    window.__ZF_PHYSICS__ = () => {
      const world = physics.current
      const bodies = [...world.bodies.values()].map((body) => ({
        id: body.id,
        kind: body.kind,
        x: Math.round(body.x),
        y: Math.round(body.y),
        w: body.w,
        h: body.h,
        held: !!body.held,
        pinned: !!body.pinnedByCollision,
        awake: world.awake,
      }))
      // 找出所有实际重叠的配对
      const overlaps = []
      for (let i = 0; i < bodies.length; i += 1) {
        for (let j = i + 1; j < bodies.length; j += 1) {
          const a = bodies[i]
          const b = bodies[j]
          const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
          const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
          if (ox > 1 && oy > 1) overlaps.push({ a: a.id, b: b.id, ox: Math.round(ox), oy: Math.round(oy) })
        }
      }
      return { count: bodies.length, awake: world.awake, bodies, overlaps }
    }
    return () => {
      delete window.__ZF_PHYSICS__
    }
  }, [])

  // 把状态镜像到模块级存储：画布关掉再打开时恢复，而不是从空开始。
  React.useEffect(() => {
    runtimeStore.artifacts = artifacts
  }, [artifacts])
  React.useEffect(() => {
    runtimeStore.positions = positions
  }, [positions])

  /**
   * 连线图层要覆盖的真实范围。
   *
   * 不能再用布局边界：物理会把窗口推到界外，超出 SVG 视口的那截线会被裁掉，
   * 视觉上就是「线中途断了」。这里把所有实际绘制位置（卡片 + 产物窗）纳入
   * 计算，并留出足够余量。
   */
  /**
   * 连线图层的画布尺寸。
   *
   * **刻意不做动态包围盒**：那个计算依赖物理坐标，而 P4 之后物理坐标不再
   * 进 React state，算出来的永远滞后；更要命的是尺寸随窗口增删变化会让
   * SVG 元素反复重建，线条持续闪烁。
   *
   * 改为「布局边界 + 固定大余量」：只要足够大就不会裁线，而尺寸只在布局
   * 真的变化时才改，稳定得多。负坐标靠 overflow: visible 露出。
   */
  const linkBox = React.useMemo(
    () => ({
      w: Math.ceil(layout.bounds.w + WORLD_MARGIN * 2),
      h: Math.ceil(layout.bounds.h + WORLD_MARGIN * 2),
    }),
    [layout.bounds.w, layout.bounds.h],
  )

  /**
   * 只渲染未被关闭、且所属会话仍在画布上的产物。
   *
   * 会话被移出画布时它的产物窗也应该一起消失，否则会留下一堆无主的窗口。
   */
  const visibleSessionIds = React.useMemo(() => new Set([...layout.nodes.keys()]), [layout])

  /**
   * 归一化每个会话内产物窗的黄金角序号。
   *
   * 存档恢复、批量新建、手动关闭都会让 order 出现重复或空洞；一旦重复，
   * 多个窗口就叠在同一个角度上（用户看到的是"全堆在头顶"）。
   * 这里按创建时间重新编号为 0..n-1，保证角度互不相同且连续。
   */
  React.useEffect(() => {
    setArtifacts((current) => {
      const groups = new Map()
      for (const item of Object.values(current)) {
        if (item.closed) continue
        const bucket = groups.get(item.sessionId)
        if (bucket) bucket.push(item)
        else groups.set(item.sessionId, [item])
      }
      let changed = false
      const next = { ...current }
      for (const bucket of groups.values()) {
        bucket.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
        bucket.forEach((item, index) => {
          if (item.order === index) return
          next[item.id] = { ...next[item.id], order: index }
          changed = true
        })
      }
      /**
       * 只有真的变了才返回新对象。
       *
       * 这个 effect 依赖 artifacts，若每次都返回新引用就会无限自激
       * （React 反复触发 effect → 反复 setState）。归一化之后 order 已
       * 经等于索引，changed 恒为 false，循环自然终止。
       */
      return changed ? next : current
    })
  }, [artifacts])

  /**
   * 只渲染未被用户关掉、且所属会话仍可见的产物。
   *
   * 必须 memo：否则每次渲染都产生新数组引用，下游所有连线 path 会被
   * React 判定为"变了"而重建——重建瞬间 line 的 d 会闪到中间态，
   * 表现为随机横跨屏幕的错误直线。
   */
  const artifactItems = React.useMemo(
    () =>
      Object.values(artifacts)
        .filter((item) => !item.closed && (visibleSessionIds.has(item.sessionId) || item.manual && !item.sessionId))
        .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)),
    [artifacts, visibleSessionIds],
  )
  const windowed = layout.nodes.size > 80
  windowedRef.current = windowed
  const drawnCards = React.useMemo(() => {
    if (!windowed) return layout.nodes
    const margin = 440
    const { pan, zoom } = renderView
    const left = (-pan.x - margin) / zoom
    const top = (-pan.y - margin) / zoom
    const right = (frame.w - pan.x + margin) / zoom
    const bottom = (frame.h - pan.y + margin) / zoom
    const visible = new Map()
    for (const [id, node] of layout.nodes) {
      const { x, y } = posOf(id, node)
      const width = sized[id]?.w ?? node.w
      if (node.row.running || expanded.has(id) || id === focusedCard ||
          (x <= right && x + width >= left && y <= bottom && y + 42 >= top)) {
        visible.set(id, node)
      }
    }
    return visible
  }, [windowed, layout, posOf, sized, expanded, focusedCard, renderView, frame])
  const drawnArtifacts = React.useMemo(() => windowed
    ? artifactItems.filter(item => !item.sessionId || drawnCards.has(item.sessionId))
    : artifactItems, [windowed, artifactItems, drawnCards])
  // 产物列表变化后，物理世界需要知道有哪些窗口。
  React.useEffect(() => {
    // 与渲染用同一份（已过滤掉用户关闭的），否则黄金角序号会错位。
    artifactItemsRef.current = drawnArtifacts
    syncPhysicsRef.current?.()
  }, [drawnArtifacts])

  /**
   * 同步物理世界：卡片/产物窗的尺寸、锚点，以及连线（含锚定角度）。
   *
   * 这是物理与渲染之间唯一的桥。规则：
   * - 会话卡片是根节点，锚点=它在布局里的位置；
   * - 产物窗的角度基准**只在第一次出现时锁定**，之后不因卡片重排而漂移；
   * - 用户拖动产物窗后由 retargetAngle 显式改基准。
   */
  const syncPhysics = React.useCallback(() => {
    const world = physics.current
    const alive = new Set()

    for (const [sessionId, node] of drawnCards) {
      alive.add(`card:${sessionId}`)
      const body = world.body(`card:${sessionId}`, 'card')
      const safe = sanitizeSize(sized[sessionId], node.w, node.h)
      const w = safe?.w ?? node.w
      /**
       * 高度必须和卡片**实际渲染**的尺寸一致：收起时是 42。
       * 不一致会让父子连线的落点算错（从卡片内部穿出去）。
       */
      const h = expanded.has(sessionId) ? (safe?.h ?? node.h) : 42
      body.w = w
      body.h = h
      const manualPos = manual[sessionId]
      if (manualPos) {
        body.anchorX = manualPos.x
        body.anchorY = manualPos.y
        if (!body.initialized) {
          body.x = manualPos.x
          body.y = manualPos.y
        }
      } else {
        body.anchorX = node.x
        body.anchorY = node.y
        if (!body.initialized) {
          body.x = node.x
          body.y = node.y
        }
      }
      body.initialized = true
    }

    for (const item of artifactItemsRef.current) {
      const id = `art:${item.id}`
      alive.add(id)
      const body = world.body(id, 'artifact')
      const safeArt = sanitizeSize(artSized[item.id])
      body.w = safeArt?.w ?? CARD.artifact.w
      body.h = safeArt?.h ?? CARD.artifact.h
      const card = world.bodies.get(`card:${item.sessionId}`)
      if (!card) continue
      if (!body.initialized) {
        // 首次出现：按该会话内已有窗口数量，摆到下一个黄金角上。
        const offset = artifactOffset(item.sessionId, item.order ?? 0)
        body.x = card.x + offset.dx
        body.y = card.y + offset.dy
        body.initialized = true
        const cx = body.x + body.w / 2 - (card.x + card.w / 2)
        const cy = body.y + body.h / 2 - (card.y + card.h / 2)
        world.link(`card:${item.sessionId}`, id, Math.hypot(cx, cy), Math.atan2(cy, cx))
      } else {
        // 已有连线：确保自然长度与角度基准存在（首次建链时已写入）。
        const link = world.links.find(
          (candidate) =>
            (candidate.a === `card:${item.sessionId}` && candidate.b === id) ||
            (candidate.b === `card:${item.sessionId}` && candidate.a === id),
        )
        if (!link) {
          const cx = body.x + body.w / 2 - (card.x + card.w / 2)
          const cy = body.y + body.h / 2 - (card.y + card.h / 2)
          world.link(`card:${item.sessionId}`, id, Math.hypot(cx, cy), Math.atan2(cy, cx))
        }
      }
    }

    // 清掉已经不存在的质点和连线（窗口被用户关闭后不再占用物理）。
    for (const id of [...world.bodies.keys()]) {
      if (alive.has(id)) continue
      world.remove(id)
    }
    /**
     * 建立 body → DOM 节点缓存。
     *
     * 只在结构变化时（syncPhysics 被调用）重建一次；物理循环每帧直接用
     * 缓存的引用，不再 querySelector。
     */
    const cache = nodeCacheRef.current
    cache.clear()
    for (const body of world.bodies.values()) {
      if (body.kind === 'card') {
        const id = String(body.id).replace(/^card:/, '')
        const el = document.querySelector(`.zf-card[data-zf-session="${id}"]`)
        if (el) cache.set(body.id, { el, kind: 'card' })
      } else {
        const id = String(body.id).replace(/^art:/, '')
        const el = document.querySelector(`.zf-artifact[data-zf-art="${id}"]`)
        if (el) cache.set(body.id, { el, kind: 'artifact' })
      }
    }
    // 父子连线：两端都是卡片，用贝塞尔曲线，单独登记。
    for (const path of document.querySelectorAll('path[data-zf-parent][data-zf-child]')) {
      const parentId = path.getAttribute('data-zf-parent')
      const childId = path.getAttribute('data-zf-child')
      if (!parentId || !childId) continue
      cache.set(`parent:${parentId}:${childId}`, {
        el: path,
        kind: 'parentLink',
        fromBodyId: `card:${parentId}`,
        toBodyId: `card:${childId}`,
      })
    }

    for (const link of world.links) {
      if (!String(link.b).startsWith('art:')) continue
      const artId = String(link.b).replace(/^art:/, '')
      const path = document.querySelector(`path[data-zf-art="${artId}"]`)
      if (!path) continue
      cache.set(`link:${artId}`, {
        el: path,
        kind: 'link',
        cardBodyId: link.a,
        artBodyId: link.b,
      })
      const ep = document.querySelector(`circle[data-zf-ep="${artId}"], rect[data-zf-ep="${artId}"]`)
      if (ep) {
        cache.set(`ep:${artId}`, {
          el: ep,
          kind: 'link',
          cardBodyId: link.a,
          artBodyId: link.b,
        })
      }
    }

    // 落盘：只存坐标与产物记录（连线约束不存，见 RUNTIME_KEY 的说明）。
    runtimeStore.positions = { ...positionsRef.current }
    runtimeStore.save?.()

    // 新窗口/尺寸变化后必须重新唤醒：否则循环已休眠，碰撞解算结果没人渲染。
    world.wake()
    startPhysics()
  }, [drawnCards, sized, manual, expanded, startPhysics])

  syncPhysicsRef.current = syncPhysics

  /**
   * 用户拖完产物窗：把连线角度基准改为**松手时的实际角度**。
   *
   * 这就是「拖动会调节弹力拉力和角度，然后自动收敛到新位置」的实现点：
   * 松手后径向弹簧保持距离、切向弹簧锁定新角度，几步内收住。
   */
  const handleArtifactDrop = React.useCallback((item, body) => {
    const world = physics.current
    const card = world.bodies.get(`card:${item.sessionId}`)
    if (!card) return
    const cx = body.x + body.w / 2 - (card.x + card.w / 2)
    const cy = body.y + body.h / 2 - (card.y + card.h / 2)
    const dist = Math.hypot(cx, cy) || 1
    world.retargetAngle(`card:${item.sessionId}`, `art:${item.id}`, Math.atan2(cy, cx), dist)
    // 唤醒物理循环让它在新基准上收敛。
    world.wake()
    startPhysics()
  }, [startPhysics])

  // 布局 / 尺寸 / 展开状态变化时重新同步物理约束。
  React.useEffect(() => {
    syncPhysics()
  }, [syncPhysics])

  /**
   * 卡片渲染坐标。
   *
   * **必须与连线取同一个来源**：连线读的是 positions[`card:...`]（物理坐标），
   * 如果卡片还按布局坐标 node 渲染，两者就会永久错位——这就是截图里线完全
   * 错位、长度不对的原因。
   */
  /**
   * 卡片渲染坐标：**只在首帧/结构变化时**由 React 给出初值。
   *
   * P4 之后，稳态下位置由物理循环直写 DOM（见 paintBodies），React 不再
   * 每帧更新它。这里保留读取是为了：
   *   1. 首次挂载时给出正确起点，避免闪到 (0,0)；
   *   2. 节点被重建（尺寸变化、展开收起）后重新给定位置。
   *
   * 直接读物理世界的**当前值**，而不是那个已经停止更新的 state 副本。
   */
  const cardRenderPos = React.useCallback(
    (sessionId, node) => {
      const body = physics.current?.bodies.get(`card:${sessionId}`)
      if (body && body.initialized) return { x: body.x, y: body.y }
      return positions[`card:${sessionId}`] ?? posOf(sessionId, node)
    },
    [positions, posOf],
  )

  /**
   * 接收常驻产物更新。
   *
   * 语义与上一版完全不同：这里是**合并累积**而不是增删一次性窗口。
   * - 终端窗按会话固定一个；
   * - 文件窗一个文件一个；
   * - 用户手动关掉的，记在 closedByUser 里，之后**再有操作会重新弹出**
   *   （带着完整历史），这是「关掉不等于丢弃」。
   */
  const onArtifacts = React.useCallback((sessionId, items) => {
    setArtifacts((current) => {
      let changed = false
      const next = { ...current }
      for (const item of items) {
        const key = `${sessionId}::${item.key}`
        const previous = next[key]
        if (!previous) {
          /**
           * 首次出现：按该会话**当前存活窗口数**取黄金角序号。
           *
           * 之前这里是 orderSeqRef 单调递增，但序号直接决定黄金角半径
           * （base + index*46）。长期使用后 order 涨到几十，半径被推到
           * 几千像素外——所有连线都指向屏幕同一个远处，看起来就是
           * "大量错误直线从一点发散"。
           *
           * 改回按当前数量取号：数量是 0..n 的小整数，位置始终贴近卡片。
           */
          /**
           * 序号必须把**本批次已占用的槽位**也算进去。
           *
           * 之前只统计 current 里已存在的窗口：同一批 items 里新建多个时，
           * current 里一个都还没有，于是每个都拿到同样的 0——所有窗口叠在
           * 同一个黄金角（正上方），看起来就是刷新后全部堆在头顶。
           */
          const siblingCount = Object.values(next).filter(
            (other) => other.sessionId === sessionId && !other.closed,
          ).length
          next[key] = {
            ...item,
            id: key,
            sessionId,
            order: siblingCount,
            closed: false,
            createdAt: Date.now(),
            done: item.entries.every(entry => entry.done),
          }
          changed = true
        } else if (!previous.closed) {
          // 合并：内容变了才更新（比较条目数量与最后一条的完成态）。
          const before = previous.entries?.length ?? 0
          const after = item.entries?.length ?? 0
          const lastBefore = previous.entries?.[before - 1]
          const lastAfter = item.entries?.[after - 1]
          const contentChanged =
            before !== after ||
            previous.entries?.some((entry, index) => entry.callId !== item.entries?.[index]?.callId ||
              entry.done !== item.entries?.[index]?.done || entry.finishedAt !== item.entries?.[index]?.finishedAt) ||
            lastBefore?.command !== lastAfter?.command ||
            (lastBefore?.done !== lastAfter?.done) ||
            (lastBefore?.output?.length ?? 0) !== (lastAfter?.output?.length ?? 0) ||
            (lastBefore?.lines?.length ?? 0) !== (lastAfter?.lines?.length ?? 0)
          if (contentChanged) {
            next[key] = { ...previous, ...item, id: key, sessionId, order: previous.order, closed: false,
              done: item.entries.every(entry => entry.done) }
            changed = true
          }
        } else {
          // 用户关掉了，但又有新内容：带着历史重新打开。
          const before = previous.entries?.length ?? 0
          const after = item.entries?.length ?? 0
          if (item.entries.some(entry => !previous.entries?.some(old => old.callId === entry.callId))) {
            next[key] = { ...previous, ...item, id: key, sessionId, closed: false,
              done: item.entries.every(entry => entry.done) }
            changed = true
          }
        }
      }
      return changed ? next : current
    })
  }, [])

  /** 用户点 ✕：不是丢弃，只是收起。 */
  const closeArtifact = React.useCallback((item) => {
    setArtifacts((current) => {
      const key = item.id
      if (!current[key]) return current
      return { ...current, [key]: { ...current[key], closed: true } }
    })
  }, [])

  React.useEffect(() => {
    const completions = Object.values(artifacts).flatMap(item => {
      if (item.manual || item.closed || !item.done) return []
      const seconds = item.kind === 'terminal' ? settings.terminalWindowTtl : settings.fileWindowTtl
      const finishedAt = item.entries.at(-1)?.finishedAt
      return seconds > 0 && finishedAt ? [{ item, at: finishedAt + seconds * 1000 }] : []
    })
    if (!completions.length) return
    const soonest = Math.min(...completions.map(completion => completion.at))
    const timer = setTimeout(() => {
      for (const { item, at } of completions) if (at <= Date.now()) closeArtifact(item)
    }, Math.max(0, soonest - Date.now()))
    return () => clearTimeout(timer)
  }, [artifacts, settings.terminalWindowTtl, settings.fileWindowTtl, closeArtifact])

  /**
   * 产物窗的最终世界坐标：以物理位置为准。
   *
   * @param item - 产物（带 id / sessionId）。
   * @returns 世界坐标；物理质点还没建立时退回卡片的黄金角偏移。
   */
  /** 产物窗坐标：同样读物理世界的当前值（初值来自黄金角偏移）。 */
  const artifactPos = React.useCallback(
    (item) => {
      const body = physics.current?.bodies.get(`art:${item.id}`)
      if (body && body.initialized) return { x: body.x, y: body.y }
      const node = layout.nodes.get(item.sessionId)
      if (!node) return { x: 24 + item.order * 18, y: 24 + item.order * 18 }
      const offset = artifactOffset(item.sessionId, item.order ?? 0)
      return { x: node.x + offset.dx, y: node.y + offset.dy }
    },
    [positions, layout, artifactOffset],
  )


  /**
   * 产物窗位置：绕会话卡片按**黄金角**排布。
   *
   * 黄金角 137.5° 的好处是任意数量都不均匀重叠，也不像等分那样一动就
   * 整圈跳位；半径随序号缓慢外扩，近的先出现、远的后排，看起来像从会话
   * 里「长」出来的。
   */

  const openSession = React.useCallback(
    (sessionId) => {
      try {
        ctx.get('uiWorkspace')?.openSession(sessionId, pastedDrafts.current.get(sessionId))
      } catch (error) {
        console.error('[zf-in-dsh] could not open session', error)
      }
    },
    [ctx],
  )

  // 交互窗：审批 / 问询 / 计划审阅，一律弹窗。
  const interactions = React.useMemo(() => {
    const status = ctx.get('uiSession')?.sessionStatus
    const snapshot = status?.getSnapshot?.()
    if (!snapshot) return []
    const found = []
    for (const [sessionId, state] of snapshot) {
      if (state?.pendingInteraction && layout.nodes.has(sessionId)) found.push({ sessionId, interaction: state.pendingInteraction })
    }
    return found
  }, [ctx, list, layout])
  const interactionWindows = interactions.map(({ sessionId, interaction }, index) => {
    const node = layout.nodes.get(sessionId)
    const card = cardRenderPos(sessionId, node)
    const siblings = artifactItems.filter(item => item.sessionId === sessionId).length
    const offset = artifactOffset(sessionId, siblings + index)
    return {
      interaction,
      source: { x: card.x + (sized[sessionId]?.w ?? node.w) / 2, y: card.y + 21 },
      pos: { x: card.x + offset.dx, y: card.y + offset.dy },
    }
  })
  const pendingIndex = React.useRef(0)
  const artifactIndex = React.useRef(0)
  const focusWindow = pos => {
    setView({ zoom: 1, pan: { x: frame.w / 2 - pos.x - 130, y: Math.min(frame.h / 4, 95) - pos.y } })
  }

  // ---- 画布平移：空白处按住拖动 ----
  const onSurfacePointerDown = React.useCallback(
    (event) => {
      if (event.button !== 0) return
      // 只认画布空白区域或世界层本身，卡片自己处理拖动。
      if (event.target.closest?.('.zf-card, .zf-artifact')) return
      event.preventDefault()
      if (selected.size) setSelected(new Set())
      const startX = event.clientX
      const startY = event.clientY
      /**
       * 平移起点读**权威 ref**，不读闭包里的 view.pan。
       *
       * 刚缩放完的那一刻，ref 已是最终值而 React 可能还没提交；这时开始
       * 平移若用旧 view.pan 作基准，画布会先跳一下再跟手。
       */
      const base = { ...liveViewRef.current.pan }
      let pending = null
      let frameHandle = 0
      const shell = surfaceRef.current?.closest('.zf-shell')
      let interactionTimer = 0
      const paint = () => {
        frameHandle = 0
        if (!pending || !worldRef.current) return
        worldRef.current.style.transform = `translate3d(${pending.x}px, ${pending.y}px, 0) scale(${liveViewRef.current.zoom})`
        /**
         * 立刻把平移结果写进**权威 ref**。
         *
         * 之前只写 DOM 和 setView，而 ref 要等 React 提交后的 effect 才更新。
         * 这段时间里如果用户立刻滚轮缩放，缩放读到的是平移前的 pan，
         * 于是画面"跳回平移前的位置"——正是用户复现的那一步。
         */
        liveViewRef.current.pan = { x: pending.x, y: pending.y }
        updateRenderView(liveViewRef.current)
        if (shell) {
          shell.classList.add('is-interacting')
          window.clearTimeout(interactionTimer)
          interactionTimer = window.setTimeout(() => shell.classList.remove('is-interacting'), 220)
        }
      }
      const move = (moveEvent) => {
        pending = { x: base.x + moveEvent.clientX - startX, y: base.y + moveEvent.clientY - startY }
        if (!frameHandle) frameHandle = requestAnimationFrame(paint)
      }
      const up = () => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        if (frameHandle) cancelAnimationFrame(frameHandle)
        if (pending) {
          // ref 已经是权威值（paint 里写过）；这里只让 React 跟上用于落盘。
          liveViewRef.current.pan = { x: pending.x, y: pending.y }
          setView((current) => ({ ...current, pan: pending }))
        }
      }
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
    },
    [view.pan, view.zoom, selected.size, updateRenderView],
  )

  const canvasMenu = ctx.canvasMenu
  function onSurfaceContextMenu(event) {
    if (!canvasMenu || event.target.closest('button, input, textarea, .zf-dialog-mask, .zf-interaction')) return
    const card = event.target.closest('.zf-card, .zf-artifact')
    if (card && !event.target.closest('.zf-drag-handle')) return
    const windows = [
      ...[...layout.nodes.values()].map(({ row }) => ({ key: `card:${row.id}`, sessionId: row.id, title: row.displayTitle })),
      ...artifactItems.map(item => ({ key: `art:${item.id}`, artifactId: item.id, title: item.title })),
    ]
    const selectAll = () => setSelected(new Set(windows.map(window => window.key)))
    if (card) {
      const key = card.dataset.zfSession ? `card:${card.dataset.zfSession}` : `art:${card.dataset.zfArt}`
      const picked = windows.filter(window => selected.has(key) ? selected.has(window.key) : window.key === key)
      if (!picked.length) return
      canvasMenu.show(event, { selectAll,
        copy: () => canvasMenu.copy(picked, picked.map(window => window.title)),
        remove: () => {
          for (const window of picked) {
            if (window.sessionId) hideSession(window.sessionId)
            else closeArtifact(artifacts[window.artifactId])
          }
          setSelected(new Set())
        },
      })
      return
    }

    const surface = event.currentTarget
    const bounds = surface.getBoundingClientRect()
    const { pan, zoom } = liveViewRef.current
    const at = { x: (event.clientX - bounds.left - pan.x) / zoom, y: (event.clientY - bounds.top - pan.y) / zoom }
    async function create(text) {
      const id = await canvasMenu.create()
      if (!id || !surface.isConnected) return
      if (text) {
        pastedDrafts.current.set(id, text.slice(0, 16000))
        setExpanded(current => new Set([...current, id]))
      }
      setManual(current => ({ ...current, [id]: at }))
    }
    async function paste() {
      const { windows: copied, text } = await canvasMenu.read()
      if (!surface.isConnected) return
      if (!copied) {
        if (text?.trim()) await create(text)
        return
      }
      // Only restore windows belonging to the active workspace and account roster.
      const sessions = new Set(rootIds)
      const cards = new Set(), items = new Set()
      for (const window of copied) {
        if (window.sessionId && sessions.has(window.sessionId)) cards.add(window.sessionId)
        const item = artifacts[window.artifactId]
        if (item && (sessions.has(item.sessionId) || (item.manual && !item.sessionId))) {
          items.add(item.id)
          if (item.sessionId) cards.add(item.sessionId)
        }
      }
      if (!cards.size && !items.size) throw canvasMenu.unavailable()
      for (const id of cards) hiddenActivity.current.delete(id)
      setHidden(current => new Set([...current].filter(id => !cards.has(id))))
      const positions = [...cards].map((id, index) => [id, { x: at.x + index * 36, y: at.y + index * 52 }])
      for (const [id, pos] of positions) dragEnd(id, pos)
      setArtifacts(current => {
        const restored = { ...current }
        for (const id of items) if (restored[id]) restored[id] = { ...restored[id], closed: false }
        return restored
      })
      setSelected(new Set([...cards].map(id => `card:${id}`).concat([...items].map(id => `art:${id}`))))
    }
    canvasMenu.show(event, { selectAll, empty: !windows.length, create: () => create(), paste })
  }

  const locatorTerm = locatorQuery.trim().toLocaleLowerCase()
  const matches = locatorTerm ? [...layout.nodes.values()]
    .filter(node => node.row.displayTitle?.toLocaleLowerCase().includes(locatorTerm)).slice(0, 8) : []
  const goToCard = node => {
    setFocusedCard(node.row.id)
    setLocatorQuery('')
    focusWindow(cardRenderPos(node.row.id, node))
  }

  return React.createElement(
    'div',
    { className: 'zf-shell' },
    React.createElement(
      'div',
      { className: 'zf-toolbar' },
      React.createElement('img', { className: 'zf-canvas-icon', src: '/zf-canvas/icon.svg', alt: '' }),
      React.createElement('span', { className: 'zf-toolbar-title' }, t('panel.title')),
      workspace ? React.createElement('span', { className: 'zf-toolbar-sub' }, workspace.title) : null,
      React.createElement(
        'span',
        { className: `zf-fps${fps !== null && fps < 45 ? ' is-low' : ''}`, title: t('toolbar.fps') },
        fps === null ? t('toolbar.measuring') : `${fps} fps`,
      ),
      React.createElement(
        'span',
        { className: 'zf-hint' },
        `${layout.nodes.size} ${t('toolbar.windows')} · ${Math.round(view.zoom * 100)}%`,
      ),
      windowed ? React.createElement('form', {
        className: 'zf-locator', role: 'search',
        onSubmit: event => { event.preventDefault(); if (matches[0]) goToCard(matches[0]) },
        onKeyDown: event => { if (event.key === 'Escape') { event.stopPropagation(); setLocatorQuery('') } },
      },
      React.createElement('input', { type: 'search', value: locatorQuery, placeholder: t('canvas.locate'),
        'aria-label': t('canvas.locate'), onChange: event => setLocatorQuery(event.target.value) }),
      locatorTerm ? React.createElement('div', { className: 'zf-locator-results' }, matches.length
        ? matches.map(node => React.createElement('button', { key: node.row.id, type: 'button',
          onClick: () => goToCard(node) }, node.row.displayTitle))
        : React.createElement('p', { className: 'zf-hint' }, t('canvas.noMatch'))) : null) : null,
      React.createElement('span', { className: 'zf-spacer' }),
      interactionWindows.length > 0 ? React.createElement('button', {
        type: 'button', className: 'zf-model-btn',
        onClick: () => {
          const { pos } = interactionWindows[pendingIndex.current++ % interactionWindows.length]
          focusWindow(pos)
        },
      }, `${t('toolbar.pending')} · ${interactionWindows.length}`) : null,
      artifactItems.length > 0 ? React.createElement('button', {
        type: 'button', className: 'zf-model-btn',
        onClick: () => {
          const item = artifactItems[artifactIndex.current++ % artifactItems.length]
          setFocusedCard(item.sessionId)
          focusWindow(artifactPos(item))
        },
      }, `${t('toolbar.artifacts')} · ${artifactItems.length}`) : null,
      React.createElement(
        'button',
        {
          className: 'zf-icon-btn',
          type: 'button',
          title: t('canvas.zoomOut'),
          onClick: () => setView((c) => ({ ...c, zoom: clamp(c.zoom / 1.15, 0.3, 2.2) })),
        },
        '−',
      ),
      React.createElement(
        'button',
        {
          className: 'zf-icon-btn',
          type: 'button',
          title: t('canvas.zoomIn'),
          onClick: () => setView((c) => ({ ...c, zoom: clamp(c.zoom * 1.15, 0.3, 2.2) })),
        },
        '+',
      ),
      React.createElement(
        'button',
        {
          className: 'zf-icon-btn',
          type: 'button',
          title: t('canvas.reset'),
          onClick: () => {
            // 复位是离散动作，允许世界层平滑回到初位。
            const el = worldRef.current
            if (el) {
              el.classList.add('is-settling')
              window.setTimeout(() => el.classList.remove('is-settling'), 340)
            }
            setView({ zoom: 1, pan: { x: 48, y: 48 } })
            setManual({})
          },
        },
        '⟲',
      ),
      React.createElement(LinkLegend, { t }),
      React.createElement(
        'button',
        {
          className: 'zf-close-btn zf-open-file',
          type: 'button',
          title: t('toolbar.openFile'),
          onClick: () => setDialogOpen(true),
        },
        t('toolbar.openFile'),
      ),
      React.createElement(
        'button',
        { className: 'zf-close-btn', type: 'button', title: t('canvas.close'), onClick: () => ctx.layout.close() },
        '✕',
      ),
    ),
    React.createElement(
      'div',
      {
        className: 'zf-surface',
        ref: surfaceRef,
        onPointerDown: onSurfacePointerDown,
        onContextMenu: onSurfaceContextMenu,
      },
      layout.nodes.size === 0 && artifactItems.length === 0
          ? React.createElement('p', { className: 'zf-hint' }, t('canvas.empty'))
          : React.createElement(
              'div',
              {
                ref: worldRef,
                className: 'zf-world',
                style: {
                  transform: `translate3d(${view.pan.x}px, ${view.pan.y}px, 0) scale(${view.zoom})`,
                  width: layout.bounds.w + WORLD_MARGIN,
                  height: layout.bounds.h + WORLD_MARGIN,
                },
              },
              settings.showLinks
                ? React.createElement(
                    'svg',
                    /**
                     * 尺寸**固定**，不随布局变化。
                     *
                     * 之前用 layout.bounds + 常量：会话增删导致 bounds 变化 →
                     * SVG 元素被重建 → 重建瞬间 path 的 d 仍是旧坐标系，
                     * 于是出现横跨屏幕、位置完全错误的线（还会随时间闪烁）。
                     * 给一个足够大的定值即可，负坐标靠 overflow: visible。
                     */
                    { className: 'zf-links', width: LINK_CANVAS, height: LINK_CANVAS },
                    layout.links.map((link, index) => {
                      if (!drawnCards.has(link.fromId) || !drawnCards.has(link.toId)) return null
                      /**
                       * 父子连线必须读**物理坐标**。
                       *
                       * 之前直接用 layout.links 里的静态点：卡片被拖走或被子代理
                       * 挤开之后，线还画在原地，看起来就是「箭头不跟着刷新」。
                       */
                      const fromNode = layout.nodes.get(link.fromId)
                      const toNode = layout.nodes.get(link.toId)
                      if (!fromNode || !toNode) return null
                      // P4 之后 positions 不再每帧更新，必须读物理世界的当前值。
                      const fromBody = physics.current?.bodies.get(`card:${link.fromId}`)
                      const toBody = physics.current?.bodies.get(`card:${link.toId}`)
                      const fromPos =
                        fromBody?.initialized ? { x: fromBody.x, y: fromBody.y } : posOf(link.fromId, fromNode)
                      const toPos = toBody?.initialized ? { x: toBody.x, y: toBody.y } : posOf(link.toId, toNode)
                      const fw = sanitizeSize(sized[link.fromId])?.w ?? fromNode.w
                      const fh = expanded.has(link.fromId) ? (sanitizeSize(sized[link.fromId])?.h ?? fromNode.h) : 42
                      const tw = sanitizeSize(sized[link.toId])?.w ?? toNode.w
                      const th = expanded.has(link.toId) ? (sanitizeSize(sized[link.toId])?.h ?? toNode.h) : 42
                      const x1 = fromPos.x + fw / 2
                      const y1 = fromPos.y + fh
                      const x2 = toPos.x + tw / 2
                      const y2 = toPos.y
                      return React.createElement('path', {
                        key: `${link.fromId}:${link.toId}:${index}`,
                        d: `M ${x1} ${y1} C ${x1} ${(y1 + y2) / 2}, ${x2} ${(y1 + y2) / 2}, ${x2} ${y2}`,
                        className: `zf-link ${settings.colorLinks ? 'zf-link-delegate' : 'zf-link-plain'}`,
                        markerEnd: settings.colorLinks ? 'url(#zf-arrow)' : 'url(#zf-arrow-plain)',
                        'data-zf-parent': link.fromId,
                        'data-zf-child': link.toId,
                      })
                    }),
                    interactionWindows.map(({ interaction, source, pos }) =>
                      React.createElement('g', { key: interaction.key },
                        React.createElement('path', {
                          d: `M ${source.x} ${source.y} L ${pos.x + 12} ${pos.y + 12}`,
                          className: `zf-link ${settings.colorLinks ? 'zf-link-interaction' : 'zf-link-plain'}`,
                        }),
                        React.createElement('circle', { cx: pos.x + 12, cy: pos.y + 12, r: 5, className: 'zf-ring-interaction' }),
                      ),
                    ),
                    React.createElement(
                      'defs',
                      null,
                      React.createElement(
                        'marker',
                        { id: 'zf-arrow', viewBox: '0 0 10 10', refX: '8', refY: '5', markerWidth: '6', markerHeight: '6', orient: 'auto-start-reverse' },
                        React.createElement('path', { d: 'M 0 0 L 10 5 L 0 10 z', className: 'zf-arrow-head' }),
                      ),
                      React.createElement(
                        'marker',
                        { id: 'zf-arrow-plain', viewBox: '0 0 10 10', refX: '8', refY: '5', markerWidth: '6', markerHeight: '6', orient: 'auto-start-reverse' },
                        React.createElement('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: 'var(--dsw-alias-label-tertiary)' }),
                      ),
                    ),
                  )
                : null,
              [...drawnCards.entries()].map(([sessionId, node]) =>
                React.createElement(SessionCard, {
                  key: sessionId,
                  ctx,
                  node,
                  pos: cardRenderPos(sessionId, node),
                  t,
                  expanded: expanded.has(sessionId),
                  size: sized[sessionId],
                  zoom: view.zoom,
                  gate: artifactGate,
                  selected: selected.has(`card:${sessionId}`),
                  initialDraft: pastedDrafts.current.get(sessionId),
                  onDraft: updatePastedDraft,
                  onToggle: toggle,
                  onDragEnd: dragEnd,
                  onDragLive: dragLive,
                  onResize: resizeEnd,
                  onArtifacts,
                  onOpen: openSession,
                  onHide: hideSession,
                }),
              ),
              // 产物窗到会话卡的连线。画在最底层（z-index:0），任何窗口都盖在它上面。
              settings.showLinks
                ? React.createElement(
                    'svg',
                    {
                      className: 'zf-links zf-links-back',
                      /**
                       * 只用 width/height 定位 SVG 画布（世界坐标 1:1），**不设 viewBox**。
                       * 设了 viewBox 而 CSS 又给了尺寸，浏览器会做一次额外缩放，
                       * 线的端点和窗口就会错位——上一版所有线从同一个怪点发散就是它。
                       * 负坐标的路径靠 overflow: visible 露出来。
                       */
                      width: LINK_CANVAS,
                      height: LINK_CANVAS,
                      /* 原点恒为世界 (0,0)：linkBox 只给尺寸，不给偏移。
                         之前这里写 `${linkBox.x}px`，而 linkBox 并不返回 x
                         （得到 "undefinedpx"，非法值被忽略），再加上尺寸随
                         缩放每帧变化，SVG 反复重建 → 线条持续闪烁。 */
                      style: { left: 0, top: 0 },
                    },
                    drawnArtifacts.map((item) => {
                      const node = layout.nodes.get(item.sessionId)
                      if (!node) return null
                      // 端点必须取**物理位置**，否则线和窗口会脱节。
                      const cardLive = positions[`card:${item.sessionId}`]
                      const cardPos = cardLive ?? posOf(item.sessionId, node)
                      const sx = cardPos.x + (sized[item.sessionId]?.w ?? node.w) / 2
                      const sy = cardPos.y + (sized[item.sessionId]?.h ?? node.h) / 2
                      const p = artifactPos(item)
                      // 端点用窗口的**实际尺寸**，否则缩放后线头会偏到窗口外面。
                      const aw = sanitizeSize(artSized[item.id])?.w ?? CARD.artifact.w
                      const ah = sanitizeSize(artSized[item.id])?.h ?? CARD.artifact.h
                      const tx = p.x + aw / 2
                      const ty = p.y + ah / 2
                      /**
                       * 端点形状也按类型区分：终端=圆点、文件=方块。
                       * 颜色之外再给一层形状编码，灰度/色弱下同样能分辨。
                       */
                      const isTerminal = item.kind === 'terminal'
                      const endpoint = isTerminal
                        ? React.createElement('circle', {
                            key: `ep:${item.id}`,
                            cx: tx,
                            cy: ty,
                            r: 4,
                            className: `zf-dot-terminal${item.done ? ' is-done' : ''}`,
                            'data-zf-ep': item.id,
                          })
                        : React.createElement('rect', {
                            key: `ep:${item.id}`,
                            x: tx - 4,
                            y: ty - 4,
                            width: 8,
                            height: 8,
                            className: `zf-square-file${item.done ? ' is-done' : ''}`,
                            'data-zf-ep': item.id,
                          })
                      // 固定原点，直接使用世界坐标。
                      return React.createElement(
                        React.Fragment,
                        { key: `art:${item.id}` },
                        React.createElement('path', {
                        d: `M ${sx} ${sy} L ${tx} ${ty}`,
                        className: [
                          'zf-link',
                          settings.colorLinks ? (isTerminal ? 'zf-link-terminal' : 'zf-link-file') : 'zf-link-plain',
                          item.done ? 'is-done' : '',
                        ].join(' '),
                        'data-zf-link': item.sessionId,
                        'data-zf-art': item.id,
                        'data-tx': tx,
                        'data-ty': ty,
                        /**
                         * **不再播放生长动画**。
                         *
                         * 生长动画用 getTotalLength() 从"画出来"过渡到完整，
                         * 而挂载瞬间的 d 还是渲染时的初值（物理尚未把两端算准），
                         * 等物理循环第一次重绘后 d 突变——视觉上就是一条位置
                         * 错误、只存在极短时间的闪烁直线。
                         *
                         * 线的出现本身已经有 opacity 过渡，足够柔和，不需要动画。
                         */
                        }),
                        endpoint,
                      )
                    }),
                  )
                : null,
              drawnArtifacts.map((item) =>
                React.createElement(ArtifactWindow, {
                  key: item.id,
                  item,
                  pos: artifactPos(item),
                  t,
                  lines: settings.terminalLines,
                  physics,
                  zoom: view.zoom,
                  size: artSized[item.id],
                  selected: selected.has(`art:${item.id}`),
                  onDrop: handleArtifactDrop,
                  onClose: closeArtifact,
                  onResize: artResizeEnd,
                  onWake: startPhysics,
                }),
              ),
              interactionWindows.map(({ interaction, pos }) =>
                React.createElement(InteractionWindow, { key: interaction.key, interaction, pos, t })),
            ),
      dialogOpen
        ? React.createElement(FileOpenDialog, {
            t,
            suggestions: [...new Set(Object.values(artifacts).filter(item => item.kind === 'file').map(item => item.title))].reverse(),
            onOpen: (path) => {
              openFilePreview(path)
            },
            onCancel: () => setDialogOpen(false),
          })
        : null,
    ),
  )
}

/**
 * 错误边界：任何一张卡片渲染抛错都不该让整个画布失效。
 *
 * 没有它的话，一个未捕获异常会让槽位条目被判为失活（active:false），
 * 用户看到的就是「打不开画布」——排查成本极高，所以兜住。
 */
class CanvasBoundary extends React.Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidCatch(error, info) {
    console.error('[zf-in-dsh] canvas render failed', error, info)
  }

  render() {
    if (this.state.error) {
      return React.createElement(
        'div',
        { className: 'zf-shell' },
        React.createElement('p', { className: 'zf-hint zf-error' }, `画布渲染出错：${String(this.state.error?.message ?? this.state.error)}`),
      )
    }
    return this.props.children
  }
}

/** 对外的画布入口：挂错误边界，异常只会显示一行提示，不会让面板消失。 */
function CanvasPanel(props) {
  return React.createElement(CanvasBoundary, null, React.createElement(CanvasSurface, props))
}

// 50-settings.js
/**
 * 设置页：一行总开关（关闭即完全回原版），加上几个简单偏好。
 *
 * 开关不是「隐藏画布」而是整套功能下线：apply 里对 settingsStore 的
 * 订阅会立即撤销侧栏入口与 main 面板注册，只剩这一个设置页——否则用户
 * 就再也打不开了。
 */

/** 开关控件。 */
function Switch({ checked, onChange, label }) {
  return React.createElement(
    'button',
    {
      type: 'button',
      role: 'switch',
      'aria-checked': checked ? 'true' : 'false',
      'aria-label': label,
      className: 'zf-switch',
      onClick: () => onChange(!checked),
    },
    React.createElement('span', { className: 'zf-switch-knob' }),
  )
}

/** 一行布尔偏好。 */
function ToggleRow({ title, description, checked, onChange }) {
  return React.createElement(
    'div',
    { className: 'zf-settings-row' },
    React.createElement(
      'div',
      { className: 'zf-settings-text' },
      React.createElement('span', { className: 'zf-settings-title' }, title),
      React.createElement('span', { className: 'zf-settings-desc' }, description),
    ),
    React.createElement(Switch, { checked, onChange, label: title }),
  )
}

/** 一行数字偏好。 */
function NumberRow({ title, description, value, min, max, onChange }) {
  return React.createElement(
    'div',
    { className: 'zf-settings-row' },
    React.createElement(
      'div',
      { className: 'zf-settings-text' },
      React.createElement('span', { className: 'zf-settings-title' }, title),
      React.createElement('span', { className: 'zf-settings-desc' }, description),
    ),
    React.createElement('input', {
      className: 'zf-number',
      type: 'number',
      min,
      max,
      value,
      onChange: (event) => {
        const parsed = Number(event.target.value)
        if (Number.isFinite(parsed)) onChange(Math.min(max, Math.max(min, parsed)))
      },
    }),
  )
}

/** 设置页正文。 */
function CanvasSettings(props) {
  const t = props.t ?? PLUGIN_CTX.locale.bind(NS)
  const [settings, setSettings] = React.useState(() => settingsStore.getSnapshot())

  React.useEffect(() => settingsStore.subscribe(() => setSettings(settingsStore.getSnapshot())), [])

  const patch = (change) => settingsStore.set(change)

  return React.createElement(
    'div',
    { className: 'zf-settings' },
    React.createElement(ToggleRow, {
      title: t('settings.enable'),
      description: t('settings.enableHint'),
      checked: settings.enabled,
      onChange: (enabled) => patch({ enabled }),
    }),
    React.createElement(ToggleRow, {
      title: t('settings.showLinks'),
      description: t('settings.showLinksHint'),
      checked: settings.showLinks,
      onChange: (showLinks) => patch({ showLinks }),
    }),
    React.createElement(ToggleRow, {
      title: t('settings.colorLinks'),
      description: t('settings.colorLinksHint'),
      checked: settings.colorLinks,
      onChange: (colorLinks) => patch({ colorLinks }),
    }),
    React.createElement(ToggleRow, {
      title: t('settings.showBlank'),
      description: t('settings.showBlankHint'),
      checked: settings.showBlank,
      onChange: (showBlank) => patch({ showBlank }),
    }),
    React.createElement(NumberRow, {
      title: t('settings.liveCards'),
      description: t('settings.liveCardsHint'),
      value: settings.liveCards,
      min: 1,
      max: 20,
      onChange: (liveCards) => patch({ liveCards }),
    }),
    React.createElement(NumberRow, {
      title: t('settings.terminalLines'),
      description: t('settings.terminalLinesHint'),
      value: settings.terminalLines,
      min: 4,
      max: 200,
      onChange: (terminalLines) => patch({ terminalLines }),
    }),
    React.createElement(NumberRow, {
      title: t('settings.ttl'),
      description: t('settings.ttlHint'),
      value: settings.fileWindowTtl,
      min: 0,
      max: 60,
      onChange: (fileWindowTtl) => patch({ fileWindowTtl, terminalWindowTtl: fileWindowTtl }),
    }),
  )
}

// 60-launcher.js
/**
 * 会话页左上角的悬浮小按钮：点一下切到画布。
 *
 * 挂在 `conversation.header.leading`（全局导航，无会话时也在），
 * 所以普通会话视图里它自然就在左上角，且不需要 Session 绑定。
 */
function CanvasLauncher({ size }) {
  const edge = size || 16
  return React.createElement(
    'button',
    {
      type: 'button',
      className: 'zf-launcher',
      title: PLUGIN_CTX ? PLUGIN_CTX.locale.bind(NS)('launcher.open') : 'Canvas',
      onClick: () => setCanvasEnabled(true),
    },
    React.createElement(
      'svg',
      {
        viewBox: '0 0 24 24',
        width: edge,
        height: edge,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        'aria-hidden': 'true',
        style: { display: 'block', pointerEvents: 'none' },
      },
      React.createElement('rect', { x: 2.5, y: 3.5, width: 9, height: 7, rx: 1.6 }),
      React.createElement('rect', { x: 12.5, y: 13.5, width: 9, height: 7, rx: 1.6 }),
      React.createElement('path', { d: 'M7 10.5 V 13.5 H 17', strokeLinecap: 'round' }),
    ),
  )
}

// 62-file-open.js
/**
 * 手动打开文件预览窗。
 *
 * 为什么需要：自动弹出的文件窗只覆盖「agent 读过/改过」的文件。想主动看看
 * 别的文件时没有入口，所以补一个：工具栏按钮 → 输入路径 → 建立只读预览窗。
 *
 * 预览窗与自动窗共用同一套常驻机制（一个文件一个窗、黄金角排布、物理连线、
 * 可手动关闭），区别只是它的内容来自一次显式读取。
 */

/** 文件选择/输入弹层。 */
function FileOpenDialog({ t, onOpen, onCancel, suggestions }) {
  const [value, setValue] = React.useState('')
  const inputRef = React.useRef(null)

  React.useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const submit = () => {
    const path = value.trim()
    if (!path) return
    onOpen(path)
  }

  return React.createElement(
    'div',
    {
      className: 'zf-dialog-mask',
      onPointerDown: (event) => {
        if (event.target === event.currentTarget) onCancel()
      },
    },
    React.createElement(
      'div',
      { className: 'zf-dialog' },
      React.createElement('div', { className: 'zf-dialog-title' }, t('file.open')),
      React.createElement('input', {
        ref: inputRef,
        className: 'zf-input',
        value,
        placeholder: t('file.pathPlaceholder'),
        onChange: (event) => setValue(event.target.value),
        onKeyDown: (event) => {
          if (event.key === 'Enter') submit()
          if (event.key === 'Escape') onCancel()
        },
      }),
      suggestions.length
        ? React.createElement(
            'div',
            { className: 'zf-dialog-suggest' },
            suggestions.slice(0, 8).map((path) =>
              React.createElement(
                'button',
                {
                  key: path,
                  type: 'button',
                  className: 'zf-dialog-suggest-item',
                  onClick: () => setValue(path),
                },
                path,
              ),
            ),
          )
        : null,
      React.createElement(
        'div',
        { className: 'zf-actions' },
        React.createElement('button', { className: 'zf-send', type: 'button', onClick: submit, disabled: value.trim() === '' }, t('file.openAction')),
        React.createElement('button', { className: 'zf-model-btn', type: 'button', onClick: onCancel }, t('file.cancel')),
      ),
    ),
  )
}

// 64-legend.js
/**
 * 连线图例。
 *
 * 画布上有四种连线，第一次看需要个说明。默认折叠成一个小图标，
 * 悬停/点击展开，不占工具栏空间。
 */
function LinkLegend({ t }) {
  const [open, setOpen] = React.useState(false)

  const items = [
    { key: 'delegate', color: 'var(--zf-link-delegate)', dash: null, endpoint: 'arrow' },
    { key: 'terminal', color: 'var(--zf-link-terminal)', dash: null, endpoint: 'dot' },
    { key: 'file', color: 'var(--zf-link-file)', dash: '8 4', endpoint: 'square' },
    { key: 'interaction', color: 'var(--zf-link-interaction)', dash: '3 4', endpoint: 'ring' },
  ]

  /** 用一小段 SVG 表现该类型的线型与端点。 */
  const sample = (item) => {
    const dash = item.dash ?? undefined
    return React.createElement(
      'svg',
      { width: 34, height: 12, className: 'zf-legend-line', 'aria-hidden': 'true' },
      React.createElement('line', {
        x1: 2,
        y1: 6,
        x2: 24,
        y2: 6,
        stroke: item.color,
        strokeWidth: 2,
        strokeDasharray: dash,
        strokeLinecap: 'round',
      }),
      item.endpoint === 'arrow'
        ? React.createElement('path', {
            d: 'M 23 2 L 30 6 L 23 10 z',
            fill: item.color,
          })
        : item.endpoint === 'dot'
          ? React.createElement('circle', { cx: 26, cy: 6, r: 3.5, fill: item.color })
          : item.endpoint === 'square'
            ? React.createElement('rect', { x: 23, y: 3, width: 6, height: 6, fill: item.color })
            : React.createElement('circle', { cx: 26, cy: 6, r: 3, fill: 'none', stroke: item.color, strokeWidth: 2 }),
    )
  }

  return React.createElement(
    'div',
    {
      className: `zf-legend${open ? ' is-open' : ''}`,
      onMouseEnter: () => setOpen(true),
      onMouseLeave: () => setOpen(false),
    },
    React.createElement(
      'button',
      {
        className: 'zf-legend-toggle',
        type: 'button',
        title: t('legend.show'),
        onClick: () => setOpen((value) => !value),
      },
      '?',
    ),
    open
      ? React.createElement(
          'div',
          { className: 'zf-legend-panel' },
          items.map((item) =>
            React.createElement(
              'div',
              { key: item.key, className: 'zf-legend-row' },
              sample(item),
              React.createElement('span', { className: 'zf-legend-label' }, t(`legend.${item.key}`)),
            ),
          ),
        )
      : null,
  )
}
export { CanvasPanel, CanvasSettings, CanvasLauncher, DICT_ZH, DICT_EN, settingsStore, writeSavedView, readSavedView, setCanvasEnabled }
