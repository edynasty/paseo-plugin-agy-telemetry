export const SUPPORTED_CURRENCIES = [
  "USD",
  "CNY",
  "HKD",
  "TWD",
  "EUR",
  "GBP",
  "JPY",
  "KRW",
  "THB",
  "SGD",
  "CAD",
  "AUD",
  "BRL",
  "TRY",
  "VND",
  "RUB",
] as const;

export type CurrencyCode = (typeof SUPPORTED_CURRENCIES)[number];
export type TokenUnit = "kmb" | "wan";

export interface CurrencyMeta {
  readonly code: CurrencyCode;
  readonly symbol: string;
  readonly label: string;
  readonly fxPerUsd: number;
  readonly decimals: number;
}

export const CURRENCY_META: Record<CurrencyCode, CurrencyMeta> = {
  USD: { code: "USD", symbol: "$", label: "USD ($ 美元)", fxPerUsd: 1, decimals: 2 },
  CNY: { code: "CNY", symbol: "¥", label: "CNY (¥ 人民币)", fxPerUsd: 7.25, decimals: 2 },
  HKD: { code: "HKD", symbol: "HK$", label: "HKD (HK$ 港币)", fxPerUsd: 7.78, decimals: 2 },
  TWD: { code: "TWD", symbol: "NT$", label: "TWD (NT$ 新台币)", fxPerUsd: 32.5, decimals: 2 },
  EUR: { code: "EUR", symbol: "€", label: "EUR (€ 欧元)", fxPerUsd: 0.92, decimals: 2 },
  GBP: { code: "GBP", symbol: "£", label: "GBP (£ 英镑)", fxPerUsd: 0.79, decimals: 2 },
  JPY: { code: "JPY", symbol: "¥", label: "JPY (¥ 日元)", fxPerUsd: 154, decimals: 0 },
  KRW: { code: "KRW", symbol: "₩", label: "KRW (₩ 韩元)", fxPerUsd: 1390, decimals: 0 },
  THB: { code: "THB", symbol: "฿", label: "THB (฿ 泰铢)", fxPerUsd: 34.5, decimals: 2 },
  SGD: { code: "SGD", symbol: "S$", label: "SGD (S$ 新加坡元)", fxPerUsd: 1.34, decimals: 2 },
  CAD: { code: "CAD", symbol: "CA$", label: "CAD (CA$ 加元)", fxPerUsd: 1.4, decimals: 2 },
  AUD: { code: "AUD", symbol: "A$", label: "AUD (A$ 澳元)", fxPerUsd: 1.54, decimals: 2 },
  BRL: { code: "BRL", symbol: "R$", label: "BRL (R$ 雷亚尔)", fxPerUsd: 5.8, decimals: 2 },
  TRY: { code: "TRY", symbol: "₺", label: "TRY (₺ 里拉)", fxPerUsd: 34.5, decimals: 2 },
  VND: { code: "VND", symbol: "₫", label: "VND (₫ 越南盾)", fxPerUsd: 25400, decimals: 0 },
  RUB: { code: "RUB", symbol: "₽", label: "RUB (₽ 卢布)", fxPerUsd: 98, decimals: 2 },
};

function trimTrailingZeroDecimal(text: string): string {
  return text.endsWith(".0") ? text.slice(0, -2) : text;
}

export function formatTokens(value: number | null | undefined, unit: TokenUnit = "kmb"): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "--";
  if (value === 0) return "0";
  if (unit === "wan") {
    if (value >= 1e8) return `${trimTrailingZeroDecimal((value / 1e8).toFixed(value >= 1e9 ? 1 : 2))}亿`;
    if (value >= 1e4) return `${trimTrailingZeroDecimal((value / 1e4).toFixed(1))}万`;
    return Math.round(value).toLocaleString("en-US");
  }
  if (value >= 1e9) return `${trimTrailingZeroDecimal((value / 1e9).toFixed(value >= 1e10 ? 1 : 1))}B`;
  if (value >= 1e6) return `${trimTrailingZeroDecimal((value / 1e6).toFixed(value >= 1e7 ? 1 : 1))}M`;
  if (value >= 1e3) return `${trimTrailingZeroDecimal((value / 1e3).toFixed(1))}k`;
  return Math.round(value).toLocaleString("en-US");
}

