export type PricingMode = "promo" | "standard";

export interface RateTier {
  readonly input: number;
  readonly cache: number;
  readonly output: number;
  readonly cacheWrite?: number;
  readonly cacheWriteTtl?: string;
}

export interface ModelRate extends RateTier {
  readonly model: string;
  readonly until?: string;
  readonly next?: RateTier;
  readonly source: string;
  readonly verifiedAt: string;
}

const GOOGLE_SOURCE = "https://aistudio.google.com/docs/pricing";
const PARTNER_SOURCE = "https://cloud.google.com/model-garden/partner-models/pricing";
const VERIFIED_AT = "2026-11-19";

const ANTHROPIC_SOURCE = "https://www.anthropic.com/pricing";
const OPENAI_SOURCE = "https://openai.com/api/pricing";
const DEEPSEEK_SOURCE = "https://api-docs.deepseek.com/quick_start/pricing";

/**
 * Official Standard / Partner API prices in USD per 1M tokens.
 * Output price includes thinking tokens.
 */
export const DEFAULT_MODEL_RATES: readonly ModelRate[] = [
  {
    model: "gemini-4-carbon",
    input: 2,
    cache: 0.1,
    output: 10,
    until: "2026-12-01",
    next: { input: 4, cache: 0.2, output: 20 },
    source: GOOGLE_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "gemini-4-argon",
    input: 2,
    cache: 0.1,
    output: 10,
    until: "2026-12-01",
    next: { input: 4, cache: 0.2, output: 20 },
    source: GOOGLE_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "gemini-4-neon",
    input: 3,
    cache: 0.15,
    output: 15,
    source: GOOGLE_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "gemini-4-hydrogen",
    input: 1.5,
    cache: 0.075,
    output: 7.5,
    source: GOOGLE_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "claude-opus-5-5",
    input: 4,
    output: 20,
    cache: 0.2,
    cacheWrite: 5,
    cacheWriteTtl: "5m",
    source: PARTNER_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "claude-sonnet-5-5",
    input: 2,
    output: 10,
    cache: 0.1,
    cacheWrite: 2.5,
    cacheWriteTtl: "5m",
    source: PARTNER_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "claude-haiku-5-5",
    input: 1,
    output: 5,
    cache: 0.1,
    cacheWrite: 1.25,
    cacheWriteTtl: "5m",
    source: ANTHROPIC_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "claude-opus-5",
    input: 5,
    output: 25,
    cache: 0.5,
    cacheWrite: 6.25,
    cacheWriteTtl: "5m",
    source: ANTHROPIC_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "claude-sonnet-5",
    input: 3,
    output: 15,
    cache: 0.3,
    cacheWrite: 3.75,
    cacheWriteTtl: "5m",
    source: ANTHROPIC_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "claude-opus-4-6",
    input: 5,
    output: 25,
    cache: 0.5,
    cacheWrite: 6.25,
    cacheWriteTtl: "5m",
    source: ANTHROPIC_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "claude-opus-4-5",
    input: 5,
    output: 25,
    cache: 0.5,
    cacheWrite: 6.25,
    cacheWriteTtl: "5m",
    source: ANTHROPIC_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "claude-opus-4-1",
    input: 15,
    output: 75,
    cache: 1.5,
    cacheWrite: 18.75,
    cacheWriteTtl: "5m",
    source: ANTHROPIC_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "claude-opus-4",
    input: 15,
    output: 75,
    cache: 1.5,
    cacheWrite: 18.75,
    cacheWriteTtl: "5m",
    source: ANTHROPIC_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "claude-sonnet-4-6",
    input: 3,
    output: 15,
    cache: 0.3,
    cacheWrite: 3.75,
    cacheWriteTtl: "5m",
    source: ANTHROPIC_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "claude-sonnet-4-5",
    input: 3,
    output: 15,
    cache: 0.3,
    cacheWrite: 3.75,
    cacheWriteTtl: "5m",
    source: ANTHROPIC_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "claude-sonnet-4",
    input: 3,
    output: 15,
    cache: 0.3,
    cacheWrite: 3.75,
    cacheWriteTtl: "5m",
    source: ANTHROPIC_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "claude-haiku-4-5",
    input: 1,
    output: 5,
    cache: 0.1,
    cacheWrite: 1.25,
    cacheWriteTtl: "5m",
    source: ANTHROPIC_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "claude-haiku-3-5",
    input: 0.8,
    output: 4,
    cache: 0.08,
    cacheWrite: 1,
    cacheWriteTtl: "5m",
    source: ANTHROPIC_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "gpt-6-2",
    input: 3,
    cache: 0.3,
    output: 15,
    source: OPENAI_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "gpt-6",
    input: 3,
    cache: 0.3,
    output: 15,
    source: OPENAI_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "gpt-5-4",
    input: 2.5,
    cache: 0.25,
    output: 15,
    source: OPENAI_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "gpt-5-3",
    input: 2.5,
    cache: 0.25,
    output: 15,
    source: OPENAI_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "gpt-5-2",
    input: 1.25,
    cache: 0.125,
    output: 10,
    source: OPENAI_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "gpt-5-1",
    input: 1.25,
    cache: 0.125,
    output: 10,
    source: OPENAI_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "gpt-5-mini",
    input: 0.25,
    cache: 0.025,
    output: 2,
    source: OPENAI_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "gpt-5",
    input: 1.25,
    cache: 0.125,
    output: 10,
    source: OPENAI_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "gpt-4-1",
    input: 2,
    cache: 0.5,
    output: 8,
    source: OPENAI_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "gpt-4o",
    input: 2.5,
    cache: 1.25,
    output: 10,
    source: OPENAI_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "o3",
    input: 2,
    cache: 0.5,
    output: 8,
    source: OPENAI_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "o4-mini",
    input: 1.1,
    cache: 0.275,
    output: 4.4,
    source: OPENAI_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "gemini-3-1-pro",
    input: 2,
    cache: 0.2,
    output: 12,
    source: GOOGLE_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "gemini-3-pro",
    input: 2,
    cache: 0.2,
    output: 12,
    source: GOOGLE_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "gemini-3-flash",
    input: 0.3,
    cache: 0.03,
    output: 2.5,
    source: GOOGLE_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "gemini-2-5-pro",
    input: 1.25,
    cache: 0.125,
    output: 10,
    source: GOOGLE_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "gemini-2-5-flash",
    input: 0.3,
    cache: 0.03,
    output: 2.5,
    source: GOOGLE_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "deepseek-v4",
    input: 0.28,
    cache: 0.028,
    output: 0.42,
    source: DEEPSEEK_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "deepseek-v3",
    input: 0.28,
    cache: 0.028,
    output: 0.42,
    source: DEEPSEEK_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "deepseek-chat",
    input: 0.28,
    cache: 0.028,
    output: 0.42,
    source: DEEPSEEK_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
  {
    model: "deepseek-reasoner",
    input: 0.28,
    cache: 0.028,
    output: 0.42,
    source: DEEPSEEK_SOURCE,
    verifiedAt: VERIFIED_AT,
  },
];

export function modelKey(label: string): string {
  let clean = String(label || "")
    .toLowerCase()
    .replace(/\([^)]*\)/g, "")
    .trim();
  if (clean.includes("/")) {
    clean = clean.slice(clean.lastIndexOf("/") + 1).trim();
  }
  if (clean.startsWith("fusion-")) {
    clean = clean.slice(7).replace(/-sidekick-.*$/, "");
  }
  return clean
    .replace(/\s+/g, "-")
    .replace(/^gemini-(neon|carbon|argon|hydrogen)(?=-|$)/, "gemini-4-$1")
    .replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/g, "$1-$2")
    .replace(/(gpt-\d+)\.(\d+)/g, "$1-$2")
    .replace(/(deepseek-v\d+)\.(\d+)/g, "$1-$2")
    .replace(/(gemini-\d+)\.(\d+)/g, "$1-$2");
}

