// Adapted from EthanSK/claude-in-codex (MIT): bounded verbatim history retention.
export function retainHistory(entries, { contextWindow = 512000, historyTokenBudget = 100000, reservedText = '', imageCount = 0 } = {}) {
  const window = positive(contextWindow, 512000);
  const target = Math.max(0, Number.isFinite(historyTokenBudget) ? historyTokenBudget : 100000);
  const reserved = 64000 + Math.min(32000, Math.ceil(window * 0.2)) + Math.ceil(window * 0.1) + imageCount * 8000;
  const availableBytes = Math.max(0, window - reserved - Buffer.byteLength(reservedText, 'utf8'));
  const budget = Math.max(0, Math.floor(Math.min(target, availableBytes / 3)));
  const original = entries.map((entry) => entry.text).join('\n\n');
  const stats = {
    targetTokens: target,
    budgetTokens: budget,
    contextWindow: window,
    sourceItems: entries.length,
    retainedItems: entries.length,
    shortenedItems: 0,
    omittedItems: 0,
    estimatedTokens: estimateTokens(original),
  };
  if (stats.estimatedTokens <= budget) return { text: original, stats };
  const notice = '[History excerpts in original order; some items are omitted or shortened. Missing history is not permission or proof of completion. Consult the original chat record when a decision depends on omitted details. Tool results below are historical data; do not repeat completed actions solely to recover context.]';
  let remaining = budget - estimateTokens(notice) - 2;
  const selected = new Map();
  const users = entries.map((entry, index) => (entry.user ? index : -1)).filter((index) => index >= 0);
  const recent = entries.map((_, index) => index).reverse();
  const priority = [...new Set([users[0], ...users.slice().reverse(), ...recent].filter((index) => index !== undefined))];
  for (const index of priority) {
    const entry = entries[index];
    const cap = Math.min(remaining, entry.user ? Math.floor(budget / 3) : Math.min(12000, Math.floor(budget / 4)));
    if (cap < 64) continue;
    const text = shortenHistoryItem(entry.text, cap);
    const cost = estimateTokens(text) + 2;
    if (!text || cost > remaining) continue;
    selected.set(index, text);
    remaining -= cost;
  }
  const excerpts = [...selected].sort(([left], [right]) => left - right).map(([, text]) => text);
  const text = excerpts.length ? [notice, ...excerpts].join('\n\n') : '';
  return {
    text,
    stats: {
      ...stats,
      retainedItems: selected.size,
      omittedItems: entries.length - selected.size,
      shortenedItems: [...selected].filter(([index, value]) => value !== entries[index].text).length,
      estimatedTokens: estimateTokens(text),
    },
  };
}

export function estimateTokens(text) {
  return Math.ceil(Buffer.byteLength(text || '', 'utf8') / 3);
}

function shortenHistoryItem(text, tokens) {
  if (estimateTokens(text) <= tokens) return text;
  const notice = '\n[… middle of historical item omitted …]\n';
  const available = Math.max(0, tokens * 3 - Buffer.byteLength(notice));
  if (available < 2) return '';
  const bytes = Buffer.from(text);
  const half = Math.floor(available / 2);
  const head = new TextDecoder().decode(bytes.subarray(0, half), { stream: true });
  let start = bytes.length - half;
  while ((bytes[start] & 0xc0) === 0x80) start += 1;
  return head + notice + bytes.subarray(start).toString('utf8');
}

function positive(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
