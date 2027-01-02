import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SessionTelemetrySnapshot } from "../../shared/contracts";
import type { PricingMode } from "../../shared/pricing";
import {
  buildProviderTelemetrySnapshot,
  createBoundedCache,
  parseIsoOrEpochMs,
  readJsonlIncremental,
  toFiniteNumber,
  type IncrementalJsonlEntry,
  type NormalizedGeneration,
} from "./builder";

interface ClaudeIncrementalState {
  turnCount: number;
  stepCount: number;
  toolCount: number;
  compactionCount: number;
  pendingCompacted: boolean;
  pendingTurnStart: boolean;
  lastAssistantKey: string | null;
  currentModel: string;
  lastTriggerMs: number | null;
  lineSeq: number;
  seenToolUseIds: Set<string>;
  assistants: Map<string, AssistantAccumulator>;
}

interface AssistantAccumulator {
  firstTs: number | null;
  lastTs: number | null;
  score: number;
  gen: NormalizedGeneration;
  triggerBeforeStartMs: number | null;
}

const sessionCache = createBoundedCache<IncrementalJsonlEntry<ClaudeIncrementalState>>(128);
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

function parseClaudeSessionFile(filePath: string, fallbackModel: string): ClaudeIncrementalState | null {
  const next = readJsonlIncremental<ClaudeIncrementalState>(
    filePath,
    sessionCache.get(filePath),
    () => ({
      turnCount: 0,
      stepCount: 0,
      toolCount: 0,
      compactionCount: 0,
      pendingCompacted: false,
      pendingTurnStart: false,
      lastAssistantKey: null,
      currentModel: "",
      lastTriggerMs: null,
      lineSeq: 0,
      seenToolUseIds: new Set<string>(),
      assistants: new Map<string, AssistantAccumulator>(),
    }),
    (state, rawLine) => {
      const raw = rawLine.trim();
      if (!raw) return;
      const lineIdx = state.lineSeq++;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }

      const type = String(entry.type || "");
      const ts = parseIsoOrEpochMs(entry.timestamp);
      const msg =
        entry.message && typeof entry.message === "object"
          ? (entry.message as Record<string, unknown>)
          : null;

      if (type === "system" && entry.subtype === "compact_boundary") {
        state.compactionCount += 1;
        state.pendingCompacted = true;
        return;
      }

      if (type === "user" && msg) {
        state.stepCount += 1;
        if (!isToolResultOnlyUserMessage(msg)) {
          state.turnCount += 1;
          state.pendingTurnStart = true;
          if (state.lastAssistantKey) {
            const prev = state.assistants.get(state.lastAssistantKey);
            if (prev) prev.gen.turnEnd = true;
          }
        }
        if (ts != null) state.lastTriggerMs = ts;
        return;
      }

      if (type !== "assistant" || !msg) return;
      state.stepCount += 1;

      const content = Array.isArray(msg.content) ? msg.content : [];
      for (const block of content) {
        if (block && typeof block === "object" && (block as Record<string, unknown>).type === "tool_use") {
          const toolId = String((block as Record<string, unknown>).id || "");
          if (!toolId || !state.seenToolUseIds.has(toolId)) {
            if (toolId) state.seenToolUseIds.add(toolId);
            state.toolCount += 1;
          }
        }
      }

      const usage =
        msg.usage && typeof msg.usage === "object"
          ? (msg.usage as Record<string, unknown>)
          : null;
      if (!usage) return;

      const msgKey = String(msg.id || entry.requestId || entry.uuid || `line-${lineIdx}`);
      const modelName = String(msg.model || "").trim() || state.currentModel || fallbackModel || "Unknown";
      if (msg.model && typeof msg.model === "string") {
        state.currentModel = msg.model.trim();
      }

      const inputRaw = toFiniteNumber(usage.input_tokens);
      const cacheCreate = toFiniteNumber(usage.cache_creation_input_tokens);
      const cacheRead = toFiniteNumber(usage.cache_read_input_tokens);
      const output = toFiniteNumber(usage.output_tokens);
      const stopBonus = msg.stop_reason != null ? 1 : 0;
      const score = output * 10 + stopBonus;

      const existing = state.assistants.get(msgKey);
      const firstTs = existing ? (existing.firstTs ?? ts) : ts;
      const lastTs = ts ?? existing?.lastTs ?? null;
      const triggerBefore = existing ? existing.triggerBeforeStartMs : state.lastTriggerMs;
      const compacted = existing ? Boolean(existing.gen.compacted) : state.pendingCompacted;
      if (!existing && state.pendingCompacted) {
        state.pendingCompacted = false;
      }
      const turnStart = existing
        ? Boolean(existing.gen.turnStart)
        : state.pendingTurnStart || state.assistants.size === 0;
      if (!existing && state.pendingTurnStart) {
        state.pendingTurnStart = false;
      }
      const hasToolUse = content.some(
        (block) => block && typeof block === "object" && (block as Record<string, unknown>).type === "tool_use",
      );
      const stopReason = typeof msg.stop_reason === "string" ? msg.stop_reason.trim() : "";
      const isTurnEnd =
        stopReason === "end_turn" ||
        (Boolean(stopReason) && stopReason !== "tool_use" && !hasToolUse);
      const turnEnd = isTurnEnd || Boolean(existing?.gen.turnEnd);

      if (!existing || score >= existing.score) {
        state.assistants.set(msgKey, {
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
            compacted,
            turnStart,
            turnEnd,
          },
        });
      } else {
        existing.lastTs = lastTs;
        existing.gen.timestampMs = lastTs ?? existing.firstTs;
        if (turnEnd) existing.gen.turnEnd = true;
      }
      state.lastAssistantKey = msgKey;

      if (lastTs != null) state.lastTriggerMs = lastTs;
    },
  );
  if (!next) return null;
  sessionCache.set(filePath, next);
  return next.state;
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
  if (!parsed || (parsed.assistants.size === 0 && parsed.turnCount === 0)) return null;

  const generations: NormalizedGeneration[] = [];
  for (const acc of parsed.assistants.values()) {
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

  return buildProviderTelemetrySnapshot({
    agentId: input.agentId,
    conversationId: input.sessionId || input.nativeHandle || filePath,
    provider: "claude",
    source: "claude",
    telemetryTier: "standard",
    supportsDashboard: false,
    requestedModel: parsed.currentModel || fallbackModel,
    fallbackEffort: input.effort,
    turnCount: Math.max(parsed.turnCount, generations.length > 0 ? 1 : 0),
    stepCount: parsed.stepCount,
    toolCount: parsed.toolCount,
    toolTimeMs: null,
    compactionCount: parsed.compactionCount,
    generations,
    pricingMode: input.pricingMode,
  });
}
