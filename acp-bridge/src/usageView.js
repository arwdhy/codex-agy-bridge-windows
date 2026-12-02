// Formats local Antigravity usage tracking for Codex chat (`!agy-usage`) and the
// local loopback-only auto-refreshing HTML dashboard (`http://127.0.0.1:18789/usage/ui`).

function fmtNum(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v));
}

function fmtEfforts(byEffort = {}) {
  const entries = Object.entries(byEffort).filter(([, count]) => count > 0);
  if (!entries.length) return '-';
  return entries.map(([k, v]) => `${k}:${v}`).join(', ');
}

export function buildUsagePayload({ state, diagnostics, models }) {
  const summary = state.usageSummary();
  const activeTurns = (diagnostics?.turns || []).map((t) => ({
    turn: t.turn,
    model: t.model,
    state: t.state,
    ageSeconds: t.ageSeconds,
    handoffs: t.handoffs,
    contextUsed: t.contextUsed,
    contextSize: t.contextSize,
    contextPercent: t.contextUsed != null && t.contextSize ? Math.round((t.contextUsed / t.contextSize) * 1000) / 10 : null,
  }));
  return {
    ok: true,
    bridge: 'agy-neon-codex-bridge',
    models,
    activeTurns,
    ...summary,
    note: 'Local Bridge ledger tracks exact Gemini 4 Neon tokens reported by Antigravity ACP. Antigravity CLI 1.5.21 has no non-interactive API for Google account quota percentages; run `agy` -> `/usage` to inspect official 5h/weekly remaining %. ',
  };
}

export function formatUsageMarkdown(payload) {
  const w5 = payload.window5h;
  const w24 = payload.window24h;
  const w7 = payload.window7d;
  const lines = [
    '### Antigravity (Gemini 4 Neon) 本地实时用量统计（本次查询消耗 0 额度）',
    '',
    '| 统计窗口 | 回合数 | 工具交接 | 总 Token | 输入 / 缓存命中 | 输出+思考 | 思考强度分布 |',
    '|---|---:|---:|---:|---:|---:|---|',
    `| 近 5 小时 | ${w5.turns} | ${w5.handoffs} | ${fmtNum(w5.totalTokens)} | ${fmtNum(w5.inputTokens)} / ${fmtNum(w5.cachedTokens)} | ${fmtNum(w5.outputTokens)} | ${fmtEfforts(w5.byEffort)} |`,
    `| 近 24 小时 | ${w24.turns} | ${w24.handoffs} | ${fmtNum(w24.totalTokens)} | ${fmtNum(w24.inputTokens)} / ${fmtNum(w24.cachedTokens)} | ${fmtNum(w24.outputTokens)} | ${fmtEfforts(w24.byEffort)} |`,
    `| 近 7 天 | ${w7.turns} | ${w7.handoffs} | ${fmtNum(w7.totalTokens)} | ${fmtNum(w7.inputTokens)} / ${fmtNum(w7.cachedTokens)} | ${fmtNum(w7.outputTokens)} | ${fmtEfforts(w7.byEffort)} |`,
  ];

  if (payload.activeTurns?.length) {
    lines.push('', '**当前活跃任务：**');
    for (const t of payload.activeTurns) {
      const ctxStr = t.contextUsed != null && t.contextSize
        ? `${fmtNum(t.contextUsed)} / ${fmtNum(t.contextSize)} (${t.contextPercent}%)`
        : '等待首步上报';
      lines.push(`- \`${t.model}\` (${t.state}, 已运行 ${t.ageSeconds}s, 工具交接 ${t.handoffs} 次, 上下文 ${ctxStr})`);
    }
  }

  lines.push(
    '',
    '- 实时刷新网页看板：`http://127.0.0.1:18789/usage/ui`',
    '- 说明：此统计来自本地 ACP Bridge 记录的真实 Token；如需核对 Google 账号官方剩余百分比（5 小时 % / 每周 %），在终端执行 `agy` 后输入 `/usage`（Antigravity CLI 1.5.21 暂未提供非交互配额接口）。',
  );
  return lines.join('\n');
}