export function formatCount(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "--";
  return Math.round(value).toLocaleString("en-US");
}

export function formatCurrency(usd: number | null | undefined, currency: CurrencyCode = "USD"): string {
  if (typeof usd !== "number" || !Number.isFinite(usd)) return "--";
  const meta = CURRENCY_META[currency] ?? CURRENCY_META.USD;
  const converted = usd * meta.fxPerUsd;
  const abs = Math.abs(converted);
  if (abs === 0) return `${meta.symbol}0.00`;
  if (meta.decimals === 0) {
    return `${meta.symbol}${Math.round(converted).toLocaleString("en-US")}`;
  }
  if (abs < 0.01) {
    return `${meta.symbol}${converted.toFixed(4)}`;
  }
  return `${meta.symbol}${converted.toLocaleString("en-US", {
    minimumFractionDigits: meta.decimals,
    maximumFractionDigits: meta.decimals,
  })}`;
}

export function formatSpeed(tps: number | null | undefined): string {
  if (typeof tps !== "number" || !Number.isFinite(tps) || tps <= 0) return "--";
  return `${tps.toFixed(1)} tok/s`;
}

export function formatPercent(pct: number | null | undefined): string {
  if (typeof pct !== "number" || !Number.isFinite(pct)) return "--";
  return `${pct.toFixed(1)}%`;
}

