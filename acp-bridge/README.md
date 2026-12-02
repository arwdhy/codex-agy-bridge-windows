# Windows ACP bridge module

Run the installer from the repository root. It validates the local Codex and Antigravity CLI prerequisites, checks for Gemini 4 Neon in the account's model catalogue, installs the Node dependency and runs the bridge tests. See the [installation guide](../README.md) for desktop mode, the isolated CLI profile and rollback.

The desktop picker promotes Gemini 4 Neon with four reasoning efforts. Account-specific AGY models can be added with the [example config](config.models.example.json). The isolated CLI profile opens with `codex -p neon`. AGY turns use the signed-in Antigravity CLI over ACP. Tool calls go back to Codex for execution under the current session's permissions.

Desktop tools are opt-in per user request with `!agy-desktop` at the start of the message. The defaults forward up to 32 tools and use a 50,000-token budget for replaying conversation history. The bridge sends reported token usage after the turn completes and displays live context occupancy separately.

For local development, use the following commands from this directory.

```powershell
npm ci
npm test
```

The test suite uses a fake ACP process, temporary state and local HTTP and WebSocket endpoints.
