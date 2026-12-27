import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const MIN_THRESHOLD_TOKENS = 50_000;
export const MAX_THRESHOLD_TOKENS = 1_000_000;
export const DEFAULT_THRESHOLD_TOKENS = 384_000;
export const AGY_CONTEXT_WINDOW_TOKENS = 1_048_576;

export const MINIMAL_RESUME_PROMPT = "/compact Continue the current task.";

export const DEFAULT_RESUME_PROMPT =
  "/compact Preserve all non-recoverable context: user intent, constraints, key decisions and rationale, verified results, unresolved issues, and pending tasks. Aggressively compress redundant, obsolete, and recoverable information. Retain essential file paths, symbols, and evidence references. Immediately resume the current task within the original scope and continue until all acceptance criteria are satisfied.";

export type ThresholdPresetId = "128k" | "200k" | "272k" | "384k" | "512k" | "640k";

export interface ThresholdPreset {
  readonly id: ThresholdPresetId;
  readonly tokens: number;
  readonly shortLabel: string;
  readonly recommended?: boolean;
}

export const THRESHOLD_PRESETS: readonly ThresholdPreset[] = [
  { id: "128k", tokens: 128_000, shortLabel: "128K" },
  { id: "200k", tokens: 200_000, shortLabel: "200K" },
  { id: "272k", tokens: 272_000, shortLabel: "272K" },
  { id: "384k", tokens: 384_000, shortLabel: "384K", recommended: true },
  { id: "512k", tokens: 512_000, shortLabel: "512K" },
  { id: "640k", tokens: 640_000, shortLabel: "640K" },
];

