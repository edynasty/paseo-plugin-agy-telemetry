import {
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  annotateCacheAnomalies,
  annotateModelRoutingSwitches,
  classifyModelRouting,
  describeCacheAnomaly,
  extractEffortFromModel,
  modelIdentity,
  resolveRequestSpeed,
} from "../shared/analytics-math";
import type {
  ContextBreakdown,
  ContextCategory,
  ContextCategoryChild,
  RequestEventRow,
} from "../shared/contracts";
import { estimateCost, type PricingMode } from "../shared/pricing";
import { fields, first, milliseconds, nested, string, type ProtoFieldMap } from "./protobuf";

type SqliteModule = typeof import("node:sqlite");
type DatabaseSyncInstance = InstanceType<SqliteModule["DatabaseSync"]>;

let sqliteModule: SqliteModule | null | undefined;
export function loadSqliteModule(): SqliteModule | null {
  if (sqliteModule !== undefined) return sqliteModule;
  try {
    const builtin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.(
      "node:sqlite",
    ) as SqliteModule | undefined;
    if (builtin?.DatabaseSync) {
      sqliteModule = builtin;
      return sqliteModule;
    }
    const req = createRequire(import.meta.url);
    const mod = req("node:sqlite") as SqliteModule;
    sqliteModule = mod?.DatabaseSync ? mod : null;
  } catch {
    sqliteModule = null;
  }
  return sqliteModule;
}

/** Verified Antigravity model enums from WhiteBr1ck/agy-powertools (2.31.0 descriptors). */
export const KNOWN_MODEL_ENUMS = new Map<number, string>([
  [342, "GPT-OSS 120B (Medium)"],
  [1016, "Gemini 3.1 Pro (High)"],
  [1026, "Claude Opus 4.6 (Thinking)"],
  [1035, "Claude Sonnet 4.6 (Thinking)"],
  [1071, "Gemini 3.6 Flash (High)"],
  [1132, "Gemini 3.5 Flash (High)"],
  [1298, "Gemini 3.7 Flash"],
  [1318, "Gemini 3.8 Flash (High)"],
  [1319, "Gemini 3.8 Flash (Medium)"],
  [1320, "Gemini 3.8 Flash (Low)"],
  [1401, "Claude Opus 5.5 (Medium)"],
  [1402, "Claude Opus 5.5 (High)"],
  [1417, "Gemini 4 Argon (High)"],
  [1418, "Gemini 4 Argon (Medium)"],
  [1419, "Gemini 4 Argon (Low)"],
  [1427, "Gemini 4 Carbon (High)"],
  [1437, "Gemini 4 Carbon (Medium)"],
  [1525, "Gemini 4 Hydrogen (High)"],
  [1526, "Gemini 4 Hydrogen (Medium)"],
  [1527, "Gemini 4 Hydrogen (Low)"],
  [1528, "Gemini 4 Hydrogen (XHigh)"],
  [1530, "Gemini 4 Hydrogen (High)"],
  [1531, "Gemini 4 Hydrogen (XHigh)"],
  [1532, "Gemini 4 Neon (High)"],
  [1533, "Gemini 4 Neon (Medium)"],
  [1535, "Gemini 4 Neon (XHigh)"],
  [1537, "Orchestrator (Neon)"],
  [1667, "Orchestrator (Carbon)"],
  [1668, "Orchestrator (Argon)"],
  [1669, "Gemini 4 Hydrogen (Orchestrator)"],
]);

export interface DecodedContextMetadata {
  usedTokens: number;
  maxTokens: number;
  categories: Array<{
    key: string;
    label: string;
    tokens: number;
    tone: "active";
    children: Array<{ label: string; tokens: number }>;
  }>;
}

export interface DecodedGeneration {
  index: number;
  executionId: string;
  error: string;
  stepIndices: number[];
  modelName: string;
  responseModel: string;
  responseModelFull: string;
  configModelId: string;
  apiProvider: number | null;
  serviceTier: string;
  modelEnum: number | null;
  executionModelEnum: number | null;
  role: string;
  providerInputTokens: number | null;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  responseTokens: number;
  requestId: string;
  retries: number;
  retryErrors: string[];
  ttftMs: number | null;
  streamingMs: number | null;
  context: DecodedContextMetadata | null;
}

export interface StepTiming {
  createdMs: number | null;
  viewableMs: number | null;
  finishedMs: number | null;
  completedMs: number | null;
  startedMs: number | null;
}

export interface CheckpointRequest {
  stepIndex: number;
  modelEnum: number | null;
  modelName: string;
  requestId: string;
  timestampMs: number | null;
  durationMs: number | null;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  responseTokens: number;
  isCompaction: boolean;
}

export interface WorkspaceInfo {
  name: string;
  path: string;
}

export interface ParsedConversationDb {
  conversationId: string;
  source: "cli" | "app";
  dbPath: string;
  generations: DecodedGeneration[];
  times: Map<number, StepTiming>;
  stepCount: number;
  userInputSteps: number[];
  lastStepMeta: { idx: number; stepType: number | null; status: number | null } | null;
  checkpointSteps: number[];
  latestCheckpoint: { stepIndex: number; summaryTokens: number; timestampMs: number | null } | null;
  checkpointRequests: CheckpointRequest[];
  workspace: WorkspaceInfo | null;
  baseEvents: RequestEventRow[];
  context: ContextBreakdown | null;
  lastModifiedMs: number;
}

function decodePackedVarints(value: Uint8Array | number): number[] {
  if (typeof value === "number") return [value];
  const indices: number[] = [];
  let index = 0;
  let shift = 0;
  for (const byte of value) {
    index |= (byte & 127) << shift;
    if (byte & 128) shift += 7;
    else {
      indices.push(index);
      index = 0;
      shift = 0;
    }
  }
  return indices;
}

