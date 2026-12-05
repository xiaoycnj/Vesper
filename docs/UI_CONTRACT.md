# UI 接入契约

Windows 桌面工作台由 `zf-desktop` 提供。它通过 WebView2 私有协议把同源 JSON-RPC 2.0 交给同进程内核。需要 HTTP 客户端时，用 `zf serve` 启动服务，默认基址为 `http://127.0.0.1:18641`。

## 传输

- `POST /rpc`：JSON-RPC 请求。
- `GET /health`：无敏感信息的存活检查。
- `GET /`：工作台。HTML、CSS 和 JavaScript 资源内嵌在服务中。
- HTTP 服务启动强制要求 `ZF_ADMIN_TOKEN`，RPC 请求必须带 `Authorization: Bearer <token>`。
- 请求体上限 4 MiB。

IUI 保留 `iui` 围栏，并支持 `dsh-visual` SVG 和 `dsh-ui` 图表及卡片。所有可视内容在工作台本地校验和渲染，Mermaid 围栏显示源码。工作模式下，`fs.search` 查找文件名或匹配文本，`fs.read` 支持 1 起算的 `offset`、`limit` 和 `next_offset`，`fs.edit` 执行需审批的精确替换。读文件返回的 `source_hash` 可用于确认编辑依据。启用写入的入口为「设置 → 工作区 → 允许经审批写入文件」。[上游版本与许可](VISUAL_AND_FILE_NOTICES.md)

桌面独立于模型连接提供 `desktop.info`，返回应用版本 `version` 和目标架构 `arch`。`desktop.breakReminder` 返回从窗口打开算起的剩余毫秒 `remaining_ms`。到三小时后返回 `0`，前端在弹窗显示后用 `{shown:true}` 确认，之后本窗口返回 `null`。刷新网页不会重置计时。

### 消息本机时间

桌面「设置 → 常规 → 消息附带本机时间」控制此功能，默认开启。桌面在提交消息时通过 `run.start.options.local_time_offset_minutes` 传入本机 UTC 偏移，内核将其应用于已保存的发送时间。时间只添加到发往模型的用户文本副本。会话正文、事件和工具输入维持原样。关闭后，新请求也省略历史消息的时间。旧会话里没有时间设置的消息保持原样。

### 首次引导与重置

首次启动在欢迎页确认隐私与数据协议，并完成登录或跳过。随后选择语言与外观、检查与预加载、查看简介。可选日活统计默认关闭，在引导完成时提交。配置检查使用 `desktop.preload` 核对工作区目录与模型配置，同时预读首批会话和旧画布布局，进入工作台时复用这两项结果。

`desktop.reset` 需要 `{"confirmed":true}`。桌面清除保存的账号、模型凭据、插件授权、个性化和统计设置，保留工作区路径、文件、历史会话、画布及已安装的插件包。有运行中的任务时可结束任务后再重试。重启后按重置标记清理工作台偏好并重开首次引导。

### 桌面内嵌浏览器

「设置 → 内嵌浏览器」通过 `browser.open` 打开 Vesper 自带的 WebView2 浏览窗口，参数为 `locale` 和 `dark`。远程页面在独立浏览资料的隐私会话中加载，与地址栏的消息接口和工作台 RPC 隔离。支持 HTTPS 和本机 HTTP、前进、后退、刷新。网页弹窗、下载和设备权限默认关闭，关闭窗口即结束隐私会话。

### 桌面日活统计

「设置 → 常规 → 日活统计」默认关闭，由用户主动开启。`activity.status` 返回本机开关、凭据是否配置、当日是否确认和是否需要重试，`activity.set` 保存 `{enabled}`，`activity.touch` 标记一次用户互动，无需参数。启用后只有互动触发网络请求。开启开关也算一次互动。

