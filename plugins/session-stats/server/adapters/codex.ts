import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { normalizeEffort } from "../../shared/analytics-math";
import type { SessionTelemetrySnapshot } from "../../shared/contracts";
import type { PricingMode } from "../../shared/pricing";
import {
  buildProviderTelemetrySnapshot,
  createBoundedCache,
  mergeIntervalsDuration,
  parseIsoOrEpochMs,
  readJsonlIncremental,
  toFiniteNumber,
  toPositiveNumber,
  type IncrementalJsonlEntry,
  type NormalizedGeneration,
} from "./builder";

interface CodexIncrementalState {
  taskTurnCount: number;
  userMsgTurnCount: number;
  stepCount: number;
  toolCount: number;
  compactionCount: number;
  pendingCompactedUsage: boolean;
  pendingCompactedFallback: boolean;
  pendingTurnStartUsage: boolean;
  pendingTurnStartFallback: boolean;
  currentModel: string;
  currentEffort: string;
  modelContextWindow: number | null;
  lastTriggerMs: number | null;
  lastFallbackTotalTokens: number;
  toolCallStarts: Map<string, number>;
  toolIntervals: Array<[number, number]>;
  seenResponseIds: Set<string>;
  usageRecordGens: NormalizedGeneration[];
  tokenCountFallbackGens: NormalizedGeneration[];
}

const sessionCache = createBoundedCache<IncrementalJsonlEntry<CodexIncrementalState>>(128);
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