export interface PriceableRequest {
  readonly model?: string | null;
  readonly responseModel?: string | null;
  readonly role?: string | null;
  readonly timestampMs?: number | null;
  readonly inputTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly outputTokens?: number | null;
}

export function pricingKey(request: PriceableRequest): string {
  const raw = String(request.model || "").trim();
  const resp = String(request.responseModel || "").trim().toLowerCase();
  if (resp === "gemini-flash-worker-agy") return "gemini-4-hydrogen";
  if (/orchestrator/i.test(raw) || /orchestrator/i.test(resp)) {
    if (request.role === "execution" && (/^orchestrator\b/i.test(raw) || !/(neon|argon|carbon|claude)/i.test(raw))) {
      return "gemini-4-hydrogen";
    }
    const combined = `${raw} ${resp}`;
    const claude = combined.match(/claude[\s-]*(opus|sonnet|haiku)[\s-]*(\d+)[.-](\d+)/i);
    if (claude) return `claude-${claude[1].toLowerCase()}-${claude[2]}-${claude[3]}`;
    if (/hydrogen/i.test(combined)) return "gemini-4-hydrogen";
    if (/neon/i.test(combined)) return "gemini-4-neon";
    if (/argon/i.test(combined)) return "gemini-4-argon";
    if (/carbon/i.test(combined)) return "gemini-4-carbon";
    if (request.role === "execution") return "gemini-4-hydrogen";
    return "gemini-4-carbon";
  }
  const key = modelKey(raw);
  if (key) return key;
  return modelKey(resp);
}

