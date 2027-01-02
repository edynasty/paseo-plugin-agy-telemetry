import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { extractEffortFromModel, normalizeEffort } from "../../shared/analytics-math";
import type { SessionSubagentSummary, SessionTelemetrySnapshot } from "../../shared/contracts";
import type { PricingMode } from "../../shared/pricing";
import { loadSqliteModule, withReadOnlySqlite } from "../database";
import {
  buildProviderTelemetrySnapshot,
  createBoundedCache,
  getSqliteFileStamp,
  inferContextWindowTokens,
  mergeIntervalsDuration,
  parseIsoOrEpochMs,
  toFiniteNumber,
  toPositiveNumber,
  type NormalizedGeneration,
  type SqliteModule,
} from "./builder";

const KEY_NAME_LIMIT = 40;
const KEY_HASH_HEX_LEN = 16;
const MAX_FALLBACK_SCAN_DBS = 64;
const NEGATIVE_LOOKUP_TTL_MS = 10_000;

interface ParsedLumenCortexUsage {
  promptTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  requests: number;
  hasTokens: boolean;
}

interface ParsedCompleteEvent {
  id: string;
  rowid: number;
  runId: string;
  sequence: number;
  atMs: number | null;
  step: number | null;
  requestId: string | null;
  purpose: string;
  model: string;
  elapsedMs: number | null;
  usage: ParsedLumenCortexUsage | null;
  discarded: string;
  costUsd: number | null;
}

interface LumenCortexParsedSession {
  turnCount: number;
  stepCount: number;
  toolCount: number;
  compactionCount: number;
  retryCount: number;
  errorCount: number;
  toolTimeMs: number | null;
  modelTimeMs: number | null;
  lastActivityMs: number | null;
  latestModel: string;
  distinctModels: string[];
  latestEffort: string;
  contextUsedTokens: number | null;
  contextMaxTokens: number | null;
  subagents: SessionSubagentSummary | null;
  generations: NormalizedGeneration[];
  aggregateRequestsOverride: number | null;
  aggregateErrorCountOverride: number | null;
}

const sessionCache = createBoundedCache<LumenCortexParsedSession>(128);
const sessionDbPathCache = createBoundedCache<string>(256);
const negativeDbLookupCache = new Map<string, number>();

export function clearLumenCortexCache(): void {
  sessionCache.clear();
  sessionDbPathCache.clear();
  negativeDbLookupCache.clear();
}

export function getDefaultLumenCortexStateRoot(): string {
  const xdg = process.env.XDG_STATE_HOME;
  if (xdg && isAbsolute(xdg)) {
    return join(xdg, "lumencortex", "workspaces");
  }
  return join(homedir(), ".local", "state", "lumencortex", "workspaces");
}

function sanitizeWorkspaceKeyName(name: string): string {
  let out = "";
  let count = 0;
  for (const ch of name) {
    if (count >= KEY_NAME_LIMIT) break;
    if (/^[\p{L}\p{N}._-]$/u.test(ch)) {
      out += ch;
    } else {
      out += "_";
    }
    count += 1;
  }
  const trimmed = out.replace(/^[._]+|[._]+$/g, "");
  return trimmed || "workspace";
}

/**
 * Matches LumenCortex runtime/statedir.go workspaceKey(canonical):
 * sanitizeKeyName(filepath.Base(canonical)) + "-" + sha256(canonical)[:16 hex].
 */
export function computeLumenCortexWorkspaceKey(canonicalPath: string): string {
  const normalized = canonicalPath.trim();
  const base = basename(normalized);
  const hash = createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, KEY_HASH_HEX_LEN);
  return `${sanitizeWorkspaceKeyName(base)}-${hash}`;
}

