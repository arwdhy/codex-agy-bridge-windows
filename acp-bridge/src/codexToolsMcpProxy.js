#!/usr/bin/env node
// Bridges Antigravity ACP stdio MCP transport to the bridge's per-turn CodexToolServer
// (Windows Named Pipe on win32, Unix domain socket elsewhere).
import net from 'node:net';

const socketPath = process.env.AGY_NEON_BRIDGE_TOOLS_SOCKET;
if (!socketPath) {
  console.error('The Codex tool bridge needs AGY_NEON_BRIDGE_TOOLS_SOCKET.');
  process.exit(1);
}

const socket = net.createConnection(socketPath);
socket.on('error', (error) => {
  console.error(`Could not reach the Codex tool bridge: ${error.message}`);
  process.exit(1);
});
socket.on('close', () => process.exit(0));
process.stdin.pipe(socket);
socket.pipe(process.stdout);
