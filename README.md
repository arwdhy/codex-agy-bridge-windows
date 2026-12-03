# Codex AGY Bridge for Windows

**在 Windows 上把 Google Antigravity（AGY）接入 Codex CLI / Codex Desktop：在 Codex 中使用 Gemini，同时保留 Codex 的工具执行与权限控制。**

[简体中文](README.md) · [English](README_EN.md)

> 适合已经在使用 Codex 和官方 Antigravity CLI、希望在同一套 Codex 工作流中使用 Gemini 的 Windows 开发者。

## 它解决什么问题？

Codex 原生使用 GPT 模型。这个项目通过本机 ACP 桥接，把官方 Antigravity CLI（`agy`）中的 Gemini 模型接入 Codex：

- **Codex Desktop 混合模式：** 在模型菜单中选择 Gemini 4 Neon，也可以切回原有 GPT 模型。
- **Codex CLI 隔离模式：** 使用独立的 `neon` profile 启动 Gemini，不改变日常 `codex` 命令的默认线路。
- **沿用 Codex 工具：** Gemini 需要读写文件、执行命令或运行测试时，请求会交回当前 Codex 会话；实际操作仍由 Codex 执行，并遵循该会话的沙箱和审批设置。
- **复用官方登录：** Gemini 使用已登录的官方 AGY CLI；GPT 使用 Codex 原有的 ChatGPT 登录。桥接不要求另外填写模型 API Key。
- **本机用量视图：** 在 Gemini 对话中输入 `!agy-usage`，查看本机经桥接记录的近 5 小时、24 小时和 7 天用量。

它**不会**绕过服务商的额度或访问限制，也不会让账号自动获得未开放的模型。模型是否可用取决于你的 AGY 账号和当前模型目录。

## 工作原理

```mermaid
flowchart LR
    C["Codex CLI / Desktop"]
    B["本机 ACP Bridge<br/>127.0.0.1:18789"]
    A["官方 Antigravity CLI<br/>agy acp"]
    G["Google / AGY 模型服务"]
    O["OpenAI<br/>Desktop 混合模式中的 GPT 请求"]

    C <-->|"本地模型路由 / 响应"| B
    B <-->|"ACP"| A
    A <-->|"已登录的 AGY 会话"| G
    B <-->|"GPT 请求（仅 Desktop 混合模式）"| O
    A -->|"工具请求"| B
    B -->|"交回当前 Codex 会话执行"| C
```

- Gemini 请求通过官方 AGY CLI 的 ACP 接口处理。
- Gemini 发起的工具调用会回到当前 Codex 会话，由 Codex 按当前权限执行。
- Desktop 混合模式下，GPT 请求经本机桥接转发到 OpenAI。
- 默认监听地址为 `127.0.0.1:18789`，仅绑定本机回环地址。

## 两种使用模式

| 模式 | 适用场景 | 行为 |
| --- | --- | --- |
| **Desktop 混合模式（默认）** | 主要使用 Codex Desktop | 保留 GPT 模型，并增加 Gemini 4 Neon 入口；安装器管理桥接路由，并默认配置登录自启动 |
| **CLI 隔离模式** | 只想在终端使用 Gemini | 创建 `neon` profile；不修改已有的 `openai_base_url` 路由，日常 `codex` 命令保持原样 |

## 安装

### 前置条件

请先准备：

- Windows 和 PowerShell。按下文使用 `git clone` 时需要 Git。
- Node.js **22.15.0 或更新版本**，以及 npm
- 已安装并登录的 Codex CLI。选择桌面混合模式时，还需要安装 Codex Desktop。
- 已安装并登录的官方 Google Antigravity CLI（`agy`）
- 在 `agy models` 输出中确认账号可用的 Gemini 4 Neon 模型

安装器会检查 `node`、`npm`、`codex` 和 `agy` 是否可用，并默认检查 AGY 模型目录中是否存在 `gemini-4-neon-high`。如果模型尚未对你的账号开放，安装会停止，不会替你解锁模型。

### 获取源码