function canonicalizePathBestEffort(inputPath: string): string {
  const abs = resolve(inputPath);
  try {
    if (typeof realpathSync.native === "function") {
      return realpathSync.native(abs);
    }
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function isRegularFile(filePath: string): boolean {
  try {
    return lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

function dbHasSession(sqlite: SqliteModule, dbPath: string, sessionId: string | null): boolean {
  if (!isRegularFile(dbPath)) return false;
  if (!sessionId) return true;
  const found = withReadOnlySqlite(sqlite, dbPath, (db) => {
    try {
      const row = db.prepare("SELECT 1 AS ok FROM sessions WHERE id = ? LIMIT 1").get(sessionId) as
        | { ok?: unknown }
        | undefined;
      return Boolean(row && row.ok != null);
    } catch {
      return false;
    }
  });
  return found === true;
}

function getDbMtimeMs(dbPath: string): number {
  let mtime = 0;
  try {
    mtime = Math.max(mtime, lstatSync(dbPath).mtimeMs);
  } catch {
    return 0;
  }
  try {
    mtime = Math.max(mtime, lstatSync(`${dbPath}-wal`).mtimeMs);
  } catch {
    /* no wal */
  }
  return mtime;
}

export function locateLumenCortexDbPath(input: {
  cwd?: string | null;
  sessionId?: string | null;
  stateRoot?: string;
  sqlite?: SqliteModule | null;
}): string | null {
  const sqlite = input.sqlite !== undefined ? input.sqlite : loadSqliteModule();
  if (!sqlite) return null;

  const stateRoot = input.stateRoot ?? getDefaultLumenCortexStateRoot();
  const sessionId = input.sessionId?.trim() || null;
  const cwd = input.cwd?.trim() || null;

  const cacheKey = sessionId ? `${stateRoot}|${cwd ?? ""}|${sessionId}` : null;
  if (cacheKey) {
    const cached = sessionDbPathCache.get(cacheKey);
    if (cached && isRegularFile(cached)) {
      return cached;
    }
    const negUntil = negativeDbLookupCache.get(cacheKey);
    if (negUntil != null && negUntil > Date.now()) {
      return null;
    }
  }

  const directCandidates: string[] = [];
  const pushUnique = (p: string) => {
    if (!directCandidates.includes(p)) directCandidates.push(p);
  };

  let canonicalHash: string | null = null;
  if (cwd) {
    const resolvedCwd = resolve(cwd);
    const canonicalCwd = canonicalizePathBestEffort(cwd);
    canonicalHash = createHash("sha256").update(canonicalCwd, "utf8").digest("hex").slice(0, KEY_HASH_HEX_LEN);

    pushUnique(join(stateRoot, computeLumenCortexWorkspaceKey(canonicalCwd), "lumencortex.db"));
    if (resolvedCwd !== canonicalCwd) {
      pushUnique(join(stateRoot, computeLumenCortexWorkspaceKey(resolvedCwd), "lumencortex.db"));
    }
    pushUnique(join(canonicalCwd, ".lumencortex", "lumencortex.db"));
    if (resolvedCwd !== canonicalCwd) {
      pushUnique(join(resolvedCwd, ".lumencortex", "lumencortex.db"));
    }
  }

  for (const candidate of directCandidates) {
    if (dbHasSession(sqlite, candidate, sessionId)) {
      if (cacheKey) {
        negativeDbLookupCache.delete(cacheKey);
        sessionDbPathCache.set(cacheKey, candidate);
      }
      return candidate;
    }
  }

  // Fallback 1: hash suffix match in stateRoot (handles minor slug spelling differences)
  if (canonicalHash) {
    try {
      const entries = readdirSync(stateRoot, { withFileTypes: true });
      const suffix = `-${canonicalHash}`;
      for (const entry of entries) {
        if (!entry.isDirectory() || !entry.name.endsWith(suffix)) continue;
        const candidate = join(stateRoot, entry.name, "lumencortex.db");
        if (directCandidates.includes(candidate)) continue;
        if (dbHasSession(sqlite, candidate, sessionId)) {
          if (cacheKey) {
            negativeDbLookupCache.delete(cacheKey);
            sessionDbPathCache.set(cacheKey, candidate);
          }
          return candidate;
        }
      }
    } catch {
      /* stateRoot missing or unreadable */
    }
  }

  // Fallback 2: bounded scan of most recently active workspace DBs when cwd is missing/moved
  if (sessionId) {
    try {
      const entries = readdirSync(stateRoot, { withFileTypes: true });
      const ranked: Array<{ dbPath: string; mtimeMs: number }> = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dbPath = join(stateRoot, entry.name, "lumencortex.db");
        if (directCandidates.includes(dbPath)) continue;
        const mtimeMs = getDbMtimeMs(dbPath);
        if (mtimeMs > 0) {
          ranked.push({ dbPath, mtimeMs });
        }
      }
      ranked.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const limit = Math.min(ranked.length, MAX_FALLBACK_SCAN_DBS);
      for (let i = 0; i < limit; i++) {
        const candidate = ranked[i].dbPath;
        if (dbHasSession(sqlite, candidate, sessionId)) {
          if (cacheKey) {
            negativeDbLookupCache.delete(cacheKey);
            sessionDbPathCache.set(cacheKey, candidate);
          }
          return candidate;
        }
      }
    } catch {
      /* ignore missing stateRoot */
    }
  }

  if (cacheKey) {
    if (negativeDbLookupCache.size > 256) {
      const oldest = negativeDbLookupCache.keys().next().value;
      if (oldest !== undefined) negativeDbLookupCache.delete(oldest);
    }
    negativeDbLookupCache.set(cacheKey, Date.now() + NEGATIVE_LOOKUP_TTL_MS);
  }
  return null;
}

function parseUsageObject(raw: unknown): ParsedLumenCortexUsage | null {
  if (!raw) return null;
  let obj: Record<string, unknown> | null = null;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") obj = parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  } else if (typeof raw === "object") {
    obj = raw as Record<string, unknown>;
  }
  if (!obj) return null;

  const inputUsage =
    obj.inputUsage && typeof obj.inputUsage === "object"
      ? (obj.inputUsage as Record<string, unknown>)
      : null;
  const outputUsage =
    obj.outputUsage && typeof obj.outputUsage === "object"
      ? (obj.outputUsage as Record<string, unknown>)
      : null;

  const nestedTokens = (parent: Record<string, unknown> | null, key: string): number => {
    const child = parent?.[key];
    if (child && typeof child === "object") {
      return toFiniteNumber((child as Record<string, unknown>).tokens);
    }
    return toFiniteNumber(child);
  };

  const promptTokens = toFiniteNumber(obj.promptTokens);
  const cacheRead = nestedTokens(inputUsage, "cacheRead");
  const cacheWrite = nestedTokens(inputUsage, "cacheWrite");
  const ordinary = nestedTokens(inputUsage, "ordinary");
  const completionTokens = toFiniteNumber(obj.completionTokens);
  const reasoning = nestedTokens(outputUsage, "reasoning");
  const rawTotal = toFiniteNumber(obj.totalTokens);
  const requests = toFiniteNumber(obj.requests);

  const inputTokens =
    promptTokens > 0
      ? promptTokens >= cacheRead
        ? promptTokens - cacheRead
        : ordinary + cacheWrite
      : ordinary + cacheWrite;

  const separateReasoning =
    reasoning > 0 && rawTotal >= promptTokens + completionTokens + reasoning;
  const outputTokens = separateReasoning ? completionTokens + reasoning : completionTokens;
  const totalTokens = inputTokens + cacheRead + outputTokens;

  return {
    promptTokens: promptTokens > 0 ? promptTokens : inputTokens + cacheRead,
    inputTokens,
    cacheReadTokens: cacheRead,
    outputTokens,
    thinkingTokens: Math.min(outputTokens, reasoning),
    totalTokens,
    requests,
    hasTokens: totalTokens > 0 || rawTotal > 0,
  };
}

function parseEffortJson(raw: unknown): string {
  if (!raw) return "";
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      return normalizeEffort(
        typeof parsed.effective === "string"
          ? parsed.effective
          : typeof parsed.requested === "string"
            ? parsed.requested
            : "",
      );
    } catch {
      return normalizeEffort(raw);
    }
  }
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    return normalizeEffort(
      typeof obj.effective === "string"
        ? obj.effective
        : typeof obj.requested === "string"
          ? obj.requested
          : "",
    );
  }
  return "";
}