export function resolveRate(
  rate: ModelRate,
  options: { pricingMode?: PricingMode; date?: string } = {},
): { active: RateTier; standard: RateTier; promo: ModelRate | null; promoActive: boolean } {
  const day = options.date || new Date().toISOString().slice(0, 10);
  const pricingMode: PricingMode = options.pricingMode === "standard" ? "standard" : "promo";
  const hasScheduled = Boolean(rate.until && rate.next);
  const standard: RateTier = hasScheduled && rate.next ? rate.next : rate;
  const promoActive = Boolean(hasScheduled && rate.until && day < rate.until);
  const active: RateTier =
    pricingMode === "standard"
      ? standard
      : hasScheduled && rate.until && day >= rate.until && rate.next
        ? rate.next
        : rate;
  return { active, standard, promo: hasScheduled ? rate : null, promoActive };
}

function matchRateByKey(key: string, rates: readonly ModelRate[]): ModelRate | null {
  if (!key) return null;
  let matched = rates.find((candidate) => key === candidate.model) ?? null;
  if (!matched) {
    for (const candidate of rates) {
      if (key.startsWith(`${candidate.model}-`) && (!matched || candidate.model.length > matched.model.length)) {
        matched = candidate;
      }
    }
  }
  return matched;
}

export function resolveActiveRate(
  request: PriceableRequest,
  rates: readonly ModelRate[] = DEFAULT_MODEL_RATES,
  options: { pricingMode?: PricingMode; date?: string } = {},
): RateTier | null {
  const key = pricingKey(request);
  const matched =
    matchRateByKey(key, rates) ??
    matchRateByKey(modelKey(String(request.responseModel || "")), rates);
  if (!matched) return null;
  const date =
    typeof request.timestampMs === "number" && Number.isFinite(request.timestampMs)
      ? new Date(request.timestampMs).toISOString().slice(0, 10)
      : options.date;
  return resolveRate(matched, { pricingMode: options.pricingMode, date }).active;
}

export function estimateCost(
  request: PriceableRequest,
  options: { pricingMode?: PricingMode; date?: string } = {},
  rates: readonly ModelRate[] = DEFAULT_MODEL_RATES,
): number | null {
  const active = resolveActiveRate(request, rates, options);
  if (!active) return null;
  const finite = (value: number | null | undefined) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  const cost =
    (finite(request.inputTokens) * active.input +
      finite(request.cacheReadTokens) * active.cache +
      finite(request.outputTokens) * active.output) /
    1_000_000;
  return Number.isFinite(cost) ? cost : null;
}

export function estimateCacheSavingsUsd(
  requests: readonly PriceableRequest[],
  options: { pricingMode?: PricingMode; date?: string } = {},
  rates: readonly ModelRate[] = DEFAULT_MODEL_RATES,
): number {
  let savings = 0;
  for (const request of requests) {
    const cacheRead = Number(request.cacheReadTokens);
    if (!(Number.isFinite(cacheRead) && cacheRead > 0)) continue;
    const active = resolveActiveRate(request, rates, options);
    if (!active) continue;
    const delta = Math.max(0, active.input - active.cache);
    if (delta > 0) savings += (cacheRead * delta) / 1_000_000;
  }
  return Number.isFinite(savings) && savings > 0 ? savings : 0;
}