export function formatDurationZh(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "--";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) {
    return totalSeconds >= 10 ? `${Math.round(totalSeconds)}秒` : `${totalSeconds.toFixed(1)}秒`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const remSeconds = Math.round(totalSeconds % 60);
  if (totalMinutes < 60) {
    return remSeconds > 0 ? `${totalMinutes}分${remSeconds}秒` : `${totalMinutes}分`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  return remMinutes > 0 ? `${hours}小时${remMinutes}分` : `${hours}小时`;
}

export function formatTtftShort(ms: number | null | undefined): string {
  return formatDurationZh(ms);
}

export function formatDateTime(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "--";
  const d = new Date(ms);
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const da = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${mo}-${da} ${hh}:${mm}:${ss}`;
}

export function formatSpeedTriggerLabel(
  input: {
    requests: number;
    latestTps: number | null;
    avgTps: number | null;
    routingKind: string;
    routingBadge: string;
    totalTokens?: number;
    turnCount?: number;
    stepCount?: number;
    tokenUnit?: TokenUnit;
  },
  mode: "header" | "composer",
): string | null {
  const hasRequests = input.requests > 0;
  const hasTokens = typeof input.totalTokens === "number" && input.totalTokens > 0;
  const hasTurns = typeof input.turnCount === "number" && input.turnCount > 0;
  const hasSteps = typeof input.stepCount === "number" && input.stepCount > 0;
  if (!hasRequests && !hasTokens && !hasTurns && !hasSteps) return null;

  const speed = input.latestTps ?? input.avgTps;
  const hasSpeed = Boolean(speed && speed > 0);
  if (mode === "composer") {
    let base: string;
    if (hasSpeed) {
      base = `${Math.round(speed!)}/s`;
    } else if (hasTokens) {
      base = formatTokens(input.totalTokens, input.tokenUnit ?? "kmb");
    } else if (hasRequests) {
      base = `${input.requests}次`;
    } else if (hasTurns && hasSteps) {
      base = `${input.turnCount}轮·${input.stepCount}步`;
    } else if (hasTurns) {
      base = `${input.turnCount}轮`;
    } else {
      base = `${input.stepCount}步`;
    }
    if (hasSpeed || hasRequests) {
      if (input.routingKind === "variant" && input.routingBadge) return `${base}·${input.routingBadge}`;
      if (input.routingKind === "mismatch") return `${base}·异族`;
    }
    return base;
  }

  let base: string;
  if (hasSpeed) {
    base = `${speed!.toFixed(1)} tok/s`;
  } else if (hasTokens) {
    base = `${formatTokens(input.totalTokens, input.tokenUnit ?? "kmb")} tok`;
  } else if (hasRequests) {
    base = `${input.requests} req`;
  } else if (hasTurns && hasSteps) {
    base = `${input.turnCount} 轮 · ${input.stepCount} 步`;
  } else if (hasTurns) {
    base = `${input.turnCount} 轮`;
  } else {
    base = `${input.stepCount} 步`;
  }
  if (hasSpeed || hasRequests) {
    if (input.routingKind === "variant" && input.routingBadge) return `${base} · ${input.routingBadge}`;
    if (input.routingKind === "mismatch") return `${base} · 异族`;
  }
  return base;
}

export const EFFORT_ORDER = [
  "max",
  "xhigh",
  "high",
  "medium",
  "low",
  "minimal",
  "thinking",
  "auto",
  "off",
] as const;

const EFFORT_ALIASES: Record<string, string> = {
  hight: "high",
  "extra high": "xhigh",
  extra_high: "xhigh",
  "extra-high": "xhigh",
  extrahigh: "xhigh",
  "very high": "xhigh",
  very_high: "xhigh",
  "very-high": "xhigh",
  med: "medium",
  mid: "medium",
  moderate: "medium",
  min: "minimal",
  disabled: "off",
  false: "off",
  "0": "off",
  enabled: "thinking",
};

const EMPTY_EFFORT_VALUES = new Set(["", "none", "null", "undefined", "default", "unset"]);
const KNOWN_EFFORT_SET = new Set<string>(EFFORT_ORDER);

export function normalizeEffort(raw: string | null | undefined): string {
  const lowered = String(raw || "").trim().toLowerCase();
  if (EMPTY_EFFORT_VALUES.has(lowered)) return "";
  const mapped = EFFORT_ALIASES[lowered] ?? lowered;
  if (EMPTY_EFFORT_VALUES.has(mapped)) return "";
  if (KNOWN_EFFORT_SET.has(mapped)) return mapped;
  return /^[a-z0-9][a-z0-9_-]{0,23}$/.test(mapped) ? mapped : "";
}

const EFFORT_LABELS: Record<string, string> = {
  max: "Max",
  xhigh: "XHigh",
  high: "High",
  medium: "Medium",
  low: "Low",
  minimal: "Minimal",
  thinking: "Thinking",
  auto: "Auto",
  off: "Off",
};

export function formatEffortLabel(effort: string | null | undefined): string {
  const norm = normalizeEffort(effort);
  if (!norm) return "未记录";
  return EFFORT_LABELS[norm] ?? norm.charAt(0).toUpperCase() + norm.slice(1);
}

export function formatSpeedTriggerTitle(input: {
  requests: number;
  latestTps: number | null;
  avgTps: number | null;
  latestResponseModel: string;
  requestedModel: string;
  latestEffort?: string;
  providerLabel?: string;
  totalTokens?: number;
  tokenUnit?: TokenUnit;
}): string {
  const head =
    input.providerLabel && input.providerLabel !== "AGY"
      ? `会话统计 (${input.providerLabel})`
      : "会话统计";
  const parts = [head];
  const speed = input.latestTps ?? input.avgTps;
  if (speed && speed > 0) {
    parts.push(`${speed.toFixed(1)} tok/s`);
  } else if (typeof input.totalTokens === "number" && input.totalTokens > 0) {
    parts.push(`${formatTokens(input.totalTokens, input.tokenUnit ?? "kmb")} tok`);
  }
  const model = input.latestResponseModel || input.requestedModel;
  if (model && model !== "Unknown") parts.push(model);
  const effort = normalizeEffort(input.latestEffort);
  if (effort) parts.push(formatEffortLabel(effort));
  return parts.join(" · ");
}

export function formatComposerActionLabel(
  input:
    | {
        requests: number;
        latestTps: number | null;
        avgTps: number | null;
        contextUsedPercent?: number | null;
      }
    | null
    | undefined,
): string {
  if (!input || input.requests <= 0) return "AGY 统计";
  const ctxPart =
    typeof input.contextUsedPercent === "number" && Number.isFinite(input.contextUsedPercent)
      ? `${Math.round(input.contextUsedPercent)}%`
      : null;
  const speed = input.latestTps ?? input.avgTps;
  const speedPart = speed && speed > 0 ? `${Math.round(speed)}/s` : `${input.requests}次`;
  return [ctxPart, speedPart].filter(Boolean).join(" · ");
}

export interface ChartPointReadout {
  indexText: string | null;
  outputText: string;
  ttftText: string | null;
  speedText: string | null;
  cacheText: string | null;
  compacted: boolean;
  turnStart: boolean;
  turnEnd: boolean;
}

export function formatChartPointReadout(
  point: {
    idx?: number | null;
    outputTokens: number;
    ttftMs: number | null;
    tps: number | null;
    cacheHitPct: number | null;
    compacted?: boolean;
    turnStart?: boolean;
    turnEnd?: boolean;
  },
  options: {
    selected?: boolean;
    tokenUnit?: TokenUnit;
  } = {},
): ChartPointReadout {
  const tokenUnit = options.tokenUnit ?? "kmb";
  const indexText =
    typeof point.idx === "number" && Number.isFinite(point.idx) && point.idx >= 0
      ? `#${Math.floor(point.idx) + 1}`
      : null;
  const outputText = `输出 ${formatTokens(point.outputTokens, tokenUnit)}`;
  const ttftText =
    typeof point.ttftMs === "number" && Number.isFinite(point.ttftMs) && point.ttftMs > 0
      ? `TTFT ${formatDurationZh(point.ttftMs)}`
      : null;
  const speedText =
    typeof point.tps === "number" && Number.isFinite(point.tps) && point.tps > 0
      ? `${point.tps.toFixed(1)} tok/s`
      : null;
  const cacheText =
    typeof point.cacheHitPct === "number" && Number.isFinite(point.cacheHitPct)
      ? `缓存 ${formatPercent(point.cacheHitPct)}`
      : null;
  return {
    indexText,
    outputText,
    ttftText,
    speedText,
    cacheText,
    compacted: Boolean(point.compacted),
    turnStart: Boolean(point.turnStart),
    turnEnd: Boolean(point.turnEnd),
  };
}

export interface ChartWindowState {
  start: number;
  end: number;
  canGoBack: boolean;
  canGoForward: boolean;
  isAtLatest: boolean;
}

export function resolveChartWindow(
  total: number,
  windowSize: number,
  pinnedStart: number | null,
): ChartWindowState {
  const safeTotal = Math.max(0, Math.floor(total));
  const safeSize = Math.max(1, Math.floor(windowSize));
  if (safeTotal <= safeSize) {
    return {
      start: 0,
      end: safeTotal,
      canGoBack: false,
      canGoForward: false,
      isAtLatest: true,
    };
  }
  const maxStart = safeTotal - safeSize;
  const start =
    pinnedStart == null || !Number.isFinite(pinnedStart)
      ? maxStart
      : Math.max(0, Math.min(maxStart, Math.floor(pinnedStart)));
  const end = start + safeSize;
  const isAtLatest = start >= maxStart;
  return {
    start,
    end,
    canGoBack: start > 0,
    canGoForward: !isAtLatest,
    isAtLatest,
  };
}

export function stepChartWindow(
  total: number,
  windowSize: number,
  pinnedStart: number | null,
  direction: -1 | 1,
  stepSize = Math.max(1, Math.floor(windowSize / 2)),
): number | null {
  const safeTotal = Math.max(0, Math.floor(total));
  const safeSize = Math.max(1, Math.floor(windowSize));
  if (safeTotal <= safeSize) return null;
  const maxStart = safeTotal - safeSize;
  const currentStart =
    pinnedStart == null || !Number.isFinite(pinnedStart)
      ? maxStart
      : Math.max(0, Math.min(maxStart, Math.floor(pinnedStart)));
  const step = Math.max(1, Math.floor(stepSize));
  const next = currentStart + direction * step;
  if (next >= maxStart) return null;
  return Math.max(0, next);
}