function parseCodexSessionFile(filePath: string, fallbackModel: string): CodexIncrementalState | null {
  const next = readJsonlIncremental<CodexIncrementalState>(
    filePath,
    sessionCache.get(filePath),
    () => ({
      taskTurnCount: 0,
      userMsgTurnCount: 0,
      stepCount: 0,
      toolCount: 0,
      compactionCount: 0,
      pendingCompactedUsage: false,
      pendingCompactedFallback: false,
      pendingTurnStartUsage: false,
      pendingTurnStartFallback: false,
      currentModel: "",
      currentEffort: "",
      modelContextWindow: null,
      lastTriggerMs: null,
      lastFallbackTotalTokens: -1,
      toolCallStarts: new Map<string, number>(),
      toolIntervals: [],
      seenResponseIds: new Set<string>(),
      usageRecordGens: [],
      tokenCountFallbackGens: [],
    }),
    (state, rawLine) => {
      const raw = rawLine.trim();
      if (!raw) return;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }

      const type = String(entry.type || "");
      const payload =
        entry.payload && typeof entry.payload === "object"
          ? (entry.payload as Record<string, unknown>)
          : null;
      const ts = parseIsoOrEpochMs(entry.timestamp);

      if (type === "session_meta" || type === "turn_context") {
        const m = typeof payload?.model === "string" ? payload.model.trim() : "";
        if (m) state.currentModel = m;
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
        if (normEffort) state.currentEffort = normEffort;
        if (type === "turn_context" && ts != null) state.lastTriggerMs = ts;
        return;
      }

      if (type === "compacted") {
        state.compactionCount += 1;
        state.pendingCompactedUsage = true;
        state.pendingCompactedFallback = true;
        return;
      }

      if (type === "response_item" && payload) {
        state.stepCount += 1;
        const pType = String(payload.type || "");
        const callId = typeof payload.call_id === "string" ? payload.call_id : "";
        if (pType === "function_call" || pType === "custom_tool_call") {
          state.toolCount += 1;
          if (callId && ts != null) state.toolCallStarts.set(callId, ts);
        } else if (pType === "function_call_output" || pType === "custom_tool_call_output") {
          if (callId && ts != null) {
            const start = state.toolCallStarts.get(callId);
            if (start != null && ts > start) {
              state.toolIntervals.push([start, ts]);
            }
            state.toolCallStarts.delete(callId);
          }
          if (ts != null) state.lastTriggerMs = ts;
        } else if (pType === "message" && payload.role === "user") {
          if (state.usageRecordGens.length > 0) {
            state.usageRecordGens[state.usageRecordGens.length - 1].turnEnd = true;
          }
          if (state.tokenCountFallbackGens.length > 0) {
            state.tokenCountFallbackGens[state.tokenCountFallbackGens.length - 1].turnEnd = true;
          }
          state.pendingTurnStartUsage = true;
          state.pendingTurnStartFallback = true;
          if (ts != null) state.lastTriggerMs = ts;
        }
        return;
      }

      if (type === "event_msg" && payload) {
        const pType = String(payload.type || "");
        if (pType === "task_started") {
          state.taskTurnCount += 1;
          if (state.usageRecordGens.length > 0) {
            state.usageRecordGens[state.usageRecordGens.length - 1].turnEnd = true;
          }
          if (state.tokenCountFallbackGens.length > 0) {
            state.tokenCountFallbackGens[state.tokenCountFallbackGens.length - 1].turnEnd = true;
          }
          state.pendingTurnStartUsage = true;
          state.pendingTurnStartFallback = true;
          if (ts != null) state.lastTriggerMs = ts;
          return;
        }
        if (pType === "user_message") {
          state.userMsgTurnCount += 1;
          state.stepCount += 1;
          if (state.usageRecordGens.length > 0) {
            state.usageRecordGens[state.usageRecordGens.length - 1].turnEnd = true;
          }
          if (state.tokenCountFallbackGens.length > 0) {
            state.tokenCountFallbackGens[state.tokenCountFallbackGens.length - 1].turnEnd = true;
          }
          state.pendingTurnStartUsage = true;
          state.pendingTurnStartFallback = true;
          if (ts != null) state.lastTriggerMs = ts;
          return;
        }
        if (pType === "task_complete" || pType === "turn_aborted") {
          if (state.usageRecordGens.length > 0) {
            state.usageRecordGens[state.usageRecordGens.length - 1].turnEnd = true;
          }
          if (state.tokenCountFallbackGens.length > 0) {
            state.tokenCountFallbackGens[state.tokenCountFallbackGens.length - 1].turnEnd = true;
          }
          return;
        }
        if (pType === "token_count") {
          const info =
            payload.info && typeof payload.info === "object"
              ? (payload.info as Record<string, unknown>)
              : null;
          if (!info) return;
          const win = toPositiveNumber(info.model_context_window);
          if (win != null) state.modelContextWindow = win;

          const totalUsage =
            info.total_token_usage && typeof info.total_token_usage === "object"
              ? (info.total_token_usage as Record<string, unknown>)
              : null;
          const lastUsage =
            info.last_token_usage && typeof info.last_token_usage === "object"
              ? (info.last_token_usage as Record<string, unknown>)
              : null;
          const cumTotal = toFiniteNumber(totalUsage?.total_tokens);
          if (cumTotal <= state.lastFallbackTotalTokens || !lastUsage) return;
          const lastTotal = toFiniteNumber(lastUsage.total_tokens);
          if (lastTotal <= 0) return;
          state.lastFallbackTotalTokens = cumTotal;

          const rawIn = toFiniteNumber(lastUsage.input_tokens);
          const cacheRead = toFiniteNumber(lastUsage.cached_input_tokens);
          const cacheWrite = toFiniteNumber(lastUsage.cache_write_input_tokens);
          const output = toFiniteNumber(lastUsage.output_tokens);
          const reasoning = toFiniteNumber(lastUsage.reasoning_output_tokens);
          const durationMs =
            ts != null && state.lastTriggerMs != null && ts > state.lastTriggerMs && ts - state.lastTriggerMs <= 600_000
              ? ts - state.lastTriggerMs
              : null;

          const compacted = state.pendingCompactedFallback;
          state.pendingCompactedFallback = false;
          const turnStart = state.pendingTurnStartFallback || state.tokenCountFallbackGens.length === 0;
          state.pendingTurnStartFallback = false;

          state.tokenCountFallbackGens.push({
            id: `tc-${state.tokenCountFallbackGens.length}`,
            timestampMs: ts,
            requestedModel: state.currentModel || fallbackModel || "Unknown",
            responseModel: state.currentModel || fallbackModel || "Unknown",
            effort: state.currentEffort,
            compacted,
            turnStart,
            turnEnd: false,
            inputTokens: Math.max(0, rawIn - cacheRead) + cacheWrite,
            cacheReadTokens: cacheRead,
            outputTokens: output,
            thinkingTokens: reasoning,
            durationMs,
            contextUsedTokens: rawIn + cacheWrite,
            contextMaxTokens: state.modelContextWindow,
          });
        }
        return;
      }

      if (type === "token_usage_record" && payload) {
        const usage =
          payload.usage && typeof payload.usage === "object"
            ? (payload.usage as Record<string, unknown>)
            : null;
        if (!usage || toFiniteNumber(usage.total_tokens) <= 0) return;

        const respId = typeof payload.response_id === "string" ? payload.response_id.trim() : "";
        if (respId) {
          if (state.seenResponseIds.has(respId)) return;
          state.seenResponseIds.add(respId);
        }

        const recModel = String(payload.model || "").trim() || state.currentModel || fallbackModel || "Unknown";
        if (payload.model && typeof payload.model === "string") {
          state.currentModel = payload.model.trim();
        }

        // OpenAI/Codex input_tokens ALREADY includes cached_input_tokens
        const rawIn = toFiniteNumber(usage.input_tokens);
        const cacheRead = toFiniteNumber(usage.cached_input_tokens);
        const cacheWrite = toFiniteNumber(usage.cache_write_input_tokens);
        const output = toFiniteNumber(usage.output_tokens);
        const reasoning = toFiniteNumber(usage.reasoning_output_tokens);
        const durationMs =
          ts != null && state.lastTriggerMs != null && ts > state.lastTriggerMs && ts - state.lastTriggerMs <= 600_000
            ? ts - state.lastTriggerMs
            : null;
        if (ts != null) state.lastTriggerMs = ts;

        const compacted = state.pendingCompactedUsage;
        state.pendingCompactedUsage = false;
        const turnStart = state.pendingTurnStartUsage || state.usageRecordGens.length === 0;
        state.pendingTurnStartUsage = false;

        state.usageRecordGens.push({
          id: respId || `tur-${state.usageRecordGens.length}`,
          timestampMs: ts,
          requestedModel: recModel,
          responseModel: recModel,
          effort: state.currentEffort,
          compacted,
          turnStart,
          turnEnd: false,
          inputTokens: Math.max(0, rawIn - cacheRead) + cacheWrite,
          cacheReadTokens: cacheRead,
          outputTokens: output,
          thinkingTokens: reasoning,
          durationMs,
          contextUsedTokens: rawIn + cacheWrite,
          contextMaxTokens: state.modelContextWindow,
        });
      }
    },
  );
  if (!next) return null;
  sessionCache.set(filePath, next);
  return next.state;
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
  if (!parsed) return null;

  const generations =
    parsed.usageRecordGens.length > 0 ? parsed.usageRecordGens : parsed.tokenCountFallbackGens;
  const turnCount = parsed.taskTurnCount > 0 ? parsed.taskTurnCount : parsed.userMsgTurnCount;
  if (generations.length === 0 && turnCount === 0) return null;

  return buildProviderTelemetrySnapshot({
    agentId: input.agentId,
    conversationId: input.threadId || filePath,
    provider: "codex",
    source: "codex",
    telemetryTier: "standard",
    supportsDashboard: false,
    requestedModel: parsed.currentModel || fallbackModel,
    fallbackEffort: input.effort,
    turnCount: Math.max(turnCount, generations.length > 0 ? 1 : 0),
    stepCount: parsed.stepCount,
    toolCount: parsed.toolCount,
    toolTimeMs: mergeIntervalsDuration(parsed.toolIntervals),
    compactionCount: parsed.compactionCount,
    contextMaxTokens: parsed.modelContextWindow,
    generations,
    pricingMode: input.pricingMode,
  });
}
