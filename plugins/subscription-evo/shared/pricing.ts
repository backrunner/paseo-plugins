import { z } from 'zod';
import { PRICE_ROWS } from './prices.generated';

export const ModelPriceRule = z.object({
  id: z.string().min(1).max(120),
  match: z.string().trim().min(1).max(120),
  provider: z.string().trim().max(80).optional(),
  label: z.string().trim().max(120).optional(),
  inputPerMillion: z.number().finite().min(0).max(100_000),
  outputPerMillion: z.number().finite().min(0).max(100_000),
  cachedInputPerMillion: z.number().finite().min(0).max(100_000),
  builtin: z.boolean().optional(),
});
export type ModelPriceRule = z.infer<typeof ModelPriceRule>;

const providerAliases = new Map([
  ['codex', 'openai'],
  ['claude', 'anthropic'],
  ['google', 'gemini'],
  ['antigravity', 'gemini'],
  ['devin', 'cognition'],
  ['copilot', 'github_copilot'],
  ['github-copilot', 'github_copilot'],
  ['grok', 'xai'],
  ['muse', 'meta'],
  ['kimi', 'moonshot'],
  ['glm', 'zai'],
  ['glm-acp-agent', 'zai'],
  ['z.ai', 'zai'],
]);

export function pricingProvider(name: string): string {
  return providerAliases.get(name) ?? name;
}

export const DEFAULT_MODEL_PRICES = PRICE_ROWS.map(
  ([provider, match, inputPerMillion, cachedInputPerMillion, outputPerMillion]) => ({
    id: 'builtin:' + provider + '/' + match,
    provider,
    match,
    inputPerMillion,
    cachedInputPerMillion,
    outputPerMillion,
    builtin: true,
  }),
);
type BuiltinPrice = (typeof DEFAULT_MODEL_PRICES)[number];

const byProvider = new Map<string, BuiltinPrice>();
const byModel = new Map<string, BuiltinPrice | null>();
for (const rule of DEFAULT_MODEL_PRICES) {
  byProvider.set(rule.provider + '/' + rule.match, rule);
  // A bare ID from a multi-provider client refers to the vendor, not a Copilot offer.
  if (rule.provider !== 'github_copilot') {
    byModel.set(rule.match, byModel.has(rule.match) ? null : rule);
  }
}

function builtinPrice(provider: string, model: string): BuiltinPrice | null {
  let vendor = pricingProvider(provider);
  let name = model.toLowerCase().replace(/\[1m\]$/, '');
  const slash = name.indexOf('/');
  const multi = provider === 'opencode' || provider === 'pi' || provider === 'antigravity';
  if (slash >= 0) {
    const prefix = pricingProvider(name.slice(0, slash));
    if (!multi && prefix !== vendor) return null;
    vendor = prefix;
    name = name.slice(slash + 1);
  }
  return (
    byProvider.get(vendor + '/' + name) ?? (multi && slash < 0 ? byModel.get(name) : null) ?? null
  );
}

export type CostSource = 'reported' | 'estimated' | 'unpriced';