部署端可通过桌面进程的 `VESPER_ACTIVITY_KEY` 注入专用统计凭据。该凭据应由服务器限定为仅可上报心跳，并供本发行渠道共用。缺少凭据时停在等待状态。Vesper 不读取账号或模型凭据作为替代。请求发送至 `https://www.zf3d.com/api/agent_api.asp`，使用原版表单 `a=heartbeat`。随机 `machine_id`、版本和专用凭据为有效字段，原协议的账号、模型和项目字段保持空值或零。凭据只放在 POST 正文。服务端仍能看到连接来源 IP。

每个数据目录按 UTC+8 自然日生成一个随机标识。成功确认后当日不再发送。失败后间隔至少两分钟，下一次互动可用同一标识重试。仅保留当前记录和开关；返回的正文用于检查确认，既不显示也不执行。统计口径为日内去重的活跃安装实例。跨日标识无法用于计算周活或月活。

## 使用 ChatGPT 登录

首次引导和「设置 → 账号与登录」提供系统浏览器授权。桌面使用 OpenAI 的公开动态注册入口，分别保存每次注册签发的客户端 ID 与验证过的 `sub`。程序验证 ID 令牌签名、签发方、受众、过期时间和本次随机 `nonce`，将浏览器回调限定在 `127.0.0.1` 的 `/auth/callback`。程序检查 `state` 后以 PKCE S256 换取凭据。

`chatgpt.accounts` 返回账号的本机标识、名称、邮箱和连接状态。`chatgpt.start`、`chatgpt.poll`、`chatgpt.cancel` 管理授权。`chatgpt.restore` 尝试续期，`chatgpt.select` 切换已保存账号，`chatgpt.models` 刷新当前账号的模型目录。`chatgpt.signOut` 尝试撤销刷新令牌并清除本机凭据，保留此账号的注册以便再次登录。凭据和模型缓存使用 Windows DPAPI 存储。

拿到 `resource.invoke` 和 `chatgpt.tokens.use.direct` 后，Vesper 从 OpenAI 的 `/v1/models` 拉取可见套餐模型。选择器显示目录名称，实际将对应的 `slug` 发给 `/v1/responses`，请求使用 `stream: true` 和 `store: false`。套餐模型需要明确选择，不能由 AutoRouter 选中，也不会自动换至 API Key。会话在首次发送时绑定所用 ChatGPT 账号。Google 登录暂为预留入口。

[OpenAI 注册与登录](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) · [账号与会话](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)

## 桌面社区账号

社区账号 RPC 由桌面 WebView 的私有协议提供。登录成功后，桌面内核可根据账号的线路凭据注册 `zhufeng-community` 模型提供商。

| 方法 | 参数 | 行为 |
|---|---|---|
| `community.status` | `{}` | 显示本机保存的社区会话状态 |
| `community.accounts` | `{}` | 返回账号列表和当前账号 ID，供桌面账号菜单使用 |
| `community.switch` | `id` | 选择一个已登录账号，并刷新社区模型连接 |
| `community.login` | `username`, `password` | 通过 HTTPS 登录原朱峰社区并保存会话 |
| `community.oauth.providers` | `{}` | 返回社区与 GitHub 登录入口是否已注册 |
| `community.oauth.start` | `provider` | 在默认浏览器打开已注册的原生授权入口，返回尝试 ID |
| `community.oauth.poll`, `community.oauth.cancel` | `id` | 查询本次授权或关闭回调监听 |
| `community.refresh` | `{}` | 向社区检查保存的会话是否有效 |
| `community.logout` | `id?` | 移除指定账号的本机登录态，省略时移除当前账号 |
| `community.profile`, `community.syncModels` | `{}` | 查看个人配置或刷新账号模型目录 |
| `community.saveProfile` | `display_name`, `default_model`, `instructions` | 保存本机的个人配置 |
| `community.checkin` | `{}` | 提交每日签到 |
| `community.balance`, `community.recharge` | `{}` | 在系统浏览器打开社区对应页面 |

会话和个人配置存储在数据目录内，使用当前 Windows 用户的 DPAPI 加密。密码只用于本次登录。模型线路凭据只用于社区目录与官方中转。对话、编程偏好和工具结果会随社区模型请求发送。

