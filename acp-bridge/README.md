# Windows ACP bridge module

Run the installer from the repository root. It validates the local Codex and Antigravity CLI prerequisites, checks for Gemini 4 Neon in the account's model catalogue, installs the Node dependency and runs the bridge tests. See the [installation guide](../README.md) for desktop mode, the isolated CLI profile and rollback.

The desktop picker exposes Gemini 4 Neon with four reasoning efforts. The isolated CLI profile opens with `codex -p neon`. Gemini turns use the signed-in Antigravity CLI over ACP. Tool calls go back to Codex for execution under the current session's permissions.

For local development, use the following commands from this directory.

```powershell
npm ci
npm test
```

The test suite uses a fake ACP process, temporary state and local HTTP and WebSocket endpoints.
