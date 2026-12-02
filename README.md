# Codex AGY Bridge for Windows

在 Windows 上用 Codex CLI 或 Codex 桌面调用 Google Antigravity CLI（`agy`）。选 Gemini 4 Neon 后，模型通过本地 `agy acp` 回答。需要读文件、改代码或跑测试时，工具请求交回当前 Codex 会话，沿用这次会话的沙箱和审批设置。桌面混合模式下，GPT 请求经本地桥接转发到 OpenAI。

## 使用优势

- **同一对话切换 GPT 和 Gemini。** Codex 桌面保留 GPT 模型，并增加一个 Gemini 4 Neon 入口，支持 Low、Medium、High、XHigh 四档。切回 GPT 时，桥接会清理 Gemini 专用的会话标记。
- **终端可以单独启用。** 选择隔离模式后，用 `codex -p neon` 进入 Gemini 会话。安装器只添加专用配置，日常的 `codex` 命令继续使用原有默认线路。
- **复用现有登录和 Codex 工具。** Gemini 使用官方 agy 的 Google 登录，GPT 使用 Codex 的 ChatGPT 登录。桥接不要求另填模型 API Key，也不依赖 Claude CLI。
- **适配 Windows 的日常使用。** 通过 Windows 命名管道传递工具请求，支持当前用户登录时后台启动，支持读取系统代理，并提供状态、停止和回滚脚本。
- **聊天里就能看用量。** 在 Neon 对话输入 `!agy-usage`，可查看这台机器经桥接记录的近 5 小时、24 小时、7 天用量。查询在本机处理。Google 账户的剩余额度以 agy 自带的 `/usage` 为准。

## 本次更新

- **模型菜单更好找。** 默认将 Neon 放到模型菜单前面，同时保留首个 GPT 选项。Carbon、Hydrogen、Claude Sonnet 5.5 和 Claude Opus 5.5 可以按账户可用性选配。
- **减少额外请求和输入。** 空回复直接报错，由你决定是否重试。默认向 AGY 提供最多 32 个 Codex 工具，重建会话时的历史回传预算约为 50K Token。Neon 模型窗口仍为 512K。
- **桌面工具按需开启。** 要在 AGY 对话中使用桌面或浏览器工具，可以让当前消息以 `!agy-desktop` 开头。可用工具仍取决于 Codex 当前会话提供的权限和功能。
- **把两种用量指标分开。** 工具交接时的上下文占用仍可在本地看板查看。轮次完成后向 Codex 返回 ACP 上报的输入、缓存和输出用量。

## 安装

需要 Windows、PowerShell、Node.js 22.15 或更新版本、npm，以及已分别登录的 Codex 和官方 Antigravity CLI。先运行 `agy models`，确认自己的账户有 Gemini 4 Neon。克隆仓库后请保留该目录，后台任务从这里加载程序。

```powershell
git clone https://github.com/arwdhy/codex-agy-bridge-windows.git
cd codex-agy-bridge-windows
.\acp-bridge\scripts\install-neon.ps1
```

默认安装桌面混合模式并设置登录自启。重启 Codex 桌面，在模型列表中选择 **Gemini 4 Neon**，再选推理强度。命令行也可以运行 `codex -p neon`。

只需 CLI 时，在仓库根目录使用以下安装方式。

```powershell
.\acp-bridge\scripts\install-neon.ps1 -Mode isolated
codex -p neon
```

## 启用更多 AGY 模型

运行 `agy models`，确认账户支持哪些模型，然后参照 [多模型示例配置](acp-bridge/config.models.example.json) 更新 `%USERPROFILE%\.agy-neon-bridge\config.json`。没有本地配置时可以复制示例，再删除账户不支持的可选模型。有现有配置时，只合并示例的 `models` 内容并保留其他设置。

已有安装可以在原目录更新代码并重启桥接。等正在使用桥接的任务结束后，在仓库根目录执行。

```powershell
git pull --ff-only
.\acp-bridge\scripts\start-bridge.ps1 -Restart
```

重新打开桌面模型菜单。如果桌面还在显示缓存的旧菜单，可以退出并重新打开 Codex。

## 状态和回滚

```powershell
.\acp-bridge\scripts\status-bridge.ps1
.\acp-bridge\scripts\rollback-neon.ps1
```

回滚脚本移除桥接管理的 Codex 配置及登录任务。默认监听地址为 `127.0.0.1:18789`。桥接适合单用户本机使用。请求内容会发送给所选模型服务，混合模式的标题等后台请求可能会发给 OpenAI。运行时日志、会话标记和本机用量记录位于用户目录下的 `.agy-neon-bridge`，请勿把该目录或个人 Codex 配置附在公开 issue 中。

## 运行测试

```powershell
cd acp-bridge
npm ci
npm test
```

测试使用模拟 agy 和本机测试服务，覆盖模型切换、工具交接、配置回滚、HTTP 和 WebSocket。真实账号可用的模型取决于服务提供方。

## 来源与许可

本项目基于 EthanSK 的 MIT 许可项目适配，沿用了 ACP 模型接入和工具转发设计，增加了 Windows 启动管理、隔离 CLI 配置和本地用量视图。WebSocket 使用 MIT 许可的 ws。Codex 与 Google Antigravity 需分别安装。[上游项目](https://github.com/EthanSK/claude-in-codex/tree/75dfefc93827809d4b5f99568347faef400fc1ef) · [第三方说明](THIRD_PARTY_NOTICES.md) · [项目许可](LICENSE)