export function decodeGeneration(index: number, bytes: Uint8Array | ArrayBuffer): DecodedGeneration {
  const generation = fields(bytes);
  const chat = nested(generation, 1);
  const plannerConfig = nested(generation, 3);
  const planExecute = nested(plannerConfig, 60);
  const usage = nested(chat, 4);
  const start = nested(chat, 9);
  const context = nested(start, 10);
  const breakdown = nested(context, 3);
  const modelEnum = first(chat, 3, 0) || null;
  const executionModelEnum = first(planExecute, 1, 0) || null;
  const responseModel = string(chat, 19);
  const modelName = string(chat, 21) || responseModel || (modelEnum ? KNOWN_MODEL_ENUMS.get(modelEnum) ?? "" : "");

  let requestId = "";
  for (const rawEntry of chat.get(20) ?? []) {
    if (typeof rawEntry === "number") continue;
    const entry = fields(rawEntry);
    if (string(entry, 1) === "request_id") {
      requestId = string(entry, 2);
      break;
    }
  }

  const retryErrors: string[] = [];
  for (const rawRetry of chat.get(17) ?? []) {
    if (typeof rawRetry === "number") continue;
    const msg = string(fields(rawRetry), 3);
    if (msg) retryErrors.push(msg);
  }

  const stepIndices: number[] = [];
  for (const rawStep of generation.get(2) ?? []) {
    stepIndices.push(...decodePackedVarints(rawStep));
  }

  const maxTokens = first(context, 4, 0);
  const categories: DecodedContextMetadata["categories"] = [];
  if (maxTokens > 0) {
    const groupEntries = breakdown.get(1) ?? [];
    for (let i = 0; i < groupEntries.length; i++) {
      const rawGroup = groupEntries[i];
      if (typeof rawGroup === "number") continue;
      const group = fields(rawGroup);
      const children: Array<{ label: string; tokens: number }> = [];
      for (const rawChild of group.get(5) ?? []) {
        if (typeof rawChild === "number") continue;
        const child = fields(rawChild);
        children.push({ label: string(child, 1), tokens: first(child, 3, 0) });
      }
      categories.push({
        key: `group-${i}`,
        label: string(group, 1),
        tokens: first(group, 4, 0),
        tone: "active",
        children,
      });
    }
  }

  const inputTokens = first(usage, 2, 0);
  const cacheReadTokens = first(usage, 5, 0);

  return {
    index,
    executionId: string(generation, 4),
    error: string(generation, 5),
    stepIndices,
    modelName,
    responseModel,
    responseModelFull: string(chat, 22),
    configModelId: string(plannerConfig, 28),
    apiProvider: first(usage, 6, 0) || null,
    serviceTier: string(usage, 13),
    modelEnum,
    executionModelEnum,
    role: executionModelEnum ? (modelEnum === executionModelEnum ? "execution" : "planner") : "",
    providerInputTokens: usage.has(2) || usage.has(5) ? inputTokens + cacheReadTokens : null,
    inputTokens,
    cacheReadTokens,
    outputTokens: first(usage, 3, 0),
    thinkingTokens: first(usage, 9, 0),
    responseTokens: first(usage, 10, 0),
    requestId,
    retries: first(chat, 14, 0),
    retryErrors,
    ttftMs: milliseconds(first(chat, 11)),
    streamingMs: milliseconds(first(chat, 12)),
    context:
      maxTokens > 0
        ? {
            usedTokens: first(context, 1, 0),
            maxTokens,
            categories,
          }
        : null,
  };
}

function estimateTextTokens(text = ""): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    }
  }
  const other = text.length - cjk;
  return Math.ceil(cjk * 1.15 + other / 3.8);
}

export function classifyCheckpoint(
  stepPayload: Uint8Array | null,
  options: { status?: number | null; hasStatus?: boolean; hasPayload?: boolean } = {},
): { isCompaction: boolean; summaryTokens: number } {
  const { status = null, hasStatus = false, hasPayload = true } = options;
  if (!hasPayload) {
    return { isCompaction: !hasStatus || status === 3 || status === 5, summaryTokens: 0 };
  }
  if (stepPayload && stepPayload.length > 0) {
    try {
      const payload = fields(stepPayload);
      const cp = nested(payload, 30);
      if (cp.size > 0) {
        const summary = string(cp, 5);
        if (summary) {
          let tokens = estimateTextTokens(summary);
          for (const rawReq of cp.get(30) ?? []) {
            if (typeof rawReq === "number") continue;
            tokens += estimateTextTokens(string(fields(rawReq), 1));
          }
          tokens += Math.min((cp.get(14) ?? []).length, 200) * 35;
          return { isCompaction: true, summaryTokens: tokens > 0 ? Math.max(500, tokens) : 0 };
        }
        return { isCompaction: false, summaryTokens: 0 };
      }
      if (hasStatus && status === 5) return { isCompaction: true, summaryTokens: 0 };
      return { isCompaction: false, summaryTokens: 0 };
    } catch {
      return { isCompaction: false, summaryTokens: 0 };
    }
  }
  if (hasStatus && status === 5) return { isCompaction: true, summaryTokens: 0 };
  return { isCompaction: false, summaryTokens: 0 };
}

