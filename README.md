<div align="center">
  <img src="ui/brand/vesper.png" width="80" height="80" alt="Vesper 图标">
  <h1>Vesper</h1>
  <p>把 AI 聊天、项目和无限画布放进同一个 Windows 工作台。</p>
  <p><a href="https://github.com/xiaoycnj/Vesper/releases/tag/v0.1.10-accounts-preview.1"><strong>下载 Windows x64 预览版</strong></a> · <a href="#从源码构建">从源码构建</a> · <a href="LICENSE.md">MIT 许可证</a></p>
  <img src="docs/images/windows-welcome.png" width="840" alt="Windows 桌面版首次启动，显示 Vesper 登录方式、主题和语言选项">
</div>

## 在 Windows 上开始

1. 下载预发行版中的 `Vesper-0.1.10-accounts-preview.1-windows-x64.zip`，把整个 ZIP 解压到一个可写的新文件夹。
2. 双击 `Vesper.exe`。把随包的 `WebView2Loader.dll` 留在 EXE 旁边。若窗口提示缺少运行时，安装 [Microsoft Edge WebView2 Evergreen Runtime](https://developer.microsoft.com/microsoft-edge/webview2/#download-section) 后重试。
3. 完成首次引导。可以登录朱峰社区、连接 ChatGPT 或跳过登录。自备 API Key 的服务商在「设置 → 模型」配置，之后在聊天输入区切换模型。

便携版会在解压目录初始化 `config.toml` 和本地数据。可用 `Vesper.exe --config <配置文件的绝对路径>` 打开另一份配置。截图来自 Windows 首次启动烟测，未登录账号。

## 工作台功能

| 功能 | 从哪里开始 |
| --- | --- |
| 聊天与工作模式 | 新会话选择模式。聊天支持流式回复、互动卡片、搜索和生图。工作模式可在配置允许的工作区中使用文件和终端工具。写入和命令仍需审批。 |
| 无限画布与项目 | 在画布上摆放会话、图片和便签，也可使用项目仪表盘整理会话。旧版布局与历史可通过迁移命令接入。 |
| 模型与生图 | 「设置 → 模型」配置 OpenAI 兼容接口、Responses 或 Anthropic Messages。兼容的生图服务可在对话和生图管理器中使用。 |
| 账号与登录 | 首次引导和设置共用账号入口，支持添加、切换或退出账号。供应商角标用来识别账号来源。 |
| 扩展与外观 | 设置中管理 Skill 和插件授权，也可切换主题、动效、简体中文与英文。部分 Python 插件需要单独的沙箱运行时。 |

### ChatGPT 授权状态

Vesper 使用 OpenAI 的官方开源授权流程，在系统浏览器完成授权。只有实际获授套餐权限且目录返回可用模型时，ChatGPT 才会出现在模型选择器中。凭据由 Windows DPAPI 加密，已绑定的会话按账号隔离。套餐请求失败时不会自动改走 API Key。[授权说明](docs/CHATGPT_SIWC.md)

**本预发行版已通过 Windows 启动与界面烟测、模拟 OAuth、套餐目录及 SSE 测试。真实 ChatGPT 登录和套餐推理尚未实测，OpenAI 是否接受公开发行版的注册仍待确认。Google 登录暂未开放。**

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
