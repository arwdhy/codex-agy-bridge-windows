# Codex AGY Bridge for Windows

**Use Google Antigravity models from Codex CLI or Codex Desktop on Windows, while keeping Codex responsible for tool execution and permissions.**

[简体中文](README.md) · [English](README_EN.md)

A local ACP bridge for developers who already use Codex and the official Antigravity CLI and want Gemini in the same Codex workflow.

## What it does

This project connects the official Antigravity CLI (`agy`) to Codex through a local bridge:

- **Codex Desktop hybrid mode:** Adds Gemini 4 Neon to the model picker while keeping the existing GPT models available.
- **Isolated Codex CLI profile:** Starts Gemini with `codex -p neon` without changing the default route used by your regular `codex` command.
- **Codex-managed tools:** When Gemini needs to read or edit files, run commands, or test code, tool requests are handed back to the current Codex session. Codex executes them under that session's sandbox and approval policy.
- **Existing sign-ins:** Gemini uses your signed-in official Antigravity CLI; GPT uses your existing Codex / ChatGPT sign-in. No separate model API key is required by the bridge.
- **Local usage view:** Type `!agy-usage` in a Gemini conversation to view usage recorded by this bridge on this machine over the last 5 hours, 24 hours, and 7 days.

The bridge does **not** bypass provider quotas or access controls, and it cannot unlock models that are unavailable to your account.

## How it works

```mermaid
flowchart LR
    C["Codex CLI / Desktop"]
    B["Local ACP Bridge<br/>127.0.0.1:18789"]
    A["Official Antigravity CLI<br/>agy acp"]
    G["Google / AGY model service"]
    O["OpenAI<br/>GPT requests in Desktop hybrid mode"]

    C <-->|"Local model route / response"| B
    B <-->|"ACP"| A
    A <-->|"Signed-in AGY session"| G
    B <-->|"GPT requests (Desktop hybrid mode only)"| O
    A -->|"Tool requests"| B
    B -->|"Handed back to the current Codex session"| C
```

- Gemini requests are handled through the official Antigravity CLI over ACP.
- Tool calls from Gemini are returned to the current Codex session for execution under its existing permissions.
- In Desktop hybrid mode, GPT requests are forwarded through the local bridge to OpenAI.
- The default listener is `127.0.0.1:18789`, bound to the local loopback interface.

## Choose a mode

| Mode | Best for | Behavior |
| --- | --- | --- |
| **Desktop hybrid (default)** | Codex Desktop users | Keeps GPT models and adds Gemini 4 Neon to the picker. The installer manages the bridge route and enables logon autostart by default. |
| **Isolated CLI** | Terminal-only Gemini usage | Creates the `neon` profile without replacing an existing `openai_base_url`; your regular `codex` command keeps its default route. |

## Installation

### Prerequisites

You need:

- Windows and PowerShell, plus Git for the `git clone` command below
- Node.js **22.15.0 or newer**, plus npm
- Codex CLI installed and signed in, plus Codex Desktop if you choose hybrid mode
- The official Google Antigravity CLI (`agy`) installed and signed in
- Gemini 4 Neon available in your account's `agy models` catalogue

The installer checks that `node`, `npm`, `codex`, and `agy` are available. By default, it also checks for `gemini-4-neon-high` in the live AGY model catalogue. If the model is not available to your account, installation stops; the bridge cannot grant access.

### Get the source

