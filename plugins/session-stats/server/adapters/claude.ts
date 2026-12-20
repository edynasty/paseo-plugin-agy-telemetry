import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SessionTelemetrySnapshot } from "../../shared/contracts";
import type { PricingMode } from "../../shared/pricing";
import {
  buildProviderTelemetrySnapshot,
  createBoundedCache,
  getFileStamp,
  parseIsoOrEpochMs,
  readLinesSyncBounded,
  toFiniteNumber,
  type NormalizedGeneration,
} from "./builder";

interface ClaudeParsedSession {
  turnCount: number;
  stepCount: number;
  toolCount: number;
  compactionCount: number;
  model: string;
  generations: NormalizedGeneration[];
}

interface AssistantAccumulator {
  firstTs: number | null;
  lastTs: number | null;
  score: number;
  gen: NormalizedGeneration;
  triggerBeforeStartMs: number | null;
}

const sessionCache = createBoundedCache<ClaudeParsedSession>(128);
const dirIndexCache = new Map<string, { expiresAt: number; files: Map<string, string> }>();

export function clearClaudeCache(): void {
  sessionCache.clear();
  dirIndexCache.clear();
}

function getDefaultSearchDirs(): string[] {
  const base = join(homedir(), ".claude");
  return [join(base, "projects"), join(base, "transcripts")];
}

function buildClaudeIndex(dirs: readonly string[]): Map<string, string> {
  const key = dirs.join("|");
  const now = Date.now();
  const cached = dirIndexCache.get(key);
  if (cached && cached.expiresAt > now) return cached.files;

  const files = new Map<string, string>();
  for (const dir of dirs) {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isFile() && entry.name.endsWith(".jsonl")) {
          files.set(entry.name, full);
        } else if (entry.isDirectory()) {
          try {
            for (const sub of readdirSync(full, { withFileTypes: true })) {
              if (sub.isFile() && sub.name.endsWith(".jsonl")) {
                files.set(sub.name, join(full, sub.name));
              }
            }
          } catch {
            /* ignore unreadable subdir */
          }
        }
      }
    } catch {
      /* ignore missing dir */
    }
  }
  dirIndexCache.set(key, { expiresAt: now + 10_000, files });
  return files;
}

export function locateClaudeSessionFile(
  sessionId: string | null,
  nativeHandle: string | null,
  searchDirsOverride?: readonly string[],
): string | null {
  if (nativeHandle && nativeHandle.endsWith(".jsonl") && existsSync(nativeHandle)) {
    return nativeHandle;
  }
  const candidates = [nativeHandle, sessionId].filter((v): v is string => Boolean(v && v.trim()));
  if (!candidates.length) return null;

  const index = buildClaudeIndex(searchDirsOverride ?? getDefaultSearchDirs());
  for (const id of candidates) {
    const exact = index.get(`${id}.jsonl`);
    if (exact) return exact;
    for (const [name, fullPath] of index) {
      if (name.includes(id)) return fullPath;
    }
  }
  return null;
}

function isToolResultOnlyUserMessage(msg: Record<string, unknown> | null): boolean {
  const content = msg?.content;
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every(
    (block) => block && typeof block === "object" && (block as Record<string, unknown>).type === "tool_result",
  );
}

