import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { normalizeEffort } from "../../shared/analytics-math";
import type { SessionTelemetrySnapshot } from "../../shared/contracts";
import type { PricingMode } from "../../shared/pricing";
import {
  buildProviderTelemetrySnapshot,
  createBoundedCache,
  getFileStamp,
  mergeIntervalsDuration,
  parseIsoOrEpochMs,
  readLinesSyncBounded,
  toFiniteNumber,
  toPositiveNumber,
  type NormalizedGeneration,
} from "./builder";

interface CodexParsedSession {
  turnCount: number;
  stepCount: number;
  toolCount: number;
  compactionCount: number;
  model: string;
  modelContextWindow: number | null;
  toolTimeMs: number | null;
  generations: NormalizedGeneration[];
}

const sessionCache = createBoundedCache<CodexParsedSession>(128);
const dirIndexCache = new Map<string, { expiresAt: number; files: string[] }>();

export function clearCodexCache(): void {
  sessionCache.clear();
  dirIndexCache.clear();
}

function collectJsonlFiles(dir: string, depth: number, out: string[]): void {
  if (depth < 0) return;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        out.push(fullPath);
      } else if (entry.isDirectory() && depth > 0) {
        collectJsonlFiles(fullPath, depth - 1, out);
      }
    }
  } catch {
    /* ignore missing or unreadable dirs */
  }
}

function listCodexFiles(dirs: readonly string[]): string[] {
  const key = dirs.join("|");
  const now = Date.now();
  const cached = dirIndexCache.get(key);
  if (cached && cached.expiresAt > now) return cached.files;

  const files: string[] = [];
  for (const dir of dirs) {
    collectJsonlFiles(dir, 4, files);
  }
  dirIndexCache.set(key, { expiresAt: now + 10_000, files });
  return files;
}

export function locateCodexSessionFile(
  threadId: string | null,
  dirsOverride?: readonly string[],
): string | null {
  if (!threadId) return null;
  const dirs = dirsOverride ?? [
    join(homedir(), ".codex", "sessions"),
    join(homedir(), ".codex", "archived_sessions"),
  ];
  const files = listCodexFiles(dirs);
  return files.find((p) => p.includes(threadId)) ?? null;
}