export interface NormalizedTokens {
  uncachedInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

const INCLUSIVE_INPUT_PROVIDERS = new Set(['codex', 'openai']);

export function normalizeProviderName(provider: string | null | undefined): string {
  const clean = (provider ?? '').trim().toLowerCase();
  if (!clean) return 'unknown';
  const slash = clean.indexOf('/');
  return slash >= 0 ? clean.slice(0, slash) : clean;
}

export function normalizeModelName(
  model: string | null | undefined,
  provider?: string | null,
): string {
  let clean = (model ?? '').trim();
  const prov = (provider ?? '').trim();
  const slash = prov.indexOf('/');
  if (!clean && slash >= 0) clean = prov.slice(slash + 1).trim();
  if (pricingProvider(normalizeProviderName(prov)) === 'anthropic') {
    // Keep the full version (and any dated release). Never promote a family
    // alias such as "fable" to whichever model happens to be newest.
    const id = clean
      .toLowerCase()
      .replace(/^(?:anthropic|claude)\//, '')
      .replace(/\[1m\]$/, '')
      .replace(/[ ._]+/g, '-');
    const match = /^(?:claude-)?((?:fable|opus|sonnet|haiku|mythos)(?:-\d+)*(?:-preview)?)$/.exec(
      id,
    );
    if (match) return 'claude-' + match[1];
  }
  return clean || 'unknown';
}

/**
 * Normalizes provider-reported token counts into disjoint components:
 * - Codex / OpenAI reports `inputTokens` INCLUSIVE of `cachedInputTokens`.
 * - Claude / Antigravity report `inputTokens` EXCLUSIVE of `cachedInputTokens`.
 */
export function normalizeUsageTokens(
  provider: string,
  raw: {
    inputTokens?: number;
    cachedInputTokens?: number;
    outputTokens?: number;
  },
): NormalizedTokens {
  const prov = normalizeProviderName(provider);
  const rawInput = clampToken(raw.inputTokens);
  const rawCached = clampToken(raw.cachedInputTokens);
  const outputTokens = clampToken(raw.outputTokens);

  let uncachedInputTokens = rawInput;
  const cachedInputTokens = rawCached;
  if (INCLUSIVE_INPUT_PROVIDERS.has(prov)) {
    // A partial snapshot can carry a cache read larger than its input.
    // Count that read once, never convert input into a second charge.
    uncachedInputTokens = Math.max(0, rawInput - rawCached);
  }

  return {
    uncachedInputTokens,
    cachedInputTokens,
    outputTokens,
    totalTokens: uncachedInputTokens + cachedInputTokens + outputTokens,
  };
}

function clampToken(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

function ruleScore(rule: ModelPriceRule, provider: string, model: string): number {
  const ruleProvider = rule.provider ? normalizeProviderName(rule.provider) : '';
  if (ruleProvider && ruleProvider !== provider) return -1;
  const needle = normalizeModelName(rule.match, provider).toLowerCase();
  if (!needle) return -1;
  const hay = model.toLowerCase();
  const combined = `${provider}/${hay}`;
  if (hay === needle || combined === needle) return 1000 + needle.length + (ruleProvider ? 50 : 0);
  // A versioned Claude override is a quote for that exact release.
  if (pricingProvider(provider) === 'anthropic' && /^claude-[a-z]+-\d/.test(needle)) return -1;
  if (hay.startsWith(needle) || combined.startsWith(needle))
    return 500 + needle.length + (ruleProvider ? 50 : 0);
  if (hay.includes(needle) || combined.includes(needle))
    return 100 + needle.length + (ruleProvider ? 50 : 0);
  return -1;
}

export function resolveModelPrice(
  provider: string,
  model: string,
  customRules: readonly ModelPriceRule[] = [],
): ModelPriceRule | BuiltinPrice | null {
  const prov = normalizeProviderName(provider);
  const mod = normalizeModelName(model, provider);
  let best: ModelPriceRule | null = null;
  let bestScore = -1;
  for (const rule of customRules) {
    const score = ruleScore(rule, prov, mod);
    if (score > bestScore) {
      bestScore = score;
      best = rule;
    }
  }
  return best ?? builtinPrice(prov, mod);
}

interface UsageCostInput {
  provider: string;
  model: string;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens?: number;
  oneHourTokens?: number;
  outputTokens: number;
  reportedCostUsd?: number;
  hasReportedCost?: boolean;
}

export function estimateUsageCost(
  input: UsageCostInput,
  customRules: readonly ModelPriceRule[] = [],
): { costUsd: number; costSource: CostSource; matchedRuleId?: string } {
  if (
    typeof input.reportedCostUsd === 'number' &&
    Number.isFinite(input.reportedCostUsd) &&
    (input.reportedCostUsd > 0 || (input.hasReportedCost && input.reportedCostUsd >= 0))
  ) {
    return { costUsd: roundUsd(input.reportedCostUsd), costSource: 'reported' };
  }

  const rule = resolveModelPrice(input.provider, input.model, customRules);
  if (!rule || (input.cachedInputTokens > 0 && rule.cachedInputPerMillion == null)) {
    return { costUsd: 0, costSource: 'unpriced' };
  }

  const writes = input.cacheWriteTokens ?? 0;
  const hour = input.oneHourTokens ?? 0;
  if (
    writes &&
    (input.oneHourTokens == null ||
      hour > writes ||
      hour < 0 ||
      pricingProvider(normalizeProviderName(input.provider)) !== 'anthropic')
  ) {
    return { costUsd: 0, costSource: 'unpriced' };
  }
  // Anthropic prompt caching: 5-minute writes cost 1.25x input, 1-hour writes 2x.
  const cost =
    ((input.uncachedInputTokens + (writes - hour) * 1.25 + hour * 2) * rule.inputPerMillion +
      input.cachedInputTokens * (rule.cachedInputPerMillion ?? 0) +
      input.outputTokens * rule.outputPerMillion) /
    1_000_000;

  return {
    costUsd: roundUsd(cost),
    costSource: 'estimated',
    matchedRuleId: rule.id,
  };
}

export function maxPlausibleTurnCostUsd(
  input: UsageCostInput,
  customRules: readonly ModelPriceRule[] = [],
): number | null {
  const rule = resolveModelPrice(input.provider, input.model, customRules);
  if (!rule) return null;
  const baseCost =
    ((input.uncachedInputTokens + (input.cacheWriteTokens ?? 0) * 2) * rule.inputPerMillion +
      input.cachedInputTokens * (rule.cachedInputPerMillion ?? rule.inputPerMillion) +
      input.outputTokens * rule.outputPerMillion) /
    1_000_000;
  // Retain the historical migration's generous ceiling for old events
  // without write counts. This is never used as a billable quantity.
  const legacyAllowance =
    input.cacheWriteTokens === undefined
      ? ((input.uncachedInputTokens + input.cachedInputTokens * 0.4) * rule.inputPerMillion) /
        1_000_000
      : 0;
  return roundUsd(Math.max((baseCost + legacyAllowance) * 3, baseCost + 5));
}

export function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 1_000_000) / 1_000_000;
}