授权注册见 [朱峰社区桌面授权](COMMUNITY_OAUTH.md)。`run.progress` 支持可选的 `thinking` 游标并返回当前的布尔状态。前端只需要这个状态来呈现思考提示。

项目仪表盘通过 `project.activity` 读取会话、运行和工具统计。桌面 RPC `studio.readMetric` 按 URL、选择器和属性读取网页值。 `studio.workspace` 和 `studio.saveWorkspace` 读取和保存本机工具工作目录与权限。

任务监督通过 `project.supervision` 传入当前项目和账号可见的 `sessions`，返回活跃运行、各会话的最近一次运行，以及仍待验收或返工的团队任务。结果包含状态、时间、来源会话、待审批数量及人工验收结果，不含提示词、工具参数或运行输出。任务列表可直接进入会话查看审批或停止运行。团队成员页可显式选择来源会话和最多 12 个工作会话成员，每个接收成员通过现有的 `collab.dispatch` 独立启动任务。账号绑定的派发使用当前明确选择的供应商和账号，仍走普通运行权限。已完成的团队任务可经 `project.review` 保存 `accepted`（验收通过）或 `needs_changes`（需返工），记录保存在本机，标记返工不自动重跑。

会话总览对大画布仅挂载视口及缓冲区附近的普通会话卡，运行中或展开的卡保持可用。搜索定位范围包含未挂载的会话，窗口坐标仍沿用现有画布视图数据。

## 方法

新建会话的 `session.create.mode` 接受 `chat` 或 `work`，保存为 `Session.metadata.conversation_mode`。桌面新会话默认选中聊天。会话创建后模式固定，旧数据和省略参数的 API 调用按工作模式处理。聊天模式保留联网搜索、生图和 IUI，内核拒绝本地文件操作、终端、工作区 Skill 和协作派发。工作模式沿用现有工作区权限和审批。联网搜索 `web.search` 使用 DuckDuckGo Lite，只发送搜索词，返回标题、链接和摘要。桌面中点击来源链接走 `link.open`，由系统浏览器打开 HTTP 或 HTTPS 地址。

社区对话会关联发起请求的账号。账号切换后，本机公共工作区仍可使用，社区对话列表按当前账号显示。旧版明确记录了社区服务商的对话归入原账号，缺少旧服务商标记的历史保持可读。

桌面对话收到明确生图请求时会开放 `list_image_models` 和 `image_gen`。后者复用设置中的已启用模型和凭据，接受提示词、模型、服务商、尺寸、质量和背景。每轮允许首次出图和一次重试。启用了视觉能力的对话模型会在工具调用完成后收到图片预览；文本模型收到产物信息。生成结果同时出现在对话和生图管理器。请求通过用户已配置的服务商发出。

`assistant.profile` 读取本机助手称呼。首次设置通过 `assistant.onboard` 传入 `name`，留空时传入 `null` 并登记一次取名询问。`assistant.onboard.dismiss` 收起询问。`assistant.name.set` 保存个性化界面直接设置的名字，`null` 恢复默认称呼。

聊天中的 `agent.name.ed` 只在当前用户输入获得授权时开放。`run.start.options.assistant_rename` 的 `setup` 仅用于首次取名询问中的输入，`request` 仅用于聊天区用户主动发送的消息。内核从当前输入确定唯一可写入的称呼。显式示例包括 `以后叫你小岚` 和 `/rename 小岚`。已经变更的称呼会阻止更早启动的改名请求写入。

旧数据浏览通过 `legacy.layout` 和 `legacy.history` 提供。历史方法接受 `id`、`limit?`、`offset?`。桌面私有协议在用户尚未配置模型时可以读取本机历史。风筝派发使用 `collab.dispatch`，参数为 `from`、`to`、`input`。它在接收会话创建一个普通运行，并保存来源会话 ID。运行过程沿用现有工具权限、审批和取消。结果可由用户放回来源会话的草稿。