可以从 [Releases](https://github.com/arwdhy/codex-agy-bridge-windows/releases) 下载已发布的源码 ZIP，解压后在含有 `acp-bridge` 的目录执行后续命令。也可以在 PowerShell 中运行以下命令获取最新源码。请保留解压或克隆后的目录，后台任务会从这里加载桥接程序。

```powershell
git clone https://github.com/arwdhy/codex-agy-bridge-windows.git
cd codex-agy-bridge-windows
```

### 方式 A：Codex Desktop（默认）

在仓库根目录执行：

```powershell
.\acp-bridge\scripts\install-neon.ps1
```

安装完成后：

1. 完全退出并重新打开 Codex Desktop。
2. 在模型菜单中选择 **Gemini 4 Neon**。
3. 根据任务选择 Low、Medium、High 或 XHigh 推理强度。
4. 需要 GPT 时，直接在模型菜单切回原有 GPT 模型。

### 方式 B：Codex CLI 隔离模式

在同一仓库根目录执行。`-NoAutostart` 跳过创建登录任务，桥接仍会立即启动。

```powershell
.\acp-bridge\scripts\install-neon.ps1 -Mode isolated -NoAutostart
codex -p neon
```

也可以显式选择模型配置：

```powershell
codex -p neon -m gemini-4-neon-xhigh
```

隔离模式只添加桥接所需的 provider 配置和 `neon` profile，不会替换你原有的 `openai_base_url`。

## 常用管理命令

在仓库根目录执行：

| 操作 | 命令 |
| --- | --- |
| 查看桥接状态 | `.\acp-bridge\scripts\status-bridge.ps1` |
| 启动或重启桥接 | `.\acp-bridge\scripts\start-bridge.ps1 -Restart` |
| 停止桥接 | `.\acp-bridge\scripts\stop-bridge.ps1` |
| 回滚桥接配置 | `.\acp-bridge\scripts\rollback-neon.ps1` |

请先结束正在运行的桥接任务。回滚脚本会移除登录任务、停止桥接，再清理带有本项目标记的 Codex 路由、provider 和 `neon.config.toml`。用户目录 `.agy-neon-bridge` 下的桥接配置、用量及日志仍保留。回滚后完全退出并重新打开 Codex Desktop。自定义过端口时，为状态、启动、停止和回滚命令都传入同一个 `-Port`。同一 Windows 用户下的安装共用一个登录任务，回滚自定义端口的安装也会移除该任务。

更新已有安装时，先结束正在运行的桥接任务，再执行：

```powershell
git pull --ff-only
.\acp-bridge\scripts\start-bridge.ps1 -Restart
```

如果更新涉及依赖变化，请重新运行安装脚本。

## 用量与可选桌面工具

### 查看本机桥接用量

在 Gemini 对话中输入：

```text
!agy-usage
```

它展示的是**这台机器通过桥接记录的用量**，不是 Google 账号的实时剩余额度。账号可用额度请以官方 AGY 提供的 `/usage` 信息为准。

桥接运行时，也可以在本机打开：

`http://127.0.0.1:18789/usage/ui`

### 按需启用桌面工具

如果当前 Codex 会话提供了桌面或浏览器工具，可以在需要使用它们的消息开头加入：

```text
!agy-desktop
```

这只会请求当前消息启用可用的桌面工具；实际可用范围仍由当前 Codex 会话提供的工具和权限决定。

## 模型配置

默认安装只提供 **Gemini 4 Neon**。仓库中的 [多模型示例配置](acp-bridge/config.models.example.json) 还列出了其他可选模型配置。

启用前请先运行 `agy models`，确认你的账号实际支持对应模型，并删除不支持的条目：

- 如果本机还没有 `%USERPROFILE%\.agy-neon-bridge\config.json`，可以复制示例配置作为起点。
- 如果已经有该文件，只合并示例中的 `models` 内容，保留现有的其他设置。
- 示例配置不代表你的账号一定拥有这些模型，也不保证所有模型都能使用相同的推理档位。

## 默认行为与安全边界

- 监听地址默认为 `127.0.0.1:18789`。桥接适用于受信任的单用户 Windows 环境，本地 AGY 路由没有单独的客户端认证。请保持回环监听。
- 默认最多向 AGY 提供 32 个 Codex 工具；会话重建时的历史回传预算默认约为 50K tokens。
- Gemini 4 Neon 的默认上下文窗口配置为 512K；实际模型能力和账号可用性以服务商为准。
- 本机桥接状态、会话标记和用量记录默认保存在用户目录下的 `.agy-neon-bridge`。不要把该目录、个人 Codex 配置或认证信息上传到公开 Issue。
- 提示词、模型请求以及模型处理所需的工具结果会发送给所选模型服务。请勿提交你无权向相应服务商披露的数据。
- 修改现有 `config.toml` 时，安装器会先生成带时间戳的备份，并拒绝覆盖非本项目管理的 `openai_base_url` 或 `antigravity` provider 配置。不要手动删除配置标记来强行安装。
- 安装器会创建或更新 Codex home 下的 `neon.config.toml`。有同名的非托管配置时，安装器会停止并保留原文件。重新安装前，请先备份你对桥接生成的 profile 所做的自定义。

本项目是独立社区项目，与 OpenAI、Google 或 Antigravity 官方均无隶属关系。它不提供 Codex 或 AGY 账号，不提供额外模型额度，也不保证任何特定模型长期可用。

## 常见问题

**1. 安装器提示找不到 AGY 或模型。**

先确认官方 AGY CLI 已安装并完成登录，再运行 `agy models`。安装器当前会检查 `gemini-4-neon-high`；如果你的账号没有该模型，桥接无法替你获得访问权限。

**2. Codex Desktop 模型菜单没有出现 Gemini 4 Neon。**

先确认安装脚本成功完成，然后完全退出并重新打开 Codex Desktop。仅关闭当前对话窗口可能不会刷新模型菜单。

**3. 桥接没有运行。**

在仓库根目录运行：

```powershell
.\acp-bridge\scripts\status-bridge.ps1
.\acp-bridge\scripts\start-bridge.ps1 -Restart
```

**4. 安装器拒绝修改 Codex 配置。**

如果检测到非托管的 `openai_base_url`、`[model_providers.antigravity]` 或 `neon.config.toml`，安装器会停止以避免覆盖你的配置。请先检查现有配置，再决定如何处理。

**5. 本机用量与 Google 账号剩余额度不一致。**

`!agy-usage` 统计的是桥接本机记录；服务商额度请以官方 AGY 的 `/usage` 为准。两者口径不同，不应直接比较。

## 本地开发与测试

```powershell
cd acp-bridge
npm ci
npm test
```

测试使用模拟 AGY 进程和本机测试服务，覆盖桥接、工具交接、配置回滚、HTTP 与 WebSocket 等路径。它不等同于使用真实 Google 账号进行端到端服务可用性测试。

## 实机展示

Codex Desktop 的模型菜单中同时显示 GPT 和 Gemini 4 Neon。图中的其他 AGY 模型为选配，需账号支持。

![Windows 上的 Codex Desktop 模型菜单](docs/images/codex-model-picker.png)

本机运行的 Usage 看板，个人用量数字和回合记录已遮盖。

![Antigravity 本地实时用量看板](docs/images/bridge-usage-dashboard.png)

[真实 Codex CLI 工具交接记录](docs/images/codex-tool-handoff-trace.png) · [截图目录与取图说明](docs/images/README.md)

## 项目结构

- `acp-bridge/src`：ACP 适配、桥接服务、Codex 工具转发、用量和状态管理
- `acp-bridge/scripts`：Windows 安装、启动、状态检查和回滚脚本
- `acp-bridge/test`：自动化测试与模拟 AGY fixture
- `acp-bridge/config.models.example.json`：可选模型配置示例

## 来源与许可

本项目基于 [EthanSK/claude-in-codex](https://github.com/EthanSK/claude-in-codex/tree/75dfefc93827809d4b5f99568347faef400fc1ef) 的 MIT 许可项目进行适配，并保留相应版权声明。WebSocket 依赖使用 MIT 许可的 [ws](https://github.com/websockets/ws)。

- [第三方许可说明](THIRD_PARTY_NOTICES.md)
- [MIT License](LICENSE)
- [桥接模块说明](acp-bridge/README.md)

发布包包含源码和 PowerShell 安装脚本，仍需按上面的步骤准备依赖和账户。如果这个项目对你的 Codex + Antigravity 工作流有帮助，欢迎点 Star、提交可复现的问题，或分享你的使用反馈。