export const KNOWN_AGY_MODEL_PRESETS = [
  { key: "gemini-4-neon", label: "Gemini Neon" },
  { key: "gemini-4-carbon", label: "Gemini Carbon" },
  { key: "gemini-helium", label: "Gemini Helium" },
  { key: "gemini-4-hydrogen", label: "Gemini Hydrogen" },
  { key: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
  { key: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
  { key: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { key: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
] as const;

export function normalizeModelKey(model: string | null | undefined): string {
  return String(model ?? "").trim().toLowerCase().replace(/^antigravity\//, "");
}

export function canonicalModelRuleKey(model: string | null | undefined): string {
  const norm = normalizeModelKey(model);
  if (!norm) return "";
  return norm.replace(/-(?:minimal|low|medium|high|xhigh|max|auto)$/, "");
}

export function resolveThresholdForModel(
  config: { thresholdTokens: number; modelThresholds?: Readonly<Record<string, number>> | null },
  modelId: string | null | undefined,
): { tokens: number; matchedModelKey: string | null } {
  const norm = normalizeModelKey(modelId);
  const rules = config.modelThresholds;
  if (norm && rules && typeof rules === "object") {
    let bestKey: string | null = null;
    let bestTokens: number | null = null;
    let bestLen = -1;
    for (const [rawKey, rawTokens] of Object.entries(rules)) {
      const k = normalizeModelKey(rawKey);
      if (!k) continue;
      const tokens = Number(rawTokens);
      if (!Number.isFinite(tokens) || tokens < MIN_THRESHOLD_TOKENS || tokens > MAX_THRESHOLD_TOKENS) continue;
      if (norm === k) {
        return { tokens: Math.round(tokens), matchedModelKey: rawKey };
      }
      if (norm.includes(k) && k.length > bestLen) {
        bestLen = k.length;
        bestKey = rawKey;
        bestTokens = Math.round(tokens);
      }
    }
    if (bestKey !== null && bestTokens !== null) {
      return { tokens: bestTokens, matchedModelKey: bestKey };
    }
  }
  return { tokens: config.thresholdTokens, matchedModelKey: null };
}

export const COOLDOWN_OPTIONS = [
  { id: "30s", label: "30 秒", ms: 30_000 },
  { id: "60s", label: "60 秒", ms: 60_000 },
  { id: "90s", label: "90 秒（推荐）", ms: 90_000 },
  { id: "3m", label: "3 分钟", ms: 180_000 },
  { id: "5m", label: "5 分钟", ms: 300_000 },
] as const;

const thresholdTokensSchema = z
  .number()
  .int()
  .min(MIN_THRESHOLD_TOKENS)
  .max(MAX_THRESHOLD_TOKENS);

export const autoCompactConfigSchema = z.object({
  enabled: z.boolean().default(true),
  thresholdTokens: thresholdTokensSchema.default(DEFAULT_THRESHOLD_TOKENS),
  modelThresholds: z.record(z.string().trim().min(1).max(120), thresholdTokensSchema).default({}),
  nativeAutoCompact: z.boolean().default(true),
  turnStartCompact: z.boolean().default(true),
  midTurnBrake: z.boolean().default(true),
  endOfTurnCompact: z.boolean().default(true),
  cooldownMs: z.number().int().min(10_000).max(600_000).default(90_000),
  resumePrompt: z.string().default(DEFAULT_RESUME_PROMPT),
  endOfTurnPrompt: z.string().default(""),
});

export type AutoCompactConfigValues = z.infer<typeof autoCompactConfigSchema>;

export const autoCompactStatusSchema = z.object({
  hookInstalled: z.boolean(),
  hooksFilePath: z.string(),
  hookScriptPath: z.string(),
  configFilePath: z.string(),
  activeThresholdTokens: z.number(),
  lastCompactAt: z.number().nullable(),
  agyVersion: z.string().nullable(),
  nativeOverrideSupported: z.boolean(),
  ownership: z.object({
    isOwner: z.boolean(),
    ownerPluginId: z.string().nullable(),
    legacyExternalActive: z.boolean(),
  }),
});

export type AutoCompactStatus = z.infer<typeof autoCompactStatusSchema>;

export const autoCompactStateSchema = z.object({
  config: autoCompactConfigSchema,
  status: autoCompactStatusSchema,
});

export type AutoCompactState = z.infer<typeof autoCompactStateSchema>;

export const autoCompactGetRpc = defineRpc({
  name: "auto-compact.get",
  input: z.object({}),
  output: autoCompactStateSchema,
});

export const autoCompactSaveRpc = defineRpc({
  name: "auto-compact.save",
  input: autoCompactConfigSchema.partial(),
  output: autoCompactStateSchema,
});

export const autoCompactInstallHookRpc = defineRpc({
  name: "auto-compact.install-hook",
  input: z.object({}),
  output: z.object({
    hookInstalled: z.boolean(),
    code: z.enum(["installed", "already_installed", "script_missing", "hooks_file_invalid"]),
    hookScriptPath: z.string(),
    message: z.string(),
  }),
});

export function buildCompactCommand(prompt: string, fallback = ""): string {
  const chosen = prompt.trim() || fallback.trim();
  if (!chosen) return "/compact";
  const body = chosen.replace(/^(?:\/compact(?=\s|$)\s*)+/i, "").trim();
  return body ? `/compact ${body}` : "/compact";
}

export function formatTokensCompact(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(2).replace(/\.?0+$/, "")}M`;
  }
  const k = tokens / 1_000;
  return `${Number.isInteger(k) ? k : k.toFixed(1).replace(/\.0$/, "")}K`;
}

export type ThresholdParseErrorCode = "empty" | "invalid_format" | "out_of_range";

export function parseThresholdInput(
  raw: string,
): { tokens: number } | { errorCode: ThresholdParseErrorCode } {
  const cleaned = raw.trim().replace(/[,\s_]/g, "").toLowerCase();
  if (!cleaned) {
    return { errorCode: "empty" };
  }

  const match = /^(\d+(?:\.\d+)?)([km])?$/.exec(cleaned);
  if (!match) {
    return { errorCode: "invalid_format" };
  }

  const num = Number(match[1]);
  const unit = match[2];
  const multiplier = unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1;
  const tokens = Math.round(num * multiplier);

  if (!Number.isFinite(tokens) || tokens < MIN_THRESHOLD_TOKENS || tokens > MAX_THRESHOLD_TOKENS) {
    return { errorCode: "out_of_range" };
  }

  return { tokens };
}
