// Generates the Gemini Neon-only model catalog served to Codex CLI.
const ALL_EFFORTS = {
  low: { effort: 'low', description: 'Fastest; light thinking' },
  medium: { effort: 'medium', description: 'Balanced speed and depth' },
  high: { effort: 'high', description: 'Deeper thinking for harder tasks' },
  xhigh: { effort: 'xhigh', description: 'Extra-deep thinking' },
};

const BASE_MODEL_TEMPLATE = {
  shell_type: 'shell_command',
  visibility: 'list',
  supported_in_api: true,
  priority: 1,
  availability_nux: null,
  upgrade: null,
  base_instructions: '',
  supports_reasoning_summaries: true,
  support_verbosity: false,
  default_verbosity: null,
  apply_patch_tool_type: 'freeform',
  truncation_policy: { mode: 'tokens', limit: 10000 },
  supports_parallel_tool_calls: true,
  experimental_supported_tools: [],
  additional_speed_tiers: [],
  service_tiers: [],
  input_modalities: ['text', 'image'],
  supports_reasoning_effort_updates: true,
  use_responses_lite: false,
};

export function neonCatalogEntries(config, state, template = null, maxPriority = 0) {
  const base = template || BASE_MODEL_TEMPLATE;
  return config.models.map((m, i) => {
    const cap = m.contextWindow || config.defaultContextWindow;
    const learned = state?.contextWindow?.(m.slug);
    const contextWindow = learned && learned > 0 ? Math.min(learned, cap) : cap;
    const efforts = (m.supportedEfforts || ['low', 'medium', 'high', 'xhigh'])
      .map((e) => ALL_EFFORTS[e])
      .filter(Boolean);
    const entry = structuredClone(base);
    Object.assign(entry, {
      slug: m.slug,
      display_name: m.displayName,
      description: m.description || `${m.displayName} via local Antigravity ACP.`,
      default_reasoning_level: m.defaultEffort || efforts[0]?.effort || 'high',
      supported_reasoning_levels: efforts,
      visibility: m.hidden ? 'hide' : 'list',
      supported_in_api: true,
      priority: m.priority ?? maxPriority + 1 + i,
      upgrade: null,
      availability_nux: null,
      additional_speed_tiers: [],
      service_tiers: [],
      context_window: contextWindow,
      max_context_window: contextWindow,
      input_modalities: ['text', 'image'],
      supports_reasoning_effort_updates: true,
      shell_type: 'shell_command',
      apply_patch_tool_type: 'freeform',
      use_responses_lite: false,
    });
    for (const k of ['default_service_tier', 'available_access_programs', 'auto_compact_token_limit', 'guardian']) {
      delete entry[k];
    }
    return entry;
  });
}

export function pickTemplate(models) {
  if (!Array.isArray(models) || !models.length) return null;
  const listed = models.filter((m) => m.visibility === 'list');
  const pool = listed.length ? listed : models;
  return pool.slice().sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))[0];
}

export function mergeCatalog(config, state, upstreamModels) {
  const hiddenModels = new Set(config.hiddenModels || []);
  const gpt = (upstreamModels || [])
    .filter((m) => !config.models.some((c) => c.slug === m.slug))
    .map((m) => (hiddenModels.has(m.slug) ? { ...m, visibility: 'hide' } : m));
  const maxPriority = Math.max(0, ...gpt.map((m) => m.priority ?? 0));
  const template = pickTemplate(gpt);
  const minimumPriority = template?.visibility === 'list' ? (template.priority ?? 0) + 1 : 0;
  const agy = neonCatalogEntries(config, state, template, maxPriority);
  const result = [...gpt];
  for (const model of agy) {
    model.priority = Math.max(model.priority, minimumPriority);
    const index = result.findIndex((entry) => entry.visibility === 'list' && (entry.priority ?? 0) > model.priority);
    result.splice(index < 0 ? result.length : index, 0, model);
  }
  return result;
}

export function fallbackGptModel(config, state) {
  if (config.fallbackModel) return config.fallbackModel;
  const t = pickTemplate(state?.upstreamModels?.() || []);
  return t?.slug || 'gpt-5.4';
}
