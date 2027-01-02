import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { extractEffortFromModel, normalizeEffort } from "../../shared/analytics-math";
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

interface OmpIncrementalState {
  turnCount: number;
  stepCount: number;
  toolCount: number;
  compactionCount: number;
  pendingCompacted: boolean;
  pendingTurnStart: boolean;
  currentModel: string;
  currentEffort: string;
  lastTriggerMs: number | null;
  lastAssistantEndMs: number | null;
  toolIntervals: Array<[number, number]>;
  generations: NormalizedGeneration[];
}

const sessionCache = createBoundedCache<IncrementalJsonlEntry<OmpIncrementalState>>(128);
const dirIndexCache = new Map<string, { expiresAt: number; files: Map<string, string> }>();
const LARGE_TOOL_RESULT_TS_RE = /"timestamp"\s*:\s*(?:"([^"]+)"|(\d+(?:\.\d+)?))/;

export function clearOmpCache(): void {
  sessionCache.clear();
  dirIndexCache.clear();
}

function getDefaultSessionsDir(provider: string): string {
  const norm = provider.trim().toLowerCase();
  return norm === "pi"
    ? join(homedir(), ".pi", "agent", "sessions")
    : join(homedir(), ".omp", "agent", "sessions");
}

function buildDirectoryIndex(rootDir: string): Map<string, string> {
  const now = Date.now();
  const cached = dirIndexCache.get(rootDir);
  if (cached && cached.expiresAt > now) return cached.files;

  const files = new Map<string, string>();
  try {
    const entries = readdirSync(rootDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const subDir = join(rootDir, entry.name);
        try {
          for (const child of readdirSync(subDir, { withFileTypes: true })) {
            if (child.isFile() && child.name.endsWith(".jsonl")) {
              files.set(child.name, join(subDir, child.name));
            }
          }
        } catch {
          /* ignore unreadable session subfolder */
        }
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        files.set(entry.name, join(rootDir, entry.name));
      }
    }
  } catch {
    /* sessions dir missing or unreadable */
  }
  dirIndexCache.set(rootDir, { expiresAt: now + 10_000, files });
  return files;
}

export function locateOmpSessionFile(
  sessionId: string | null,
  nativeHandle: string | null,
  provider: string,
  sessionsDirOverride?: string,
): string | null {
  if (nativeHandle && nativeHandle.endsWith(".jsonl") && existsSync(nativeHandle)) {
    return nativeHandle;
  }
  if (!sessionId) return null;
  const rootDir = sessionsDirOverride ?? getDefaultSessionsDir(provider);
  const index = buildDirectoryIndex(rootDir);
  const suffix = `_${sessionId}.jsonl`;
  for (const [name, fullPath] of index) {
    if (name === `${sessionId}.jsonl` || name.endsWith(suffix) || name.includes(sessionId)) {
      return fullPath;
    }
  }
  return null;
}