function extractErrorText(raw: unknown): string {
  if (!raw) return "";
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        const msg = parsed.message ?? parsed.error ?? parsed.kind;
        if (typeof msg === "string" && msg.trim()) return msg.trim();
      }
    } catch {
      return trimmed;
    }
    return trimmed;
  }
  return "";
}

function queryLumenCortexParsedSession(
  sqlite: SqliteModule,
  dbPath: string,
  sessionId: string,
  fallbackModel: string,
): LumenCortexParsedSession | null {
  const preStamp = getSqliteFileStamp(dbPath);
  if (!preStamp) return null;
  const cacheHit = sessionCache.get(`${dbPath}|${preStamp}|${sessionId}`);
  if (cacheHit) return cacheHit;

  return withReadOnlySqlite(sqlite, dbPath, (db, snapshotStamp) => {
    const stampKey = `${dbPath}|${snapshotStamp}|${sessionId}`;
    const insideHit = sessionCache.get(stampKey);
    if (insideHit) return insideHit;

    let sessionRow:
      | {
          id?: string;
          created_at?: string | null;
          updated_at?: string | null;
          status?: string | null;
          provider?: string | null;
          model?: string | null;
          model_ref?: string | null;
          usage_json?: string | null;
          error_json?: string | null;
        }
      | undefined;
    try {
      sessionRow = db
        .prepare(
          "SELECT id, created_at, updated_at, status, provider, model, model_ref, usage_json, error_json FROM sessions WHERE id = ? LIMIT 1",
        )
        .get(sessionId) as typeof sessionRow;
    } catch {
      // Fallback for older schemas that might not have model_ref or error_json
      try {
        sessionRow = db
          .prepare("SELECT id, created_at, updated_at, status, provider, model, usage_json FROM sessions WHERE id = ? LIMIT 1")
          .get(sessionId) as typeof sessionRow;
      } catch {
        return null;
      }
    }
    if (!sessionRow) return null;

    const sessionModel =
      String(sessionRow.model_ref || "").trim() ||
      String(sessionRow.model || "").trim() ||
      fallbackModel ||
      "Unknown";
    const sessionUsage = parseUsageObject(sessionRow.usage_json);
    const sessionUpdatedMs = parseIsoOrEpochMs(sessionRow.updated_at);
    const sessionErrorText =
      extractErrorText(sessionRow.error_json) ||
      (sessionRow.status === "error" || sessionRow.status === "failed" ? String(sessionRow.status) : "");

    // 1. User turns from session_messages
    let userTurns = 0;
    try {
      const row = db
        .prepare("SELECT COUNT(*) AS cnt FROM session_messages WHERE session_id = ? AND role = 'user'")
        .get(sessionId) as { cnt?: unknown } | undefined;
      userTurns = toFiniteNumber(row?.cnt);
    } catch {
      /* ignore missing table */
    }

    // 2. Per-step contextBudget, promptTokens & finishReason from agent_steps
    const stepInfoByStep = new Map<
      number,
      { promptTokens: number | null; contextLimit: number | null; model: string; toolCalls: number; finishReason: string }
    >();
    let agentStepCount = 0;
    let totalStepToolCalls = 0;
    let latestStepPromptTokens: number | null = null;
    let latestContextLimit: number | null = null;
    const distinctModels: string[] = [];
    const rememberModel = (m: string) => {
      const cleaned = m.trim();
      if (cleaned && cleaned !== "Unknown" && !distinctModels.includes(cleaned)) {
        distinctModels.push(cleaned);
      }
    };
    try {
      const stepRows = db
        .prepare("SELECT step, json FROM agent_steps WHERE session_id = ? ORDER BY step ASC")
        .all(sessionId) as Array<{ step: number; json: string }>;
      agentStepCount = stepRows.length;
      for (const sr of stepRows) {
        try {
          const d = JSON.parse(sr.json) as Record<string, unknown>;
          const pt = toPositiveNumber(d.promptTokens);
          const budget =
            d.contextBudget && typeof d.contextBudget === "object"
              ? (d.contextBudget as Record<string, unknown>)
              : null;
          const ctxLimit = toPositiveNumber(budget?.contextLimit);
          const m = String(d.modelRef || "").trim() || String(d.model || "").trim() || "";
          const tc = Array.isArray(d.toolCalls) ? d.toolCalls.length : 0;
          const finishReason = typeof d.finishReason === "string" ? d.finishReason.trim().toLowerCase() : "";
          totalStepToolCalls += tc;
          if (m) rememberModel(m);
          if (pt != null) latestStepPromptTokens = pt;
          if (ctxLimit != null) latestContextLimit = ctxLimit;
          stepInfoByStep.set(sr.step, {
            promptTokens: pt,
            contextLimit: ctxLimit,
            model: m,
            toolCalls: tc,
            finishReason,
          });
        } catch {
          /* ignore malformed step row */
        }
      }
    } catch {
      /* ignore missing table */
    }

    // 3. Per-request effort & compaction from request_envelopes
    interface CompactionAnchor {
      requestId: string | null;
      step: number | null;
      atMs: number | null;
      rowid: number | null;
      runId: string;
      sequence: number | null;
    }
    const envelopeByRequestId = new Map<
      string,
      { effort: string; durationMs: number | null; purpose: string; step: number | null }
    >();
    const compactionAnchors: CompactionAnchor[] = [];
    const compactionAnchorByReqId = new Map<string, CompactionAnchor>();
    const effortByStep = new Map<number, string>();
    let latestEffort = "";
    let compactionCount = 0;
    let envelopeDurationSum = 0;
    try {
      const envRows = db
        .prepare(
          "SELECT request_id, step, purpose, created_at, updated_at, effort_json FROM request_envelopes WHERE session_id = ? ORDER BY created_at ASC",
        )
        .all(sessionId) as Array<{
        request_id: string;
        step: number;
        purpose: string | null;
        created_at: string | null;
        updated_at: string | null;
        effort_json: string | null;
      }>;
      for (const er of envRows) {
        const purpose = String(er.purpose || "main").trim().toLowerCase();
        const isMainPurpose = !purpose || purpose === "main";
        const sMs = parseIsoOrEpochMs(er.created_at);
        const eMs = parseIsoOrEpochMs(er.updated_at);
        if (purpose === "compaction") {
          compactionCount += 1;
          const anchor: CompactionAnchor = {
            requestId: er.request_id || null,
            step: typeof er.step === "number" && Number.isFinite(er.step) ? er.step : null,
            atMs: eMs ?? sMs,
            rowid: null,
            runId: "",
            sequence: null,
          };
          compactionAnchors.push(anchor);
          if (anchor.requestId) compactionAnchorByReqId.set(anchor.requestId, anchor);
        }
        const eff = parseEffortJson(er.effort_json);
        if (eff && isMainPurpose) {
          latestEffort = eff;
          if (typeof er.step === "number" && Number.isFinite(er.step)) {
            effortByStep.set(er.step, eff);
          }
        }
        const dur =
          sMs != null && eMs != null && eMs > sMs && eMs - sMs <= 3_600_000 ? eMs - sMs : null;
        if (dur != null && isMainPurpose) envelopeDurationSum += dur;
        if (er.request_id) {
          envelopeByRequestId.set(er.request_id, {
            effort: isMainPurpose ? eff : "",
            durationMs: dur,
            purpose,
            step: typeof er.step === "number" ? er.step : null,
          });
        }
      }
    } catch {
      /* ignore missing table */
    }

    // 4. Runtime events (ordered by rowid because sequence resets per run_id)
    const completes: ParsedCompleteEvent[] = [];
    const toolStartByKey = new Map<string, number>();
    const toolIntervals: Array<[number, number]> = [];
    const runStartAnchors: Array<{ rowid: number; atMs: number | null; runId: string }> = [];
    const runEndAnchors: Array<{ rowid: number; atMs: number | null; runId: string }> = [];
    const endedRunIds = new Set<string>();
    const sessionCompleteSteps = new Set<number>();
    let toolStartCount = 0;
    let toolEndCount = 0;
    let runStartedCount = 0;
    let retryCount = 0;
    let budgetKnownCostUsd: number | null = null;
    let budgetUnknownCostRequests = 0;
    let latestEventAtMs: number | null = null;
    const seenCompactionIds = new Set<string>();

    try {
      const eventTypesClause =
        "('llm.complete', 'tool.start', 'tool.end', 'budget.spend', 'run.started', 'run.stopped', 'session.complete', 'session.interrupted', 'session.message', 'provider.retry', 'provider.failover')";
      let evRows: Array<{ rowid: number; run_id?: string | null; sequence: number; type: string; event_json: string }>;
      try {
        evRows = db
          .prepare(
            `SELECT rowid, run_id, sequence, type, event_json FROM runtime_events WHERE session_id = ? AND type IN ${eventTypesClause} ORDER BY rowid ASC`,
          )
          .all(sessionId) as typeof evRows;
      } catch {
        evRows = db
          .prepare(
            `SELECT rowid, sequence, type, event_json FROM runtime_events WHERE session_id = ? AND type IN ${eventTypesClause} ORDER BY rowid ASC`,
          )
          .all(sessionId) as typeof evRows;
      }

      for (const er of evRows) {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(er.event_json) as Record<string, unknown>;
        } catch {
          continue;
        }
        const atMs = parseIsoOrEpochMs(parsed.at);
        if (atMs != null && (latestEventAtMs == null || atMs > latestEventAtMs)) {
          latestEventAtMs = atMs;
        }
        const data =
          parsed.data && typeof parsed.data === "object"
            ? (parsed.data as Record<string, unknown>)
            : {};
        const runId =
          String(er.run_id || "").trim() ||
          (typeof parsed.runId === "string" ? parsed.runId.trim() : "");

        if (er.type === "llm.complete") {
          const stepNum = typeof data.step === "number" && Number.isFinite(data.step) ? data.step : null;
          const reqId =
            (typeof data.requestId === "string" && data.requestId.trim()) ||
            (typeof parsed.correlationId === "string" && parsed.correlationId.trim()) ||
            null;
          const purpose = String(data.purpose || "main").trim().toLowerCase();
          if (purpose === "compaction") {
            const existingAnchor = reqId ? compactionAnchorByReqId.get(reqId) : undefined;
            if (existingAnchor) {
              existingAnchor.rowid = er.rowid;
              existingAnchor.runId = runId;
              existingAnchor.sequence = er.sequence;
              if (atMs != null) existingAnchor.atMs = atMs;
              if (stepNum != null) existingAnchor.step = stepNum;
            } else {
              if (reqId && !envelopeByRequestId.has(reqId) && !seenCompactionIds.has(reqId)) {
                seenCompactionIds.add(reqId);
                compactionCount += 1;
              } else if (!reqId) {
                compactionCount += 1;
              }
              const anchor: CompactionAnchor = {
                requestId: reqId,
                step: stepNum,
                atMs,
                rowid: er.rowid,
                runId,
                sequence: er.sequence,
              };
              compactionAnchors.push(anchor);
              if (reqId) compactionAnchorByReqId.set(reqId, anchor);
            }
          }
          const m =
            String(data.modelRef || "").trim() ||
            String(data.model || "").trim() ||
            (stepNum != null ? stepInfoByStep.get(stepNum)?.model : "") ||
            sessionModel;
          if (m) rememberModel(m);

          const usage = parseUsageObject(data.usage);
          const spendObj =
            data.spend && typeof data.spend === "object" ? (data.spend as Record<string, unknown>) : null;
          const stepCost =
            spendObj && toFiniteNumber(spendObj.unknownCostRequests) === 0
              ? toPositiveNumber(spendObj.knownCostUsd)
              : null;

          completes.push({
            id: reqId || (typeof parsed.id === "string" && parsed.id) || `lc-row-${er.rowid}`,
            rowid: er.rowid,
            runId,
            sequence: er.sequence,
            atMs,
            step: stepNum,
            requestId: reqId,
            purpose,
            model: m,
            elapsedMs: toPositiveNumber(data.elapsedMs),
            usage: usage?.hasTokens ? usage : null,
            discarded: typeof data.discarded === "string" ? data.discarded : "",
            costUsd: stepCost,
          });
        } else if (er.type === "tool.start") {
          toolStartCount += 1;
          const key =
            (typeof parsed.correlationId === "string" && parsed.correlationId) ||
            (typeof data.executionId === "string" && data.executionId) ||
            (typeof data.toolCallId === "string" && data.toolCallId) ||
            (typeof data.id === "string" && data.id) ||
            "";
          if (key && atMs != null) {
            toolStartByKey.set(key, atMs);
          }
        } else if (er.type === "tool.end") {
          toolEndCount += 1;
          const key =
            (typeof parsed.correlationId === "string" && parsed.correlationId) ||
            (typeof data.executionId === "string" && data.executionId) ||
            (typeof data.toolCallId === "string" && data.toolCallId) ||
            (typeof data.id === "string" && data.id) ||
            "";
          const startMs = key ? toolStartByKey.get(key) : undefined;
          if (startMs != null && atMs != null && atMs > startMs) {
            toolIntervals.push([startMs, atMs]);
            toolStartByKey.delete(key);
          }
        } else if (er.type === "run.started") {
          runStartedCount += 1;
          runStartAnchors.push({ rowid: er.rowid, atMs, runId });
        } else if (er.type === "session.message") {
          if (String(data.role || "").trim().toLowerCase() === "user") {
            runStartAnchors.push({ rowid: er.rowid, atMs, runId });
          }
        } else if (
          er.type === "run.stopped" ||
          er.type === "session.complete" ||
          er.type === "session.interrupted"
        ) {
          if (runId) endedRunIds.add(runId);
          runEndAnchors.push({ rowid: er.rowid, atMs, runId });
          if (er.type === "session.complete" && typeof data.step === "number" && Number.isFinite(data.step)) {
            sessionCompleteSteps.add(data.step);
          }
        } else if (er.type === "provider.retry" || er.type === "provider.failover") {
          retryCount += 1;
        } else if (er.type === "budget.spend") {
          const kc = toPositiveNumber(data.knownCostUsd);
          const unknownReqs = toFiniteNumber(data.unknownCostRequests);
          if (kc != null) {
            budgetKnownCostUsd = kc;
            budgetUnknownCostRequests = unknownReqs;
          }
        }
      }
    } catch {
      /* ignore missing table */
    }

    completes.sort((a, b) => {
      if (a.atMs != null && b.atMs != null && a.atMs !== b.atMs) return a.atMs - b.atMs;
      if (a.step != null && b.step != null && a.step !== b.step) return a.step - b.step;
      return a.rowid - b.rowid;
    });

    // 5. Subagents from session_relations + child_run_spend
    let subagents: SessionSubagentSummary | null = null;
    try {
      const childRows = db
        .prepare("SELECT child_session_id FROM session_relations WHERE parent_session_id = ?")
        .all(sessionId) as Array<{ child_session_id: string }>;
      const spendRows = db
        .prepare("SELECT requests, tokens, cost, unpriced FROM child_run_spend WHERE session_id = ?")
        .all(sessionId) as Array<{
        requests: number;
        tokens: number;
        cost: number;
        unpriced: number;
      }>;

      if (childRows.length > 0 || spendRows.length > 0) {
        let subErrorCount = 0;
        let childTokensFromSessions = 0;
        let childReqsFromSessions = 0;
        if (childRows.length > 0) {
          for (const cr of childRows) {
            try {
              const crow = db
                .prepare("SELECT status, usage_json FROM sessions WHERE id = ? LIMIT 1")
                .get(cr.child_session_id) as { status?: string | null; usage_json?: string | null } | undefined;
              if (crow?.status === "error" || crow?.status === "failed") subErrorCount += 1;
              const cu = parseUsageObject(crow?.usage_json);
              if (cu) {
                childTokensFromSessions += cu.totalTokens;
                childReqsFromSessions += cu.requests;
              }
            } catch {
              /* ignore */
            }
          }
        }

        let spendReqs = 0;
        let spendTokens = 0;
        let spendCost = 0;
        let hasPriced = false;
        let hasUnpriced = false;
        for (const sp of spendRows) {
          spendReqs += toFiniteNumber(sp.requests);
          spendTokens += toFiniteNumber(sp.tokens);
          const c = toPositiveNumber(sp.cost);
          if (c != null) {
            spendCost += c;
            hasPriced = true;
          }
          if (toFiniteNumber(sp.unpriced) > 0) hasUnpriced = true;
        }

        subagents = {
          count: Math.max(childRows.length, spendRows.length),
          requests: spendReqs > 0 ? spendReqs : childReqsFromSessions,
          errorCount: subErrorCount,
          totalTokens: spendTokens > 0 ? spendTokens : childTokensFromSessions,
          costUsd: hasPriced && !hasUnpriced ? spendCost : null,
        };
      }
    } catch {
      /* ignore missing tables */
    }

    const withUsage = completes.filter((c) => c.usage != null);
    const withoutUsage = completes.filter((c) => c.usage == null);
    const discardedCount = completes.filter((c) => Boolean(c.discarded)).length;
    const totalCompleteElapsedMs = completes.reduce((acc, c) => acc + (c.elapsedMs ?? 0), 0);
    const exactSessionCostUsd =
      budgetKnownCostUsd != null && budgetUnknownCostRequests === 0 ? budgetKnownCostUsd : null;

    const generations: NormalizedGeneration[] = [];
    let aggregateRequestsOverride: number | null = null;
    let aggregateErrorCountOverride: number | null = null;

    const endedSessionStatus = ["completed", "idle", "interrupted", "stopped"].includes(
      String(sessionRow.status || "").trim().toLowerCase(),
    );

    if (withUsage.length > 0) {
      let meteredIn = 0;
      let meteredCacheRead = 0;
      let meteredOut = 0;
      let meteredThink = 0;

      const inlineCompactionReqIds = new Set(
        withUsage.filter((c) => c.purpose === "compaction" && c.requestId).map((c) => c.requestId!),
      );
      const inlineCompactionRowIds = new Set(
        withUsage.filter((c) => c.purpose === "compaction").map((c) => c.rowid),
      );
      const pendingCompactionAnchors = compactionAnchors.filter(
        (a) =>
          !(a.requestId && inlineCompactionReqIds.has(a.requestId)) &&
          !(a.rowid != null && inlineCompactionRowIds.has(a.rowid)),
      );
      const consumedAnchorIdx = new Set<number>();

      const hasRunStartBetween = (prev: ParsedCompleteEvent, cur: ParsedCompleteEvent): boolean => {
        if (cur.runId && prev.runId && cur.runId !== prev.runId) return true;
        return runStartAnchors.some((a) => {
          if (a.atMs != null && prev.atMs != null && cur.atMs != null) {
            return a.atMs > prev.atMs && a.atMs <= cur.atMs;
          }
          return a.rowid > prev.rowid && a.rowid < cur.rowid;
        });
      };

      const turnStartByIndex = withUsage.map((c, idx) => {
        if (idx === 0) return true;
        return hasRunStartBetween(withUsage[idx - 1], c);
      });

      const perStepGens: NormalizedGeneration[] = withUsage.map((c, idx) => {
        const u = c.usage!;
        meteredIn += u.inputTokens;
        meteredCacheRead += u.cacheReadTokens;
        meteredOut += u.outputTokens;
        meteredThink += u.thinkingTokens;

        const env = c.requestId ? envelopeByRequestId.get(c.requestId) : undefined;
        const stepInfo = c.step != null ? stepInfoByStep.get(c.step) : undefined;
        const isMainComplete = !c.purpose || c.purpose === "main";
        const effort = isMainComplete
          ? env?.effort ||
            (c.step != null ? effortByStep.get(c.step) : "") ||
            extractEffortFromModel(c.model)
          : "";
        const dur = c.elapsedMs ?? env?.durationMs ?? null;
        const ctxUsed = u.promptTokens > 0 ? u.promptTokens : stepInfo?.promptTokens ?? null;
        const ctxMax = stepInfo?.contextLimit ?? latestContextLimit ?? null;

        let compacted = c.purpose === "compaction";
        if (!compacted && pendingCompactionAnchors.length > 0) {
          for (let ai = 0; ai < pendingCompactionAnchors.length; ai += 1) {
            if (consumedAnchorIdx.has(ai)) continue;
            const a = pendingCompactionAnchors[ai];
            const matches =
              a.atMs != null && c.atMs != null
                ? a.atMs <= c.atMs
                : a.runId && c.runId && a.runId === c.runId && a.sequence != null
                  ? a.sequence < c.sequence
                  : a.rowid != null
                    ? a.rowid < c.rowid
                    : a.step != null && c.step != null
                      ? a.step <= c.step
                      : false;
            if (matches) {
              compacted = true;
              consumedAnchorIdx.add(ai);
            }
          }
        }

        const isLast = idx === withUsage.length - 1;
        const hasEndAfterLast =
          isLast &&
          ((c.runId !== "" && endedRunIds.has(c.runId)) ||
            runEndAnchors.some((a) =>
              a.atMs != null && c.atMs != null ? a.atMs >= c.atMs : a.rowid > c.rowid,
            ) ||
            (endedSessionStatus && stepInfo?.finishReason !== "tool_calls"));
        const turnEnd =
          stepInfo?.finishReason === "stop" ||
          stepInfo?.finishReason === "end_turn" ||
          (c.step != null && sessionCompleteSteps.has(c.step)) ||
          (idx + 1 < withUsage.length && turnStartByIndex[idx + 1]) ||
          hasEndAfterLast;

        return {
          id: c.id,
          timestampMs: c.atMs,
          requestedModel: c.model,
          responseModel: c.model,
          inputTokens: u.inputTokens,
          cacheReadTokens: u.cacheReadTokens,
          outputTokens: u.outputTokens,
          thinkingTokens: u.thinkingTokens,
          durationMs: dur,
          costUsd: null,
          status: c.discarded ? "error" : "success",
          error: c.discarded || "",
          effort,
          compacted,
          turnStart: turnStartByIndex[idx],
          turnEnd,
          contextUsedTokens: ctxUsed,
          contextMaxTokens: ctxMax,
        };
      });

      // Mixed upgrade session: prepend earlier un-metered steps' delta from sessions.usage_json
      if (withoutUsage.length > 0 && sessionUsage?.hasTokens) {
        const remIn = Math.max(0, sessionUsage.inputTokens - meteredIn);
        const remCacheRead = Math.max(0, sessionUsage.cacheReadTokens - meteredCacheRead);
        const remOut = Math.max(0, sessionUsage.outputTokens - meteredOut);
        const remThink = Math.min(remOut, Math.max(0, sessionUsage.thinkingTokens - meteredThink));
        if (remIn + remCacheRead + remOut > 0) {
          const unmeteredElapsed = withoutUsage.reduce((acc, c) => acc + (c.elapsedMs ?? 0), 0);
          const lastUnmetered = withoutUsage[withoutUsage.length - 1];
          const firstEffort =
            (lastUnmetered?.requestId ? envelopeByRequestId.get(lastUnmetered.requestId)?.effort : "") ||
            (lastUnmetered?.step != null ? effortByStep.get(lastUnmetered.step) : "") ||
            latestEffort;
          const newTurnAtFirstMetered =
            lastUnmetered != null && withUsage.length > 0
              ? hasRunStartBetween(lastUnmetered, withUsage[0])
              : false;
          if (perStepGens.length > 0) {
            perStepGens[0].turnStart = newTurnAtFirstMetered;
          }
          generations.push({
            id: "lumencortex-earlier-aggregate",
            timestampMs: lastUnmetered?.atMs ?? null,
            requestedModel: lastUnmetered?.model || sessionModel,
            responseModel: lastUnmetered?.model || sessionModel,
            inputTokens: remIn,
            cacheReadTokens: remCacheRead,
            outputTokens: remOut,
            thinkingTokens: remThink,
            durationMs: unmeteredElapsed > 0 ? unmeteredElapsed : null,
            costUsd: null,
            status: "success",
            effort: firstEffort,
            turnStart: true,
            turnEnd: newTurnAtFirstMetered,
          });
        }
      }

      generations.push(...perStepGens);
    } else if (sessionUsage?.hasTokens) {
      const latestComplete = completes[completes.length - 1] ?? null;
      const effectiveModel = latestComplete?.model || sessionModel;
      rememberModel(effectiveModel);

      const dur =
        totalCompleteElapsedMs > 0
          ? totalCompleteElapsedMs
          : envelopeDurationSum > 0
            ? envelopeDurationSum
            : null;
      const aggregateReqs = Math.max(sessionUsage.requests, completes.length, 1);
      const aggregateErrs = discardedCount + (sessionErrorText ? 1 : 0);

      generations.push({
        id: "lumencortex-session-usage",
        timestampMs: latestComplete?.atMs ?? sessionUpdatedMs,
        requestedModel: effectiveModel,
        responseModel: effectiveModel,
        inputTokens: sessionUsage.inputTokens,
        cacheReadTokens: sessionUsage.cacheReadTokens,
        outputTokens: sessionUsage.outputTokens,
        thinkingTokens: sessionUsage.thinkingTokens,
        durationMs: dur,
        costUsd: exactSessionCostUsd,
        status: sessionErrorText ? "error" : "success",
        error: sessionErrorText,
        effort: latestEffort || extractEffortFromModel(effectiveModel),
        turnStart: true,
        turnEnd: endedSessionStatus || endedRunIds.size > 0 || runEndAnchors.length > 0,
        contextUsedTokens: latestStepPromptTokens,
        contextMaxTokens: latestContextLimit,
      });

      aggregateRequestsOverride = aggregateReqs;
      aggregateErrorCountOverride = aggregateErrs;
    }

    const latestModel =
      completes[completes.length - 1]?.model ||
      distinctModels[distinctModels.length - 1] ||
      sessionModel;
    rememberModel(latestModel);

    const lastActivityCandidates = [latestEventAtMs, sessionUpdatedMs].filter(
      (v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0,
    );
    const lastActivityMs = lastActivityCandidates.length > 0 ? Math.max(...lastActivityCandidates) : null;

    const totalRequests = Math.max(
      sessionUsage?.requests ?? 0,
      completes.length,
      generations.length,
    );
    const turnCount = Math.max(userTurns, runStartedCount, totalRequests > 0 ? 1 : 0);
    const stepCount = Math.max(agentStepCount, completes.length, sessionUsage?.requests ?? 0);
    const toolCount = Math.max(toolEndCount, toolStartCount, totalStepToolCalls);
    const resolvedModelTimeMs =
      totalCompleteElapsedMs > 0
        ? Math.round(totalCompleteElapsedMs)
        : envelopeDurationSum > 0
          ? Math.round(envelopeDurationSum)
          : null;

    const parsed: LumenCortexParsedSession = {
      turnCount,
      stepCount,
      toolCount,
      compactionCount,
      retryCount,
      errorCount: discardedCount + (sessionErrorText ? 1 : 0),
      toolTimeMs: mergeIntervalsDuration(toolIntervals),
      modelTimeMs: resolvedModelTimeMs,
      lastActivityMs,
      latestModel,
      distinctModels,
      latestEffort,
      contextUsedTokens:
        latestStepPromptTokens ??
        (withUsage.length > 0 ? withUsage[withUsage.length - 1].usage?.promptTokens ?? null : null),
      contextMaxTokens: latestContextLimit,
      subagents,
      generations,
      aggregateRequestsOverride,
      aggregateErrorCountOverride,
    };

    sessionCache.set(stampKey, parsed);
    return parsed;
  });
}

