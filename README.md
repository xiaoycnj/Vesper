<div align="center">
  <img src="ui/brand/vesper.png" width="80" height="80" alt="Vesper 图标">
  <h1>Vesper</h1>
  <p>把 AI 聊天、项目和无限画布放进同一个 Windows 工作台。</p>
  <p><a href="https://github.com/xiaoycnj/Vesper/releases/tag/v0.1.11-team-tools-preview.1"><strong>下载 Windows x64 预览版</strong></a> · <a href="#从源码构建">从源码构建</a> · <a href="LICENSE.md">MIT 许可证</a></p>
  <img src="docs/images/windows-welcome.png" width="840" alt="Windows 桌面版首次启动，显示 Vesper 登录方式、主题和语言选项">
</div>

## 在 Windows 上开始

1. 从预发行版下载 `Vesper-Setup-0.1.11-x64.exe` 并运行安装器。安装器按当前用户安装，缺少 WebView2 时会启动微软官方安装程序。
2. 也可下载 `Vesper-0.1.11-team-tools-preview.1-windows-x64.zip`，完整解压到可写目录，再双击 `Vesper.exe`；保留同目录的 `WebView2Loader.dll`。便携版需要系统已安装 [Microsoft Edge WebView2 Evergreen Runtime](https://developer.microsoft.com/microsoft-edge/webview2/#download-section)。
3. 首次打开时可连接 ChatGPT、登录朱峰社区或跳过登录，然后完成 OOBE。自备 API Key 的服务商在「设置 → 模型」配置，之后在聊天输入区切换模型。

便携版会在解压目录初始化 `config.toml` 和本地数据。安装版把应用放在 `%LOCALAPPDATA%\Programs\Vesper`，数据仍由应用按本机配置管理。两种版本都包含已授权的 Python WASM 插件沙箱。可用 `Vesper.exe --config <配置文件的绝对路径>` 打开另一份配置。截图来自 Windows 首次启动烟测，未登录账号。

## 工作台功能

| 功能 | 从哪里开始 |
| --- | --- |
| 聊天与工作模式 | 新会话选择模式。聊天支持流式回复、互动卡片、搜索和生图。工作模式可在配置允许的工作区中使用文件和终端工具。写入和命令仍需审批。 |
| 无限画布与项目 | 在画布上摆放会话、图片和便签，支持搜索定位、批量选择、复制粘贴和大画布视口渲染。项目仪表盘支持协作派活、运行监督、审批状态和完成复核。 |
| 模型与生图 | 「设置 → 模型」配置 OpenAI 兼容接口、Responses 或 Anthropic Messages。兼容的生图服务可在对话和生图管理器中使用。 |
| 账号与登录 | 首次引导和设置共用账号入口，支持添加、切换或退出账号。供应商角标用来识别账号来源。 |
| 扩展与外观 | 设置中管理 Skill 和插件授权，也可切换主题、动效、简体中文与英文。Python 插件在独立 WASM 沙箱运行，工具、联网和文件权限分开授权。 |

### ChatGPT 授权状态

Vesper 使用 OpenAI 的官方开源授权流程，在系统浏览器完成授权。只有实际获授套餐权限且目录返回可用模型时，ChatGPT 才会出现在模型选择器中。凭据由 Windows DPAPI 加密，已绑定的会话按账号隔离。套餐请求失败时不会自动改走 API Key。[授权说明](docs/CHATGPT_SIWC.md)

本预发行版覆盖 Windows 桌面模拟验收、团队任务监督和复核、240 个会话画布的虚拟化、三类右键菜单、文件搜索/分页读取/审批差异/产物预览，以及 IUI、图表和 SVG 输出。使用本地模拟模型，无真实推理请求。全新 ChatGPT 授权、真实套餐推理、Google 登录及第三方服务可达性未在本次发布中测试；Google 登录暂未开放。性能和内存评测单中仍标记待测的同负载指标没有推断为已领先。

本次代码共同贡献者：Codex。

## 从源码构建

使用当前 Rust stable 工具链。Windows 构建可使用 MSVC 和 Visual Studio Build Tools，或 Windows GNU 工具链及 MinGW-w64。

```powershell
cargo build --locked --release -p zf-desktop
pwsh -File ./scripts/package-desktop.ps1 -SkipBuild
```

第二条命令会把本地构建复制到源码目录的 `Vesper.exe`。独立运行内核的入口为 `cargo run -p zf-cli -- --help`。HTTP 模式需要设置 `ZF_ADMIN_TOKEN`。[CLI 与领域服务](docs/SERVICES.md)

```powershell
cargo fmt --all --check
cargo check --workspace --all-targets
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
```

[架构](docs/ARCHITECTURE.md) · [桌面迁移](docs/DESKTOP_MIGRATION.md) · [JSON-RPC 契约](docs/UI_CONTRACT.md) · [旧模块映射](docs/MIGRATION.md)