function parseCodexSessionFile(filePath: string, fallbackModel: string): CodexParsedSession | null {
  const fileInfo = getFileStamp(filePath);
  if (!fileInfo) return null;
  const cacheKey = `${filePath}|${fileInfo.stamp}`;
  const cached = sessionCache.get(cacheKey);
  if (cached) return cached;

  const lines = readLinesSyncBounded(filePath);
  if (!lines) return null;

  let taskTurnCount = 0;
  let userMsgTurnCount = 0;
  let stepCount = 0;
  let toolCount = 0;
  let compactionCount = 0;
  let currentModel = fallbackModel;
  let currentEffort = "";
  let modelContextWindow: number | null = null;
  let lastTriggerMs: number | null = null;
  let lastFallbackTotalTokens = -1;

  const toolCallStarts = new Map<string, number>();
  const toolIntervals: Array<[number, number]> = [];
  const seenResponseIds = new Set<string>();
  const usageRecordGens: NormalizedGeneration[] = [];
  const tokenCountFallbackGens: NormalizedGeneration[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]?.trim();
    if (!raw) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = String(entry.type || "");
    const payload =
      entry.payload && typeof entry.payload === "object"
        ? (entry.payload as Record<string, unknown>)
        : null;
    const ts = parseIsoOrEpochMs(entry.timestamp);

    if (type === "session_meta" || type === "turn_context") {
      const m = typeof payload?.model === "string" ? payload.model.trim() : "";
      if (m) currentModel = m;
      const collab =
        payload?.collaboration_mode && typeof payload.collaboration_mode === "object"
          ? (payload.collaboration_mode as { settings?: Record<string, unknown> })
          : null;
      const rawEffort =
        typeof payload?.effort === "string"
          ? payload.effort
          : typeof collab?.settings?.reasoning_effort === "string"
            ? collab.settings.reasoning_effort
            : "";
      const normEffort = normalizeEffort(rawEffort);
      if (normEffort) currentEffort = normEffort;
      if (type === "turn_context" && ts != null) lastTriggerMs = ts;
      continue;
    }

    if (type === "compacted") {
      compactionCount += 1;
      continue;
    }

    if (type === "response_item" && payload) {
      stepCount += 1;
      const pType = String(payload.type || "");
      const callId = typeof payload.call_id === "string" ? payload.call_id : "";
      if (pType === "function_call" || pType === "custom_tool_call") {
        toolCount += 1;
        if (callId && ts != null) toolCallStarts.set(callId, ts);
      } else if (pType === "function_call_output" || pType === "custom_tool_call_output") {
        if (callId && ts != null) {
          const start = toolCallStarts.get(callId);
          if (start != null && ts > start) {
            toolIntervals.push([start, ts]);
          }
          toolCallStarts.delete(callId);
        }
        if (ts != null) lastTriggerMs = ts;
      } else if (pType === "message" && payload.role === "user" && ts != null) {
        lastTriggerMs = ts;
      }
      continue;
    }

    if (type === "event_msg" && payload) {
      const pType = String(payload.type || "");
      if (pType === "task_started") {
        taskTurnCount += 1;
        if (ts != null) lastTriggerMs = ts;
        continue;
      }
      if (pType === "user_message") {
        userMsgTurnCount += 1;
        stepCount += 1;
        if (ts != null) lastTriggerMs = ts;
        continue;
      }
      if (pType === "token_count") {
        const info =
          payload.info && typeof payload.info === "object"
            ? (payload.info as Record<string, unknown>)
            : null;
        if (!info) continue;
        const win = toPositiveNumber(info.model_context_window);
        if (win != null) modelContextWindow = win;

        const totalUsage =
          info.total_token_usage && typeof info.total_token_usage === "object"
            ? (info.total_token_usage as Record<string, unknown>)
            : null;
        const lastUsage =
          info.last_token_usage && typeof info.last_token_usage === "object"
            ? (info.last_token_usage as Record<string, unknown>)
            : null;
        const cumTotal = toFiniteNumber(totalUsage?.total_tokens);
        if (cumTotal <= lastFallbackTotalTokens || !lastUsage) continue;
        const lastTotal = toFiniteNumber(lastUsage.total_tokens);
        if (lastTotal <= 0) continue;
        lastFallbackTotalTokens = cumTotal;

        const rawIn = toFiniteNumber(lastUsage.input_tokens);
        const cacheRead = toFiniteNumber(lastUsage.cached_input_tokens);
        const cacheWrite = toFiniteNumber(lastUsage.cache_write_input_tokens);
        const output = toFiniteNumber(lastUsage.output_tokens);
        const reasoning = toFiniteNumber(lastUsage.reasoning_output_tokens);
        const durationMs =
          ts != null && lastTriggerMs != null && ts > lastTriggerMs && ts - lastTriggerMs <= 600_000
            ? ts - lastTriggerMs
            : null;

        tokenCountFallbackGens.push({
          id: `tc-${tokenCountFallbackGens.length}`,
          timestampMs: ts,
          requestedModel: currentModel || fallbackModel || "Unknown",
          responseModel: currentModel || fallbackModel || "Unknown",
          effort: currentEffort,
          inputTokens: Math.max(0, rawIn - cacheRead) + cacheWrite,
          cacheReadTokens: cacheRead,
          outputTokens: output,
          thinkingTokens: reasoning,
          durationMs,
          contextUsedTokens: rawIn + cacheWrite,
          contextMaxTokens: modelContextWindow,
        });
      }
      continue;
    }

    if (type === "token_usage_record" && payload) {
      const usage =
        payload.usage && typeof payload.usage === "object"
          ? (payload.usage as Record<string, unknown>)
          : null;
      if (!usage || toFiniteNumber(usage.total_tokens) <= 0) continue;

      const respId = typeof payload.response_id === "string" ? payload.response_id.trim() : "";
      if (respId) {
        if (seenResponseIds.has(respId)) continue;
        seenResponseIds.add(respId);
      }

      const recModel = String(payload.model || "").trim() || currentModel || fallbackModel || "Unknown";
      if (payload.model && typeof payload.model === "string") {
        currentModel = payload.model.trim();
      }

      // OpenAI/Codex input_tokens ALREADY includes cached_input_tokens
      const rawIn = toFiniteNumber(usage.input_tokens);
      const cacheRead = toFiniteNumber(usage.cached_input_tokens);
      const cacheWrite = toFiniteNumber(usage.cache_write_input_tokens);
      const output = toFiniteNumber(usage.output_tokens);
      const reasoning = toFiniteNumber(usage.reasoning_output_tokens);
      const durationMs =
        ts != null && lastTriggerMs != null && ts > lastTriggerMs && ts - lastTriggerMs <= 600_000
          ? ts - lastTriggerMs
          : null;
      if (ts != null) lastTriggerMs = ts;

      usageRecordGens.push({
        id: respId || `tur-${usageRecordGens.length}`,
        timestampMs: ts,
        requestedModel: recModel,
        responseModel: recModel,
        effort: currentEffort,
        inputTokens: Math.max(0, rawIn - cacheRead) + cacheWrite,
        cacheReadTokens: cacheRead,
        outputTokens: output,
        thinkingTokens: reasoning,
        durationMs,
        contextUsedTokens: rawIn + cacheWrite,
        contextMaxTokens: modelContextWindow,
      });
    }
  }

  const generations = usageRecordGens.length > 0 ? usageRecordGens : tokenCountFallbackGens;
  const parsed: CodexParsedSession = {
    turnCount: taskTurnCount > 0 ? taskTurnCount : userMsgTurnCount,
    stepCount,
    toolCount,
    compactionCount,
    model: currentModel || fallbackModel,
    modelContextWindow,
    toolTimeMs: mergeIntervalsDuration(toolIntervals),
    generations,
  };
  sessionCache.set(cacheKey, parsed);
  return parsed;
}

export function readCodexSessionTelemetry(input: {
  agentId: string;
  threadId: string | null;
  model: string | null;
  effort?: string | null;
  pricingMode: PricingMode;
  sessionsDirs?: readonly string[];
}): SessionTelemetrySnapshot | null {
  const filePath = locateCodexSessionFile(input.threadId, input.sessionsDirs);
  if (!filePath) return null;

  const fallbackModel = String(input.model || "").trim() || "Unknown";
  const parsed = parseCodexSessionFile(filePath, fallbackModel);
  if (!parsed || (parsed.generations.length === 0 && parsed.turnCount === 0)) return null;

  return buildProviderTelemetrySnapshot({
    agentId: input.agentId,
    conversationId: input.threadId || filePath,
    provider: "codex",
    source: "codex",
    telemetryTier: "standard",
    supportsDashboard: false,
    requestedModel: parsed.model || fallbackModel,
    fallbackEffort: input.effort,
    turnCount: Math.max(parsed.turnCount, parsed.generations.length > 0 ? 1 : 0),
    stepCount: parsed.stepCount,
    toolCount: parsed.toolCount,
    toolTimeMs: parsed.toolTimeMs,
    compactionCount: parsed.compactionCount,
    contextMaxTokens: parsed.modelContextWindow,
    generations: parsed.generations,
    pricingMode: input.pricingMode,
  });
}