export function readLumenCortexSessionTelemetry(input: {
  agentId: string;
  sessionId: string | null;
  cwd?: string | null;
  model: string | null;
  effort?: string | null;
  pricingMode: PricingMode;
  dbPath?: string;
  stateRoot?: string;
  sqlite?: SqliteModule | null;
}): SessionTelemetrySnapshot | null {
  if (!input.sessionId) return null;
  const sqlite = input.sqlite !== undefined ? input.sqlite : loadSqliteModule();
  if (!sqlite) return null;

  const dbPath =
    input.dbPath ??
    locateLumenCortexDbPath({
      cwd: input.cwd,
      sessionId: input.sessionId,
      stateRoot: input.stateRoot,
      sqlite,
    });
  if (!dbPath) return null;

  const fallbackModel = String(input.model || "").trim() || "Unknown";
  const parsed = queryLumenCortexParsedSession(sqlite, dbPath, input.sessionId, fallbackModel);
  if (!parsed || (parsed.generations.length === 0 && parsed.stepCount === 0)) {
    return null;
  }

  const contextUsed = parsed.contextUsedTokens;
  const contextMax =
    parsed.contextMaxTokens ?? inferContextWindowTokens(parsed.latestModel || fallbackModel, contextUsed);

  const snap = buildProviderTelemetrySnapshot({
    agentId: input.agentId,
    conversationId: input.sessionId,
    provider: "lumencortex",
    source: "lumencortex",
    telemetryTier: parsed.generations.length > 0 ? "standard" : "basic",
    supportsDashboard: false,
    requestedModel: parsed.latestModel || fallbackModel,
    fallbackEffort: parsed.latestEffort || input.effort,
    turnCount: parsed.turnCount,
    stepCount: parsed.stepCount,
    toolCount: parsed.toolCount,
    toolTimeMs: parsed.toolTimeMs,
    modelTimeMsOverride: parsed.modelTimeMs,
    lastActivityMsOverride: parsed.lastActivityMs,
    compactionCount: parsed.compactionCount,
    contextUsedTokens: contextUsed,
    contextMaxTokens: contextMax,
    subagents: parsed.subagents,
    generations: parsed.generations,
    pricingMode: input.pricingMode,
  });

  if (parsed.retryCount > snap.retryCount) {
    snap.retryCount = parsed.retryCount;
  }

  if (parsed.aggregateRequestsOverride != null && parsed.aggregateRequestsOverride > snap.requests) {
    const totalReqs = parsed.aggregateRequestsOverride;
    const totalErrs = parsed.aggregateErrorCountOverride ?? parsed.errorCount;
    const totalSuccess = Math.max(0, totalReqs - totalErrs);
    snap.requests = totalReqs;
    snap.errorCount = totalErrs;
    snap.successCount = totalSuccess;

    if (parsed.distinctModels.length > snap.distinctResponseModels.length) {
      snap.distinctResponseModels = [...parsed.distinctModels];
      snap.variantSwitched = parsed.distinctModels.length > 1;
    }
    if (snap.byResponseModel.length === 1) {
      snap.byResponseModel[0] = {
        ...snap.byResponseModel[0],
        requests: totalReqs,
        successCount: totalSuccess,
        errorCount: totalErrs,
        retryCount: Math.max(snap.byResponseModel[0].retryCount, parsed.retryCount),
      };
    }
    if (snap.byEffort.length === 1) {
      snap.byEffort[0] = {
        ...snap.byEffort[0],
        requests: totalReqs,
        successCount: totalSuccess,
        errorCount: totalErrs,
        retryCount: Math.max(snap.byEffort[0].retryCount, parsed.retryCount),
      };
    }
  } else if (parsed.errorCount > snap.errorCount) {
    snap.errorCount = parsed.errorCount;
  }

  return snap;
}