function parseOmpSessionFile(filePath: string, fallbackModel: string): OmpIncrementalState | null {
  const next = readJsonlIncremental<OmpIncrementalState>(
    filePath,
    sessionCache.get(filePath),
    () => ({
      turnCount: 0,
      stepCount: 0,
      toolCount: 0,
      compactionCount: 0,
      pendingCompacted: false,
      pendingTurnStart: false,
      currentModel: "",
      currentEffort: "",
      lastTriggerMs: null,
      lastAssistantEndMs: null,
      toolIntervals: [],
      generations: [],
    }),
    (state, rawLine) => {
      const raw = rawLine.trim();
      if (!raw) return;

      // Fast-path large inline toolResult rows to skip parsing megabytes of tool stdout.
      if (
        raw.length > 8192 &&
        (raw.includes('"role":"toolResult"') || raw.includes('"role": "toolResult"')) &&
        !raw.includes('"role":"assistant"')
      ) {
        const tsMatch = raw.slice(0, 512).match(LARGE_TOOL_RESULT_TS_RE);
        const fastTs = tsMatch ? parseIsoOrEpochMs(tsMatch[1] ?? tsMatch[2]) : null;
        if (fastTs != null) {
          state.stepCount += 1;
          state.toolCount += 1;
          if (state.lastAssistantEndMs != null && fastTs > state.lastAssistantEndMs) {
            state.toolIntervals.push([state.lastAssistantEndMs, fastTs]);
          }
          state.lastTriggerMs = fastTs;
          return;
        }
      }

      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }

      const entryType = String(entry.type || "");
      const entryTs = parseIsoOrEpochMs(entry.timestamp);

      if (entryType === "compaction") {
        state.compactionCount += 1;
        state.pendingCompacted = true;
        return;
      }
      if (entryType === "thinking_level_change") {
        const lvl = typeof entry.thinkingLevel === "string" ? normalizeEffort(entry.thinkingLevel) : "";
        if (lvl) state.currentEffort = lvl;
        return;
      }
      if (entryType === "model_change") {
        const changedModel =
          (typeof entry.model === "string" && entry.model.trim()) ||
          (typeof entry.modelId === "string" && entry.modelId.trim()) ||
          "";
        if (changedModel) state.currentModel = changedModel;
        return;
      }
      if (entryType !== "message") return;

      const msg =
        entry.message && typeof entry.message === "object"
          ? (entry.message as Record<string, unknown>)
          : null;
      if (!msg) return;

      state.stepCount += 1;
      const role = String(msg.role || "");
      const msgTs = parseIsoOrEpochMs(msg.timestamp) ?? entryTs;

      if (role === "user") {
        state.turnCount += 1;
        state.pendingTurnStart = true;
        if (state.generations.length > 0) {
          state.generations[state.generations.length - 1].turnEnd = true;
        }
        state.lastTriggerMs = msgTs;
        state.lastAssistantEndMs = null;
        return;
      }

      if (role === "toolResult" || role === "tool") {
        state.toolCount += 1;
        if (state.lastAssistantEndMs != null && msgTs != null && msgTs > state.lastAssistantEndMs) {
          state.toolIntervals.push([state.lastAssistantEndMs, msgTs]);
        }
        if (msgTs != null) state.lastTriggerMs = msgTs;
        return;
      }

      if (role !== "assistant") return;

      const usage =
        msg.usage && typeof msg.usage === "object" ? (msg.usage as Record<string, unknown>) : null;
      const errText = typeof msg.errorMessage === "string" ? msg.errorMessage.trim() : "";
      const stopReason = String(msg.stopReason || "");
      const isError = Boolean(errText) || stopReason === "error";
      if (!usage && !isError) return;

      const input = toFiniteNumber(usage?.input);
      const cacheWrite = toFiniteNumber(usage?.cacheWrite);
      const cacheRead = toFiniteNumber(usage?.cacheRead);
      const output = toFiniteNumber(usage?.output);
      const thinkingTokens = toFiniteNumber(usage?.reasoningTokens);

      const modelName = String(msg.model || "").trim() || state.currentModel || fallbackModel || "Unknown";
      if (msg.model && typeof msg.model === "string") {
        state.currentModel = msg.model.trim();
      }

      let durationMs = toPositiveNumber(msg.duration);
      const ttftMs = toPositiveNumber(msg.ttft);
      const startMs = parseIsoOrEpochMs(msg.timestamp);
      const endMs =
        parseIsoOrEpochMs(msg.completedAt) ??
        entryTs ??
        (startMs != null && durationMs != null ? startMs + durationMs : startMs);

      if (
        durationMs == null &&
        endMs != null &&
        state.lastTriggerMs != null &&
        endMs > state.lastTriggerMs &&
        endMs - state.lastTriggerMs <= 600_000
      ) {
        durationMs = endMs - state.lastTriggerMs;
      }

      const streamingMs =
        durationMs != null && ttftMs != null && durationMs > ttftMs ? durationMs - ttftMs : null;

      const costObj =
        usage?.cost && typeof usage.cost === "object" ? (usage.cost as Record<string, unknown>) : null;
      const nativeCost = toPositiveNumber(costObj?.total);

      const compacted = state.pendingCompacted;
      state.pendingCompacted = false;
      const turnStart = state.pendingTurnStart || state.generations.length === 0;
      state.pendingTurnStart = false;
      const normStop = stopReason.trim().toLowerCase();
      const turnEnd = normStop === "stop" || normStop === "end_turn" || normStop === "length";

      state.generations.push({
        id: String(entry.id || msg.id || `omp-${state.generations.length}`),
        timestampMs: endMs ?? startMs,
        requestedModel: state.currentModel || modelName,
        responseModel: modelName,
        effort: state.currentEffort || extractEffortFromModel(modelName, state.currentModel),
        compacted,
        turnStart,
        turnEnd,
        inputTokens: input + cacheWrite,
        cacheReadTokens: cacheRead,
        outputTokens: output,
        thinkingTokens,
        ttftMs,
        streamingMs,
        durationMs,
        costUsd: nativeCost,
        status: isError ? "error" : "success",
        error: errText,
      });

      state.lastAssistantEndMs = endMs;
      if (endMs != null) state.lastTriggerMs = endMs;
    },
  );
  if (!next) return null;
  sessionCache.set(filePath, next);
  return next.state;
}

export function readOmpSessionTelemetry(input: {
  agentId: string;
  sessionId: string | null;
  nativeHandle: string | null;
  provider: string;
  model: string | null;
  effort?: string | null;
  pricingMode: PricingMode;
  sessionsDir?: string;
}): SessionTelemetrySnapshot | null {
  const filePath = locateOmpSessionFile(
    input.sessionId,
    input.nativeHandle,
    input.provider,
    input.sessionsDir,
  );
  if (!filePath) return null;

  const fallbackModel = String(input.model || "").trim() || "Unknown";
  const parsed = parseOmpSessionFile(filePath, fallbackModel);
  if (!parsed || (parsed.generations.length === 0 && parsed.turnCount === 0)) return null;

  const isPi = input.provider.trim().toLowerCase() === "pi";
  return buildProviderTelemetrySnapshot({
    agentId: input.agentId,
    conversationId: input.sessionId || filePath,
    provider: input.provider || (isPi ? "pi" : "omp"),
    source: isPi ? "pi" : "omp",
    telemetryTier: "full",
    supportsDashboard: false,
    requestedModel: parsed.currentModel || fallbackModel,
    fallbackEffort: input.effort,
    turnCount: Math.max(parsed.turnCount, parsed.generations.length > 0 ? 1 : 0),
    stepCount: parsed.stepCount,
    toolCount: parsed.toolCount,
    toolTimeMs: mergeIntervalsDuration(parsed.toolIntervals),
    compactionCount: parsed.compactionCount,
    generations: parsed.generations,
    pricingMode: input.pricingMode,
  });
}
