import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { extractEffortFromModel, normalizeEffort } from "../../shared/analytics-math";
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

interface OmpParsedSession {
  turnCount: number;
  stepCount: number;
  toolCount: number;
  compactionCount: number;
  model: string;
  toolTimeMs: number | null;
  generations: NormalizedGeneration[];
}

const sessionCache = createBoundedCache<OmpParsedSession>(128);
const dirIndexCache = new Map<string, { expiresAt: number; files: Map<string, string> }>();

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

function parseOmpSessionFile(filePath: string, fallbackModel: string): OmpParsedSession | null {
  const fileInfo = getFileStamp(filePath);
  if (!fileInfo) return null;
  const cacheKey = `${filePath}|${fileInfo.stamp}`;
  const cached = sessionCache.get(cacheKey);
  if (cached) return cached;

  const lines = readLinesSyncBounded(filePath);
  if (!lines) return null;

  let turnCount = 0;
  let stepCount = 0;
  let toolCount = 0;
  let compactionCount = 0;
  let currentModel = fallbackModel;
  let currentEffort = "";
  let lastTriggerMs: number | null = null;
  let lastAssistantEndMs: number | null = null;
  const toolIntervals: Array<[number, number]> = [];
  const generations: NormalizedGeneration[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]?.trim();
    if (!raw) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }

    const entryType = String(entry.type || "");
    const entryTs = parseIsoOrEpochMs(entry.timestamp);

    if (entryType === "compaction") {
      compactionCount += 1;
      continue;
    }
    if (entryType === "thinking_level_change") {
      const lvl = typeof entry.thinkingLevel === "string" ? normalizeEffort(entry.thinkingLevel) : "";
      if (lvl) currentEffort = lvl;
      continue;
    }
    if (entryType === "model_change") {
      const changedModel =
        (typeof entry.model === "string" && entry.model.trim()) ||
        (typeof entry.modelId === "string" && entry.modelId.trim()) ||
        "";
      if (changedModel) currentModel = changedModel;
      continue;
    }
    if (entryType !== "message") continue;

    const msg =
      entry.message && typeof entry.message === "object"
        ? (entry.message as Record<string, unknown>)
        : null;
    if (!msg) continue;

    stepCount += 1;
    const role = String(msg.role || "");
    const msgTs = parseIsoOrEpochMs(msg.timestamp) ?? entryTs;

    if (role === "user") {
      turnCount += 1;
      lastTriggerMs = msgTs;
      lastAssistantEndMs = null;
      continue;
    }

    if (role === "toolResult" || role === "tool") {
      toolCount += 1;
      if (lastAssistantEndMs != null && msgTs != null && msgTs > lastAssistantEndMs) {
        toolIntervals.push([lastAssistantEndMs, msgTs]);
      }
      if (msgTs != null) lastTriggerMs = msgTs;
      continue;
    }

    if (role !== "assistant") continue;

    const usage =
      msg.usage && typeof msg.usage === "object" ? (msg.usage as Record<string, unknown>) : null;
    const errText = typeof msg.errorMessage === "string" ? msg.errorMessage.trim() : "";
    const stopReason = String(msg.stopReason || "");
    const isError = Boolean(errText) || stopReason === "error";
    if (!usage && !isError) continue;

    const input = toFiniteNumber(usage?.input);
    const cacheWrite = toFiniteNumber(usage?.cacheWrite);
    const cacheRead = toFiniteNumber(usage?.cacheRead);
    const output = toFiniteNumber(usage?.output);
    const thinkingTokens = toFiniteNumber(usage?.reasoningTokens);

    const modelName = String(msg.model || "").trim() || currentModel || fallbackModel || "Unknown";
    if (msg.model && typeof msg.model === "string") {
      currentModel = msg.model.trim();
    }

    let durationMs = toPositiveNumber(msg.duration);
    const ttftMs = toPositiveNumber(msg.ttft);
    const startMs = parseIsoOrEpochMs(msg.timestamp);
    const endMs =
      entryTs ??
      (startMs != null && durationMs != null ? startMs + durationMs : startMs);

    if (durationMs == null && endMs != null && lastTriggerMs != null && endMs > lastTriggerMs && endMs - lastTriggerMs <= 600_000) {
      durationMs = endMs - lastTriggerMs;
    }

    const streamingMs =
      durationMs != null && ttftMs != null && durationMs > ttftMs ? durationMs - ttftMs : null;

    const costObj =
      usage?.cost && typeof usage.cost === "object" ? (usage.cost as Record<string, unknown>) : null;
    const nativeCost = toPositiveNumber(costObj?.total);

    generations.push({
      id: String(entry.id || msg.id || `omp-${generations.length}`),
      timestampMs: endMs ?? startMs,
      requestedModel: currentModel || modelName,
      responseModel: modelName,
      effort: currentEffort || extractEffortFromModel(modelName, currentModel),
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

    lastAssistantEndMs = endMs;
    if (endMs != null) lastTriggerMs = endMs;
  }

  const parsed: OmpParsedSession = {
    turnCount,
    stepCount,
    toolCount,
    compactionCount,
    model: currentModel || fallbackModel,
    toolTimeMs: mergeIntervalsDuration(toolIntervals),
    generations,
  };
  sessionCache.set(cacheKey, parsed);
  return parsed;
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
    requestedModel: parsed.model || fallbackModel,
    fallbackEffort: input.effort,
    turnCount: Math.max(parsed.turnCount, parsed.generations.length > 0 ? 1 : 0),
    stepCount: parsed.stepCount,
    toolCount: parsed.toolCount,
    toolTimeMs: parsed.toolTimeMs,
    compactionCount: parsed.compactionCount,
    generations: parsed.generations,
    pricingMode: input.pricingMode,
  });
}
