import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const MIN_THRESHOLD_TOKENS = 50_000;
export const MAX_THRESHOLD_TOKENS = 1_000_000;
export const DEFAULT_THRESHOLD_TOKENS = 272_000;
export const AGY_CONTEXT_WINDOW_TOKENS = 1_048_576;

export const MINIMAL_RESUME_PROMPT = "/compact Continue the current task.";

export const DEFAULT_RESUME_PROMPT =
  "/compact Preserve all non-recoverable context: user intent, constraints, key decisions and rationale, verified results, unresolved issues, and pending tasks. Aggressively compress redundant, obsolete, and recoverable information. Retain essential file paths, symbols, and evidence references. Immediately resume the current task within the original scope and continue until all acceptance criteria are satisfied.";

export type ThresholdPresetId = "128k" | "200k" | "250k" | "272k" | "400k" | "512k";

export interface ThresholdPreset {
  readonly id: ThresholdPresetId;
  readonly tokens: number;
  readonly shortLabel: string;
  readonly recommended?: boolean;
}

export const THRESHOLD_PRESETS: readonly ThresholdPreset[] = [
  { id: "128k", tokens: 128_000, shortLabel: "128K" },
  { id: "200k", tokens: 200_000, shortLabel: "200K" },
  { id: "250k", tokens: 250_000, shortLabel: "250K" },
  { id: "272k", tokens: 272_000, shortLabel: "272K", recommended: true },
  { id: "400k", tokens: 400_000, shortLabel: "400K" },
  { id: "512k", tokens: 512_000, shortLabel: "512K" },
];

export const COOLDOWN_OPTIONS = [
  { id: "30s", label: "30 秒", ms: 30_000 },
  { id: "60s", label: "60 秒", ms: 60_000 },
  { id: "90s", label: "90 秒（推荐）", ms: 90_000 },
  { id: "3m", label: "3 分钟", ms: 180_000 },
  { id: "5m", label: "5 分钟", ms: 300_000 },
] as const;

export const autoCompactConfigSchema = z.object({
  enabled: z.boolean().default(true),
  thresholdTokens: z
    .number()
    .int()
    .min(MIN_THRESHOLD_TOKENS)
    .max(MAX_THRESHOLD_TOKENS)
    .default(DEFAULT_THRESHOLD_TOKENS),
  nativeAutoCompact: z.boolean().default(true),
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
    code: z.enum(["installed", "already_installed", "script_missing"]),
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