export function renderUsageDashboardHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Antigravity Neon 实时用量看板</title>
  <style>
    :root { color-scheme: dark; --bg:#0f1115; --card:#171a21; --border:#272c36; --text:#e6edf3; --muted:#8b949e; --accent:#58a6ff; --ok:#3fb950; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 20px; font-family: "Segoe UI", system-ui, sans-serif; background: var(--bg); color: var(--text); }
    .wrap { max-width: 860px; margin: 0 auto; }
    h1 { font-size: 18px; margin: 0 0 6px; display: flex; justify-content: space-between; align-items: center; }
    .sub { color: var(--muted); font-size: 12px; margin-bottom: 16px; }
    .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 16px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 14px; }
    .label { font-size: 12px; color: var(--muted); margin-bottom: 6px; }
    .big { font-size: 24px; font-weight: 600; color: var(--accent); }
    .meta { font-size: 12px; color: var(--muted); margin-top: 6px; line-height: 1.5; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; margin-top: 8px; }
    th, td { text-align: left; padding: 8px 6px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-weight: 500; }
    .bar { height: 8px; background: #222732; border-radius: 4px; overflow: hidden; margin-top: 6px; }
    .bar > div { height: 100%; background: var(--ok); transition: width .3s ease; }
    .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; background: #1f2a38; color: var(--accent); }
    .note { margin-top: 14px; font-size: 12px; color: var(--muted); line-height: 1.6; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1><span>Antigravity (Gemini 4 Neon) 本地实时用量</span><span class="pill" id="ts">加载中...</span></h1>
    <div class="sub">每 5 秒自动刷新 · 零额外模型额度消耗 · 在 Codex Desktop 聊天框发送 <code>!agy-usage</code> 也可零额度查看</div>
    <div class="grid" id="cards"></div>
    <div class="card" style="margin-bottom:16px">
      <div class="label">当前活跃任务与上下文占用</div>
      <div id="active">暂无活跃任务</div>
    </div>
    <div class="card">
      <div class="label">最近 10 次 Gemini 4 Neon 回合</div>
      <table>
        <thead><tr><th>时间</th><th>模型 / 强度</th><th>工具交接</th><th>上下文占用</th><th>输入(含缓存)</th><th>输出+思考</th></tr></thead>
        <tbody id="recent"></tbody>
      </table>
    </div>
    <div class="note">提示：此页面统计来自本机 ACP Bridge 实测记录的 Token。如需查看 Google 账号官方剩余百分比（5 小时 % / 每周 %），请在终端运行 <code>agy</code> 后输入 <code>/usage</code>。</div>
  </div>
  <script>
    const fmt = (n) => { const v = Number(n)||0; if (v>=1e6) return (v/1e6).toFixed(2)+'M'; if (v>=1e3) return (v/1e3).toFixed(1)+'k'; return String(Math.round(v)); };
    const efforts = (o) => Object.entries(o||{}).map(([k,v])=>k+':'+v).join(' · ') || '暂无';
    async function refresh() {
      try {
        const res = await fetch('/usage', { cache: 'no-store' });
        const d = await res.json();
        document.getElementById('ts').textContent = '更新于 ' + new Date(d.generatedAt).toLocaleTimeString();
        const win = [['近 5 小时窗口', d.window5h], ['近 24 小时', d.window24h], ['近 7 天窗口', d.window7d]];
        document.getElementById('cards').innerHTML = win.map(([title, w]) => \`
          <div class="card">
            <div class="label">\${title}</div>
            <div class="big">\${fmt(w.totalTokens)}</div>
            <div class="meta">回合：\${w.turns} · 工具：\${w.handoffs}<br/>输入：\${fmt(w.inputTokens)}（缓存 \${fmt(w.cachedTokens)}）<br/>输出+思考：\${fmt(w.outputTokens)}<br/>档位：\${efforts(w.byEffort)}</div>
          </div>\`).join('');
        document.getElementById('active').innerHTML = (d.activeTurns && d.activeTurns.length)
          ? d.activeTurns.map(t => {
              const pct = t.contextPercent ?? 0;
              const txt = t.contextUsed != null && t.contextSize ? fmt(t.contextUsed)+' / '+fmt(t.contextSize)+' ('+pct+'%)' : '等待首步上报';
              return \`<div style="margin:8px 0"><strong>\${t.model}</strong> · \${t.state} · 已运行 \${t.ageSeconds}s · 工具 \${t.handoffs} 次 · 上下文 \${txt}<div class="bar"><div style="width:\${Math.min(100,pct)}%"></div></div></div>\`;
            }).join('')
          : '<span style="color:#8b949e;font-size:12px">暂无活跃 Neon 任务</span>';
        document.getElementById('recent').innerHTML = (d.recent && d.recent.length)
          ? d.recent.map(r => \`<tr><td>\${new Date(r.at).toLocaleTimeString()}</td><td>\${r.model} / \${r.effort}</td><td>\${r.handoffs}</td><td>\${r.contextUsed ? fmt(r.contextUsed)+' / '+fmt(r.contextSize||512000) : '-'}</td><td>\${fmt(r.inputTokens)} (\${fmt(r.cachedTokens)})</td><td>\${fmt(r.outputTokens)}</td></tr>\`).join('')
          : '<tr><td colspan="6" style="color:#8b949e">暂无历史记录</td></tr>';
      } catch (e) {
        document.getElementById('ts').textContent = '连接断开';
      }
    }
    refresh();
    setInterval(refresh, 5000);
  </script>
</body>
</html>`;
}