Download a published source ZIP from [Releases](https://github.com/arwdhy/codex-agy-bridge-windows/releases), extract it, and run the installation commands from the directory containing `acp-bridge`. To get the latest source, run the following in PowerShell. Keep the extracted or cloned directory because the scheduled task loads the bridge from it.

```powershell
git clone https://github.com/arwdhy/codex-agy-bridge-windows.git
cd codex-agy-bridge-windows
```

### Option A: Codex Desktop (default)

From the repository root, run:

```powershell
.\acp-bridge\scripts\install-neon.ps1
```

After installation:

1. Fully quit and reopen Codex Desktop.
2. Select **Gemini 4 Neon** in the model picker.
3. Choose Low, Medium, High, or XHigh reasoning effort.
4. Switch back to your existing GPT model from the same picker when needed.

### Option B: Isolated Codex CLI profile

Run from the same repository root. `-NoAutostart` skips creating a logon task. The bridge still starts immediately.

```powershell
.\acp-bridge\scripts\install-neon.ps1 -Mode isolated -NoAutostart
codex -p neon
```

You can select the XHigh alias explicitly:

```powershell
codex -p neon -m gemini-4-neon-xhigh
```

Isolated mode adds only the provider configuration and `neon` profile required by the bridge. It does not replace your existing `openai_base_url`.

## Management commands

Run these from the repository root:

| Action | Command |
| --- | --- |
| Check bridge status | `.\acp-bridge\scripts\status-bridge.ps1` |
| Start or restart | `.\acp-bridge\scripts\start-bridge.ps1 -Restart` |
| Stop | `.\acp-bridge\scripts\stop-bridge.ps1` |
| Roll back bridge configuration | `.\acp-bridge\scripts\rollback-neon.ps1` |

Finish active bridge tasks first. Rollback removes the logon task, stops the bridge, and removes the marked Codex route, provider, and `neon.config.toml` profile. It leaves bridge configuration, usage, and logs under `.agy-neon-bridge`. Fully quit and reopen Codex Desktop after rollback. If you installed on a custom port, pass the same `-Port` to the status, start, stop, and rollback scripts. Installations for the same Windows user share one logon task. Rolling back a custom-port installation also removes that task.

To update an existing checkout, finish active bridge tasks first, then run:

```powershell
git pull --ff-only
.\acp-bridge\scripts\start-bridge.ps1 -Restart
```

If an update changes dependencies, rerun the installer.

## Usage and optional desktop tools

### View local bridge usage

Type this in a Gemini conversation:

```text
!agy-usage
```

This reports usage recorded by the bridge on **this machine**. It is not the live remaining quota for your Google account. Use the official Antigravity `/usage` information for provider-side quota.

While the bridge is running, the local usage page is available at:

`http://127.0.0.1:18789/usage/ui`

### Enable desktop tools for one request

If the current Codex session exposes desktop or browser tools, start a message with:

```text
!agy-desktop
```

This requests the available desktop tools for that message. The actual tool set and permissions are still determined by the current Codex session.

## Model configuration

The default installation exposes **Gemini 4 Neon**. The repository's [example model configuration](acp-bridge/config.models.example.json) includes templates for additional models.

Before enabling any optional model, run `agy models` and confirm that your account actually supports it. Remove entries that are unavailable to your account.

- If `%USERPROFILE%\.agy-neon-bridge\config.json` does not exist, you can use the example as a starting point.
- If the file already exists, merge only the `models` section and preserve your other settings.
- The example does not guarantee account access or identical reasoning-effort support across models.

## Defaults and security boundaries

- The default listener is `127.0.0.1:18789`. Keep it on loopback in a trusted, single-user Windows environment. The local AGY routes have no separate client authentication.
- By default, up to 32 Codex tools are offered to AGY. The default history replay budget for rebuilding a session is about 50K tokens.
- Gemini 4 Neon is configured with a 512K context window by default. Actual model capabilities and account availability are determined by the provider.
- Bridge state, session markers, and local usage records are stored under `.agy-neon-bridge` in your user home directory by default. Do not upload this directory, personal Codex configuration, or authentication data to public issues.
- Prompts, model requests, and tool results needed by the model are sent to the selected model provider. Do not send data that you are not authorized to disclose to that provider.
- Before changing an existing `config.toml`, the installer creates a timestamped backup. It refuses to overwrite an unmanaged `openai_base_url` or unmanaged `antigravity` provider section. Do not remove configuration markers manually to force installation.
- The installer creates or updates `neon.config.toml` under your Codex home directory. If an unmanaged file already exists at that path, the installer stops and preserves it. Back up any edits you made to a bridge-generated profile before reinstalling.

This is an independent community project and is not affiliated with OpenAI, Google, or Antigravity. It does not provide Codex or AGY accounts, additional model quota, or a guarantee that any particular model will remain available.

## Troubleshooting

**The installer cannot find AGY or the model.**

Make sure the official Antigravity CLI is installed and signed in, then run `agy models`. The installer currently checks for `gemini-4-neon-high`. If your account does not have that model, the bridge cannot grant access.

**Gemini 4 Neon does not appear in the Codex Desktop model picker.**

Confirm that the installer completed successfully, then fully quit and reopen Codex Desktop. Closing only the current conversation may not refresh the model picker.

**The bridge is not running.**

Run these commands from the repository root:

```powershell
.\acp-bridge\scripts\status-bridge.ps1
.\acp-bridge\scripts\start-bridge.ps1 -Restart
```

**The installer refuses to change Codex configuration.**

If the installer finds an unmanaged `openai_base_url`, `[model_providers.antigravity]` section, or `neon.config.toml` profile, the installer stops to avoid overwriting your settings. Inspect the existing configuration before deciding how to proceed.

**Local usage differs from the Google account's remaining quota.**

`!agy-usage` reports local bridge records. Provider-side quota is shown by the official Antigravity `/usage` information. They measure different things.

## Development and tests

```powershell
cd acp-bridge
npm ci
npm test
```

The test suite uses a mock AGY process and local test services. It covers bridge behavior, tool handoff, configuration rollback, HTTP, and WebSocket paths. It is not an end-to-end availability test against a real Google account.

## Screenshots

The Codex Desktop model picker shows GPT alongside Gemini 4 Neon. The additional AGY models shown are optional and depend on account access.

![Codex Desktop model picker on Windows](docs/images/codex-model-picker.png)

Usage dashboard captured from a running Windows bridge. Personal totals and turn history are redacted.

![Antigravity local usage dashboard](docs/images/bridge-usage-dashboard.png)

[Real Codex CLI tool handoff trace](docs/images/codex-tool-handoff-trace.png) · [Screenshot directory and capture notes](docs/images/README.md)

## Repository layout

- `acp-bridge/src`: ACP adapter, bridge server, Codex tool forwarding, usage and state management
- `acp-bridge/scripts`: Windows installation, startup, status, and rollback scripts
- `acp-bridge/test`: automated tests and mock AGY fixture
- `acp-bridge/config.models.example.json`: optional model configuration example

## Credits and license

This project adapts the MIT-licensed [EthanSK/claude-in-codex](https://github.com/EthanSK/claude-in-codex/tree/75dfefc93827809d4b5f99568347faef400fc1ef) project and retains the relevant copyright notices. The WebSocket dependency, [ws](https://github.com/websockets/ws), is also MIT-licensed.

- [Third-party notices](THIRD_PARTY_NOTICES.md)
- [MIT License](LICENSE)
- [Bridge module notes](acp-bridge/README.md)

Release archives contain source code and PowerShell installation scripts. Follow the prerequisites above to set up the dependencies and accounts. If this project helps your Codex + Antigravity workflow, consider starring it, reporting reproducible issues, or sharing feedback.