桌面模型和生图由 WebView 私有 RPC 暴露。`studio.profiles` 读取配置，`studio.save` 写入模型资料。设置中的模型配置页保存后会刷新当前聊天模型目录。`image.profiles`、`image.create`、`image.list`、`image.delete` 管理文生图历史。请求中的图片密钥只用于当次请求。结果保存在数据目录内。`skill.list` 返回内置、工作区和已启用插件提供的技能。`routing: "auto"` 按规则选择已启用的聊天模型。显式指定的提供商或模型优先。

| 方法 | 参数 | 返回 |
|---|---|---|
| `kernel.health` | `{}` | 版本、Provider、工具、活跃运行数 |
| `provider.list` | `{}` | 脱敏 Provider 列表 |
| `tool.list` | `{}` | 工具 schema 与危险级别 |
| `session.create` | `title`, `metadata?`, `mode?` | Session |
| `session.list` | `limit?`, `offset?` | Session[] |
| `session.get` | `id` | Session |
| `session.delete` | `id` | `{deleted}` |
| `run.start` | `session_id`, `input`, `options?` | 新 Run |
| `run.get` | `id` | Run |
| `run.list` | `session_id?`, `limit?` | Run[] |
| `run.events` | `id`, `after?`, `limit?` | KernelEvent[] |
| `run.cancel` | `id` | `{cancelled}` |
| `run.wait` | `id`, `timeout_secs?` | 终态 Run |
| `approval.list` | `run_id` | 待审批 Approval[] |
| `approval.resolve` | `id`, `approved` | Approval |
| `workspace.info` | `{}` | 工作区、只读策略、脱敏提供商与默认模型 |
| `automation.list` | `{}` | 启动自动任务调度并列出任务 |
| `automation.add` | `name`, `prompt`, `interval_minutes?` | 创建自动任务及其会话 |
| `automation.cancel` | `id` | `{cancelled}` |
| `memory.list` | `{}` | 最近保存的记忆 |
| `memory.add` | `content`, `tags?` | 已保存的记忆 |
| `memory.search` | `query` | FTS 查询结果 |
| `memory.delete` | `id` | `{deleted}` |
| `plugin.list` | `{}` | 工作区插件清单、启用状态、包含的技能和无法读取的条目 |
| `plugin.setEnabled` | `{id, enabled}` | 启停工作区的 Codex 格式技能插件 |
| `skill.list` | `{}` | 已发现技能的名称、描述、来源和启用状态 |
| `skill.info` | `{}` | 当前工作区的技能目录 |
| `skill.setEnabled` | `{id, enabled}` | 启停单个技能 |

独立技能位于工作区 `.agents/skills/<id>/SKILL.md`。也可把朱峰原版的 `skill.json` 和它引用的同目录 Markdown 正文一起复制到该技能目录。原版自动注入、工具和表单声明不生效。本地 Codex 插件位于 `plugins/<插件名>`，在 `.codex-plugin/plugin.json` 声明与目录同名的 `name`，可用 `skills` 指定包内相对目录或目录数组，默认查找 `skills/`。

工作模式支持输入区选择技能和消息开头的 `$技能ID`，插件技能使用 `$插件名/技能ID`。目录发现读取元数据，发送请求时才加载所选技能正文。插件启用只开放其技能，MCP、Hooks、Apps 和命令未接入。已有 Rust 插件仍可查看清单。

### 本地插件市场

Windows 桌面在设置的插件页读取当前工作区的 `plugins/market/*.zplug`，也可由文件选择器导入单个包。没有远程目录请求。管理记录按工作区保存到数据目录的 `.vesper-plugin-store`，卸载将记录移入该目录的回收区，市场源文件和用户手动管理的插件目录保留。

`zplug@1` 支持原版 ZIP 加 JSON 尾部格式，验证 ZIP 与清单的 SHA-256、插件 ID、归档路径和大小。SHA-256 用于验证完整性，包内校验和不验证发布者。包内 `skills/<id>/SKILL.md` 需单独授权，工作会话选用时正文会发送给配置的模型。