function parseClaudeSessionFile(filePath: string, fallbackModel: string): ClaudeParsedSession | null {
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
  let lastTriggerMs: number | null = null;
  const seenToolUseIds = new Set<string>();
  const assistants = new Map<string, AssistantAccumulator>();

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
    const ts = parseIsoOrEpochMs(entry.timestamp);
    const msg =
      entry.message && typeof entry.message === "object"
        ? (entry.message as Record<string, unknown>)
        : null;

    if (type === "system" && entry.subtype === "compact_boundary") {
      compactionCount += 1;
      continue;
    }

    if (type === "user" && msg) {
      stepCount += 1;
      if (!isToolResultOnlyUserMessage(msg)) {
        turnCount += 1;
      }
      if (ts != null) lastTriggerMs = ts;
      continue;
    }

    if (type !== "assistant" || !msg) continue;
    stepCount += 1;

    const content = Array.isArray(msg.content) ? msg.content : [];
    for (const block of content) {
      if (block && typeof block === "object" && (block as Record<string, unknown>).type === "tool_use") {
        const toolId = String((block as Record<string, unknown>).id || "");
        if (!toolId || !seenToolUseIds.has(toolId)) {
          if (toolId) seenToolUseIds.add(toolId);
          toolCount += 1;
        }
      }
    }

    const usage =
      msg.usage && typeof msg.usage === "object"
        ? (msg.usage as Record<string, unknown>)
        : null;
    if (!usage) continue;

    const msgKey = String(msg.id || entry.requestId || entry.uuid || `line-${i}`);
    const modelName = String(msg.model || "").trim() || currentModel || fallbackModel || "Unknown";
    if (msg.model && typeof msg.model === "string") {
      currentModel = msg.model.trim();
    }

    const inputRaw = toFiniteNumber(usage.input_tokens);
    const cacheCreate = toFiniteNumber(usage.cache_creation_input_tokens);
    const cacheRead = toFiniteNumber(usage.cache_read_input_tokens);
    const output = toFiniteNumber(usage.output_tokens);
    const stopBonus = msg.stop_reason != null ? 1 : 0;
    const score = output * 10 + stopBonus;

    const existing = assistants.get(msgKey);
    const firstTs = existing ? (existing.firstTs ?? ts) : ts;
    const lastTs = ts ?? existing?.lastTs ?? null;
    const triggerBefore = existing ? existing.triggerBeforeStartMs : lastTriggerMs;

    if (!existing || score >= existing.score) {
      assistants.set(msgKey, {
        firstTs,
        lastTs,
        triggerBeforeStartMs: triggerBefore,
        score,
        gen: {
          id: msgKey,
          timestampMs: lastTs ?? firstTs,
          requestedModel: modelName,
          responseModel: modelName,
          inputTokens: inputRaw + cacheCreate,
          cacheReadTokens: cacheRead,
          outputTokens: output,
          status: entry.isApiErrorMessage ? "error" : "success",
        },
      });
    } else {
      existing.lastTs = lastTs;
      existing.gen.timestampMs = lastTs ?? existing.firstTs;
    }

    if (lastTs != null) lastTriggerMs = lastTs;
  }

  const generations: NormalizedGeneration[] = [];
  for (const acc of assistants.values()) {
    let durationMs: number | null = null;
    let streamingMs: number | null = null;
    let ttftMs: number | null = null;

    if (acc.lastTs != null && acc.firstTs != null && acc.lastTs > acc.firstTs && acc.lastTs - acc.firstTs <= 600_000) {
      if (acc.triggerBeforeStartMs != null && acc.firstTs >= acc.triggerBeforeStartMs && acc.lastTs - acc.triggerBeforeStartMs <= 600_000) {
        ttftMs = acc.firstTs > acc.triggerBeforeStartMs ? acc.firstTs - acc.triggerBeforeStartMs : null;
        streamingMs = acc.lastTs - acc.firstTs;
        durationMs = acc.lastTs - acc.triggerBeforeStartMs;
      } else {
        durationMs = acc.lastTs - acc.firstTs;
      }
    } else if (
      acc.lastTs != null &&
      acc.triggerBeforeStartMs != null &&
      acc.lastTs > acc.triggerBeforeStartMs &&
      acc.lastTs - acc.triggerBeforeStartMs <= 600_000
    ) {
      durationMs = acc.lastTs - acc.triggerBeforeStartMs;
    }

    generations.push({
      ...acc.gen,
      ttftMs,
      streamingMs,
      durationMs,
    });
  }

  const parsed: ClaudeParsedSession = {
    turnCount,
    stepCount,
    toolCount,
    compactionCount,
    model: currentModel || fallbackModel,
    generations,
  };
  sessionCache.set(cacheKey, parsed);
  return parsed;
}

export function readClaudeSessionTelemetry(input: {
  agentId: string;
  sessionId: string | null;
  nativeHandle: string | null;
  model: string | null;
  effort?: string | null;
  pricingMode: PricingMode;
  searchDirs?: readonly string[];
}): SessionTelemetrySnapshot | null {
  const filePath = locateClaudeSessionFile(
    input.sessionId,
    input.nativeHandle,
    input.searchDirs,
  );
  if (!filePath) return null;

  const fallbackModel = String(input.model || "").trim() || "Unknown";
  const parsed = parseClaudeSessionFile(filePath, fallbackModel);
  if (!parsed || (parsed.generations.length === 0 && parsed.turnCount === 0)) return null;

  return buildProviderTelemetrySnapshot({
    agentId: input.agentId,
    conversationId: input.sessionId || input.nativeHandle || filePath,
    provider: "claude",
    source: "claude",
    telemetryTier: "standard",
    supportsDashboard: false,
    requestedModel: parsed.model || fallbackModel,
    fallbackEffort: input.effort,
    turnCount: Math.max(parsed.turnCount, parsed.generations.length > 0 ? 1 : 0),
    stepCount: parsed.stepCount,
    toolCount: parsed.toolCount,
    toolTimeMs: null,
    compactionCount: parsed.compactionCount,
    generations: parsed.generations,
    pricingMode: input.pricingMode,
  });
}