function parseWorkspaceUri(uri = ""): WorkspaceInfo | null {
  let path = String(uri || "").trim();
  if (!path) return null;
  if (/^file:\/\//i.test(path)) {
    path = path.replace(/^file:\/\//i, "");
    if (/^localhost\//i.test(path)) path = path.slice("localhost".length);
  } else if (/^vscode-remote:\/\//i.test(path)) {
    path = path.replace(/^vscode-remote:\/\/[^/]*/i, "");
  }
  try {
    path = decodeURIComponent(path);
  } catch {
    /* keep raw */
  }
  path = path.replace(/\\/g, "/");
  if (/^\/[a-zA-Z]:(?:\/|$)/.test(path)) path = path.slice(1);
  if (path.length > 1) path = path.replace(/\/+$/, "");
  if (!path) return null;
  const segments = path.split("/").filter(Boolean);
  const name = segments[segments.length - 1] || path;
  return { name, path };
}

export function decodeWorkspaceMetadata(bytes: Uint8Array | null | undefined): WorkspaceInfo | null {
  if (!bytes || !bytes.length) return null;
  try {
    const root = fields(bytes);
    for (const buf of root.get(1) ?? []) {
      if (typeof buf === "number" || !buf.length) continue;
      const w = fields(buf);
      const parsed = parseWorkspaceUri(string(w, 1) || string(w, 2));
      if (parsed) return parsed;
    }
    for (const buf of root.get(7) ?? []) {
      if (typeof buf === "number" || !buf.length) continue;
      const raw = Buffer.from(buf).toString("utf8").trim();
      if (!/^(?:file:\/\/|vscode-remote:\/\/|[a-zA-Z]:[\\/]|\/)/i.test(raw)) continue;
      const parsed = parseWorkspaceUri(raw);
      if (parsed) return parsed;
    }
  } catch {
    /* ignore malformed metadata blob */
  }
  return null;
}

const MAX_STAGE_BYTES = 256 * 1024 * 1024;
const STAGE_CHUNK_BYTES = 64 * 1024;
const ROLLBACK_HEADER_BYTES = 28;
const MAX_STAGE_ATTEMPTS = 3;

interface SourceState {
  sig: string;
  mtimeMs: number;
  size: number;
}

function getSourceState(filePath: string): SourceState | "missing" | null {
  try {
    const s = statSync(filePath);
    if (!s.isFile()) return null;
    return {
      sig: `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`,
      mtimeMs: s.mtimeMs,
      size: s.size,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : null;
  }
}

export function walFileStamp(walPath: string): string | null {
  try {
    const stat = statSync(walPath);
    return stat.size > 0 ? `${stat.mtimeMs}:${stat.size}` : "";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? "" : null;
  }
}

function rollbackJournalActive(journalPath: string): { active: boolean; sig: string | null } {
  let st;
  try {
    st = lstatSync(journalPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "ENOENT" || code === "ENOTDIR"
      ? { active: false, sig: "missing" }
      : { active: true, sig: null };
  }
  if (!st.isFile()) return { active: true, sig: null };
  const sig = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  if (st.size === 0) return { active: false, sig };
  if (st.size < ROLLBACK_HEADER_BYTES) return { active: true, sig };
  const buf = Buffer.alloc(ROLLBACK_HEADER_BYTES);
  let fd: number | undefined;
  try {
    fd = openSync(journalPath, "r");
    if (readSync(fd, buf, 0, ROLLBACK_HEADER_BYTES, 0) < ROLLBACK_HEADER_BYTES) {
      return { active: true, sig };
    }
  } catch {
    return { active: true, sig: null };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
  return { active: buf.some((b) => b !== 0), sig };
}

function copyFileBounded(src: string, dest: string, maxBytes: number): number {
  let inFd: number | undefined;
  let outFd: number | undefined;
  let copied = 0;
  const buf = Buffer.allocUnsafe(Math.min(STAGE_CHUNK_BYTES, Math.max(1024, maxBytes + 1)));
  try {
    inFd = openSync(src, "r");
    outFd = openSync(dest, "w", 0o600);
    while (true) {
      const toRead = Math.min(buf.length, Math.max(1, maxBytes - copied + 1));
      const n = readSync(inFd, buf, 0, toRead, null);
      if (n <= 0) break;
      copied += n;
      if (copied > maxBytes) {
        throw new Error("SQLite stage byte budget exceeded");
      }
      let offset = 0;
      while (offset < n) {
        offset += writeSync(outFd, buf, offset, n - offset);
      }
    }
    return copied;
  } finally {
    if (inFd !== undefined) {
      try {
        closeSync(inFd);
      } catch {
        /* ignore */
      }
    }
    if (outFd !== undefined) {
      try {
        closeSync(outFd);
      } catch {
        /* ignore */
      }
    }
  }
}

export function withReadOnlySqlite<T>(
  sqlite: SqliteModule,
  dbPath: string,
  fn: (db: DatabaseSyncInstance, snapshotStamp: string) => T,
  options: { maxStageBytes?: number } = {},
): T | null {
  const maxStageBytes = options.maxStageBytes ?? MAX_STAGE_BYTES;
  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;
  const journalPath = `${dbPath}-journal`;

  for (let attempt = 0; attempt < MAX_STAGE_ATTEMPTS; attempt++) {
    const journalInitial = rollbackJournalActive(journalPath);
    if (journalInitial.active) continue;

    const dbBefore = getSourceState(dbPath);
    const walBefore = getSourceState(walPath);
    if (!dbBefore || dbBefore === "missing" || !walBefore) return null;

    const hasActiveWal = walBefore !== "missing" && walBefore.size > 0;

    if (!hasActiveWal) {
      const uri = `${pathToFileURL(dbPath).href}?mode=ro&immutable=1`;
      let db: DatabaseSyncInstance | undefined;
      try {
        db = new sqlite.DatabaseSync(uri, { readOnly: true });
        const snapshotStamp = `${dbBefore.mtimeMs}:${dbBefore.size}|`;
        const result = fn(db, snapshotStamp);
        const journalAfter = rollbackJournalActive(journalPath);
        const walAfter = getSourceState(walPath);
        const dbAfter = getSourceState(dbPath);
        if (
          !journalAfter.active &&
          journalAfter.sig === journalInitial.sig &&
          walAfter &&
          (walAfter === "missing" || walAfter.size === 0) &&
          dbAfter &&
          dbAfter !== "missing" &&
          dbAfter.sig === dbBefore.sig
        ) {
          return result;
        }
        // Source changed concurrently (e.g. a new active WAL appeared); re-stat on next attempt.
        continue;
      } catch {
        // Retry with staging fallback if needed.
      } finally {
        try {
          db?.close();
        } catch {
          /* ignore */
        }
      }
    }

    if (hasActiveWal && existsSync(shmPath)) {
      let db: DatabaseSyncInstance | undefined;
      try {
        db = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
        db.prepare("PRAGMA schema_version").get();
        const snapshotStamp = `${dbBefore.mtimeMs}:${dbBefore.size}|${walBefore.mtimeMs}:${walBefore.size}`;
        return fn(db, snapshotStamp);
      } catch {
        // Fall through to staging / immutable fallback on recovery or lock errors.
      } finally {
        try {
          db?.close();
        } catch {
          /* ignore */
        }
      }
    }

    const walSize = walBefore === "missing" ? 0 : walBefore.size;
    if (dbBefore.size + walSize > maxStageBytes) {
      const uri = `${pathToFileURL(dbPath).href}?mode=ro&immutable=1`;
      let db: DatabaseSyncInstance | undefined;
      try {
        db = new sqlite.DatabaseSync(uri, { readOnly: true });
        const walPart = hasActiveWal ? `${walBefore.mtimeMs}:${walBefore.size}` : "";
        const snapshotStamp = `${dbBefore.mtimeMs}:${dbBefore.size}|${walPart}`;
        return fn(db, snapshotStamp);
      } catch {
        return null;
      } finally {
        try {
          db?.close();
        } catch {
          /* ignore */
        }
      }
    }

    const stageDir = mkdtempSync(join(tmpdir(), "agy-tel-"));
    const stagedPath = join(stageDir, "db.sqlite");
    const stagedWalPath = `${stagedPath}-wal`;
    let db: DatabaseSyncInstance | undefined;
    try {
      copyFileBounded(dbPath, stagedPath, maxStageBytes);
      if (walBefore !== "missing") {
        copyFileBounded(walPath, stagedWalPath, maxStageBytes - dbBefore.size);
      }

      const journalAfter = rollbackJournalActive(journalPath);
      const dbAfter = getSourceState(dbPath);
      const walAfter = getSourceState(walPath);
      const walMatches =
        walBefore === "missing"
          ? walAfter === "missing"
          : Boolean(walAfter && walAfter !== "missing" && walAfter.sig === walBefore.sig);
      if (
        journalAfter.active ||
        journalAfter.sig !== journalInitial.sig ||
        !dbAfter ||
        dbAfter === "missing" ||
        dbAfter.sig !== dbBefore.sig ||
        !walMatches
      ) {
        continue;
      }

      db = new sqlite.DatabaseSync(stagedPath);
      db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=1000;");
      const walPart = walBefore !== "missing" && walBefore.size > 0 ? `${walBefore.mtimeMs}:${walBefore.size}` : "";
      const snapshotStamp = `${dbBefore.mtimeMs}:${dbBefore.size}|${walPart}`;
      return fn(db, snapshotStamp);
    } catch {
      /* retry or fail safely */
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
      try {
        rmSync(stageDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

function apportionCounts(weights: readonly number[], targetTotal: number): number[] {
  const totalWeight = weights.reduce((s, w) => s + Math.max(0, w), 0);
  if (!(totalWeight > 0) || !(targetTotal > 0)) return weights.map(() => 0);
  const exact = weights.map((w) => (targetTotal * Math.max(0, w)) / totalWeight);
  const counts = exact.map(Math.floor);
  const order = exact
    .map((val, idx) => ({ idx, rem: val - counts[idx] }))
    .sort((a, b) => b.rem - a.rem);
  const remaining = targetTotal - counts.reduce((s, c) => s + c, 0);
  for (let i = 0; i < remaining; i++) counts[order[i % order.length].idx] += 1;
  return counts;
}

export function buildContextBreakdown(
  generations: readonly DecodedGeneration[],
  checkpointSteps: readonly number[],
  latestCheckpoint: { stepIndex: number; summaryTokens: number; timestampMs: number | null } | null,
): ContextBreakdown | null {
  const hasProviderUsage = (g: DecodedGeneration) =>
    g.providerInputTokens != null && Number.isFinite(g.providerInputTokens) && g.providerInputTokens > 0;
  const hasLanded = (g: DecodedGeneration) => hasProviderUsage(g) || Boolean(g.context && g.stepIndices.length > 0);
  const landed = generations.filter(hasLanded);
  const pool = landed.length ? landed : generations.filter((g) => g.context != null);
  const latestGen = pool[pool.length - 1];
  if (!latestGen) return null;

  let priorCapacity: number | null = null;
  if (!(latestGen.context && latestGen.context.maxTokens > 0)) {
    for (let i = generations.length - 1; i >= 0; i--) {
      const earlier = generations[i];
      if (earlier === latestGen) continue;
      if (
        earlier.modelName === latestGen.modelName &&
        earlier.role === latestGen.role &&
        earlier.context?.maxTokens &&
        earlier.context.maxTokens > 0
      ) {
        priorCapacity = earlier.context.maxTokens;
        break;
      }
    }
  }

  const metadata = latestGen.context;
  const reportedMaxTokens = metadata && metadata.maxTokens > 0 ? metadata.maxTokens : priorCapacity;
  const actual = latestGen.providerInputTokens;
  const hasActual = hasProviderUsage(latestGen);
  const baseUsed = hasActual && actual != null ? actual : Math.max(0, metadata?.usedTokens ?? 0);

  const rawGroups = (metadata?.categories ?? [])
    .flatMap((group) => {
      const skillChildren =
        group.label === "System Prompt"
          ? group.children.filter((c) => c.label === "skills" && Number.isFinite(c.tokens) && c.tokens > 0)
          : [];
      if (!skillChildren.length) return [group];
      const skillTokens = skillChildren.reduce((s, c) => s + c.tokens, 0);
      const remaining = group.children.filter((c) => c.label !== "skills");
      return [
        { ...group, children: remaining, tokens: Math.max(0, group.tokens - skillTokens) },
        { key: "skills", label: "Skills", tokens: skillTokens, tone: "active" as const, children: [] },
      ];
    })
    .filter((g) => Number.isFinite(g.tokens) && g.tokens > 0);

  const genMaxStep = latestGen.stepIndices.length ? Math.max(...latestGen.stepIndices) : -1;
  const isPostCompact = Boolean(
    latestCheckpoint && latestCheckpoint.stepIndex > genMaxStep && genMaxStep >= 0 && baseUsed > 0,
  );

  let usedTokens = baseUsed;
  let groups = rawGroups;
  let compactedPending = false;
  let preCompactUsedTokens: number | null = null;
  let preCompactPercent: number | null = null;

  if (isPostCompact && latestCheckpoint) {
    const summaryEst =
      latestCheckpoint.summaryTokens > 0
        ? latestCheckpoint.summaryTokens
        : Math.min(Math.round(baseUsed * 0.12), 12_000);
    const nonMessages = rawGroups.filter((g) => !/^(?:chat\s+)?messages$/i.test(g.label));
    const fixedTokens = nonMessages.length
      ? nonMessages.reduce((s, g) => s + Math.max(0, g.tokens), 0)
      : Math.min(Math.round(baseUsed * 0.12), 18_000);
    const estTotal = fixedTokens + summaryEst;
    if (estTotal < baseUsed) {
      compactedPending = true;
      preCompactUsedTokens = baseUsed;
      const baseMax = reportedMaxTokens != null && baseUsed <= reportedMaxTokens ? reportedMaxTokens : null;
      preCompactPercent = baseMax ? Number(((baseUsed / baseMax) * 100).toFixed(1)) : null;
      usedTokens = estTotal;
      groups = nonMessages.length
        ? [...nonMessages, { key: "messages-compacted", label: "Chat Messages", tokens: summaryEst, tone: "active", children: [] }]
        : [];
    }
  }

  const maxTokens = reportedMaxTokens != null && usedTokens <= reportedMaxTokens ? reportedMaxTokens : null;
  const pctOf = (tokens: number) => (maxTokens ? Number(((tokens / maxTokens) * 100).toFixed(1)) : null);
  const rawTotal = groups.reduce((s, g) => s + Math.max(0, g.tokens), 0);
  const apportioned = rawTotal > 0 ? apportionCounts(groups.map((g) => g.tokens), usedTokens) : groups.map(() => 0);

  const categories: ContextCategory[] = groups.map((g, index) => {
    const tokens = rawTotal > 0 ? apportioned[index] : g.tokens;
    const validChildren = g.children
      .map((c) => ({ label: c.label.trim(), tokens: c.tokens }))
      .filter((c) => c.label && Number.isFinite(c.tokens) && c.tokens > 0);
    let children: ContextCategoryChild[] = [];
    if (validChildren.length > 0 && tokens > 0) {
      const childCounts = apportionCounts(
        validChildren.map((c) => c.tokens),
        tokens,
      );
      children = validChildren
        .map((c, ci) => ({ label: c.label, tokens: childCounts[ci], percent: pctOf(childCounts[ci]) }))
        .filter((c) => c.tokens > 0)
        .sort((a, b) => b.tokens - a.tokens);
    }
    return {
      key: g.key,
      label: g.label,
      tokens,
      percent: pctOf(tokens),
      tone: "active",
      estimated: true,
      ...(children.length ? { children } : {}),
    };
  });

  if (!categories.length && usedTokens > 0) {
    categories.push({
      key: "input",
      label: "输入上下文",
      tokens: usedTokens,
      percent: pctOf(usedTokens),
      tone: "active",
      estimated: !hasActual || compactedPending,
    });
  }
  const freeTokens = maxTokens == null ? null : Math.max(0, maxTokens - usedTokens);
  if (freeTokens != null) {
    categories.push({
      key: "free",
      label: "剩余空间",
      tokens: freeTokens,
      percent: pctOf(freeTokens),
      tone: "free",
    });
  }

  return {
    usedTokens,
    maxTokens,
    usedPercent: pctOf(usedTokens),
    freePercent: freeTokens == null ? null : pctOf(freeTokens),
    compactedPending,
    preCompactUsedTokens,
    preCompactPercent,
    compactionCount: checkpointSteps.length,
    lastCompactionMs: latestCheckpoint?.timestampMs ?? null,
    categories,
  };
}

export function isStreamStallError(errorText: string): boolean {
  if (!errorText) return false;
  return /\b(?:EOF|timeout|timed?\s*out|deadline|stream\b.*(?:interrupt|reset|closed|abort)|RST_STREAM|context canceled|broken pipe|connection reset)\b|断流|超时|unexpected EOF/i.test(
    errorText,
  );
}

export function parseOpenConversationDatabase(
  db: DatabaseSyncInstance,
  conversationId: string,
  source: "cli" | "app",
  dbPath: string,
  lastModifiedMs: number,
): ParsedConversationDb {
  const generations: DecodedGeneration[] = [];
  const coveredSteps = new Set<number>();
  const coveredRequestIds = new Set<string>();

  try {
    const stmt = db.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx");
    for (const row of stmt.all() as Array<{ idx: number; data: Uint8Array }>) {
      try {
        const g = decodeGeneration(row.idx, row.data);
        generations.push(g);
        for (const si of g.stepIndices) coveredSteps.add(si);
        if (g.requestId) coveredRequestIds.add(g.requestId);
      } catch {
        /* ignore incomplete generation row */
      }
    }
  } catch {
    /* table missing */
  }

  const genModelsByStep: Array<{ step: number; genIndex: number; modelEnum: number | null; modelName: string }> = [];
  for (const g of generations) {
    const resolved = g.modelName || (g.modelEnum ? KNOWN_MODEL_ENUMS.get(g.modelEnum) ?? "" : "");
    if (!resolved) continue;
    const maxStep = g.stepIndices.length ? Math.max(...g.stepIndices) : -1;
    genModelsByStep.push({ step: maxStep, genIndex: g.index, modelEnum: g.modelEnum, modelName: resolved });
  }

  const resolvePrecedingModel = (stepIdx: number, modelEnum: number | null): string => {
    let best: (typeof genModelsByStep)[number] | null = null;
    let matchingEnum: (typeof genModelsByStep)[number] | null = null;
    const isLater = (a: (typeof genModelsByStep)[number], b: (typeof genModelsByStep)[number] | null) =>
      !b || a.step > b.step || (a.step === b.step && a.genIndex > b.genIndex);
    for (const item of genModelsByStep) {
      if (item.step < 0 || item.step >= stepIdx) continue;
      if (isLater(item, best)) best = item;
      if (modelEnum && item.modelEnum === modelEnum && isLater(item, matchingEnum)) matchingEnum = item;
    }
    return matchingEnum?.modelName || (modelEnum ? KNOWN_MODEL_ENUMS.get(modelEnum) ?? "" : "") || best?.modelName || "";
  };

  const times = new Map<number, StepTiming>();
  const userInputSteps: number[] = [];
  let lastStepMeta: { idx: number; stepType: number | null; status: number | null } | null = null;
  const checkpointSteps: number[] = [];
  const checkpointRequests: CheckpointRequest[] = [];
  const checkpointRows: Array<{
    idx: number;
    status: number | null;
    metaFields: ProtoFieldMap | null;
    timing: StepTiming;
  }> = [];

  let stepCount = 0;
  let latestCheckpoint: { stepIndex: number; summaryTokens: number; timestampMs: number | null } | null = null;
  try {
    const cols = (db.prepare("PRAGMA table_info(steps)").all() as Array<{ name: string }>).map((c) => c.name);
    const hasStepType = cols.includes("step_type");
    const hasStatus = cols.includes("status");
    const hasPayload = cols.includes("step_payload");
    const stepQuery = hasStepType
      ? `SELECT idx, step_type${hasStatus ? ", status" : ""}, metadata FROM steps ORDER BY idx`
      : "SELECT idx, metadata FROM steps ORDER BY idx";

    for (const row of db.prepare(stepQuery).all() as Array<{
      idx: number;
      step_type?: number;
      status?: number;
      metadata: Uint8Array;
    }>) {
      stepCount++;
      let timing: StepTiming = {
        createdMs: null,
        viewableMs: null,
        finishedMs: null,
        completedMs: null,
        startedMs: null,
      };
      let f: ProtoFieldMap | null = null;
      try {
        f = fields(row.metadata);
        timing = {
          createdMs: milliseconds(first(f, 1)),
          viewableMs: milliseconds(first(f, 6)),
          finishedMs: milliseconds(first(f, 7)),
          completedMs: milliseconds(first(f, 8)),
          startedMs: milliseconds(first(f, 32)),
        };
        times.set(row.idx, timing);
      } catch {
        /* ignore malformed step metadata */
      }
      if (hasStepType && row.step_type === 14) {
        userInputSteps.push(row.idx);
      }
      lastStepMeta = {
        idx: row.idx,
        stepType: hasStepType ? (row.step_type ?? null) : null,
        status: hasStatus ? (row.status ?? null) : null,
      };
      if (hasStepType && row.step_type === 23) {
        checkpointRows.push({
          idx: row.idx,
          status: hasStatus ? (row.status ?? null) : null,
          metaFields: f,
          timing,
        });
      }
    }

    const payloadStmt = hasPayload && checkpointRows.length ? db.prepare("SELECT step_payload FROM steps WHERE idx = ?") : null;
    for (const row of checkpointRows) {
      let stepPayload: Uint8Array | null = null;
      if (payloadStmt) {
        try {
          stepPayload = (payloadStmt.get(row.idx) as { step_payload?: Uint8Array } | undefined)?.step_payload ?? null;
        } catch {
          stepPayload = null;
        }
      }
      const { isCompaction, summaryTokens } = classifyCheckpoint(stepPayload, {
        status: row.status,
        hasStatus,
        hasPayload,
      });
      if (isCompaction) {
        checkpointSteps.push(row.idx);
        if (!hasStatus || row.status === 3) {
          const ts = row.timing.completedMs ?? row.timing.finishedMs ?? row.timing.createdMs ?? null;
          latestCheckpoint = { stepIndex: row.idx, summaryTokens, timestampMs: ts };
        }
      }

      const f = row.metaFields;
      if (f && !coveredSteps.has(row.idx)) {
        const usage9 = f.has(9) ? nested(f, 9) : null;
        const hasUsage9 = Boolean(
          usage9 && usage9.size > 0 && (first(usage9, 2, 0) > 0 || first(usage9, 3, 0) > 0 || first(usage9, 5, 0) > 0),
        );
        const usage = hasUsage9 ? usage9! : nested(nested(f, 28), 2);
        if (usage.size > 0) {
          const modelEnum = first(usage, 1, 0) || null;
          const inputTokens = first(usage, 2, 0);
          const outputTokens = first(usage, 3, 0);
          const cacheReadTokens = first(usage, 5, 0);
          const thinkingTokens = first(usage, 9, 0);
          const responseTokens = first(usage, 10, 0);
          const requestId = string(usage, 7) || string(usage, 11) || string(f, 35) || "";
          if (
            (inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0) &&
            (!requestId || !coveredRequestIds.has(requestId))
          ) {
            const endMs = row.timing.completedMs ?? row.timing.finishedMs;
            const startAnchorMs = row.timing.createdMs ?? row.timing.startedMs;
            const durationMs =
              startAnchorMs != null && endMs != null && endMs >= startAnchorMs ? endMs - startAnchorMs : null;
            const modelName = resolvePrecedingModel(row.idx, modelEnum);
            if (requestId) coveredRequestIds.add(requestId);
            checkpointRequests.push({
              stepIndex: row.idx,
              modelEnum,
              modelName,
              requestId,
              timestampMs: startAnchorMs ?? endMs ?? null,
              durationMs,
              inputTokens,
              cacheReadTokens,
              outputTokens,
              thinkingTokens,
              responseTokens,
              isCompaction,
            });
          }
        }
      }
    }

    let workspace: WorkspaceInfo | null = null;
    try {
      const metaRow = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get() as
        | { data?: Uint8Array }
        | undefined;
      if (metaRow?.data) workspace = decodeWorkspaceMetadata(metaRow.data);
    } catch {
      /* trajectory_metadata_blob absent */
    }

    const projectName = workspace?.name ?? "";
    const projectPath = workspace?.path ?? "";
    const validGens = generations.filter(
      (g) => g.modelName || g.error || g.outputTokens > 0 || g.inputTokens > 0 || g.cacheReadTokens > 0,
    );
    const knownExecEnum = validGens.find((g) => g.executionModelEnum)?.executionModelEnum ?? null;
    const positiveElapsed = (start: number | null | undefined, end: number | null | undefined) =>
      typeof start === "number" && typeof end === "number" && Number.isFinite(start) && Number.isFinite(end) && end > start
        ? end - start
        : null;

    const compactionSet = new Set(checkpointSteps);
    const rawEvents: RequestEventRow[] = validGens.map((g) => {
      const stepTimes = g.stepIndices.map((idx) => times.get(idx)).filter((t): t is StepTiming => Boolean(t));
      const createdList = stepTimes.map((t) => t.createdMs).filter((ms): ms is number => ms != null && Number.isFinite(ms));
      const timestampMs = createdList.length ? Math.min(...createdList) : null;
      const role = g.role || (knownExecEnum && g.modelEnum ? (g.modelEnum === knownExecEnum ? "execution" : "planner") : "");
      const timing = g.stepIndices.length === 1 && (g.ttftMs == null || g.streamingMs == null) ? stepTimes[0] : null;
      const start = timing?.createdMs ?? timing?.startedMs;
      const end = timing?.finishedMs ?? timing?.completedMs;
      const ttftMs = g.ttftMs ?? positiveElapsed(start, timing?.viewableMs);
      const streamingMs = g.streamingMs ?? positiveElapsed(timing?.viewableMs, end);
      const stepDurationMs = positiveElapsed(start, end);
      const speed = resolveRequestSpeed({
        outputTokens: g.outputTokens,
        ttftMs,
        streamingMs,
        durationMs: stepDurationMs,
      });
      const stepIndex = g.stepIndices.reduce<number | null>(
        (min, idx) => (Number.isInteger(idx) && (min == null || idx < min) ? idx : min),
        null,
      );
      const routing = classifyModelRouting({
        model: g.modelName,
        responseModel: g.responseModel,
        modelEnum: g.modelEnum,
      });
      const totalIn = g.inputTokens + g.cacheReadTokens;
      const totalTokens = g.inputTokens + g.cacheReadTokens + g.outputTokens;
      const status: RequestEventRow["status"] = g.error ? "error" : g.outputTokens > 0 ? "success" : "recorded";
      const compactedBefore =
        stepIndex != null && [...compactionSet].some((cs) => cs < stepIndex && stepIndex - cs <= 3);
      const resolvedModel =
        g.modelName || (g.modelEnum ? KNOWN_MODEL_ENUMS.get(g.modelEnum) ?? "" : "") || "Unknown";

      return {
        id: g.requestId || `${conversationId}:${g.executionId}:${g.index}:${timestampMs ?? 0}:${g.modelName}`,
        conversationId,
        source,
        stepIndex,
        timestampMs,
        projectName,
        projectPath,
        model: resolvedModel,
        responseModel: g.responseModel,
        modelEnum: g.modelEnum,
        role,
        kind: "generation",
        routingKind: routing.kind,
        routingBadge: routing.badge,
        variantSwitched: false,
        variantSwitchFrom: null,
        effort:
          extractEffortFromModel(resolvedModel, g.responseModel) ||
          extractEffortFromModel(g.modelEnum ? KNOWN_MODEL_ENUMS.get(g.modelEnum) ?? "" : "", g.configModelId),
        status,
        error: g.error,
        streamStall: g.error ? isStreamStallError(g.error) : false,
        retries: g.retries,
        retryErrors: g.retryErrors,
        compacted: compactedBefore,
        tps: speed.tps,
        tpsMode: speed.tpsMode,
        ttftMs,
        streamingMs,
        durationMs: speed.durationMs,
        inputTokens: g.inputTokens,
        cacheReadTokens: g.cacheReadTokens,
        outputTokens: g.outputTokens,
        thinkingTokens: g.thinkingTokens,
        responseTokens: g.responseTokens,
        totalTokens,
        cacheHitPct: totalIn > 0 ? Number(((g.cacheReadTokens / totalIn) * 100).toFixed(1)) : null,
        cacheAnomaly: null,
        cacheAnomalyDetail: null,
        costUsd: estimateCost(
          {
            model: g.modelName,
            responseModel: g.responseModel,
            role,
            timestampMs,
            inputTokens: g.inputTokens,
            cacheReadTokens: g.cacheReadTokens,
            outputTokens: g.outputTokens,
          },
          { pricingMode: "promo" },
        ),
        requestId: g.requestId,
        serviceTier: g.serviceTier,
      };
    });

    for (const cp of checkpointRequests) {
      const speed = resolveRequestSpeed({
        outputTokens: cp.outputTokens,
        ttftMs: null,
        streamingMs: null,
        durationMs: cp.durationMs,
      });
      const totalIn = cp.inputTokens + cp.cacheReadTokens;
      const cpModel =
        cp.modelName || (cp.modelEnum ? KNOWN_MODEL_ENUMS.get(cp.modelEnum) ?? "" : "") || "Checkpoint";
      rawEvents.push({
        id: cp.requestId || `checkpoint:${conversationId}:${cp.stepIndex}:${cp.timestampMs ?? 0}`,
        conversationId,
        source,
        stepIndex: cp.stepIndex,
        timestampMs: cp.timestampMs,
        projectName,
        projectPath,
        model: cpModel,
        responseModel: "",
        modelEnum: cp.modelEnum,
        role: cp.isCompaction ? "compaction" : "checkpoint",
        kind: cp.isCompaction ? "compaction" : "checkpoint",
        routingKind: "unknown",
        routingBadge: "",
        variantSwitched: false,
        variantSwitchFrom: null,
        effort: extractEffortFromModel(cpModel, cp.modelEnum ? KNOWN_MODEL_ENUMS.get(cp.modelEnum) ?? "" : ""),
        status: cp.outputTokens > 0 ? "success" : "recorded",
        error: "",
        streamStall: false,
        retries: 0,
        retryErrors: [],
        compacted: cp.isCompaction,
        tps: speed.tps,
        tpsMode: speed.tpsMode,
        ttftMs: null,
        streamingMs: null,
        durationMs: speed.durationMs,
        inputTokens: cp.inputTokens,
        cacheReadTokens: cp.cacheReadTokens,
        outputTokens: cp.outputTokens,
        thinkingTokens: cp.thinkingTokens,
        responseTokens: cp.responseTokens,
        totalTokens: cp.inputTokens + cp.cacheReadTokens + cp.outputTokens,
        cacheHitPct: totalIn > 0 ? Number(((cp.cacheReadTokens / totalIn) * 100).toFixed(1)) : null,
        cacheAnomaly: null,
        cacheAnomalyDetail: null,
        costUsd: estimateCost(
          {
            model: cp.modelName,
            role: cp.isCompaction ? "compaction" : "checkpoint",
            timestampMs: cp.timestampMs,
            inputTokens: cp.inputTokens,
            cacheReadTokens: cp.cacheReadTokens,
            outputTokens: cp.outputTokens,
          },
          { pricingMode: "promo" },
        ),
        requestId: cp.requestId,
        serviceTier: "",
      });
    }

    rawEvents.sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0) || (a.stepIndex ?? 0) - (b.stepIndex ?? 0));

    // Mark the first generation after each compaction checkpoint step.
    if (checkpointSteps.length > 0) {
      const sortedCompactionSteps = [...new Set(checkpointSteps)].sort((a, b) => a - b);
      const genEventsByStep = rawEvents
        .filter((ev) => ev.kind === "generation" && ev.stepIndex != null)
        .sort((a, b) => (a.stepIndex ?? 0) - (b.stepIndex ?? 0));
      let csIdx = 0;
      for (const ev of genEventsByStep) {
        const step = ev.stepIndex!;
        let hadCompactionBefore = false;
        while (csIdx < sortedCompactionSteps.length && sortedCompactionSteps[csIdx] < step) {
          hadCompactionBefore = true;
          csIdx += 1;
        }
        ev.compacted = hadCompactionBefore;
      }
    }

    // Annotate within-conversation cache anomalies & routing switches.
    const anomalies = annotateCacheAnomalies(rawEvents);
    const switches = annotateModelRoutingSwitches(rawEvents);
    for (const ev of rawEvents) {
      const anomaly = anomalies.get(ev.id);
      if (anomaly) {
        ev.cacheAnomaly = anomaly.kind;
        ev.cacheAnomalyDetail = describeCacheAnomaly(anomaly);
      }
      const sw = switches.get(ev.id);
      if (sw) {
        ev.variantSwitched = true;
        ev.variantSwitchFrom = sw.from;
      }
    }

    const context = buildContextBreakdown(generations, checkpointSteps, latestCheckpoint);
    return {
      conversationId,
      source,
      dbPath,
      generations,
      times,
      stepCount,
      userInputSteps,
      lastStepMeta,
      checkpointSteps,
      latestCheckpoint,
      checkpointRequests,
      workspace,
      baseEvents: rawEvents,
      context,
      lastModifiedMs,
    };
  } catch {
    return {
      conversationId,
      source,
      dbPath,
      generations,
      times,
      stepCount,
      userInputSteps,
      lastStepMeta,
      checkpointSteps,
      latestCheckpoint,
      checkpointRequests,
      workspace: null,
      baseEvents: [],
      context: null,
      lastModifiedMs,
    };
  }
}

const MAX_DB_CACHE = 320;
const dbCache = new Map<string, { stamp: string; parsed: ParsedConversationDb }>();

export function clearDatabaseCache(): void {
  dbCache.clear();
}

export function readConversationDb(dbPath: string, source: "cli" | "app"): ParsedConversationDb | null {
  const sqlite = loadSqliteModule();
  if (!sqlite || !existsSync(dbPath)) return null;

  let mainStat;
  try {
    mainStat = statSync(dbPath);
    if (!mainStat.isFile()) return null;
  } catch {
    return null;
  }

  const walStamp = walFileStamp(`${dbPath}-wal`);
  const stamp = walStamp === null ? null : `${mainStat.mtimeMs}:${mainStat.size}|${walStamp}`;
  const cached = dbCache.get(dbPath);
  if (stamp !== null && cached && cached.stamp === stamp) {
    dbCache.delete(dbPath);
    dbCache.set(dbPath, cached);
    return cached.parsed;
  }

  const fileName = dbPath.split("/").pop() || "";
  const conversationId = fileName.replace(/\.db$/i, "");

  const parsed = withReadOnlySqlite(sqlite, dbPath, (db, snapshotStamp) => {
    const out = parseOpenConversationDatabase(db, conversationId, source, dbPath, mainStat.mtimeMs);
    dbCache.delete(dbPath);
    if (dbCache.size >= MAX_DB_CACHE) {
      const oldestKey = dbCache.keys().next().value;
      if (oldestKey !== undefined) dbCache.delete(oldestKey);
    }
    dbCache.set(dbPath, { stamp: snapshotStamp, parsed: out });
    return out;
  });

  return parsed;
}

/** Re-prices parsed events according to requested pricingMode without re-reading SQLite. */
export function applyPricingMode(events: readonly RequestEventRow[], pricingMode: PricingMode): RequestEventRow[] {
  if (pricingMode === "promo") return events as RequestEventRow[];
  return events.map((ev) => ({
    ...ev,
    costUsd: estimateCost(
      {
        model: ev.model,
        responseModel: ev.responseModel,
        role: ev.role,
        timestampMs: ev.timestampMs,
        inputTokens: ev.inputTokens,
        cacheReadTokens: ev.cacheReadTokens,
        outputTokens: ev.outputTokens,
      },
      { pricingMode: "standard" },
    ),
  }));
}

interface SubagentCacheEntry {
  stamp: string;
  childrenByParent: Map<string, string[]>;
}

const subagentCache = new Map<string, SubagentCacheEntry>();

export function readChildConversationIds(appDataDir: string, parentConversationId: string): string[] {
  const sqlite = loadSqliteModule();
  const dbPath = join(appDataDir, "conversation_summaries.db");
  if (!sqlite || !existsSync(dbPath)) return [];
  let st;
  try {
    st = statSync(dbPath);
  } catch {
    return [];
  }
  const wal = walFileStamp(`${dbPath}-wal`) ?? "";
  const stamp = `${st.mtimeMs}:${st.size}|${wal}`;
  const cached = subagentCache.get(dbPath);
  if (cached && cached.stamp === stamp) {
    return cached.childrenByParent.get(parentConversationId) ?? [];
  }

  const map = withReadOnlySqlite(sqlite, dbPath, (db) => {
    const result = new Map<string, Set<string>>();
    const addLink = (parent: string, child: string) => {
      const p = String(parent || "").trim();
      const c = String(child || "").trim();
      if (!p || !c || p === c) return;
      let set = result.get(p);
      if (!set) {
        set = new Set();
        result.set(p, set);
      }
      set.add(c);
    };
    try {
      for (const row of db
        .prepare("SELECT conversation_id, parent_conversation_id FROM conversation_summaries WHERE parent_conversation_id <> ''")
        .all() as Array<{ conversation_id: string; parent_conversation_id: string }>) {
        addLink(row.parent_conversation_id, row.conversation_id);
      }
    } catch {
      /* ignore missing table */
    }
    try {
      for (const row of db
        .prepare("SELECT conversation_id, parent_id FROM conversation_parents WHERE parent_id <> ''")
        .all() as Array<{ conversation_id: string; parent_id: string }>) {
        addLink(row.parent_id, row.conversation_id);
      }
    } catch {
      /* ignore missing table */
    }
    const out = new Map<string, string[]>();
    for (const [k, v] of result.entries()) out.set(k, [...v]);
    return out;
  });

  if (map) {
    subagentCache.set(dbPath, { stamp, childrenByParent: map });
    return map.get(parentConversationId) ?? [];
  }
  return [];
}

export { modelIdentity };