Python 插件在独立 Wasmtime 进程内运行，使用只读临时目录和独立环境。安装或更新以及修改权限时，可单独选择工具注册、文件读取、文件写入和联网。工具只在工作会话注册，复用现有工具审批。能写文件或联网的调用需逐次审批。修改权限、更新或卸载会使使用旧版本授权的调用失效，包括已经开始的调用。

插件通过 `ctx.files.read(name)`、`ctx.files.write(name, text)` 和 `ctx.net.fetch(url)` 访问 Rust 代理。文件名限工作区的 `plugin-files/<id>/` 下的单个常规文件，读写上限 64 KiB。原版通过 `open/stat` 读取文件的工具拿到所请求文件的只读副本。网络仅允许用户填写的公开 HTTPS 主机，按解析出的公开地址连接，禁用重定向，不继承代理、Cookie 或凭据。沙箱未挂载应用配置、凭据目录或工作区。原版 HTTP 路由、事件、定时任务和插件管理入口未接入 Python 沙箱。

发行包的运行时使用 Wasmtime C API v51.0.0 与 CPython WASI v3.15.2。使用 `scripts/build-plugin-runtime.ps1` 校验并构建运行时，然后将输出目录作为打包脚本的 `-PluginRuntime` 参数。

| 桌面接口 | 参数 | 行为 |
|---|---|---|
| `plugin.market.list` | `{}` | 查看已安装包、本地市场及拒绝的文件 |
| `POST /plugin-package` | 原始包字节 | 从桌面同源界面导入，返回待确认预览，最大 10 MiB |
| `plugin.market.preview` | `{source, digest}` | 预览某个市场包的安装或更新 |
| `plugin.market.review` | `{id, action}` | 预览已安装包的 Skill 授权、Python 权限或卸载，`action` 取 `grant`、`python` 或 `remove` |
| `plugin.market.apply` | `{token, grant_skills, python_grants?}` | 使用一次性预览令牌应用显式选择，更新需重新授权 |
| `plugin.market.cancel` | `{token}` | 放弃预览 |
| `plugin.market.revoke` | `{id, digest}` | 撤销该版本的技能授权 |
| `plugin.market.probePython` | `{id}` | 在沙箱里运行已授权插件的工具发现，返回名称和说明 |

兼容实现参考 [Codex 技能运行入口](https://github.com/openai/codex/blob/592e0c28f25ad311d957f64cfcbec4a6ee73d44f/codex-rs/core/src/skills.rs) 和 [Codex 插件清单解析](https://github.com/openai/codex/blob/592e0c28f25ad311d957f64cfcbec4a6ee73d44f/codex-rs/core-plugins/src/manifest.rs)。

`run.start.options` 支持 `provider_id`、`model`、`temperature`、`max_tokens`、`max_turns`。工作模式下可传 `skills` 指定技能 ID。

## 事件

每个事件包含：

```json
{
  "id": "event-uuid",
  "session_id": "session-uuid",
  "run_id": "run-uuid",
  "seq": 12,
  "kind": "tool.finished",
  "payload": {},
  "created_at": "2026-12-02T00:00:00Z"
}
```

当前事件类型：

- `session.created`
- `run.created`, `run.started`, `run.finished`, `run.failed`, `run.cancelled`
- `turn.started`
- `model.message`
- `tool.started`, `tool.finished`, `tool.approval_required`
- `loop.warning`

UI 轮询建议：首次 `after=0`，每次把最后一个 `seq` 作为下一次游标。运行终态后读取一次尾事件即可。

工作台自动任务使用独立的 `automations.db`，每个任务在自己的会话中运行。间隔任务首次立即运行，后续按间隔调度。通用 JobStore、系统、应用、Windows 自动化、媒体和浏览器领域能力还可通过 `zf services` CLI 与 Rust 库调用。

## 错误

JSON-RPC 标准错误：

- `-32600` 无效请求
- `-32601` 方法不存在
- `-32602` 参数错误
- `-32603` 内部错误
- `-32000` 运行取消或超时

HTTP 401 表示缺少或错误的管理员 token。

