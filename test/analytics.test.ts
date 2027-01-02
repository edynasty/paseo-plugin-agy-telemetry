import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { observeAgents } from "../client/agents";
import { TelemetryStore } from "../client/store";
import { sessionTelemetryBatchRpc } from "../shared/contracts";
import {
  buildProviderTelemetrySnapshot,
  readJsonlIncremental,
  type SqliteModule,
} from "../server/adapters/builder";
import { resolveNonAgySessionTelemetry } from "../server/adapters";
import { clearClaudeCache, readClaudeSessionTelemetry } from "../server/adapters/claude";
import { clearCodexCache, readCodexSessionTelemetry } from "../server/adapters/codex";
import { clearDevinCache, readDevinSessionTelemetry } from "../server/adapters/devin";
import {
  clearLumenCortexCache,
  computeLumenCortexWorkspaceKey,
  locateLumenCortexDbPath,
  readLumenCortexSessionTelemetry,
} from "../server/adapters/lumencortex";
import { clearOmpCache, readOmpSessionTelemetry } from "../server/adapters/omp";
import { clearOpenCodeCache, readOpenCodeSessionTelemetry } from "../server/adapters/opencode";
import {
  clearTurnTracker,
  readPaseoFallbackTelemetry,
  recordTurnEnd,
  recordTurnStart,
} from "../server/adapters/paseo-fallback";
import {
  classifyCheckpoint,
  decodeGeneration,
  decodeWorkspaceMetadata,
  isStreamStallError,
  KNOWN_MODEL_ENUMS,
  parseOpenConversationDatabase,
  withReadOnlySqlite,
} from "../server/database";
import { fields, first, milliseconds, nested, string } from "../server/protobuf";
import {
  annotateCacheAnomalies,
  annotateModelRoutingSwitches,
  classifyModelRouting,
  describeCacheAnomaly,
  extractEffortFromModel,
  normalizeEffort,
  resolveRequestSpeed,
  resolveSessionLastActivityMs,
  robustPeakTps,
  summarizeEfforts,
  summarizeParentModelsWithVariants,
  summarizeResponseModelsFlat,
} from "../shared/analytics-math";
import {
  formatProviderDisplayName,
  MAX_SESSION_CHART_POINTS,
  SessionTelemetrySnapshotSchema,
  type RequestEventRow,
  type SessionTelemetrySnapshot,
} from "../shared/contracts";
import { clearTelemetryAgentIdStamps, resolveSessionTelemetryBatch } from "../server/session";
import {
  formatChartPointReadout,
  formatComposerActionLabel,
  formatCurrency,
  formatDurationZh,
  formatEffortLabel,
  formatSpeedTriggerLabel,
  formatSpeedTriggerTitle,
  formatTokens,
  resolveChartWindow,
  stepChartWindow,
} from "../shared/format";
import {
  formatChartPointReadout as formatSessionStatsChartPointReadout,
  resolveChartWindow as resolveSessionStatsChartWindow,
  stepChartWindow as stepSessionStatsChartWindow,
} from "../plugins/session-stats/shared/format";
import { estimateCacheSavingsUsd, estimateCost, resolveActiveRate } from "../shared/pricing";

// ---------------------------------------------------------------------------
// Minimal Protobuf wire encoder for unit testing protobuf/database decoders
// ---------------------------------------------------------------------------

function encodeVarint(value: number): Uint8Array {
  const bytes: number[] = [];
  let v = value;
  while (v >= 0x80) {
    bytes.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  bytes.push(v);
  return Uint8Array.from(bytes);
}

function encodeFieldVarint(fieldNumber: number, value: number): Uint8Array {
  return Buffer.concat([encodeVarint(fieldNumber * 8 + 0), encodeVarint(value)]);
}

function encodeFieldBytes(fieldNumber: number, payload: Uint8Array | string): Uint8Array {
  const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  return Buffer.concat([encodeVarint(fieldNumber * 8 + 2), encodeVarint(data.length), data]);
}

function makeEvent(overrides: Partial<RequestEventRow> & { id: string }): RequestEventRow {
  const inputTokens = overrides.inputTokens ?? 2000;
  const cacheReadTokens = overrides.cacheReadTokens ?? 10000;
  const outputTokens = overrides.outputTokens ?? 600;
  const model = overrides.model ?? "Gemini 4 Neon (High)";
  const responseModel = overrides.responseModel ?? "gemini-4-neon";
  const effort =
    overrides.effort !== undefined ? overrides.effort : extractEffortFromModel(model, responseModel);
  return {
    conversationId: "conv-1",
    source: "cli",
    stepIndex: 1,
    timestampMs: 1_796_000_000_000,
    projectName: "demo",
    projectPath: "/tmp/demo",
    model,
    responseModel,
    modelEnum: 1532,
    role: "execution",
    kind: "generation",
    routingKind: "matched",
    routingBadge: "",
    variantSwitched: false,
    variantSwitchFrom: null,
    effort,
    status: "success",
    error: "",
    streamStall: false,
    retries: 0,
    retryErrors: [],
    compacted: false,
    tps: 150,
    tpsMode: "stream",
    ttftMs: 1200,
    streamingMs: 4000,
    durationMs: 5200,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    thinkingTokens: 100,
    responseTokens: 500,
    totalTokens: inputTokens + cacheReadTokens + outputTokens,
    cacheHitPct: 83.3,
    cacheAnomaly: null,
    cacheAnomalyDetail: null,
    costUsd: 0.02,
    requestId: `req-${overrides.id}`,
    serviceTier: "standard",
    ...overrides,
  };
}

describe("protobuf & database decoders", () => {
  it("reads wire fields, strings, nested maps, and Duration milliseconds accurately", () => {
    const duration = Buffer.concat([encodeFieldVarint(1, 3), encodeFieldVarint(2, 450_000_000)]);
    const inner = Buffer.concat([encodeFieldVarint(1, 42), encodeFieldBytes(2, "hello")]);
    const root = Buffer.concat([encodeFieldBytes(5, inner), encodeFieldBytes(6, duration)]);
    const map = fields(root);

    assert.equal(first(nested(map, 5), 1, 0), 42);
    assert.equal(string(nested(map, 5), 2), "hello");
    assert.equal(milliseconds(first(map, 6)), 3450);
  });

  it("decodes synthetic Generation protobuf bytes across all extracted telemetry fields", () => {
    const usage = Buffer.concat([
      encodeFieldVarint(2, 1500),
      encodeFieldVarint(3, 600),
      encodeFieldVarint(5, 18500),
      encodeFieldVarint(6, 1),
      encodeFieldVarint(9, 250),
      encodeFieldVarint(10, 350),
      encodeFieldBytes(13, "priority"),
    ]);
    const context = Buffer.concat([
      encodeFieldVarint(1, 20000),
      encodeFieldVarint(4, 1_000_000),
      encodeFieldBytes(
        3,
        encodeFieldBytes(
          1,
          Buffer.concat([
            encodeFieldBytes(1, "System Prompt"),
            encodeFieldVarint(4, 12000),
            encodeFieldBytes(5, Buffer.concat([encodeFieldBytes(1, "skills"), encodeFieldVarint(3, 3500)])),
          ]),
        ),
      ),
    ]);
    const reqEntry = Buffer.concat([encodeFieldBytes(1, "request_id"), encodeFieldBytes(2, "req-xyz-1")]);
    const retryEntry = encodeFieldBytes(3, "upstream timeout");
    const chat = Buffer.concat([
      encodeFieldVarint(3, 1532),
      encodeFieldBytes(4, usage),
      encodeFieldBytes(9, encodeFieldBytes(10, context)),
      encodeFieldBytes(11, Buffer.concat([encodeFieldVarint(1, 2), encodeFieldVarint(2, 500_000_000)])),
      encodeFieldBytes(12, Buffer.concat([encodeFieldVarint(1, 4), encodeFieldVarint(2, 0)])),
      encodeFieldVarint(14, 1),
      encodeFieldBytes(17, retryEntry),
      encodeFieldBytes(19, "gemini-4-neon-s"),
      encodeFieldBytes(20, reqEntry),
      encodeFieldBytes(21, "Gemini 4 Neon (High)"),
      encodeFieldBytes(22, "models/gemini-4-neon-s-001"),
    ]);
    const packedSteps = Buffer.concat([encodeVarint(12), encodeVarint(14)]);
    const planner = encodeFieldBytes(60, encodeFieldVarint(1, 1532));
    const genBytes = Buffer.concat([
      encodeFieldBytes(1, chat),
      encodeFieldBytes(2, packedSteps),
      encodeFieldBytes(3, planner),
      encodeFieldBytes(4, "exec-001"),
      encodeFieldBytes(5, "unexpected EOF"),
    ]);

    const decoded = decodeGeneration(0, genBytes);
    assert.equal(decoded.executionId, "exec-001");
    assert.equal(decoded.error, "unexpected EOF");
    assert.deepEqual(decoded.stepIndices, [12, 14]);
    assert.equal(decoded.modelName, "Gemini 4 Neon (High)");
    assert.equal(decoded.responseModel, "gemini-4-neon-s");
    assert.equal(decoded.responseModelFull, "models/gemini-4-neon-s-001");
    assert.equal(decoded.modelEnum, 1532);
    assert.equal(decoded.executionModelEnum, 1532);
    assert.equal(decoded.role, "execution");
    assert.equal(decoded.inputTokens, 1500);
    assert.equal(decoded.cacheReadTokens, 18500);
    assert.equal(decoded.providerInputTokens, 20000);
    assert.equal(decoded.outputTokens, 600);
    assert.equal(decoded.thinkingTokens, 250);
    assert.equal(decoded.responseTokens, 350);
    assert.equal(decoded.requestId, "req-xyz-1");
    assert.equal(decoded.serviceTier, "priority");
    assert.equal(decoded.retries, 1);
    assert.deepEqual(decoded.retryErrors, ["upstream timeout"]);
    assert.equal(decoded.ttftMs, 2500);
    assert.equal(decoded.streamingMs, 4000);
    assert.equal(decoded.context?.usedTokens, 20000);
    assert.equal(decoded.context?.maxTokens, 1_000_000);
    assert.equal(decoded.context?.categories[0]?.children[0]?.label, "skills");
  });

  it("classifies compaction checkpoints, workspace metadata, and stream-stall errors", () => {
    const compactionPayload = encodeFieldBytes(
      30,
      Buffer.concat([
        encodeFieldBytes(5, "Summary of prior 200 steps in the workspace refactoring session."),
        encodeFieldBytes(30, encodeFieldBytes(1, "Keep tests passing")),
      ]),
    );
    const compacted = classifyCheckpoint(compactionPayload, { hasPayload: true });
    assert.equal(compacted.isCompaction, true);
    assert.ok(compacted.summaryTokens >= 500);

    const nonCompacted = classifyCheckpoint(encodeFieldBytes(30, encodeFieldVarint(1, 9)), { hasPayload: true });
    assert.equal(nonCompacted.isCompaction, false);

    const meta = encodeFieldBytes(1, encodeFieldBytes(1, "file:///Users/dev/my%20project/"));
    const ws = decodeWorkspaceMetadata(meta);
    assert.deepEqual(ws, { name: "my project", path: "/Users/dev/my project" });

    assert.equal(isStreamStallError("stream interrupted: unexpected EOF"), true);
    assert.equal(isStreamStallError("请求超时"), true);
    assert.equal(isStreamStallError("invalid API key"), false);
  });
});

describe("analytics-math", () => {
  it("resolves stream speed, whole fallback, and rejects buffered-tail-flush spikes", () => {
    const streamed = resolveRequestSpeed({
      outputTokens: 600,
      ttftMs: 1000,
      streamingMs: 4000,
    });
    assert.equal(streamed.tpsMode, "stream");
    assert.equal(streamed.tps, 150);

    const wholeFallback = resolveRequestSpeed({
      outputTokens: 15,
      ttftMs: 2000,
      streamingMs: 300,
      durationMs: 2300,
    });
    assert.equal(wholeFallback.tpsMode, "whole");
    assert.equal(wholeFallback.tps, 6.5);

    const bufferedTail = resolveRequestSpeed({
      outputTokens: 1000,
      ttftMs: 9500,
      streamingMs: 400,
      durationMs: 9900,
    });
    assert.equal(bufferedTail.isStreamed, false);
    assert.equal(bufferedTail.tpsMode, "whole");
    assert.equal(bufferedTail.tps, 101);
  });

  it("computes robustPeakTps with sustained filter and Tukey IQR outlier fence", () => {
    const peak = robustPeakTps([
      { outputTokens: 500, ttftMs: 600, streamingMs: 3500, tpsDurationMs: 3500, tps: 140, wholeTps: 122, tpsMode: "stream" },
      { outputTokens: 500, ttftMs: 600, streamingMs: 3400, tpsDurationMs: 3400, tps: 150, wholeTps: 125, tpsMode: "stream" },
      { outputTokens: 500, ttftMs: 600, streamingMs: 3300, tpsDurationMs: 3300, tps: 155, wholeTps: 128, tpsMode: "stream" },
      { outputTokens: 500, ttftMs: 600, streamingMs: 3200, tpsDurationMs: 3200, tps: 160, wholeTps: 132, tpsMode: "stream" },
      { outputTokens: 500, ttftMs: 600, streamingMs: 3100, tpsDurationMs: 3100, tps: 165, wholeTps: 135, tpsMode: "stream" },
      // Sub-3s burst excluded by sustained filter
      { outputTokens: 800, ttftMs: 500, streamingMs: 1200, tpsDurationMs: 1200, tps: 666.7, wholeTps: 470, tpsMode: "stream" },
      // Sustained (>= 3s) artificial burst outlier rejected by Tukey IQR fence (wholeTps 198.7 < 967.7 * 0.5)
      { outputTokens: 3000, ttftMs: 12000, streamingMs: 3100, tpsDurationMs: 3100, tps: 967.7, wholeTps: 198.7, tpsMode: "stream" },
    ]);
    assert.equal(peak, 165);
  });

  it("classifies matched models, routing variants, orchestrator aliases, and mismatches", () => {
    assert.equal(classifyModelRouting({ model: "Gemini 4 Neon (High)", responseModel: "gemini-4-neon" }).kind, "matched");

    const variant = classifyModelRouting({ model: "Gemini 4 Neon (High)", responseModel: "gemini-4-neon-control" });
    assert.equal(variant.kind, "variant");
    assert.equal(variant.badge, "control");

    const shortVariant = classifyModelRouting({ model: "Gemini 4 Neon (High)", responseModel: "gemini-4-neon-a" });
    assert.equal(shortVariant.kind, "variant");
    assert.equal(shortVariant.badge, "-a");

    const orchAlias = classifyModelRouting({
      model: "Orchestrator (Argon)",
      responseModel: "gemini-pro-orchestrator-g1-pro",
    });
    assert.equal(orchAlias.kind, "matched");

    const workerAlias = classifyModelRouting({
      model: "Gemini 4 Hydrogen (Orchestrator)",
      modelEnum: 1669,
      responseModel: "gemini-flash-worker-agy",
    });
    assert.equal(workerAlias.kind, "matched");

    const mismatch = classifyModelRouting({ model: "Gemini 4 Neon (High)", responseModel: "claude-sonnet-5-5" });
    assert.equal(mismatch.kind, "mismatch");
    assert.equal(mismatch.badge, "异族");
  });

  it("detects cleared/dropped/missed cache anomalies and suppresses post-compaction resets", () => {
    const t0 = 1_796_000_000_000;
    const rows: RequestEventRow[] = [
      makeEvent({ id: "r1", timestampMs: t0, inputTokens: 2000, cacheReadTokens: 18000 }),
      makeEvent({ id: "r2", timestampMs: t0 + 15_000, inputTokens: 20000, cacheReadTokens: 0 }),
      makeEvent({ id: "r3", timestampMs: t0 + 30_000, inputTokens: 20000, cacheReadTokens: 0 }),
      makeEvent({ id: "r4", timestampMs: t0 + 45_000, inputTokens: 2000, cacheReadTokens: 18000 }),
      makeEvent({ id: "r5", timestampMs: t0 + 60_000, inputTokens: 17500, cacheReadTokens: 2500 }),
      // Compaction resets baseline cleanly: no anomaly flagged on r6
      makeEvent({ id: "r6", timestampMs: t0 + 75_000, inputTokens: 15000, cacheReadTokens: 0, compacted: true }),
    ];

    const anomalies = annotateCacheAnomalies(rows);
    assert.equal(anomalies.get("r2")?.kind, "cleared");
    assert.equal(anomalies.get("r3")?.kind, "missed");
    assert.equal(anomalies.get("r5")?.kind, "dropped");
    assert.equal(anomalies.has("r6"), false);
    assert.ok(describeCacheAnomaly(anomalies.get("r2"))?.includes("归零"));
  });

  it("annotates within-conversation routing switches and aggregates Image-2 flat & parent views", () => {
    const t0 = 1_796_000_000_000;
    const rows: RequestEventRow[] = [
      makeEvent({ id: "a1", timestampMs: t0, responseModel: "gemini-4-neon", inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 500 }),
      makeEvent({
        id: "a2",
        timestampMs: t0 + 10_000,
        responseModel: "gemini-4-neon-a",
        routingKind: "variant",
        routingBadge: "-a",
        status: "error",
        outputTokens: 0,
        inputTokens: 1200,
        cacheReadTokens: 0,
      }),
      makeEvent({
        id: "a3",
        timestampMs: t0 + 20_000,
        responseModel: "gemini-4-neon-control",
        routingKind: "variant",
        routingBadge: "control",
        inputTokens: 800,
        cacheReadTokens: 7200,
        outputTokens: 400,
      }),
    ];

    const switches = annotateModelRoutingSwitches(rows);
    assert.deepEqual(switches.get("a2"), { from: "gemini-4-neon", to: "gemini-4-neon-a" });
    assert.deepEqual(switches.get("a3"), { from: "gemini-4-neon-a", to: "gemini-4-neon-control" });

    const flat = summarizeResponseModelsFlat(rows);
    assert.equal(flat.length, 3);
    const variantA = flat.find((r) => r.responseModel === "gemini-4-neon-a");
    assert.equal(variantA?.requests, 1);
    assert.equal(variantA?.errorCount, 1);

    const grouped = summarizeParentModelsWithVariants(rows);
    assert.equal(grouped.length, 1);
    assert.equal(grouped[0].modelId, "gemini-4-neon");
    assert.equal(grouped[0].variantCount, 3);
    assert.equal(grouped[0].errorCount, 1);
  });
});

describe("pricing & formatting", () => {
  it("switches promo vs standard rates across 2026-12-01 and maps orchestrator roles", () => {
    const preCutoff = new Date("2026-11-25T12:00:00Z").getTime();
    const postCutoff = new Date("2026-12-05T12:00:00Z").getTime();

    assert.equal(
      resolveActiveRate({ model: "Gemini 4 Argon (High)", timestampMs: preCutoff }, undefined, { pricingMode: "promo" })?.input,
      2,
    );
    assert.equal(
      resolveActiveRate({ model: "Gemini 4 Argon (High)", timestampMs: postCutoff }, undefined, { pricingMode: "promo" })?.input,
      4,
    );
    assert.equal(
      resolveActiveRate({ model: "Gemini 4 Argon (High)", timestampMs: preCutoff }, undefined, { pricingMode: "standard" })?.input,
      4,
    );

    const cost = estimateCost(
      {
        model: "Orchestrator",
        role: "execution",
        inputTokens: 1_000_000,
        cacheReadTokens: 0,
        outputTokens: 0,
      },
      { pricingMode: "promo" },
    );
    assert.equal(cost, 1.5);

    const saved = estimateCacheSavingsUsd(
      [
        {
          model: "Gemini 4 Neon (High)",
          cacheReadTokens: 1_000_000,
        },
      ],
      { pricingMode: "promo" },
    );
    assert.equal(saved, 2.85);
  });

  it("formats kmb vs wan tokens, currencies, and zh durations", () => {
    assert.equal(formatTokens(1_300_000, "kmb"), "1.3M");
    assert.equal(formatTokens(25_000_000_000, "kmb"), "25B");
    assert.equal(formatTokens(1_300_000, "wan"), "130万");
    assert.equal(formatCurrency(1.21, "USD"), "$1.21");
    assert.equal(formatCurrency(10, "CNY"), "¥72.50");
    assert.equal(formatCurrency(1, "JPY"), "¥154");
    assert.equal(formatDurationZh(310_000), "5分10秒");
    assert.equal(formatDurationZh(16_000), "16秒");
    assert.equal(formatDurationZh(6300), "6.3秒");
  });

  it("formats speed trigger labels for header vs compact composer placements", () => {
    assert.equal(
      formatSpeedTriggerLabel(
        { requests: 0, latestTps: 150, avgTps: 140, routingKind: "matched", routingBadge: "" },
        "header",
      ),
      null,
    );
    assert.equal(
      formatSpeedTriggerLabel(
        { requests: 5, latestTps: 285.2, avgTps: 210, routingKind: "matched", routingBadge: "" },
        "header",
      ),
      "285.2 tok/s",
    );
    assert.equal(
      formatSpeedTriggerLabel(
        { requests: 5, latestTps: 285.2, avgTps: 210, routingKind: "matched", routingBadge: "" },
        "composer",
      ),
      "285/s",
    );
    assert.equal(
      formatSpeedTriggerLabel(
        { requests: 5, latestTps: null, avgTps: 150.4, routingKind: "variant", routingBadge: "-s" },
        "composer",
      ),
      "150/s·-s",
    );
    assert.equal(
      formatSpeedTriggerLabel(
        { requests: 3, latestTps: null, avgTps: 120.1, routingKind: "mismatch", routingBadge: "" },
        "header",
      ),
      "120.1 tok/s · 异族",
    );
    assert.equal(
      formatSpeedTriggerTitle({
        requests: 3,
        latestTps: 285.2,
        avgTps: 200,
        latestResponseModel: "gemini-4-neon-s",
        requestedModel: "Gemini 4 Neon",
      }),
      "会话统计 · 285.2 tok/s · gemini-4-neon-s",
    );
    assert.equal(formatComposerActionLabel(null), "AGY 统计");
    assert.equal(
      formatComposerActionLabel({ requests: 0, latestTps: 150, avgTps: 140, contextUsedPercent: 39.3 }),
      "AGY 统计",
    );
    assert.equal(
      formatComposerActionLabel({ requests: 5, latestTps: 171.3, avgTps: 150, contextUsedPercent: 39.3 }),
      "39% · 171/s",
    );
    assert.equal(
      formatComposerActionLabel({ requests: 5, latestTps: null, avgTps: 150.4, contextUsedPercent: null }),
      "150/s",
    );
    assert.equal(
      formatComposerActionLabel({ requests: 3, latestTps: null, avgTps: null, contextUsedPercent: 12.6 }),
      "13% · 3次",
    );
  });

  it("formats chart point readout with cache hit rate, index, and compaction/turn markers", () => {
    for (const formatter of [formatChartPointReadout, formatSessionStatsChartPointReadout]) {
      assert.deepEqual(
        formatter(
          {
            idx: 11,
            outputTokens: 3300,
            ttftMs: 1200,
            tps: 137.6,
            cacheHitPct: 92.1,
            compacted: true,
            turnStart: true,
            turnEnd: true,
          },
          { selected: true, tokenUnit: "kmb" },
        ),
        {
          indexText: "#12",
          outputText: "输出 3.3k",
          ttftText: "TTFT 1.2秒",
          speedText: "137.6 tok/s",
          cacheText: "缓存 92.1%",
          compacted: true,
          turnStart: true,
          turnEnd: true,
        },
      );

      assert.deepEqual(
        formatter(
          { outputTokens: 12000, ttftMs: null, tps: 98.4, cacheHitPct: 0 },
          { selected: true, tokenUnit: "wan" },
        ),
        {
          indexText: null,
          outputText: "输出 1.2万",
          ttftText: null,
          speedText: "98.4 tok/s",
          cacheText: "缓存 0.0%",
          compacted: false,
          turnStart: false,
          turnEnd: false,
        },
      );

      assert.deepEqual(
        formatter(
          { idx: 3, outputTokens: 800, ttftMs: 0, tps: null, cacheHitPct: 84.5 },
          { selected: true },
        ),
        {
          indexText: "#4",
          outputText: "输出 800",
          ttftText: null,
          speedText: null,
          cacheText: "缓存 84.5%",
          compacted: false,
          turnStart: false,
          turnEnd: false,
        },
      );

      assert.deepEqual(
        formatter(
          { idx: 7, outputTokens: 3300, ttftMs: 1200, tps: 137.6, cacheHitPct: null },
          { selected: true },
        ),
        {
          indexText: "#8",
          outputText: "输出 3.3k",
          ttftText: "TTFT 1.2秒",
          speedText: "137.6 tok/s",
          cacheText: null,
          compacted: false,
          turnStart: false,
          turnEnd: false,
        },
      );

      assert.deepEqual(
        formatter(
          { idx: 11, outputTokens: 3300, ttftMs: 1200, tps: 137.6, cacheHitPct: 92.1, compacted: true },
          { selected: false },
        ),
        {
          indexText: "#12",
          outputText: "输出 3.3k",
          ttftText: "TTFT 1.2秒",
          speedText: "137.6 tok/s",
          cacheText: "缓存 92.1%",
          compacted: true,
          turnStart: false,
          turnEnd: false,
        },
      );
    }
  });

  it("computes and steps sliding chart windows for browsing earlier session history", () => {
    for (const [resolveWin, stepWin] of [
      [resolveChartWindow, stepChartWindow],
      [resolveSessionStatsChartWindow, stepSessionStatsChartWindow],
    ] as const) {
      // Short series (<= 14): no navigation needed
      assert.deepEqual(resolveWin(10, 14, null), {
        start: 0,
        end: 10,
        canGoBack: false,
        canGoForward: false,
        isAtLatest: true,
      });

      // 31 points, default pinned to latest (indices 17..31)
      assert.deepEqual(resolveWin(31, 14, null), {
        start: 17,
        end: 31,
        canGoBack: true,
        canGoForward: false,
        isAtLatest: true,
      });

      // Step backward by 7: null -> 10 -> 3 -> 0
      const s1 = stepWin(31, 14, null, -1, 7);
      assert.equal(s1, 10);
      assert.deepEqual(resolveWin(31, 14, s1), {
        start: 10,
        end: 24,
        canGoBack: true,
        canGoForward: true,
        isAtLatest: false,
      });

      const s2 = stepWin(31, 14, s1, -1, 7);
      assert.equal(s2, 3);
      const s3 = stepWin(31, 14, s2, -1, 7);
      assert.equal(s3, 0);
      assert.deepEqual(resolveWin(31, 14, s3), {
        start: 0,
        end: 14,
        canGoBack: false,
        canGoForward: true,
        isAtLatest: false,
      });

      // Stepping forward from 10 by 7 reaches maxStart=17 and snaps back to null (latest)
      assert.equal(stepWin(31, 14, 10, 1, 7), null);

      // New live points arriving while pinned keep the viewport anchored on the same earlier indices
      assert.deepEqual(resolveWin(36, 14, 10), {
        start: 10,
        end: 24,
        canGoBack: true,
        canGoForward: true,
        isAtLatest: false,
      });
    }
  });
});

describe("withReadOnlySqlite", () => {
  function createMockSqlite() {
    const calls: Array<{ target: string; options: unknown }> = [];
    class MockDatabaseSync {
      constructor(target: string, options?: unknown) {
        calls.push({ target, options });
      }
      prepare() {
        return { get: () => ({ schema_version: 1 }) };
      }
      exec() {
        /* noop */
      }
      close() {
        /* noop */
      }
    }
    return {
      calls,
      sqlite: { DatabaseSync: MockDatabaseSync } as unknown as Parameters<typeof withReadOnlySqlite>[0],
    };
  }

  it("opens closed DBs immutably, live WAL+SHM DBs directly read-only, and oversized orphan WAL DBs immutably", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-tel-wal-test-"));
    try {
      // 1. Closed DB (no -wal)
      const closedDb = join(dir, "closed.db");
      writeFileSync(closedDb, "1234567890");
      const mockClosed = createMockSqlite();
      const closedRes = withReadOnlySqlite(mockClosed.sqlite, closedDb, (_db, stamp) => ({ stamp }));
      assert.ok(closedRes);
      assert.ok(closedRes.stamp.endsWith("|"));
      assert.deepEqual(mockClosed.calls, [
        { target: `${pathToFileURL(closedDb).href}?mode=ro&immutable=1`, options: { readOnly: true } },
      ]);
      assert.equal(existsSync(`${closedDb}-wal`), false);
      assert.equal(existsSync(`${closedDb}-shm`), false);

      // 2. Live WAL + SHM DB exceeding maxStageBytes -> direct read-only with timeout, no staging
      const liveDb = join(dir, "live.db");
      writeFileSync(liveDb, "1234567890");
      writeFileSync(`${liveDb}-wal`, "wal-payload");
      writeFileSync(`${liveDb}-shm`, "shm-index");
      const mockLive = createMockSqlite();
      const liveRes = withReadOnlySqlite(
        mockLive.sqlite,
        liveDb,
        (_db, stamp) => ({ stamp }),
        { maxStageBytes: 4 },
      );
      assert.ok(liveRes);
      assert.match(liveRes.stamp, /^.+:.+\|.+:.+$/);
      assert.deepEqual(mockLive.calls, [
        { target: liveDb, options: { readOnly: true, timeout: 1000 } },
      ]);

      // 3. Orphan WAL DB (no -shm) exceeding maxStageBytes -> falls back to immutable without creating -shm
      const orphanDb = join(dir, "orphan.db");
      writeFileSync(orphanDb, "1234567890");
      writeFileSync(`${orphanDb}-wal`, "wal-payload");
      const mockOrphan = createMockSqlite();
      const orphanRes = withReadOnlySqlite(
        mockOrphan.sqlite,
        orphanDb,
        (_db, stamp) => ({ stamp }),
        { maxStageBytes: 4 },
      );
      assert.ok(orphanRes);
      assert.match(orphanRes.stamp, /^.+:.+\|.+:.+$/);
      assert.equal(existsSync(`${orphanDb}-shm`), false);
      assert.deepEqual(mockOrphan.calls, [
        { target: `${pathToFileURL(orphanDb).href}?mode=ro&immutable=1`, options: { readOnly: true } },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function makeSessionSnapshot(
  agentId: string,
  conversationId: string,
  updatedAtMs: number,
  requests = 5,
): SessionTelemetrySnapshot {
  return {
    agentId,
    conversationId,
    provider: "antigravity",
    providerLabel: "AGY",
    telemetryTier: "full",
    supportsDashboard: true,
    source: "cli",
    turnCount: 1,
    stepCount: 5,
    requestedModel: "Gemini 4 Neon",
    latestResponseModel: "gemini-4-neon-s",
    routingKind: "matched",
    routingBadge: "",
    variantSwitched: false,
    distinctResponseModels: ["gemini-4-neon-s"],
    totalTokens: 1000,
    inputTokens: 200,
    cacheReadTokens: 600,
    outputTokens: 200,
    thinkingTokens: 100,
    responseTokens: 100,
    cacheHitPct: 75,
    costUsd: 0.01,
    cacheSavingsUsd: 0.02,
    avgTps: 150,
    peakTps: 200,
    latestTps: 160,
    latestTpsMode: "stream",
    latestOutputTokens: 100,
    latestTtftMs: 500,
    latestRetries: 0,
    recentSeries: [],
    requests,
    successCount: requests,
    errorCount: 0,
    retryCount: 0,
    toolCount: 1,
    modelTimeMs: 1000,
    toolTimeMs: 200,
    avgTtftMs: 500,
    p50TtftMs: 500,
    p90TtftMs: 500,
    latestEffort: "",
    byEffort: [],
    byResponseModel: [],
    context: null,
    subagents: null,
    lastActivityMs: updatedAtMs,
    updatedAtMs,
  };
}

describe("telemetry-store", () => {
  it("switches resolved session when changing workspaces via visible-agent mount lifecycle", () => {
    const store = new TelemetryStore();
    const snapA = makeSessionSnapshot("agent-a", "conv-a", 1000);
    const snapB = makeSessionSnapshot("agent-b", "conv-b", 900);
    const composerObj = { context: "agent" };

    store.trackAgent("agent-a");
    store.trackAgent("agent-b");
    store.setSession("agent-a", snapA);
    store.setSession("agent-b", snapB);

    store.mountVisibleAgent("agent-a");
    assert.equal(store.resolveComposerSession(composerObj)?.conversationId, "conv-a");

    store.unmountVisibleAgent("agent-a");
    store.mountVisibleAgent("agent-b");
    assert.equal(store.resolveComposerSession(composerObj)?.conversationId, "conv-b");
  });

  it("matches exact split-pane composers when multiple Antigravity agents are visible", () => {
    const store = new TelemetryStore();
    const snapLeft = makeSessionSnapshot("agent-left", "conv-left", 1000);
    const snapRight = makeSessionSnapshot("agent-right", "conv-right", 2000);
    const composerLeft = { id: "composer-left" };
    const composerRight = { id: "composer-right" };

    store.trackAgent("agent-left");
    store.trackAgent("agent-right");
    store.setSession("agent-left", snapLeft);
    store.setSession("agent-right", snapRight);

    store.mountVisibleAgent("agent-left");
    store.mountVisibleAgent("agent-right");

    const getComposers = (agentId: string) =>
      agentId === "agent-left" ? [composerLeft] : agentId === "agent-right" ? [composerRight] : [];

    assert.equal(store.resolveComposerSession(composerLeft, getComposers)?.conversationId, "conv-left");
    assert.equal(store.resolveComposerSession(composerRight, getComposers)?.conversationId, "conv-right");
  });

  it("returns null instead of leaking another workspace when a newly visible Antigravity agent has no snapshot yet", () => {
    const store = new TelemetryStore();
    const snapOther = makeSessionSnapshot("agent-other", "conv-other", 5000);
    const composerNew = { id: "composer-new" };

    store.trackAgent("agent-other");
    store.setSession("agent-other", snapOther);
    store.setLastFocusedAgent("agent-other");

    store.trackAgent("agent-new");
    store.mountVisibleAgent("agent-new");

    assert.equal(
      store.resolveComposerSession(composerNew, (id) => (id === "agent-new" ? [composerNew] : [])),
      null,
    );

    // Even when composer lookup is unavailable, visibleAgy points to agent-new (not agent-other)
    assert.equal(store.resolveComposerSession(composerNew), null);
  });

  it("falls back to getLastFocusedSession when no visibleAgents are tracked", () => {
    const store = new TelemetryStore();
    const snapOlder = makeSessionSnapshot("agent-1", "conv-1", 1000);
    const snapNewer = makeSessionSnapshot("agent-2", "conv-2", 2000);

    store.trackAgent("agent-1");
    store.trackAgent("agent-2");
    store.setSession("agent-1", snapOlder);
    store.setSession("agent-2", snapNewer);
    store.setLastFocusedAgent("agent-1");

    assert.equal(store.resolveComposerSession({})?.conversationId, "conv-1");

    store.deleteSession("agent-1");
    assert.equal(store.resolveComposerSession({})?.conversationId, "conv-2");
  });

  it("matches a streaming non-AGY composer by fingerprint or lockedAgentId instead of leaking another provider", () => {
    const store = new TelemetryStore();
    const ompSnap = {
      ...makeSessionSnapshot("agent-omp", "conv-omp", 5000),
      provider: "omp",
      providerLabel: "OMP",
    };
    const devinSnap = {
      ...makeSessionSnapshot("agent-devin", "conv-devin", 3000),
      provider: "devin-acp",
      providerLabel: "Devin",
    };

    store.trackAgentsBatch(["agent-omp", "agent-devin"]);
    store.setSessionsBatch([
      ["agent-omp", ompSnap],
      ["agent-devin", devinSnap],
    ]);

    const staleDevinComposer = {
      context: "agent",
      prompt: "",
      agent: {
        provider: "devin-acp",
        model: "fusion",
        mode: "bypass",
        thinking: "high",
        options: { preset: "standard" },
        metadata: {},
      },
    };
    const freshDevinComposer = {
      context: "agent",
      prompt: "still typing",
      agent: {
        provider: "devin-acp",
        model: "fusion",
        mode: "bypass",
        thinking: "high",
        options: { preset: "standard" },
        metadata: {},
      },
    };
    const freshOmpComposer = {
      context: "agent",
      prompt: "",
      agent: {
        provider: "omp",
        model: "combo/gpt-6.3-astra",
        mode: null,
        thinking: "max",
        options: {},
        metadata: {},
      },
    };

    const getComposers = (id: string) =>
      id === "agent-omp" ? [freshOmpComposer] : id === "agent-devin" ? [freshDevinComposer] : [];

    // Reference differs from freshDevinComposer (simulating live streaming tick), yet resolves to Devin (not OMP)
    assert.equal(store.resolveComposerSession(staleDevinComposer, getComposers)?.conversationId, "conv-devin");

    // When two Devin agents share identical config, lockedAgentId breaks the tie without leaking OMP
    const devinSnap2 = {
      ...makeSessionSnapshot("agent-devin-2", "conv-devin-2", 6000),
      provider: "devin-acp",
      providerLabel: "Devin",
    };
    store.trackAgent("agent-devin-2");
    store.setSession("agent-devin-2", devinSnap2);
    const getAmbiguousComposers = (id: string) =>
      id === "agent-omp"
        ? [freshOmpComposer]
        : id === "agent-devin" || id === "agent-devin-2"
          ? [{ ...freshDevinComposer }]
          : [];

    assert.equal(
      store.resolveComposerSession(staleDevinComposer, getAmbiguousComposers, "agent-devin")?.conversationId,
      "conv-devin",
    );
    // Without lockedAgentId and with ambiguous Devin composers, returns null instead of leaking OMP
    assert.equal(store.resolveComposerSession(staleDevinComposer, getAmbiguousComposers, null), null);
  });

  it("never falls back to another provider's session when getComposers cannot match a composer", () => {
    const store = new TelemetryStore();
    const ompSnap = {
      ...makeSessionSnapshot("agent-omp", "conv-omp", 9000),
      provider: "omp",
      providerLabel: "OMP",
    };
    store.trackAgent("agent-omp");
    store.setSession("agent-omp", ompSnap);

    const brandNewDevinComposer = {
      context: "agent",
      prompt: "",
      agent: {
        provider: "devin-acp",
        model: "fusion",
        mode: null,
        thinking: null,
        options: {},
        metadata: {},
      },
    };

    assert.equal(
      store.resolveComposerSession(brandNewDevinComposer, () => []),
      null,
    );
    // Even without getComposers, provider mismatch guard prevents OMP leaking into Devin
    assert.equal(store.resolveComposerSession(brandNewDevinComposer), null);
  });

  it("disambiguates identical non-AGY composers using active status and visible tab tracking", () => {
    const store = new TelemetryStore();
    const idleSnap = {
      ...makeSessionSnapshot("806e2a0a-3280-4263-9f9c-b1496802a72b", "806e2a0a-3280-4263-9f9c-b1496802a72b", 5000),
      provider: "lumencortex",
      providerLabel: "LumenCortex",
    };
    const closedSnap = {
      ...makeSessionSnapshot("b79f5c39-6370-4b60-a7b0-7b88b786fff5", "b79f5c39-6370-4b60-a7b0-7b88b786fff5", 3000),
      provider: "lumencortex",
      providerLabel: "LumenCortex",
    };
    const otherLcSnap = {
      ...makeSessionSnapshot("54be93d5-2870-47e6-8067-3c2722ac4338", "54be93d5-2870-47e6-8067-3c2722ac4338", 2000),
      provider: "lumencortex",
      providerLabel: "LumenCortex",
    };

    store.trackAgentsBatch([
      { id: idleSnap.agentId, provider: "lumencortex", status: "idle" },
      { id: closedSnap.agentId, provider: "lumencortex", status: "closed" },
      { id: otherLcSnap.agentId, provider: "lumencortex", status: "closed" },
    ]);
    store.setSessionsBatch([
      [idleSnap.agentId, idleSnap],
      [closedSnap.agentId, closedSnap],
      [otherLcSnap.agentId, otherLcSnap],
    ]);

    const sharedComposer = {
      context: "agent",
      prompt: "",
      agent: {
        provider: "lumencortex",
        model: "local/deepseek-v4.1-flash",
        mode: "full",
        thinking: "max",
        options: { auto_accept: true },
        metadata: {},
      },
    };
    const otherLcComposer = {
      context: "agent",
      prompt: "",
      agent: {
        provider: "lumencortex",
        model: "local-anthropic/claude-sonnet-5-6",
        mode: "full",
        thinking: "xhigh",
        options: { auto_accept: true },
        metadata: {},
      },
    };

    // Simulate non-identical object references returned by client.composers({ agentId })
    const getComposers = (id: string) =>
      id === idleSnap.agentId || id === closedSnap.agentId
        ? [{ ...sharedComposer }]
        : id === otherLcSnap.agentId
          ? [{ ...otherLcComposer }]
          : [];

    // 1. Even before visible tab tracking mounts, live (idle) agent wins over closed duplicate
    assert.equal(store.resolveComposerAgentId({ ...sharedComposer }, getComposers, null), idleSnap.agentId);

    // 2. When the user explicitly opens the closed agent's tab, visible tab tracking resolves to the closed agent
    store.mountVisibleAgent(closedSnap.agentId);
    assert.equal(store.resolveComposerAgentId({ ...sharedComposer }, getComposers, null), closedSnap.agentId);
    store.unmountVisibleAgent(closedSnap.agentId);

    // 3. When two idle agents share identical config in different workspaces, visible tab tracking resolves the mounted one
    store.trackAgent(closedSnap.agentId, { provider: "lumencortex", status: "idle" });
    assert.equal(store.resolveComposerAgentId({ ...sharedComposer }, getComposers, null), null);
    store.mountVisibleAgent(idleSnap.agentId);
    assert.equal(store.resolveComposerAgentId({ ...sharedComposer }, getComposers, null), idleSnap.agentId);

    // 4. Even if client.composers({ agentId }) returns [] for the visible agent, a single compatible visible tab resolves cleanly
    assert.equal(store.resolveComposerAgentId({ ...sharedComposer }, () => [], null), idleSnap.agentId);

    // 5. Cross-provider composer must STILL NOT match the visible lumencortex agent when getComposers returns []
    const ompComposer = {
      context: "agent",
      prompt: "",
      agent: {
        provider: "omp",
        model: "local/combo/gpt-6.3-astra",
        mode: "full",
        thinking: "max",
        options: {},
        metadata: {},
      },
    };
    assert.equal(store.resolveComposerAgentId(ompComposer, () => [], null), null);

    // 6. Split pane with two identical visible agents returns null without lockedAgentId (no blind guessing)
    store.mountVisibleAgent(closedSnap.agentId);
    assert.equal(store.resolveComposerAgentId({ ...sharedComposer }, () => [], null), null);
  });

  it("never leaks an old same-provider session when switching to a brand-new visible agent before knownAgents catches up", () => {
    const store = new TelemetryStore();
    const oldSnap = {
      ...makeSessionSnapshot("806e2a0a-3280-4263-9f9c-b1496802a72b", "806e2a0a-3280-4263-9f9c-b1496802a72b", 5000),
      provider: "lumencortex",
      providerLabel: "LumenCortex",
    };
    const sharedComposer = {
      context: "agent",
      prompt: "",
      agent: {
        provider: "lumencortex",
        model: "local/deepseek-v4.1-flash",
        mode: "full",
        thinking: "max",
        options: { auto_accept: true },
        metadata: {},
      },
    };

    store.trackAgent(oldSnap.agentId, { provider: "lumencortex", status: "idle" });
    store.setSession(oldSnap.agentId, oldSnap);

    // User switches to brand-new agent 9390c58e (step 1 thinking, not yet in knownAgents)
    const newId = "9390c58e-26aa-41bc-b2ae-480c42ac8fa3";
    store.mountVisibleAgent(newId);

    const getComposersWithNew = (id: string) =>
      id === oldSnap.agentId || id === newId ? [{ ...sharedComposer }] : [];
    const getComposersWithoutNew = (id: string) =>
      id === oldSnap.agentId ? [{ ...sharedComposer }] : [];

    // When getComposers knows newId, resolve directly to newId even with stale lockedAgentId = oldSnap.agentId
    assert.equal(
      store.resolveComposerAgentId({ ...sharedComposer }, getComposersWithNew, oldSnap.agentId),
      newId,
    );
    // When getComposers does not return newId yet, return null instead of falling through to oldSnap
    assert.equal(
      store.resolveComposerAgentId({ ...sharedComposer }, getComposersWithoutNew, oldSnap.agentId),
      null,
    );
  });

  it("rejects stale lockedAgentId and provider-only fallback when metadata agentId, nonce, or model contradicts the composer", () => {
    const store = new TelemetryStore();
    const oldId = "806e2a0a-3280-4263-9f9c-b1496802a72b";
    const newId = "9390c58e-26aa-41bc-b2ae-480c42ac8fa3";
    store.trackAgent(oldId, { provider: "lumencortex", status: "idle" });
    store.setSession(oldId, {
      ...makeSessionSnapshot(oldId, oldId, 5000),
      provider: "lumencortex",
      providerLabel: "LumenCortex",
    });

    const oldStampedComposer = {
      context: "agent",
      prompt: "",
      agent: {
        provider: "lumencortex",
        model: "local/deepseek-v4.1-flash",
        mode: "full",
        thinking: "max",
        options: { auto_accept: true },
        metadata: { "paseo-telemetry.agentId": oldId },
      },
    };
    const newUnstampedComposer = {
      context: "agent",
      prompt: "",
      agent: {
        provider: "lumencortex",
        model: "local/deepseek-v4.1-flash",
        mode: "full",
        thinking: "max",
        options: { auto_accept: true },
        metadata: {},
      },
    };
    const newStampedComposer = {
      context: "agent",
      prompt: "",
      agent: {
        provider: "lumencortex",
        model: "local/deepseek-v4.1-flash",
        mode: "full",
        thinking: "max",
        options: { auto_accept: true },
        metadata: { "paseo-telemetry.agentId": newId },
      },
    };
    const diffModelComposer = {
      context: "agent",
      prompt: "",
      agent: {
        provider: "lumencortex",
        model: "local-anthropic/claude-sonnet-5-6",
        mode: "full",
        thinking: "xhigh",
        options: { auto_accept: true },
        metadata: {},
      },
    };

    const getOnlyOld = (id: string) => (id === oldId ? [{ ...oldStampedComposer }] : []);

    // Unstamped new session must NOT match stamped old session via lockedAgentId or provider-only fallback
    assert.equal(store.resolveComposerAgentId(newUnstampedComposer, getOnlyOld, oldId), null);
    // Different-model same-provider session must NOT match old session
    assert.equal(store.resolveComposerAgentId(diffModelComposer, getOnlyOld, oldId), null);

    // Even when BOTH tabs are mounted in background and new session is still unstamped, old stamped session is rejected
    store.trackAgent(newId, { provider: "lumencortex", status: "running" });
    store.mountVisibleAgent(oldId);
    store.mountVisibleAgent(newId);
    const getOldStampedNewUnstamped = (id: string) =>
      id === oldId ? [{ ...oldStampedComposer }] : id === newId ? [{ ...newUnstampedComposer }] : [];
    assert.equal(store.resolveComposerAgentId(newUnstampedComposer, getOldStampedNewUnstamped, oldId), newId);

    // Once new session is stamped too, metadata agentId wins directly regardless of lockedAgentId
    const getBoth = (id: string) =>
      id === oldId ? [{ ...oldStampedComposer }] : id === newId ? [{ ...newStampedComposer }] : [];
    assert.equal(store.resolveComposerAgentId(newStampedComposer, getBoth, oldId), newId);
    assert.equal(store.resolveComposerAgentId(oldStampedComposer, getBoth, newId), oldId);
  });

  it("stamps paseo-telemetry.agentId on active non-AGY agents once during session telemetry batch polling and skips closed or already-stamped agents", async () => {
    const writes: Array<{ id: string; patch: Record<string, unknown> }> = [];
    const agents: Record<string, any> = {
      "lc-running": {
        id: "lc-running",
        provider: "lumencortex",
        status: "running",
        archivedAt: null,
        model: "local/deepseek-v4.1-flash",
        metadata: {},
        lastUsage: null,
      },
      "lc-idle": {
        id: "lc-idle",
        provider: "lumencortex",
        status: "idle",
        archivedAt: null,
        model: "local/deepseek-v4.1-flash",
        metadata: {},
        lastUsage: null,
      },
      "lc-closed": {
        id: "lc-closed",
        provider: "lumencortex",
        status: "closed",
        archivedAt: null,
        model: "local/deepseek-v4.1-flash",
        metadata: {},
        lastUsage: null,
      },
      "agy-stamped": {
        id: "agy-stamped",
        provider: "antigravity",
        status: "idle",
        archivedAt: null,
        model: "gemini-4-neon",
        metadata: { "antigravity-accounts.agentId": "agy-stamped" },
        lastUsage: null,
      },
    };
    const fakeContext = {
      paseo: {
        agents: {
          ref(id: string) {
            return {
              current: () => agents[id] ?? null,
              refresh: async () => (agents[id] ? { agent: agents[id] } : null),
              setMetadata: async (patch: Record<string, unknown>) => {
                writes.push({ id, patch });
                if (agents[id]) {
                  agents[id].metadata = { ...agents[id].metadata, ...patch };
                }
              },
            };
          },
        },
      },
    };

    clearTelemetryAgentIdStamps();
    const ids = ["lc-running", "lc-idle", "lc-closed", "agy-stamped"];
    try {
      await resolveSessionTelemetryBatch(ids, "promo", fakeContext as never);
      await new Promise((r) => setTimeout(r, 20));

      assert.deepEqual(
        writes.sort((a, b) => a.id.localeCompare(b.id)),
        [
          { id: "lc-idle", patch: { "paseo-telemetry.agentId": "lc-idle" } },
          { id: "lc-running", patch: { "paseo-telemetry.agentId": "lc-running" } },
        ],
      );

      // Second poll must not re-write metadata for already-stamped agents
      const countAfterFirst = writes.length;
      await resolveSessionTelemetryBatch(ids, "promo", fakeContext as never);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(writes.length, countAfterFirst);
    } finally {
      clearTelemetryAgentIdStamps();
    }
  });

  it("prefers the last non-compactor response model in adapter snapshots", () => {
    const snap = buildProviderTelemetrySnapshot({
      agentId: "devin-1",
      conversationId: "devin-conv-1",
      provider: "devin-acp",
      source: "cli",
      telemetryTier: "full",
      requestedModel: "fusion",
      turnCount: 2,
      stepCount: 3,
      toolCount: 0,
      toolTimeMs: null,
      pricingMode: "promo",
      generations: [
        {
          id: "g1",
          timestampMs: 1000,
          requestedModel: "fusion",
          responseModel: "claude-opus-5-5-high",
          inputTokens: 1000,
          cacheReadTokens: 0,
          outputTokens: 200,
          thinkingTokens: 50,
          durationMs: 2000,
        },
        {
          id: "g2",
          timestampMs: 2000,
          requestedModel: "fusion",
          responseModel: "compactor",
          inputTokens: 500,
          cacheReadTokens: 0,
          outputTokens: 100,
          thinkingTokens: 0,
          durationMs: 1000,
        },
        {
          id: "g3",
          timestampMs: 3000,
          requestedModel: "fusion",
          responseModel: "claude-opus-5-5-high",
          inputTokens: 1200,
          cacheReadTokens: 400,
          outputTokens: 300,
          thinkingTokens: 80,
          durationMs: 2500,
        },
      ],
    });
    assert.equal(snap.latestResponseModel, "claude-opus-5-5-high");
  });

  it("batches trackAgentsBatch, setSessionsBatch, setWorkspaceActiveAgentsBatch, and deleteSessionsBatch into single emits", () => {
    const store = new TelemetryStore();
    let emits = 0;
    const unsub = store.subscribe(() => {
      emits += 1;
    });

    store.trackAgentsBatch(["a1", "a2", "a3"]);
    assert.equal(emits, 1);
    store.trackAgentsBatch(["a1", "a2"]);
    assert.equal(emits, 1);

    const s1 = makeSessionSnapshot("a1", "c1", 100);
    const s2 = makeSessionSnapshot("a2", "c2", 200);
    store.setSessionsBatch([
      ["a1", s1],
      ["a2", s2],
      ["a3", null],
    ]);
    assert.equal(emits, 2);

    store.setSessionsBatch([
      ["a1", makeSessionSnapshot("a1", "c1", 100)],
      ["a2", makeSessionSnapshot("a2", "c2", 200)],
    ]);
    assert.equal(emits, 2);

    store.setWorkspaceActiveAgentsBatch([
      ["ws-1", "a1"],
      ["ws-2", "a2"],
    ]);
    assert.equal(emits, 3);
    assert.equal(store.getWorkspaceActiveAgent("ws-1"), "a1");
    assert.equal(store.getWorkspaceActiveAgent("ws-2"), "a2");

    store.setWorkspaceActiveAgentsBatch([["ws-1", "a1"]], ["ws-2"]);
    assert.equal(emits, 4);
    assert.equal(store.getWorkspaceActiveAgent("ws-2"), null);

    store.deleteSessionsBatch(["a1", "a2", "a3"]);
    assert.equal(emits, 5);
    assert.equal(store.getSession("a1"), undefined);

    unsub();
  });

  it("guards emit() against re-entrant subscriber feedback without stack overflow", () => {
    const store = new TelemetryStore();
    let calls = 0;
    const unsub = store.subscribe(() => {
      calls += 1;
      store.setLastFocusedAgent(calls % 2 === 0 ? "agent-a" : "agent-b");
    });

    store.setLastFocusedAgent("agent-a");
    assert.ok(calls >= 1 && calls <= 8);

    unsub();
  });
});

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

describe("observe-agents", () => {
  it("handles multi-workspace cold-start snapshot without stack overflow and skips workspaceLayout watchers in composer mode", async () => {
    const { telemetryStore } = await import("../client/store");
    telemetryStore.clear();

    const batchCalls: string[][] = [];
    let workspaceLayoutCalls = 0;
    let snapshotDelivered = false;

    const mockClient = {
      async rpc(def: { id?: string }, input: any) {
        if (def === sessionTelemetryBatchRpc) {
          batchCalls.push([...input.agentIds]);
          return {
            sessions: {
              "agent-1": makeSessionSnapshot("agent-1", "conv-1", 100),
              "agent-2": makeSessionSnapshot("agent-2", "conv-2", 200),
              "agent-3": makeSessionSnapshot("agent-3", "conv-3", 300),
            },
          };
        }
        return {
          status: "ready",
          values: {
            currency: "USD",
            tokenUnit: "kmb",
            pricingMode: "promo",
            includeDesktopApp: true,
            showSpeedPill: true,
            speedPillPlacement: "composer",
            showContextPill: false,
          },
        };
      },
      paseo: {
        agents: {
          async list() {
            return {
              subscription: {
                subscribe(handlers: {
                  snapshot: (evt: { entries: Array<{ agent: any }> }) => void;
                  update: (msg: any) => void;
                  error: () => void;
                }) {
                  handlers.snapshot({
                    entries: [
                      { agent: { id: "agent-1", workspaceId: "ws-1", provider: "antigravity", status: "running" } },
                      { agent: { id: "agent-2", workspaceId: "ws-2", provider: "codex", status: "running" } },
                      { agent: { id: "agent-3", workspaceId: "ws-3", provider: "claude", status: "idle" } },
                    ],
                  });
                  snapshotDelivered = true;
                  return () => {};
                },
                async release() {},
              },
            };
          },
        },
      },
      workspaceLayout() {
        workspaceLayoutCalls += 1;
        return {
          get() {
            return { tabs: [], panes: [], focusedTabId: null };
          },
          subscribe() {
            return () => {};
          },
        };
      },
      addComposerPill() {
        return { update() {}, remove() {} };
      },
      addHeaderButton() {
        return { update() {}, remove() {} };
      },
    } as unknown as PluginClientContext;

    const DummyPopover = () => null;
    const stop = observeAgents(mockClient, {
      SessionStatsPopover: DummyPopover,
      ContextBreakdownPopover: DummyPopover,
    });

    try {
      await flushMicrotasks(12);
      assert.equal(snapshotDelivered, true);
      assert.equal(workspaceLayoutCalls, 0);
      assert.equal(batchCalls.length, 1);
      assert.deepEqual(batchCalls[0], ["agent-1", "agent-2", "agent-3"]);
      assert.equal(telemetryStore.getSession("agent-1")?.conversationId, "conv-1");
      assert.equal(telemetryStore.getSession("agent-2")?.conversationId, "conv-2");
      assert.equal(telemetryStore.getSession("agent-3")?.conversationId, "conv-3");
    } finally {
      stop();
      telemetryStore.clear();
    }
  });

  it("registers an invisible addComposerPillItem tracker and propagates agent status updates into telemetryStore", async () => {
    const { telemetryStore } = await import("../client/store");
    telemetryStore.clear();

    let registeredTracker: { id: string; Component: (props: any) => any } | null = null;
    let trackerRemoved = false;
    let pushUpdate: ((msg: any) => void) | null = null;

    const mockClient = {
      async rpc(def: { id?: string }) {
        if (def === sessionTelemetryBatchRpc) {
          return {
            sessions: {
              "lc-idle": {
                ...makeSessionSnapshot("lc-idle", "lc-idle", 2000),
                provider: "lumencortex",
                providerLabel: "LumenCortex",
              },
              "lc-closed": {
                ...makeSessionSnapshot("lc-closed", "lc-closed", 1000),
                provider: "lumencortex",
                providerLabel: "LumenCortex",
              },
            },
          };
        }
        return {
          status: "ready",
          values: {
            currency: "USD",
            tokenUnit: "kmb",
            pricingMode: "promo",
            includeDesktopApp: true,
            showSpeedPill: true,
            speedPillPlacement: "composer",
            showContextPill: false,
          },
        };
      },
      paseo: {
        agents: {
          async list() {
            return {
              subscription: {
                subscribe(handlers: {
                  snapshot: (evt: { entries: Array<{ agent: any }> }) => void;
                  update: (msg: any) => void;
                }) {
                  pushUpdate = handlers.update;
                  handlers.snapshot({
                    entries: [
                      { agent: { id: "lc-idle", workspaceId: "ws-1", provider: "lumencortex", status: "idle" } },
                      { agent: { id: "lc-closed", workspaceId: "ws-2", provider: "lumencortex", status: "closed" } },
                    ],
                  });
                  return () => {};
                },
                async release() {},
              },
            };
          },
        },
      },
      addComposerPill() {
        return { update() {}, remove() {} };
      },
      addComposerPillItem(contrib: { id: string; Component: (props: any) => any }) {
        registeredTracker = contrib;
        return () => {
          trackerRemoved = true;
        };
      },
      addHeaderButton() {
        return { update() {}, remove() {} };
      },
    } as unknown as PluginClientContext;

    const DummyPopover = () => null;
    const stop = observeAgents(mockClient, {
      SessionStatsPopover: DummyPopover,
      ContextBreakdownPopover: DummyPopover,
    });

    try {
      await flushMicrotasks(12);
      assert.ok(registeredTracker, "expected observeAgents to register addComposerPillItem visibility tracker");

      const sharedComposer = {
        context: "agent",
        prompt: "",
        agent: {
          provider: "lumencortex",
          model: "local/deepseek-v4.1-flash",
          mode: "full",
          thinking: "max",
          options: { auto_accept: true },
          metadata: {},
        },
      };
      const getComposers = (id: string) =>
        id === "lc-idle" || id === "lc-closed" ? [{ ...sharedComposer }] : [];

      // Status metadata from snapshot lets lc-idle resolve over lc-closed immediately
      assert.equal(telemetryStore.resolveComposerAgentId({ ...sharedComposer }, getComposers, null), "lc-idle");

      // Status transitions delivered via agent_update also update store metadata
      pushUpdate!({
        type: "agent_update",
        payload: {
          kind: "upsert",
          agent: { id: "lc-idle", workspaceId: "ws-1", provider: "lumencortex", status: "closed" },
        },
      });
      pushUpdate!({
        type: "agent_update",
        payload: {
          kind: "upsert",
          agent: { id: "lc-closed", workspaceId: "ws-2", provider: "lumencortex", status: "idle" },
        },
      });
      assert.equal(telemetryStore.resolveComposerAgentId({ ...sharedComposer }, getComposers, null), "lc-closed");
    } finally {
      stop();
      assert.equal(trackerRemoved, true);
      telemetryStore.clear();
    }
  });

  it("populates workspaceActiveAgents and registers header buttons across multiple workspaces when speedPillPlacement is header", async () => {
    const { telemetryStore } = await import("../client/store");
    telemetryStore.clear();

    const headerButtonsAdded: string[] = [];

    const mockClient = {
      async rpc(def: { id?: string }, input: any) {
        if (def === sessionTelemetryBatchRpc) {
          return {
            sessions: {
              "agent-1": makeSessionSnapshot("agent-1", "conv-1", 100),
              "agent-2": makeSessionSnapshot("agent-2", "conv-2", 200),
              "agent-3": makeSessionSnapshot("agent-3", "conv-3", 300),
            },
          };
        }
        return {
          status: "ready",
          values: {
            currency: "USD",
            tokenUnit: "kmb",
            pricingMode: "promo",
            includeDesktopApp: true,
            showSpeedPill: true,
            speedPillPlacement: "header",
            showContextPill: false,
          },
        };
      },
      paseo: {
        agents: {
          async list() {
            return {
              subscription: {
                subscribe(handlers: {
                  snapshot: (evt: { entries: Array<{ agent: any }> }) => void;
                }) {
                  handlers.snapshot({
                    entries: [
                      { agent: { id: "agent-1", workspaceId: "ws-1", provider: "antigravity", status: "running" } },
                      { agent: { id: "agent-2", workspaceId: "ws-2", provider: "codex", status: "running" } },
                      { agent: { id: "agent-3", workspaceId: "ws-3", provider: "claude", status: "running" } },
                    ],
                  });
                  return () => {};
                },
                async release() {},
              },
            };
          },
        },
      },
      workspaceLayout() {
        return {
          get() {
            return { tabs: [], panes: [], focusedTabId: null };
          },
          subscribe() {
            return () => {};
          },
        };
      },
      addComposerPill() {
        return { update() {}, remove() {} };
      },
      addHeaderButton(contrib: { workspaceId: string }) {
        headerButtonsAdded.push(contrib.workspaceId);
        return { update() {}, remove() {} };
      },
    } as unknown as PluginClientContext;

    const DummyPopover = () => null;
    const stop = observeAgents(mockClient, {
      SessionStatsPopover: DummyPopover,
      ContextBreakdownPopover: DummyPopover,
    });

    try {
      await flushMicrotasks(12);
      assert.equal(telemetryStore.getWorkspaceActiveAgent("ws-1"), "agent-1");
      assert.equal(telemetryStore.getWorkspaceActiveAgent("ws-2"), "agent-2");
      assert.equal(telemetryStore.getWorkspaceActiveAgent("ws-3"), "agent-3");
      assert.deepEqual(headerButtonsAdded.sort(), ["ws-1", "ws-2", "ws-3"]);
    } finally {
      stop();
      telemetryStore.clear();
    }
  });
});

function createTestSqlite(): { sqlite: SqliteModule; openWritable: (path: string) => any } {
  const req = createRequire(import.meta.url);
  const builtin = (process as unknown as { getBuiltinModule?: (id: string) => any }).getBuiltinModule?.(
    "node:sqlite",
  );
  if (builtin?.DatabaseSync) {
    return {
      sqlite: builtin as SqliteModule,
      openWritable: (p: string) => new builtin.DatabaseSync(p),
    };
  }
  const bunSqlite = req("bun:sqlite") as {
    Database: new (path: string, opts?: { readonly?: boolean; readwrite?: boolean; create?: boolean }) => any;
  };
  class BunDatabaseSync {
    private readonly db: any;
    constructor(target: string, options?: { readOnly?: boolean }) {
      this.db = new bunSqlite.Database(
        target,
        options?.readOnly ? { readonly: true } : { readwrite: true, create: true },
      );
    }
    prepare(sql: string) {
      return this.db.prepare(sql);
    }
    exec(sql: string) {
      return this.db.exec(sql);
    }
    close() {
      return this.db.close();
    }
  }
  return {
    sqlite: { DatabaseSync: BunDatabaseSync } as unknown as SqliteModule,
    openWritable: (p: string) => new bunSqlite.Database(p, { readwrite: true, create: true }),
  };
}

describe("multi-provider formatters, pricing & adapters", () => {
  it("formats provider names and multi-tier composer/header trigger labels", () => {
    assert.equal(formatProviderDisplayName("antigravity"), "AGY");
    assert.equal(formatProviderDisplayName("omp"), "OMP");
    assert.equal(formatProviderDisplayName("devin-acp"), "Devin");
    assert.equal(formatProviderDisplayName("codex"), "Codex");
    assert.equal(formatProviderDisplayName("opencode"), "OpenCode");
    assert.equal(formatProviderDisplayName("claude"), "Claude");
    assert.equal(formatProviderDisplayName("lumencortex"), "LumenCortex");

    assert.equal(
      formatSpeedTriggerLabel(
        { requests: 0, totalTokens: 48_200, latestTps: null, avgTps: null, routingKind: "matched", routingBadge: "" },
        "composer",
      ),
      "48.2k",
    );
    assert.equal(
      formatSpeedTriggerLabel(
        { requests: 0, totalTokens: 0, turnCount: 3, stepCount: 12, latestTps: null, avgTps: null, routingKind: "matched", routingBadge: "" },
        "composer",
      ),
      "3轮·12步",
    );
    assert.equal(
      formatSpeedTriggerTitle({
        requests: 2,
        latestTps: null,
        avgTps: null,
        totalTokens: 120_000,
        latestResponseModel: "gpt-5.4",
        requestedModel: "gpt-5.4",
        providerLabel: "Codex",
      }),
      "会话统计 (Codex) · 120k tok · gpt-5.4",
    );
  });

  it("strips provider routing prefixes while preserving AGY claude-opus-5-5 rates", () => {
    assert.equal(resolveActiveRate({ model: "local-anthropic/combo/claude-haiku-5-5" })?.input, 1);
    assert.equal(resolveActiveRate({ model: "codex-aeon/gpt-5.4" })?.input, 2.5);
    assert.equal(resolveActiveRate({ model: "fusion-claude-opus-5-max-sidekick-swe-2-1-medium" })?.input, 5);
    assert.equal(resolveActiveRate({ model: "Claude Opus 5.5 (High)" }, undefined, { pricingMode: "promo" })?.input, 4);
  });

  it("reads OMP/Pi JSONL with exact tokens, stream speed, native cost, and tool duration", () => {
    clearOmpCache();
    const dir = mkdtempSync(join(tmpdir(), "agy-tel-omp-"));
    try {
      const subDir = join(dir, "-tmp-demo");
      mkdirSync(subDir, { recursive: true });
      const file = join(subDir, "2026-12-07T00-00-00-000Z_omp-sess-1.jsonl");
      writeFileSync(
        file,
        [
          JSON.stringify({ type: "session", id: "omp-sess-1" }),
          JSON.stringify({ type: "message", timestamp: "2026-12-07T00:00:01.000Z", message: { role: "user", content: "hi" } }),
          JSON.stringify({
            type: "message",
            timestamp: "2026-12-07T00:00:07.000Z",
            message: {
              role: "assistant",
              model: "combo/claude-haiku-5-5",
              usage: { input: 100, output: 400, cacheRead: 1000, cacheWrite: 200, totalTokens: 1700, reasoningTokens: 50, cost: { total: 0.012 } },
              duration: 5000,
              ttft: 1000,
              timestamp: 1796601602000,
              stopReason: "toolUse",
            },
          }),
          JSON.stringify({
            type: "message",
            timestamp: "2026-12-07T00:00:09.500Z",
            message: { role: "toolResult", toolName: "read", timestamp: "2026-12-07T00:00:09.500Z" },
          }),
        ].join("\n"),
      );

      const snap = readOmpSessionTelemetry({
        agentId: "agent-omp",
        sessionId: "omp-sess-1",
        nativeHandle: file,
        provider: "omp",
        model: null,
        pricingMode: "promo",
      });
      assert.ok(snap);
      assert.equal(snap.providerLabel, "OMP");
      assert.equal(snap.supportsDashboard, false);
      assert.equal(snap.turnCount, 1);
      assert.equal(snap.toolCount, 1);
      assert.equal(snap.inputTokens, 300);
      assert.equal(snap.cacheReadTokens, 1000);
      assert.equal(snap.outputTokens, 400);
      assert.equal(snap.totalTokens, 1700);
      assert.equal(snap.costUsd, 0.012);
      assert.equal(snap.avgTps, 100);
      assert.equal(snap.toolTimeMs, 2500);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads Devin SQLite and deduplicates repeated message_nodes by request_id", () => {
    clearDevinCache();
    const { sqlite, openWritable } = createTestSqlite();
    const dir = mkdtempSync(join(tmpdir(), "agy-tel-devin-"));
    try {
      const dbPath = join(dir, "sessions.db");
      const db = openWritable(dbPath);
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT, backend_type TEXT, model TEXT, agent_mode TEXT, created_at INTEGER, last_activity_at INTEGER, metadata TEXT);
        CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, node_id INTEGER, parent_node_id INTEGER, chat_message TEXT, created_at INTEGER, metadata TEXT);
        CREATE TABLE subagent_heads (session_id TEXT, agent_id TEXT, chain_node_id INTEGER, updated_at INTEGER);
        CREATE TABLE tool_call_state (session_id TEXT, tool_call_id TEXT, tool_call_json TEXT, tool_call_update_json TEXT, source_node_ids TEXT);
      `);
      db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
        "devin-slug-1",
        "/tmp",
        "acp",
        "fusion-claude-opus-5-max-sidekick-swe-2-1-medium",
        "bypass",
        1796600000,
        1796600100,
        "{}",
      );
      const userMsg = JSON.stringify({ message_id: "u1", role: "user", metadata: { is_user_input: true } });
      const assistantMsg = JSON.stringify({
        message_id: "a1",
        role: "assistant",
        metadata: {
          request_id: "req-dup-1",
          generation_model: "claude-opus-5-xhigh",
          created_at: "2026-12-07T08:38:07Z",
          metrics: {
            ttft_ms: 2000,
            total_time_ms: 4000,
            tokens_per_sec: 200,
            input_tokens: 100,
            cache_creation_tokens: 400,
            cache_read_tokens: 9500,
            output_tokens: 400,
            context_input_tokens: 10000,
          },
        },
      });
      const insNode = db.prepare("INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at, metadata) VALUES (?, ?, ?, ?, ?, ?)");
      insNode.run("devin-slug-1", 1, null, userMsg, 1796600000, null);
      // Insert the exact same assistant request_id 3 times across branches
      insNode.run("devin-slug-1", 2, 1, assistantMsg, 1796600010, null);
      insNode.run("devin-slug-1", 3, 2, assistantMsg, 1796600010, null);
      insNode.run("devin-slug-1", 4, 2, assistantMsg, 1796600010, null);
      db.prepare("INSERT INTO subagent_heads VALUES (?, ?, ?, ?)").run("devin-slug-1", "sub-1", 4, 1796600020);
      db.prepare("INSERT INTO tool_call_state VALUES (?, ?, ?, ?, ?)").run("devin-slug-1", "tc-1", "{}", "{}", "[]");
      db.close();

      const snap = readDevinSessionTelemetry({
        agentId: "agent-devin",
        sessionId: "devin-slug-1",
        provider: "devin-acp",
        model: null,
        pricingMode: "promo",
        dbPath,
        sqlite,
      });
      assert.ok(snap);
      assert.equal(snap.providerLabel, "Devin");
      assert.equal(snap.requests, 1);
      assert.equal(snap.inputTokens, 500);
      assert.equal(snap.cacheReadTokens, 9500);
      assert.equal(snap.outputTokens, 400);
      assert.equal(snap.cacheHitPct, 95);
      assert.equal(snap.avgTps, 200);
      assert.equal(snap.subagents?.count, 1);
      assert.equal(snap.toolCount, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads Codex rollout JSONL with OpenAI cache subtraction and dual-event deduplication", () => {
    clearCodexCache();
    const dir = mkdtempSync(join(tmpdir(), "agy-tel-codex-"));
    try {
      const file = join(dir, "rollout-2026-12-07T00-00-00-thread-xyz.jsonl");
      writeFileSync(
        file,
        [
          JSON.stringify({ timestamp: "2026-12-07T00:00:00.000Z", type: "session_meta", payload: { id: "thread-xyz", model: "gpt-5.4" } }),
          JSON.stringify({ timestamp: "2026-12-07T00:00:01.000Z", type: "event_msg", payload: { type: "task_started" } }),
          JSON.stringify({
            timestamp: "2026-12-07T00:00:05.000Z",
            type: "token_usage_record",
            payload: {
              response_id: "resp-1",
              model: "gpt-5.4",
              usage: { input_tokens: 10000, cached_input_tokens: 8000, cache_write_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 50, total_tokens: 10200 },
            },
          }),
          // Duplicate response_id should be ignored
          JSON.stringify({
            timestamp: "2026-12-07T00:00:05.010Z",
            type: "token_usage_record",
            payload: {
              response_id: "resp-1",
              model: "gpt-5.4",
              usage: { input_tokens: 10000, cached_input_tokens: 8000, cache_write_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 50, total_tokens: 10200 },
            },
          }),
          // Corresponding token_count should provide model_context_window without doubling tokens
          JSON.stringify({
            timestamp: "2026-12-07T00:00:05.050Z",
            type: "event_msg",
            payload: {
              type: "token_count",
              info: {
                model_context_window: 475000,
                total_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 200, total_tokens: 10200 },
                last_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 200, total_tokens: 10200 },
              },
            },
          }),
        ].join("\n"),
      );

      const snap = readCodexSessionTelemetry({
        agentId: "agent-codex",
        threadId: "thread-xyz",
        model: "gpt-5.4",
        pricingMode: "promo",
        sessionsDirs: [dir],
      });
      assert.ok(snap);
      assert.equal(snap.providerLabel, "Codex");
      assert.equal(snap.requests, 1);
      assert.equal(snap.inputTokens, 2000);
      assert.equal(snap.cacheReadTokens, 8000);
      assert.equal(snap.outputTokens, 200);
      assert.equal(snap.totalTokens, 10200);
      assert.equal(snap.cacheHitPct, 80);
      assert.equal(snap.avgTps, 50);
      assert.equal(snap.context?.maxTokens, 475000);
      assert.equal(snap.context?.usedTokens, 10000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads OpenCode SQLite, Claude Code JSONL dedup, and universal Paseo fallback", () => {
    clearOpenCodeCache();
    clearClaudeCache();
    clearTurnTracker();
    const { sqlite, openWritable } = createTestSqlite();
    const dir = mkdtempSync(join(tmpdir(), "agy-tel-oc-"));
    try {
      // 1. OpenCode SQLite
      const ocDbPath = join(dir, "opencode.db");
      const ocDb = openWritable(ocDbPath);
      ocDb.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      `);
      ocDb.prepare("INSERT INTO session VALUES (?, ?)").run("ses-1", null);
      ocDb.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("m1", "ses-1", 1000, JSON.stringify({ role: "user" }));
      ocDb.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run(
        "m2",
        "ses-1",
        2000,
        JSON.stringify({
          role: "assistant",
          modelID: "claude-sonnet-4-5",
          cost: 0.05,
          tokens: { input: 1000, output: 200, reasoning: 50, cache: { read: 4000, write: 0 }, total: 5200 },
          time: { created: 1796600000000, completed: 1796600004000 },
        }),
      );
      ocDb.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?)").run(
        "p1",
        "m2",
        "ses-1",
        3000,
        JSON.stringify({ type: "tool", state: { time: { start: 1796600004100, end: 1796600005100 } } }),
      );
      ocDb.close();

      const ocSnap = readOpenCodeSessionTelemetry({
        agentId: "agent-oc",
        sessionId: "ses-1",
        model: null,
        pricingMode: "promo",
        dbPath: ocDbPath,
        sqlite,
      });
      assert.ok(ocSnap);
      assert.equal(ocSnap.providerLabel, "OpenCode");
      assert.equal(ocSnap.totalTokens, 5200);
      assert.equal(ocSnap.cacheHitPct, 80);
      assert.equal(ocSnap.avgTps, 50);
      assert.equal(ocSnap.toolTimeMs, 1000);
      assert.equal(ocSnap.costUsd, 0.05);

      // 2. Claude Code streaming JSONL dedup
      const claudeFile = join(dir, "claude-sess-1.jsonl");
      writeFileSync(
        claudeFile,
        [
          JSON.stringify({ type: "user", timestamp: "2026-12-07T00:00:00.000Z", message: { role: "user", content: "hi" } }),
          JSON.stringify({ type: "assistant", timestamp: "2026-12-07T00:00:01.000Z", message: { id: "msg_1", model: "claude-sonnet-4-5", usage: { input_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 1500, output_tokens: 20 } } }),
          JSON.stringify({ type: "assistant", timestamp: "2026-12-07T00:00:03.000Z", message: { id: "msg_1", model: "claude-sonnet-4-5", stop_reason: "end_turn", usage: { input_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 1500, output_tokens: 100 }, content: [{ type: "tool_use", id: "t1", name: "Read" }] } }),
        ].join("\n"),
      );
      const claudeSnap = readClaudeSessionTelemetry({
        agentId: "agent-claude",
        sessionId: "claude-sess-1",
        nativeHandle: null,
        model: null,
        pricingMode: "promo",
        searchDirs: [dir],
      });
      assert.ok(claudeSnap);
      assert.equal(claudeSnap.requests, 1);
      assert.equal(claudeSnap.outputTokens, 100);
      assert.equal(claudeSnap.toolCount, 1);
      assert.equal(claudeSnap.cacheHitPct, 75);

      // 3. Universal Paseo fallback (DB + live hook timing + lastUsage)
      const paseoDbPath = join(dir, "paseo.db");
      const pDb = openWritable(paseoDbPath);
      pDb.exec(`
        CREATE TABLE timeline_scopes (id INTEGER PRIMARY KEY, agent_id TEXT, subagent_id TEXT);
        CREATE TABLE timeline_rows (scope_id INTEGER, seq_start INTEGER, retired_by INTEGER, item_type TEXT, turn_id TEXT, row TEXT);
      `);
      pDb.prepare("INSERT INTO timeline_scopes VALUES (?, ?, ?)").run(1, "agent-copilot", null);
      pDb.prepare("INSERT INTO timeline_rows VALUES (?, ?, ?, ?, ?, ?)").run(1, 0, null, "user_message", "t1", JSON.stringify({ timestamp: "2026-12-07T00:00:00.000Z" }));
      pDb.prepare("INSERT INTO timeline_rows VALUES (?, ?, ?, ?, ?, ?)").run(1, 1, null, "tool_call", "t1", JSON.stringify({ timestamp: "2026-12-07T00:00:02.000Z", item: { detail: { durationMs: 800 } } }));
      pDb.close();

      recordTurnStart("agent-copilot", 1000);
      recordTurnEnd("agent-copilot", 3500, false);

      const fallbackSnap = readPaseoFallbackTelemetry({
        agentId: "agent-copilot",
        provider: "copilot",
        model: "gpt-4o",
        lastUsage: { inputTokens: 2000, cachedInputTokens: 1000, outputTokens: 100, contextWindowMaxTokens: 200000, contextWindowUsedTokens: 2000 },
        pricingMode: "promo",
        dbPath: paseoDbPath,
        sqlite,
      });
      assert.ok(fallbackSnap);
      assert.equal(fallbackSnap.providerLabel, "Copilot");
      assert.equal(fallbackSnap.turnCount, 1);
      assert.equal(fallbackSnap.stepCount, 2);
      assert.equal(fallbackSnap.toolCount, 1);
      assert.equal(fallbackSnap.toolTimeMs, 800);
      assert.equal(fallbackSnap.modelTimeMs, 2500);
      assert.equal(fallbackSnap.inputTokens, 1000);
      assert.equal(fallbackSnap.cacheReadTokens, 1000);
      assert.equal(fallbackSnap.avgTps, 40);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("normalizes, labels, extracts, and summarizes effort levels across requests", () => {
    assert.equal(normalizeEffort("HIGH"), "high");
    assert.equal(normalizeEffort("hight"), "high");
    assert.equal(normalizeEffort("Extra High"), "xhigh");
    assert.equal(normalizeEffort("extra_high"), "xhigh");
    assert.equal(normalizeEffort("None"), "");
    assert.equal(normalizeEffort("default"), "");
    assert.equal(normalizeEffort("off"), "off");
    assert.equal(formatEffortLabel("xhigh"), "XHigh");
    assert.equal(formatEffortLabel("None"), "未记录");

    assert.equal(extractEffortFromModel("Gemini 4 Neon (High)", "gemini-4-neon"), "high");
    assert.equal(extractEffortFromModel("Gemini 4 Hydrogen (Extra High)", ""), "xhigh");
    assert.equal(extractEffortFromModel("Claude Opus 4.6 (Thinking)", ""), "thinking");
    assert.equal(extractEffortFromModel("", "claude-opus-5-xhigh"), "xhigh");
    assert.equal(extractEffortFromModel("", "claude-opus-5-max"), "max");
    assert.equal(extractEffortFromModel("compactor", "compactor"), "");

    const rows: RequestEventRow[] = [
      makeEvent({
        id: "e1",
        model: "Gemini 4 Neon (High)",
        responseModel: "gemini-4-neon-s",
        outputTokens: 500,
        thinkingTokens: 200,
        tps: 160,
        streamingMs: 3125,
        durationMs: 4125,
        ttftMs: 1000,
        costUsd: 0.04,
      }),
      makeEvent({
        id: "e2",
        model: "Gemini 4 Neon (XHigh)",
        responseModel: "gemini-4-neon",
        outputTokens: 1000,
        thinkingTokens: 700,
        tps: 125,
        streamingMs: 8000,
        durationMs: 9500,
        ttftMs: 1500,
        costUsd: 0.08,
        status: "error",
        error: "timeout",
      }),
      makeEvent({
        id: "e3",
        model: "compactor",
        responseModel: "compactor",
        effort: "",
        outputTokens: 200,
        thinkingTokens: 0,
        costUsd: 0.01,
      }),
      makeEvent({
        id: "e-aux",
        role: "compaction",
        kind: "compaction",
        model: "Gemini 4 Neon (Low)",
        effort: "low",
        outputTokens: 100,
        costUsd: 0.01,
      }),
    ];

    const summary = summarizeEfforts(rows);
    assert.equal(summary.length, 3);
    assert.deepEqual(
      summary.map((s) => s.effort),
      ["xhigh", "high", ""],
    );
    const highRow = summary.find((s) => s.effort === "high")!;
    assert.equal(highRow.label, "High");
    assert.equal(highRow.requests, 1);
    assert.equal(highRow.sharePct, 33.3);
    assert.equal(highRow.thinkingSharePct, 40);
    assert.equal(highRow.costUsd, 0.04);

    const xhighRow = summary.find((s) => s.effort === "xhigh")!;
    assert.equal(xhighRow.errorCount, 1);
    assert.equal(xhighRow.thinkingSharePct, 70);

    const unrecRow = summary.find((s) => s.unrecorded)!;
    assert.equal(unrecRow.label, "未记录");
    assert.equal(unrecRow.thinkingSharePct, null);
  });

  it("extracts per-request effort across OMP, Codex, Devin, OpenCode, Claude, and Paseo fallback", () => {
    clearOmpCache();
    clearCodexCache();
    clearDevinCache();
    clearOpenCodeCache();
    clearClaudeCache();
    clearTurnTracker();
    const { sqlite, openWritable } = createTestSqlite();
    const dir = mkdtempSync(join(tmpdir(), "agy-tel-effort-"));

    try {
      // 1. OMP: thinking_level_change + model_change (entry.model)
      const ompFile = join(dir, "omp-effort.jsonl");
      writeFileSync(
        ompFile,
        [
          JSON.stringify({ type: "session", id: "omp-e-1" }),
          JSON.stringify({ type: "thinking_level_change", thinkingLevel: "high" }),
          JSON.stringify({ type: "model_change", model: "google-ai-ultra/gemini-4-neon" }),
          JSON.stringify({
            type: "message",
            timestamp: "2026-12-08T00:00:05.000Z",
            message: { role: "assistant", usage: { input: 100, output: 200, reasoningTokens: 80, cacheRead: 400 } },
          }),
          JSON.stringify({ type: "thinking_level_change", thinkingLevel: "xhigh" }),
          JSON.stringify({
            type: "message",
            timestamp: "2026-12-08T00:00:10.000Z",
            message: { role: "assistant", usage: { input: 100, output: 300, reasoningTokens: 210, cacheRead: 500 } },
          }),
        ].join("\n"),
      );
      const ompSnap = readOmpSessionTelemetry({
        agentId: "a-omp",
        sessionId: "omp-e-1",
        nativeHandle: ompFile,
        provider: "omp",
        model: null,
        pricingMode: "promo",
      });
      assert.ok(ompSnap);
      assert.equal(ompSnap.requestedModel, "google-ai-ultra/gemini-4-neon");
      assert.equal(ompSnap.latestEffort, "xhigh");
      assert.deepEqual(
        ompSnap.byEffort.map((e) => e.effort),
        ["xhigh", "high"],
      );

      // 2. Codex: turn_context.effort and collaboration_mode.settings.reasoning_effort
      const codexFile = join(dir, "rollout-thread-eff.jsonl");
      writeFileSync(
        codexFile,
        [
          JSON.stringify({
            timestamp: "2026-12-08T00:00:00.000Z",
            type: "turn_context",
            payload: { model: "gpt-5.4", effort: "high" },
          }),
          JSON.stringify({
            timestamp: "2026-12-08T00:00:02.000Z",
            type: "token_usage_record",
            payload: {
              response_id: "c1",
              model: "gpt-5.4",
              usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 100, reasoning_output_tokens: 30, total_tokens: 1100 },
            },
          }),
          JSON.stringify({
            timestamp: "2026-12-08T00:00:03.000Z",
            type: "turn_context",
            payload: { model: "gpt-5.4", collaboration_mode: { settings: { reasoning_effort: "xhigh" } } },
          }),
          JSON.stringify({
            timestamp: "2026-12-08T00:00:05.000Z",
            type: "token_usage_record",
            payload: {
              response_id: "c2",
              model: "gpt-5.4",
              usage: { input_tokens: 1200, cached_input_tokens: 600, output_tokens: 200, reasoning_output_tokens: 120, total_tokens: 1400 },
            },
          }),
        ].join("\n"),
      );
      const codexSnap = readCodexSessionTelemetry({
        agentId: "a-codex",
        threadId: "thread-eff",
        model: "gpt-5.4",
        pricingMode: "promo",
        sessionsDirs: [dir],
      });
      assert.ok(codexSnap);
      assert.equal(codexSnap.latestEffort, "xhigh");
      assert.deepEqual(
        codexSnap.byEffort.map((e) => e.effort),
        ["xhigh", "high"],
      );

      // 3. Devin: generation_model suffixes & compactor staying unrecorded even with fallback effort
      const devinDbPath = join(dir, "devin.db");
      const dDb = openWritable(devinDbPath);
      dDb.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT, backend_type TEXT, model TEXT, agent_mode TEXT, created_at INTEGER, last_activity_at INTEGER, metadata TEXT);
        CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, node_id INTEGER, parent_node_id INTEGER, chat_message TEXT, created_at INTEGER, metadata TEXT);
        CREATE TABLE subagent_heads (session_id TEXT, agent_id TEXT, chain_node_id INTEGER, updated_at INTEGER);
        CREATE TABLE tool_call_state (session_id TEXT, tool_call_id TEXT, tool_call_json TEXT, tool_call_update_json TEXT, source_node_ids TEXT);
      `);
      dDb.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
        "devin-e-1",
        "/tmp",
        "acp",
        "fusion-claude-opus-5-max-sidekick-swe-2-1-medium",
        "bypass",
        1796600000,
        1796600100,
        "{}",
      );
      const ins = dDb.prepare("INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at, metadata) VALUES (?, ?, ?, ?, ?, ?)");
      ins.run(
        "devin-e-1",
        1,
        null,
        JSON.stringify({ message_id: "m1", role: "assistant", metadata: { request_id: "r1", generation_model: "claude-opus-5-xhigh", metrics: { input_tokens: 100, output_tokens: 50 } } }),
        1796600010,
        null,
      );
      ins.run(
        "devin-e-1",
        2,
        1,
        JSON.stringify({ message_id: "m2", role: "assistant", metadata: { request_id: "r2", generation_model: "swe-2-1-medium", metrics: { input_tokens: 80, output_tokens: 40 } } }),
        1796600020,
        null,
      );
      ins.run(
        "devin-e-1",
        3,
        2,
        JSON.stringify({ message_id: "m3", role: "assistant", metadata: { request_id: "r3", generation_model: "compactor", metrics: { input_tokens: 50, output_tokens: 20 } } }),
        1796600030,
        null,
      );
      dDb.close();
      const devinSnap = readDevinSessionTelemetry({
        agentId: "a-devin",
        sessionId: "devin-e-1",
        provider: "devin",
        model: null,
        effort: "high",
        pricingMode: "promo",
        dbPath: devinDbPath,
        sqlite,
      });
      assert.ok(devinSnap);
      assert.equal(devinSnap.latestEffort, "medium");
      assert.equal(devinSnap.byEffort.find((e) => e.unrecorded)?.requests, 1);
      assert.equal(devinSnap.byEffort.find((e) => e.effort === "xhigh")?.requests, 1);
      assert.equal(devinSnap.byEffort.find((e) => e.effort === "medium")?.requests, 1);

      // 4. OpenCode: variant normalization (hight -> high, off) and user fallback
      const ocDbPath = join(dir, "opencode-eff.db");
      const oDb = openWritable(ocDbPath);
      oDb.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      `);
      oDb.prepare("INSERT INTO session VALUES (?, ?)").run("oc-e-1", null);
      oDb.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("u1", "oc-e-1", 1000, JSON.stringify({ role: "user", variant: "max" }));
      oDb.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run(
        "a1",
        "oc-e-1",
        2000,
        JSON.stringify({ role: "assistant", modelID: "claude-sonnet-4-5", tokens: { input: 100, output: 50 } }),
      );
      oDb.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run(
        "a2",
        "oc-e-1",
        3000,
        JSON.stringify({ role: "assistant", modelID: "claude-sonnet-4-5", variant: "hight", tokens: { input: 100, output: 60 } }),
      );
      oDb.close();
      const ocSnap = readOpenCodeSessionTelemetry({
        agentId: "a-oc",
        sessionId: "oc-e-1",
        model: null,
        pricingMode: "promo",
        dbPath: ocDbPath,
        sqlite,
      });
      assert.ok(ocSnap);
      assert.equal(ocSnap.latestEffort, "high");
      assert.deepEqual(
        ocSnap.byEffort.map((e) => e.effort),
        ["max", "high"],
      );

      // 5. Claude & Paseo fallback using thinkingOptionId fallback
      const claudeFile = join(dir, "claude-e-1.jsonl");
      writeFileSync(
        claudeFile,
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-08T00:00:01.000Z",
          message: { id: "cm1", model: "claude-sonnet-4-5", usage: { input_tokens: 100, output_tokens: 50 } },
        }),
      );
      const claudeSnap = readClaudeSessionTelemetry({
        agentId: "a-cl",
        sessionId: "claude-e-1",
        nativeHandle: null,
        model: null,
        effort: "extra high",
        pricingMode: "promo",
        searchDirs: [dir],
      });
      assert.ok(claudeSnap);
      assert.equal(claudeSnap.latestEffort, "xhigh");
      assert.equal(claudeSnap.byEffort[0]?.effort, "xhigh");

      const pDbPath = join(dir, "paseo-eff.db");
      const pDb = openWritable(pDbPath);
      pDb.exec(`
        CREATE TABLE timeline_scopes (id INTEGER PRIMARY KEY, agent_id TEXT, subagent_id TEXT);
        CREATE TABLE timeline_rows (scope_id INTEGER, seq_start INTEGER, retired_by INTEGER, item_type TEXT, turn_id TEXT, row TEXT);
      `);
      pDb.close();
      const fbSnap = readPaseoFallbackTelemetry({
        agentId: "a-fb",
        provider: "copilot",
        model: "gpt-4o",
        effort: "medium",
        lastUsage: { inputTokens: 200, outputTokens: 50 },
        pricingMode: "promo",
        dbPath: pDbPath,
        sqlite,
      });
      assert.ok(fbSnap);
      assert.equal(fbSnap.latestEffort, "medium");
      assert.equal(fbSnap.byEffort[0]?.effort, "medium");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("extracts effort from KNOWN_MODEL_ENUMS(1320), plannerConfig.28 fallback, and keeps Orchestrator unrecorded with thinking share", () => {
    const label1320 = KNOWN_MODEL_ENUMS.get(1320);
    assert.equal(label1320, "Gemini 3.8 Flash (Low)");
    assert.equal(extractEffortFromModel(label1320, ""), "low");

    const usageHigh = Buffer.concat([
      encodeFieldVarint(2, 500),
      encodeFieldVarint(3, 200),
      encodeFieldVarint(5, 1000),
      encodeFieldVarint(9, 80),
      encodeFieldVarint(10, 120),
    ]);
    const chatNoLabel = Buffer.concat([
      encodeFieldVarint(3, 1318),
      encodeFieldBytes(4, usageHigh),
      encodeFieldBytes(19, "gemini-3.8-flash-n"),
    ]);
    const plannerHigh = encodeFieldBytes(28, "gemini-3.8-flash-high");
    const genHighBytes = Buffer.concat([
      encodeFieldBytes(1, chatNoLabel),
      encodeFieldBytes(2, encodeVarint(1)),
      encodeFieldBytes(3, plannerHigh),
      encodeFieldBytes(4, "exec-1318"),
    ]);

    const decoded = decodeGeneration(0, genHighBytes);
    assert.equal(decoded.configModelId, "gemini-3.8-flash-high");
    assert.equal(decoded.responseModel, "gemini-3.8-flash-n");

    const chatOrch = Buffer.concat([
      encodeFieldVarint(3, 1537),
      encodeFieldBytes(4, usageHigh),
      encodeFieldBytes(19, "gemini-pro-orchestrator-neon"),
      encodeFieldBytes(21, "Orchestrator (Neon)"),
    ]);
    const genOrchBytes = Buffer.concat([
      encodeFieldBytes(1, chatOrch),
      encodeFieldBytes(2, encodeVarint(2)),
      encodeFieldBytes(3, encodeFieldBytes(28, "gemini-pro-orchestrator-neon")),
      encodeFieldBytes(4, "exec-1537"),
    ]);

    const chatWorker = Buffer.concat([
      encodeFieldVarint(3, 1669),
      encodeFieldBytes(
        4,
        Buffer.concat([
          encodeFieldVarint(2, 400),
          encodeFieldVarint(3, 300),
          encodeFieldVarint(5, 800),
          encodeFieldVarint(9, 120),
          encodeFieldVarint(10, 180),
        ]),
      ),
      encodeFieldBytes(19, "gemini-flash-worker-agy"),
      encodeFieldBytes(21, "Gemini 4 Hydrogen (Orchestrator)"),
    ]);
    const genWorkerBytes = Buffer.concat([
      encodeFieldBytes(1, chatWorker),
      encodeFieldBytes(2, encodeVarint(3)),
      encodeFieldBytes(3, encodeFieldBytes(28, "gemini-flash-worker-agy")),
      encodeFieldBytes(4, "exec-1669"),
    ]);

    const { openWritable } = createTestSqlite();
    const dir = mkdtempSync(join(tmpdir(), "agy-tel-orch-effort-"));
    try {
      const dbPath = join(dir, "orch-effort.db");
      const db = openWritable(dbPath);
      db.exec(`
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      `);
      const insGen = db.prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)");
      insGen.run(0, genHighBytes, genHighBytes.length);
      insGen.run(1, genOrchBytes, genOrchBytes.length);
      insGen.run(2, genWorkerBytes, genWorkerBytes.length);

      const parsed = parseOpenConversationDatabase(db, "orch-conv-1", "cli", dbPath, Date.now());
      db.close();

      assert.equal(parsed.baseEvents.length, 3);
      assert.equal(parsed.baseEvents[0]?.effort, "high");
      assert.equal(parsed.baseEvents[1]?.effort, "");
      assert.equal(parsed.baseEvents[2]?.effort, "");

      const orchSummary = summarizeEfforts(parsed.baseEvents.slice(1));
      assert.equal(orchSummary.length, 1);
      assert.equal(orchSummary[0]?.unrecorded, true);
      assert.equal(orchSummary[0]?.requests, 2);
      assert.equal(orchSummary[0]?.thinkingTokens, 200);
      assert.equal(orchSummary[0]?.thinkingSharePct, 40);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("streams JSONL incrementally across chunk boundaries, UTF-8 splits, partial EOF lines, and truncation resets", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-tel-inc-jsonl-"));
    try {
      const logPath = join(dir, "stream.jsonl");
      const seen: string[] = [];
      const line1 = JSON.stringify({ seq: 1, text: "中文内容".repeat(300) });
      const line2 = JSON.stringify({ seq: 2, text: "end-no-newline" });
      writeFileSync(logPath, `${line1}\n{"seq":3,"partial":`);

      const first = readJsonlIncremental(
        logPath,
        undefined,
        () => ({ count: 0 }),
        (state, line) => {
          state.count += 1;
          seen.push(line);
        },
        1024,
      );
      assert.ok(first);
      assert.equal(first.state.count, 1);
      assert.equal(seen[0], line1);

      // Finish line 3 and append line 2 without trailing newline
      appendFileSync(logPath, `true}\n${line2}`);
      const second = readJsonlIncremental(
        logPath,
        first,
        () => ({ count: 0 }),
        (state, line) => {
          state.count += 1;
          seen.push(line);
        },
        1024,
      );
      assert.ok(second);
      assert.equal(second.state.count, 3);
      assert.equal(seen.length, 3);
      assert.equal(seen[1], '{"seq":3,"partial":true}');
      assert.equal(seen[2], line2);

      // Cache hit returns identical object when unchanged
      const third = readJsonlIncremental(
        logPath,
        second,
        () => ({ count: 0 }),
        (state) => {
          state.count += 1;
        },
        1024,
      );
      assert.equal(third, second);

      // Truncate / shrink resets state cleanly
      writeFileSync(logPath, `${JSON.stringify({ seq: 99 })}\n`);
      const reset = readJsonlIncremental(
        logPath,
        second,
        () => ({ count: 0 }),
        (state) => {
          state.count += 1;
        },
        1024,
      );
      assert.ok(reset);
      assert.equal(reset.state.count, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accumulates OMP telemetry incrementally with large toolResult fast-path and suppresses multi-turn fallback speed", () => {
    clearOmpCache();
    clearTurnTracker();
    const { sqlite, openWritable } = createTestSqlite();
    const dir = mkdtempSync(join(tmpdir(), "agy-tel-omp-inc-"));
    try {
      const ompPath = join(dir, "2026-12-23T00-00-00-000Z_inc-session.jsonl");
      const userLine = JSON.stringify({
        type: "message",
        timestamp: "2026-12-23T00:00:00.000Z",
        message: { role: "user", content: "hi" },
      });
      const asst1 = JSON.stringify({
        type: "message",
        id: "a1",
        timestamp: "2026-12-23T00:00:10.000Z",
        message: {
          role: "assistant",
          model: "combo/claude-opus-5-6",
          duration: 10_000,
          ttft: 1_000,
          usage: { input: 10, cacheWrite: 90, cacheRead: 900, output: 1000, cost: { total: 0.25 } },
        },
      });
      writeFileSync(ompPath, `${userLine}\n${asst1}\n`);

      const snap1 = readOmpSessionTelemetry({
        agentId: "omp-inc",
        sessionId: "inc-session",
        nativeHandle: ompPath,
        provider: "omp",
        model: "local-anthropic/combo/claude-opus-5-6",
        pricingMode: "promo",
      });
      assert.ok(snap1);
      assert.equal(snap1.requests, 1);
      assert.equal(snap1.totalTokens, 2000);
      assert.equal(snap1.toolCount, 0);

      // Append a >8KB toolResult and a second assistant generation
      const largeToolResult = JSON.stringify({
        type: "message",
        timestamp: "2026-12-23T00:00:13.000Z",
        message: {
          role: "toolResult",
          timestamp: "2026-12-23T00:00:13.000Z",
          content: [{ type: "text", text: "x".repeat(12_000) }],
        },
      });
      const asst2 = JSON.stringify({
        type: "message",
        id: "a2",
        timestamp: "2026-12-23T00:00:25.000Z",
        message: {
          role: "assistant",
          model: "combo/claude-opus-5-6",
          duration: 12_000,
          ttft: 2_000,
          completedAt: "2026-12-23T00:00:25.000Z",
          usage: { input: 20, cacheWrite: 80, cacheRead: 1900, output: 1500, cost: { total: 0.35 } },
        },
      });
      appendFileSync(ompPath, `${largeToolResult}\n${asst2}`);

      const snap2 = readOmpSessionTelemetry({
        agentId: "omp-inc",
        sessionId: "inc-session",
        nativeHandle: ompPath,
        provider: "omp",
        model: "local-anthropic/combo/claude-opus-5-6",
        pricingMode: "promo",
      });
      assert.ok(snap2);
      assert.equal(snap2.requests, 2);
      assert.equal(snap2.toolCount, 1);
      assert.equal(snap2.toolTimeMs, 3_000);
      assert.equal(snap2.totalTokens, 5500);
      assert.ok(Math.abs((snap2.costUsd ?? 0) - 0.6) < 1e-6);
      // Streaming avg: (1000 + 1500) / (9 + 10) = 131.6 tok/s
      assert.ok(snap2.avgTps != null && snap2.avgTps > 125 && snap2.avgTps < 140);

      // Multi-turn Paseo fallback must NOT fabricate avgTps/latestTps from summed wall time
      const paseoDbPath = join(dir, "paseo-multi.db");
      const pDb = openWritable(paseoDbPath);
      pDb.exec(`
        CREATE TABLE timeline_scopes (id INTEGER PRIMARY KEY, agent_id TEXT, subagent_id TEXT);
        CREATE TABLE timeline_rows (scope_id INTEGER, seq_start INTEGER, retired_by INTEGER, item_type TEXT, turn_id TEXT, row TEXT);
      `);
      pDb.prepare("INSERT INTO timeline_scopes VALUES (?, ?, ?)").run(1, "omp-fallback-multi", null);
      pDb.prepare("INSERT INTO timeline_rows VALUES (?, ?, ?, ?, ?, ?)").run(1, 0, null, "user_message", "t1", JSON.stringify({ timestamp: "2026-12-23T00:00:00.000Z" }));
      pDb.prepare("INSERT INTO timeline_rows VALUES (?, ?, ?, ?, ?, ?)").run(1, 1, null, "assistant_message", "t1", JSON.stringify({ timestamp: "2026-12-23T00:10:00.000Z" }));
      pDb.prepare("INSERT INTO timeline_rows VALUES (?, ?, ?, ?, ?, ?)").run(1, 2, null, "user_message", "t2", JSON.stringify({ timestamp: "2026-12-23T00:11:00.000Z" }));
      pDb.prepare("INSERT INTO timeline_rows VALUES (?, ?, ?, ?, ?, ?)").run(1, 3, null, "assistant_message", "t2", JSON.stringify({ timestamp: "2026-12-23T00:21:00.000Z" }));
      pDb.close();

      const fb = readPaseoFallbackTelemetry({
        agentId: "omp-fallback-multi",
        provider: "omp",
        model: "local-anthropic/combo/claude-opus-5-6",
        lastUsage: { inputTokens: 100, cachedInputTokens: 4_000_000, outputTokens: 33_900, totalCostUsd: 2.68 },
        pricingMode: "promo",
        dbPath: paseoDbPath,
        sqlite,
      });
      assert.ok(fb);
      assert.equal(fb.turnCount, 2);
      assert.equal(fb.avgTps, null);
      assert.equal(fb.latestTps, null);
      assert.equal(fb.peakTps, null);
      assert.equal(fb.modelTimeMs, 1_200_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tracks lastActivityMs accurately across basic, standard fallback, turn timers, and native adapters", () => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-last-activity-"));
    const { sqlite, openWritable } = createTestSqlite();
    clearTurnTracker();
    clearClaudeCache();

    try {
      // 1. basic tier fallback (e.g. lumencortex with contextWindow-only lastUsage)
      const lcDbPath = join(dir, "lc.db");
      const lcDb = openWritable(lcDbPath);
      lcDb.exec(`
        CREATE TABLE timeline_scopes (id INTEGER PRIMARY KEY, agent_id TEXT, subagent_id TEXT);
        CREATE TABLE timeline_rows (scope_id INTEGER, seq_start INTEGER, retired_by INTEGER, item_type TEXT, turn_id TEXT, row TEXT);
      `);
      const tUser = Date.parse("2026-12-26T04:36:33.000Z");
      const tReason = Date.parse("2026-12-26T04:38:00.000Z");
      const tTool = Date.parse("2026-12-26T04:40:00.000Z");
      const tNullTurnAssistant = Date.parse("2026-12-26T04:42:57.000Z");
      const tSwitch = Date.parse("2026-12-26T04:45:00.000Z");

      lcDb.prepare("INSERT INTO timeline_scopes VALUES (?, ?, ?)").run(1, "lc-agent", null);
      lcDb.prepare("INSERT INTO timeline_rows VALUES (?, ?, ?, ?, ?, ?)").run(
        1, 0, null, "user_message", "t1", JSON.stringify({ timestamp: new Date(tUser).toISOString() }),
      );
      lcDb.prepare("INSERT INTO timeline_rows VALUES (?, ?, ?, ?, ?, ?)").run(
        1, 1, null, "reasoning", "t1", JSON.stringify({ timestamp: new Date(tReason).toISOString() }),
      );
      lcDb.prepare("INSERT INTO timeline_rows VALUES (?, ?, ?, ?, ?, ?)").run(
        1, 2, null, "tool_call", "t1", JSON.stringify({ timestamp: new Date(tTool).toISOString() }),
      );
      lcDb.prepare("INSERT INTO timeline_rows VALUES (?, ?, ?, ?, ?, ?)").run(
        1, 3, null, "assistant_message", null, JSON.stringify({ timestamp: new Date(tNullTurnAssistant).toISOString() }),
      );
      lcDb.prepare("INSERT INTO timeline_rows VALUES (?, ?, ?, ?, ?, ?)").run(
        1, 4, null, "provider_switch", null, JSON.stringify({ timestamp: new Date(tSwitch).toISOString() }),
      );

      // 2. basic tier fallback with ONLY a user_message row (no model activity yet)
      lcDb.prepare("INSERT INTO timeline_scopes VALUES (?, ?, ?)").run(2, "lc-user-only", null);
      lcDb.prepare("INSERT INTO timeline_rows VALUES (?, ?, ?, ?, ?, ?)").run(
        2, 0, null, "user_message", "t1", JSON.stringify({ timestamp: new Date(tUser).toISOString() }),
      );
      lcDb.close();

      const lcSnap = readPaseoFallbackTelemetry({
        agentId: "lc-agent",
        provider: "lumencortex",
        model: "local-anthropic/claude-sonnet-5-6",
        lastUsage: { contextWindowMaxTokens: 384_000, contextWindowUsedTokens: 326_469 },
        pricingMode: "promo",
        fallbackUpdatedAtMs: Date.parse("2026-12-26T04:50:00.000Z"),
        dbPath: lcDbPath,
        sqlite,
      });
      assert.ok(lcSnap);
      assert.equal(lcSnap.telemetryTier, "basic");
      assert.equal(lcSnap.providerLabel, "LumenCortex");
      assert.equal(lcSnap.lastActivityMs, tNullTurnAssistant);
      assert.equal(resolveSessionLastActivityMs(lcSnap), tNullTurnAssistant);

      const userOnlySnap = readPaseoFallbackTelemetry({
        agentId: "lc-user-only",
        provider: "lumencortex",
        model: "local-anthropic/claude-sonnet-5-6",
        lastUsage: null,
        pricingMode: "promo",
        dbPath: lcDbPath,
        sqlite,
      });
      assert.ok(userOnlySnap);
      assert.equal(userOnlySnap.telemetryTier, "basic");
      assert.equal(userOnlySnap.lastActivityMs, null);
      assert.equal(resolveSessionLastActivityMs(userOnlySnap), null);

      // 3. recordTurnEnd without prior recordTurnStart
      const tEndOk = Date.parse("2026-12-26T04:43:29.000Z");
      const tEndFail = Date.parse("2026-12-26T04:44:00.000Z");
      recordTurnEnd("turn-ok-only", tEndOk, false);
      const turnOkSnap = readPaseoFallbackTelemetry({
        agentId: "turn-ok-only",
        provider: "lumencortex",
        model: "local-anthropic/claude-sonnet-5-6",
        lastUsage: null,
        pricingMode: "promo",
        dbPath: join(dir, "missing.db"),
        sqlite,
      });
      assert.ok(turnOkSnap);
      assert.equal(turnOkSnap.lastActivityMs, tEndOk);

      recordTurnEnd("turn-fail-only", tEndFail, true);
      const turnFailSnap = readPaseoFallbackTelemetry({
        agentId: "turn-fail-only",
        provider: "lumencortex",
        model: "local-anthropic/claude-sonnet-5-6",
        lastUsage: { inputTokens: 100, outputTokens: 20 },
        pricingMode: "promo",
        dbPath: join(dir, "missing.db"),
        sqlite,
      });
      assert.ok(turnFailSnap);
      assert.equal(turnFailSnap.lastActivityMs, null);

      // 4. standard tier fallback without DB or turn timer must NOT fabricate Date.now()
      const stdNoTs = readPaseoFallbackTelemetry({
        agentId: "std-no-ts",
        provider: "copilot",
        model: "gpt-4o",
        lastUsage: { inputTokens: 500, cachedInputTokens: 200, outputTokens: 50 },
        pricingMode: "promo",
        dbPath: join(dir, "missing.db"),
        sqlite,
      });
      assert.ok(stdNoTs);
      assert.equal(stdNoTs.telemetryTier, "standard");
      assert.equal(stdNoTs.lastActivityMs, null);
      assert.equal(stdNoTs.recentSeries[0]?.timestampMs, null);
      assert.equal(resolveSessionLastActivityMs(stdNoTs), null);

      const fallbackTs = Date.parse("2026-12-26T04:41:00.000Z");
      const stdWithFallback = readPaseoFallbackTelemetry({
        agentId: "std-with-fallback",
        provider: "copilot",
        model: "gpt-4o",
        lastUsage: { inputTokens: 500, cachedInputTokens: 200, outputTokens: 50 },
        pricingMode: "promo",
        fallbackUpdatedAtMs: fallbackTs,
        dbPath: join(dir, "missing.db"),
        sqlite,
      });
      assert.ok(stdWithFallback);
      assert.equal(stdWithFallback.telemetryTier, "standard");
      assert.equal(stdWithFallback.lastActivityMs, fallbackTs);
      assert.equal(stdWithFallback.recentSeries[0]?.timestampMs, fallbackTs);

      // 5. standard-tier native adapter (claude) populates lastActivityMs
      const claudeTs = Date.parse("2026-12-26T04:42:05.000Z");
      const claudeDir = join(dir, "claude-projects", "proj-a");
      mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "claude-ts-1.jsonl"),
        [
          JSON.stringify({
            type: "user",
            timestamp: "2026-12-26T04:42:00.000Z",
            message: { role: "user", content: "hi" },
          }),
          JSON.stringify({
            type: "assistant",
            timestamp: new Date(claudeTs).toISOString(),
            message: {
              id: "msg_ts_1",
              model: "claude-sonnet-4-5",
              stop_reason: "end_turn",
              usage: { input_tokens: 400, cache_creation_input_tokens: 0, cache_read_input_tokens: 1200, output_tokens: 80 },
              content: [{ type: "text", text: "ok" }],
            },
          }),
        ].join("\n") + "\n",
      );
      const claudeSnap = readClaudeSessionTelemetry({
        agentId: "claude-ts-agent",
        sessionId: "claude-ts-1",
        nativeHandle: null,
        model: "claude-sonnet-4-5",
        pricingMode: "promo",
        searchDirs: [join(dir, "claude-projects")],
      });
      assert.ok(claudeSnap);
      assert.equal(claudeSnap.telemetryTier, "standard");
      assert.equal(claudeSnap.lastActivityMs, claudeTs);
      assert.equal(resolveSessionLastActivityMs(claudeSnap), claudeTs);

      // 6. SessionTelemetrySnapshotSchema defaults missing lastActivityMs to null and preserves numeric value
      const legacyPayload = { ...makeSessionSnapshot("legacy-1", "conv-1", 1234) } as Record<string, unknown>;
      delete legacyPayload.lastActivityMs;
      assert.equal(SessionTelemetrySnapshotSchema.parse(legacyPayload).lastActivityMs, null);
      assert.equal(SessionTelemetrySnapshotSchema.parse(lcSnap).lastActivityMs, tNullTurnAssistant);
    } finally {
      clearTurnTracker();
      clearClaudeCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not double-count cachedInputTokens when cumulative inputTokens exceeds per-turn contextWindowUsedTokens", () => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-cumulative-usage-"));
    const { sqlite } = createTestSqlite();
    clearTurnTracker();
    try {
      // Cumulative inclusive usage (e.g. LumenCortex multi-step turn: 1,273,754 input incl. 1,133,568 cached; latest turn context = 63,907)
      const cumulativeSnap = readPaseoFallbackTelemetry({
        agentId: "lc-cumulative",
        provider: "lumencortex",
        model: "local/deepseek-v4.1-flash",
        lastUsage: {
          inputTokens: 1_273_754,
          cachedInputTokens: 1_133_568,
          outputTokens: 57_540,
          contextWindowMaxTokens: 320_000,
          contextWindowUsedTokens: 63_907,
        },
        pricingMode: "promo",
        dbPath: join(dir, "missing.db"),
        sqlite,
      });
      assert.ok(cumulativeSnap);
      assert.equal(cumulativeSnap.inputTokens, 140_186);
      assert.equal(cumulativeSnap.cacheReadTokens, 1_133_568);
      assert.equal(cumulativeSnap.outputTokens, 57_540);
      assert.equal(cumulativeSnap.totalTokens, 1_331_294);
      assert.equal(cumulativeSnap.cacheHitPct, 89);

      // Anthropic-style split usage where contextWindowUsedTokens equals inputTokens + cachedInputTokens
      const splitSnap = readPaseoFallbackTelemetry({
        agentId: "anthropic-split",
        provider: "claude",
        model: "claude-sonnet-4-5",
        lastUsage: {
          inputTokens: 5_000,
          cachedInputTokens: 2_000,
          outputTokens: 300,
          contextWindowMaxTokens: 200_000,
          contextWindowUsedTokens: 7_000,
        },
        pricingMode: "promo",
        dbPath: join(dir, "missing.db"),
        sqlite,
      });
      assert.ok(splitSnap);
      assert.equal(splitSnap.inputTokens, 5_000);
      assert.equal(splitSnap.cacheReadTokens, 2_000);
      assert.equal(splitSnap.totalTokens, 7_300);
    } finally {
      clearTurnTracker();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("computes LumenCortex workspace keys and resolves per-step, aggregate-only, mixed, and subagent telemetry from lumencortex.db", () => {
    const { sqlite, openWritable } = createTestSqlite();
    const dir = mkdtempSync(join(tmpdir(), "agy-tel-lc-"));
    clearLumenCortexCache();

    const createLcSchema = (db: ReturnType<typeof openWritable>) => {
      db.exec(`
        CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          status TEXT NOT NULL,
          provider TEXT,
          model TEXT,
          model_ref TEXT,
          goal TEXT NOT NULL DEFAULT '',
          metadata_json TEXT NOT NULL DEFAULT '{}',
          final TEXT,
          usage_json TEXT,
          error_json TEXT
        );
        CREATE TABLE session_messages (
          session_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          role TEXT NOT NULL,
          json TEXT NOT NULL,
          reasoning_text TEXT
        );
        CREATE TABLE agent_steps (
          session_id TEXT NOT NULL,
          step INTEGER NOT NULL,
          json TEXT NOT NULL
        );
        CREATE TABLE request_envelopes (
          request_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          run_id TEXT,
          step INTEGER NOT NULL,
          attempt INTEGER NOT NULL DEFAULT 0,
          purpose TEXT NOT NULL DEFAULT 'main',
          state TEXT NOT NULL DEFAULT 'answered',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          effort_json TEXT
        );
        CREATE TABLE runtime_events (
          cursor INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          run_id TEXT,
          sequence INTEGER NOT NULL,
          type TEXT NOT NULL,
          event_json TEXT NOT NULL
        );
        CREATE TABLE session_relations (
          child_session_id TEXT PRIMARY KEY,
          parent_session_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          created_at TEXT NOT NULL,
          metadata_json TEXT NOT NULL DEFAULT '{}'
        );
        CREATE TABLE child_run_spend (
          session_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          requests INTEGER NOT NULL,
          tools INTEGER NOT NULL,
          tokens INTEGER NOT NULL,
          cost REAL NOT NULL,
          unpriced INTEGER NOT NULL,
          uncertain_usage INTEGER NOT NULL DEFAULT 0
        );
      `);
    };

    try {
      // Exact match against real LumenCortex runtime/statedir.go workspaceKey
      assert.equal(computeLumenCortexWorkspaceKey("/private/tmp"), "tmp-11fe14a563f7aed6");

      const stateRoot = join(dir, "state-workspaces");
      const workDir = join(dir, "my-workspace");
      mkdirSync(workDir, { recursive: true });
      const wsKey = computeLumenCortexWorkspaceKey(workDir);
      const wsDbDir = join(stateRoot, wsKey);
      mkdirSync(wsDbDir, { recursive: true });
      const dbPath = join(wsDbDir, "lumencortex.db");

      const db = openWritable(dbPath);
      createLcSchema(db);

      // --- Session 1: Modern per-step data.usage in runtime_events (llm.complete) ---
      const sid1 = "session_per_step_001";
      db.prepare(
        "INSERT INTO sessions (id, created_at, updated_at, status, provider, model, model_ref, usage_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        sid1,
        "2026-12-28T10:00:00.000Z",
        "2026-12-28T10:01:00.000Z",
        "completed",
        "local",
        "combo/deepseek-v4.1-flash",
        "local/deepseek-v4.1-flash",
        JSON.stringify({
          promptTokens: 120_000,
          completionTokens: 4_500,
          totalTokens: 124_500,
          requests: 3,
          inputUsage: {
            ordinary: { tokens: 20_000, known: 3 },
            cacheRead: { tokens: 100_000, known: 3 },
            cacheWrite: { tokens: 0, known: 0 },
          },
          outputUsage: { reasoning: { tokens: 2_500, known: 3 } },
        }),
      );
      db.prepare("INSERT INTO session_messages VALUES (?, ?, ?, ?, ?)").run(sid1, 0, "user", "{}", null);
      db.prepare("INSERT INTO session_messages VALUES (?, ?, ?, ?, ?)").run(sid1, 3, "user", "{}", null);

      db.prepare("INSERT INTO agent_steps VALUES (?, ?, ?)").run(
        sid1,
        1,
        JSON.stringify({
          step: 1,
          modelRef: "local/deepseek-v4.1-flash",
          promptTokens: 30_000,
          contextBudget: { contextLimit: 320_000 },
          toolCalls: [{ id: "tc-1", name: "bash" }],
        }),
      );
      db.prepare("INSERT INTO agent_steps VALUES (?, ?, ?)").run(
        sid1,
        2,
        JSON.stringify({
          step: 2,
          modelRef: "local/deepseek-v4.1-flash",
          promptTokens: 40_000,
          contextBudget: { contextLimit: 320_000 },
          toolCalls: [],
        }),
      );
      db.prepare("INSERT INTO agent_steps VALUES (?, ?, ?)").run(
        sid1,
        3,
        JSON.stringify({
          step: 3,
          modelRef: "local/deepseek-v4.1-flash",
          promptTokens: 50_000,
          contextBudget: { contextLimit: 320_000 },
          toolCalls: [],
        }),
      );

      db.prepare(
        "INSERT INTO request_envelopes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        "rq-1",
        sid1,
        "run-1",
        1,
        0,
        "main",
        "answered",
        "2026-12-28T10:00:00.000Z",
        "2026-12-28T10:00:10.000Z",
        JSON.stringify({ requested: "max", effective: "max" }),
      );
      db.prepare(
        "INSERT INTO request_envelopes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        "rq-2",
        sid1,
        "run-1",
        2,
        0,
        "main",
        "answered",
        "2026-12-28T10:00:12.000Z",
        "2026-12-28T10:00:22.000Z",
        JSON.stringify({ requested: "high", effective: "high" }),
      );
      db.prepare(
        "INSERT INTO request_envelopes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        "rq-3",
        sid1,
        "run-2",
        3,
        0,
        "main",
        "answered",
        "2026-12-28T10:00:30.000Z",
        "2026-12-28T10:00:50.000Z",
        JSON.stringify({ requested: "max", effective: "max" }),
      );
      db.prepare(
        "INSERT INTO request_envelopes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        "rq-compact",
        sid1,
        "run-2",
        3,
        0,
        "compaction",
        "answered",
        "2026-12-28T10:00:25.000Z",
        "2026-12-28T10:00:27.000Z",
        null,
      );

      const perStepCompletes = [
        {
          seq: 1,
          id: "ev-1",
          at: "2026-12-28T10:00:10.000Z",
          step: 1,
          requestId: "rq-1",
          elapsedMs: 10_000,
          promptTokens: 30_000,
          cacheRead: 20_000,
          completionTokens: 1_000,
          reasoning: 500,
        },
        {
          seq: 5,
          id: "ev-2",
          at: "2026-12-28T10:00:22.000Z",
          step: 2,
          requestId: "rq-2",
          elapsedMs: 10_000,
          promptTokens: 40_000,
          cacheRead: 35_000,
          completionTokens: 1_500,
          reasoning: 1_000,
        },
        {
          seq: 9,
          id: "ev-3",
          at: "2026-12-28T10:00:50.000Z",
          step: 3,
          requestId: "rq-3",
          elapsedMs: 20_000,
          promptTokens: 50_000,
          cacheRead: 45_000,
          completionTokens: 2_000,
          reasoning: 1_000,
        },
      ];
      for (const c of perStepCompletes) {
        db.prepare(
          "INSERT INTO runtime_events (id, session_id, run_id, sequence, type, event_json) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(
          c.id,
          sid1,
          "run-1",
          c.seq,
          "llm.complete",
          JSON.stringify({
            id: c.id,
            at: c.at,
            type: "llm.complete",
            sessionId: sid1,
            data: {
              step: c.step,
              requestId: c.requestId,
              model: "combo/deepseek-v4.1-flash",
              modelRef: "local/deepseek-v4.1-flash",
              provider: "local",
              purpose: "main",
              elapsedMs: c.elapsedMs,
              usage: {
                promptTokens: c.promptTokens,
                completionTokens: c.completionTokens,
                totalTokens: c.promptTokens + c.completionTokens,
                inputUsage: {
                  cacheRead: { tokens: c.cacheRead, known: 1 },
                  cacheWrite: { tokens: 0, known: 0 },
                  ordinary: { tokens: c.promptTokens - c.cacheRead, known: 1 },
                },
                outputUsage: {
                  reasoning: { tokens: c.reasoning, known: 1 },
                },
              },
            },
          }),
        );
      }
      db.prepare(
        "INSERT INTO runtime_events (id, session_id, run_id, sequence, type, event_json) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(
        "ev-t1",
        sid1,
        "run-1",
        2,
        "tool.start",
        JSON.stringify({
          id: "ev-t1",
          correlationId: "tc-1",
          at: "2026-12-28T10:00:10.500Z",
          type: "tool.start",
          data: { name: "bash" },
        }),
      );
      db.prepare(
        "INSERT INTO runtime_events (id, session_id, run_id, sequence, type, event_json) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(
        "ev-t2",
        sid1,
        "run-1",
        3,
        "tool.end",
        JSON.stringify({
          id: "ev-t2",
          correlationId: "tc-1",
          at: "2026-12-28T10:00:12.000Z",
          type: "tool.end",
          data: { name: "bash", ok: true },
        }),
      );
      db.prepare(
        "INSERT INTO runtime_events (id, session_id, run_id, sequence, type, event_json) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(
        "ev-retry",
        sid1,
        "run-1",
        4,
        "provider.retry",
        JSON.stringify({ id: "ev-retry", at: "2026-12-28T10:00:11.000Z", type: "provider.retry", data: {} }),
      );

      // Subagent relation + spend
      db.prepare(
        "INSERT INTO sessions (id, created_at, updated_at, status, provider, model, model_ref, usage_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        "session_child_001",
        "2026-12-28T10:00:15.000Z",
        "2026-12-28T10:00:19.000Z",
        "completed",
        "local",
        "combo/deepseek-v4.1-flash",
        "local/deepseek-v4.1-flash",
        null,
      );
      db.prepare("INSERT INTO session_relations VALUES (?, ?, ?, ?, ?)").run(
        "session_child_001",
        sid1,
        "subagent",
        "2026-12-28T10:00:15.000Z",
        "{}",
      );
      db.prepare("INSERT INTO child_run_spend VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
        sid1,
        "child-run-1",
        2,
        1,
        15_000,
        0.02,
        0,
        0,
      );

      // --- Session 2: Legacy aggregate-only sessions.usage_json (no data.usage on llm.complete) ---
      const sid2 = "session_legacy_agg_002";
      db.prepare(
        "INSERT INTO sessions (id, created_at, updated_at, status, provider, model, model_ref, usage_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        sid2,
        "2026-12-28T01:07:06.000Z",
        "2026-12-28T01:14:22.000Z",
        "completed",
        "local",
        "combo/deepseek-v4.1-flash",
        "local/deepseek-v4.1-flash",
        JSON.stringify({
          promptTokens: 1_273_754,
          completionTokens: 57_540,
          totalTokens: 1_331_294,
          requests: 20,
          inputUsage: {
            ordinary: { tokens: 90_808, known: 19, derived: 19 },
            cacheRead: { tokens: 1_133_568, known: 19 },
            cacheWrite: { tokens: 0, known: 0 },
          },
          outputUsage: { reasoning: { tokens: 36_342, known: 11 } },
        }),
      );
      db.prepare("INSERT INTO session_messages VALUES (?, ?, ?, ?, ?)").run(sid2, 0, "user", "{}", null);
      db.prepare("INSERT INTO agent_steps VALUES (?, ?, ?)").run(
        sid2,
        20,
        JSON.stringify({
          step: 20,
          modelRef: "local/deepseek-v4.1-flash",
          promptTokens: 63_907,
          contextBudget: { contextLimit: 320_000 },
          toolCalls: [{ id: "tc-agg-1", name: "bash" }],
        }),
      );
      db.prepare(
        "INSERT INTO request_envelopes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        "rq-agg-20",
        sid2,
        "run-agg",
        20,
        0,
        "main",
        "answered",
        "2026-12-28T01:14:13.000Z",
        "2026-12-28T01:14:22.000Z",
        JSON.stringify({ requested: "max", effective: "max" }),
      );
      // Auxiliary title-generation envelope with effort=low must NOT overwrite main session effort=max
      db.prepare(
        "INSERT INTO request_envelopes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        "rq-agg-title",
        sid2,
        "run-agg",
        0,
        0,
        "title",
        "unknown",
        "2026-12-28T01:14:23.000Z",
        "2026-12-28T01:14:24.000Z",
        JSON.stringify({ requested: "low", effective: "low" }),
      );
      db.prepare(
        "INSERT INTO runtime_events (id, session_id, run_id, sequence, type, event_json) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(
        "ev-agg-1",
        sid2,
        "run-agg",
        1,
        "llm.complete",
        JSON.stringify({
          id: "ev-agg-1",
          at: "2026-12-28T01:10:00.000Z",
          type: "llm.complete",
          data: { step: 1, modelRef: "local/deepseek-v4.1-flash", elapsedMs: 200_000 },
        }),
      );
      db.prepare(
        "INSERT INTO runtime_events (id, session_id, run_id, sequence, type, event_json) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(
        "ev-agg-2",
        sid2,
        "run-agg",
        2,
        "llm.complete",
        JSON.stringify({
          id: "ev-agg-2",
          at: "2026-12-28T01:14:22.000Z",
          type: "llm.complete",
          data: { step: 20, modelRef: "local/deepseek-v4.1-flash", elapsedMs: 226_682 },
        }),
      );

      // --- Session 3: Mixed upgrade session (step 1 has no data.usage, step 2 has data.usage) ---
      const sid3 = "session_mixed_003";
      db.prepare(
        "INSERT INTO sessions (id, created_at, updated_at, status, provider, model, model_ref, usage_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        sid3,
        "2026-12-28T11:00:00.000Z",
        "2026-12-28T11:02:00.000Z",
        "completed",
        "local",
        "combo/deepseek-v4.1-flash",
        "local/deepseek-v4.1-flash",
        JSON.stringify({
          promptTokens: 100_000,
          completionTokens: 3_000,
          totalTokens: 103_000,
          requests: 2,
          inputUsage: { cacheRead: { tokens: 80_000, known: 2 } },
          outputUsage: { reasoning: { tokens: 1_500, known: 2 } },
        }),
      );
      db.prepare(
        "INSERT INTO runtime_events (id, session_id, run_id, sequence, type, event_json) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(
        "ev-mix-1",
        sid3,
        "run-mix",
        1,
        "llm.complete",
        JSON.stringify({
          id: "ev-mix-1",
          at: "2026-12-28T11:00:10.000Z",
          type: "llm.complete",
          data: { step: 1, modelRef: "local/deepseek-v4.1-flash", elapsedMs: 10_000 },
        }),
      );
      db.prepare(
        "INSERT INTO runtime_events (id, session_id, run_id, sequence, type, event_json) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(
        "ev-mix-2",
        sid3,
        "run-mix",
        2,
        "llm.complete",
        JSON.stringify({
          id: "ev-mix-2",
          at: "2026-12-28T11:01:00.000Z",
          type: "llm.complete",
          data: {
            step: 2,
            modelRef: "local/deepseek-v4.1-flash",
            elapsedMs: 10_000,
            usage: {
              promptTokens: 60_000,
              completionTokens: 1_000,
              totalTokens: 61_000,
              inputUsage: { cacheRead: { tokens: 50_000, known: 1 } },
              outputUsage: { reasoning: { tokens: 500, known: 1 } },
            },
          },
        }),
      );

      db.close();

      // Verify DB locator via cwd AND via stateRoot scan when cwd is omitted
      assert.equal(locateLumenCortexDbPath({ cwd: workDir, sessionId: sid1, stateRoot, sqlite }), dbPath);
      assert.equal(locateLumenCortexDbPath({ cwd: null, sessionId: sid1, stateRoot, sqlite }), dbPath);

      // 1. Per-step session verification
      const snap1 = readLumenCortexSessionTelemetry({
        agentId: "agent-lc-1",
        sessionId: sid1,
        cwd: workDir,
        model: null,
        pricingMode: "promo",
        stateRoot,
        sqlite,
      });
      assert.ok(snap1);
      SessionTelemetrySnapshotSchema.parse(snap1);
      assert.equal(snap1.source, "lumencortex");
      assert.equal(snap1.providerLabel, "LumenCortex");
      assert.equal(snap1.telemetryTier, "standard");
      assert.equal(snap1.turnCount, 2);
      assert.equal(snap1.requests, 3);
      assert.equal(snap1.recentSeries.length, 3);
      assert.equal(snap1.inputTokens, 20_000);
      assert.equal(snap1.cacheReadTokens, 100_000);
      assert.equal(snap1.outputTokens, 4_500);
      assert.equal(snap1.thinkingTokens, 2_500);
      assert.equal(snap1.totalTokens, 124_500);
      assert.equal(snap1.cacheHitPct, 83.3);
      assert.equal(snap1.modelTimeMs, 40_000);
      assert.equal(snap1.avgTps, 112.5);
      assert.equal(snap1.toolCount, 1);
      assert.equal(snap1.toolTimeMs, 1500);
      assert.equal(snap1.retryCount, 1);
      assert.equal(snap1.latestEffort, "max");
      assert.equal(snap1.context?.usedTokens, 50_000);
      assert.equal(snap1.context?.maxTokens, 320_000);
      assert.equal(snap1.context?.compactionCount, 1);
      assert.deepEqual(
        snap1.recentSeries.map((p) => p.compacted),
        [false, false, true],
      );
      assert.deepEqual(snap1.subagents, {
        count: 1,
        requests: 2,
        errorCount: 0,
        totalTokens: 15_000,
        costUsd: 0.02,
      });
      assert.equal(snap1.lastActivityMs, Date.parse("2026-12-28T10:01:00.000Z"));

      // 2. Legacy aggregate-only session (mirrors 806e2a0a when Paseo LastUsage is null!)
      const snap2 = readLumenCortexSessionTelemetry({
        agentId: "agent-lc-2",
        sessionId: sid2,
        cwd: workDir,
        model: "local/deepseek-v4.1-flash",
        pricingMode: "promo",
        stateRoot,
        sqlite,
      });
      assert.ok(snap2);
      SessionTelemetrySnapshotSchema.parse(snap2);
      assert.equal(snap2.source, "lumencortex");
      assert.equal(snap2.telemetryTier, "standard");
      assert.equal(snap2.inputTokens, 140_186);
      assert.equal(snap2.cacheReadTokens, 1_133_568);
      assert.equal(snap2.outputTokens, 57_540);
      assert.equal(snap2.thinkingTokens, 36_342);
      assert.equal(snap2.totalTokens, 1_331_294);
      assert.equal(snap2.cacheHitPct, 89);
      assert.equal(snap2.modelTimeMs, 426_682);
      assert.equal(snap2.avgTps, 134.9);
      assert.equal(snap2.recentSeries.length, 1);
      assert.equal(snap2.requests, 20);
      assert.equal(snap2.successCount, 20);
      assert.equal(snap2.latestEffort, "max");
      assert.equal(snap2.context?.usedTokens, 63_907);
      assert.equal(snap2.context?.maxTokens, 320_000);
      assert.equal(snap2.lastActivityMs, Date.parse("2026-12-28T01:14:22.000Z"));

      // 3. Mixed session preserves totalTokens AND multi-point series
      const snap3 = readLumenCortexSessionTelemetry({
        agentId: "agent-lc-3",
        sessionId: sid3,
        cwd: workDir,
        model: null,
        pricingMode: "promo",
        stateRoot,
        sqlite,
      });
      assert.ok(snap3);
      assert.equal(snap3.totalTokens, 103_000);
      assert.equal(snap3.cacheReadTokens, 80_000);
      assert.equal(snap3.outputTokens, 3_000);
      assert.equal(snap3.thinkingTokens, 1_500);
      assert.equal(snap3.recentSeries.length, 2);

      // 4. In-flight Step 1 session (0 completed steps, 0 usage) returns null so Paseo fallback can supply live turn timing
      const emptyDb = openWritable(dbPath);
      emptyDb
        .prepare(
          "INSERT INTO sessions (id, created_at, updated_at, status, provider, model, model_ref, usage_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run("session_inflight_step1", "2026-12-28T12:00:00.000Z", "2026-12-28T12:00:01.000Z", "running", "local", "combo/deepseek-v4.1-flash", "local/deepseek-v4.1-flash", null);
      emptyDb.prepare("INSERT INTO session_messages VALUES (?, ?, ?, ?, ?)").run("session_inflight_step1", 0, "user", "{}", null);
      emptyDb.close();
      assert.equal(
        readLumenCortexSessionTelemetry({
          agentId: "agent-lc-inflight",
          sessionId: "session_inflight_step1",
          cwd: workDir,
          model: "local/deepseek-v4.1-flash",
          pricingMode: "promo",
          stateRoot,
          sqlite,
        }),
        null,
      );

      // 5. Legacy in-workspace .lumencortex/lumencortex.db discovery
      const legacyWorkDir = join(dir, "legacy-workspace");
      mkdirSync(join(legacyWorkDir, ".lumencortex"), { recursive: true });
      const legacyDbPath = join(legacyWorkDir, ".lumencortex", "lumencortex.db");
      const legacyDb = openWritable(legacyDbPath);
      createLcSchema(legacyDb);
      legacyDb
        .prepare(
          "INSERT INTO sessions (id, created_at, updated_at, status, provider, model, model_ref, usage_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          "session_in_workspace",
          "2026-12-28T09:00:00.000Z",
          "2026-12-28T09:00:05.000Z",
          "completed",
          "local",
          "combo/deepseek-v4.1-flash",
          "local/deepseek-v4.1-flash",
          JSON.stringify({ promptTokens: 5000, completionTokens: 200, totalTokens: 5200, requests: 1 }),
        );
      legacyDb.close();
      assert.equal(
        locateLumenCortexDbPath({ cwd: legacyWorkDir, sessionId: "session_in_workspace", stateRoot, sqlite }),
        legacyDbPath,
      );

      // 5. End-to-end resolveNonAgySessionTelemetry routes provider=lumencortex to native DB even when lastUsage is null
      const prevXdg = process.env.XDG_STATE_HOME;
      const xdgRoot = join(dir, "xdg-state");
      const xdgWsDir = join(xdgRoot, "lumencortex", "workspaces", wsKey);
      mkdirSync(xdgWsDir, { recursive: true });
      const xdgDb = openWritable(join(xdgWsDir, "lumencortex.db"));
      createLcSchema(xdgDb);
      xdgDb
        .prepare(
          "INSERT INTO sessions (id, created_at, updated_at, status, provider, model, model_ref, usage_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          "session_routed_001",
          "2026-12-28T08:00:00.000Z",
          "2026-12-28T08:00:10.000Z",
          "completed",
          "local",
          "combo/deepseek-v4.1-flash",
          "local/deepseek-v4.1-flash",
          JSON.stringify({
            promptTokens: 50_000,
            completionTokens: 2_000,
            totalTokens: 52_000,
            requests: 2,
            inputUsage: { cacheRead: { tokens: 40_000, known: 2 } },
            outputUsage: { reasoning: { tokens: 1_000, known: 2 } },
          }),
        );
      xdgDb.close();
      process.env.XDG_STATE_HOME = xdgRoot;
      try {
        const routed = resolveNonAgySessionTelemetry({
          agentId: "agent-lc-routed",
          provider: "lumencortex",
          persistence: {
            provider: "lumencortex",
            sessionId: "session_routed_001",
            nativeHandle: "session_routed_001",
            metadata: { cwd: workDir, model: "local/deepseek-v4.1-flash", thinkingOptionId: "max" },
          },
          model: "local/deepseek-v4.1-flash",
          effort: "max",
          lastUsage: null,
          pricingMode: "promo",
        });
        assert.ok(routed);
        assert.equal(routed.source, "lumencortex");
        assert.equal(routed.telemetryTier, "standard");
        assert.equal(routed.totalTokens, 52_000);
        assert.equal(routed.cacheHitPct, 80);
      } finally {
        if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevXdg;
      }
    } finally {
      clearLumenCortexCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retains extended history up to MAX_SESSION_CHART_POINTS and preserves per-point compaction markers", () => {
    const t0 = Date.parse("2026-12-28T10:00:00.000Z");
    const gens30 = Array.from({ length: 30 }, (_, i) => ({
      id: `g-${i}`,
      timestampMs: t0 + i * 10_000,
      requestedModel: "claude-sonnet-4-6",
      responseModel: "claude-sonnet-4-6",
      inputTokens: 1000,
      cacheReadTokens: 9000,
      outputTokens: 500,
      durationMs: 5000,
      compacted: i === 5 || i === 22,
    }));

    const snap30 = buildProviderTelemetrySnapshot({
      agentId: "agent-history-30",
      conversationId: "conv-history-30",
      provider: "claude",
      source: "claude",
      telemetryTier: "standard",
      turnCount: 30,
      stepCount: 30,
      toolCount: 0,
      toolTimeMs: null,
      compactionCount: 2,
      generations: gens30,
      pricingMode: "promo",
    });

    assert.equal(snap30.recentSeries.length, 30);
    assert.equal(snap30.recentSeries[0].idx, 0);
    assert.equal(snap30.recentSeries[29].idx, 29);
    assert.equal(snap30.recentSeries[5].compacted, true);
    assert.equal(snap30.recentSeries[22].compacted, true);
    assert.equal(snap30.recentSeries[6].compacted, false);

    // Long session > MAX_SESSION_CHART_POINTS keeps the latest window with true global idx
    const gens240 = Array.from({ length: 240 }, (_, i) => ({
      id: `g240-${i}`,
      timestampMs: t0 + i * 5000,
      requestedModel: "claude-sonnet-4-6",
      responseModel: "claude-sonnet-4-6",
      inputTokens: 500,
      cacheReadTokens: 4500,
      outputTokens: 300,
      durationMs: 3000,
      compacted: i === 180,
    }));
    const snap240 = buildProviderTelemetrySnapshot({
      agentId: "agent-history-240",
      conversationId: "conv-history-240",
      provider: "claude",
      source: "claude",
      telemetryTier: "standard",
      turnCount: 240,
      stepCount: 240,
      toolCount: 0,
      toolTimeMs: null,
      compactionCount: 1,
      generations: gens240,
      pricingMode: "promo",
    });

    assert.equal(snap240.recentSeries.length, MAX_SESSION_CHART_POINTS);
    assert.equal(snap240.recentSeries[0].idx, 240 - MAX_SESSION_CHART_POINTS);
    assert.equal(snap240.recentSeries[snap240.recentSeries.length - 1].idx, 239);
    const compactedPoint = snap240.recentSeries.find((p) => p.compacted);
    assert.equal(compactedPoint?.idx, 180);
  });

  it("tags the exact post-compaction generation in Claude, Codex, and OMP adapters", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-compact-markers-"));
    try {
      // Claude JSONL: compact_boundary marks only the next assistant generation
      const claudeDir = join(dir, "claude", "proj");
      mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "claude-sess-1.jsonl"),
        [
          JSON.stringify({
            type: "user",
            timestamp: "2026-12-28T10:00:00.000Z",
            message: { role: "user", content: "step 1" },
          }),
          JSON.stringify({
            type: "assistant",
            timestamp: "2026-12-28T10:00:05.000Z",
            message: {
              id: "m1",
              model: "claude-sonnet-4-6",
              content: [{ type: "text", text: "ok 1" }],
              stop_reason: "end_turn",
              usage: { input_tokens: 1000, cache_read_input_tokens: 9000, output_tokens: 200 },
            },
          }),
          JSON.stringify({ type: "system", subtype: "compact_boundary", timestamp: "2026-12-28T10:00:08.000Z" }),
          JSON.stringify({
            type: "assistant",
            timestamp: "2026-12-28T10:00:12.000Z",
            message: {
              id: "m2",
              model: "claude-sonnet-4-6",
              content: [{ type: "text", text: "ok 2" }],
              stop_reason: "end_turn",
              usage: { input_tokens: 2000, cache_read_input_tokens: 0, output_tokens: 300 },
            },
          }),
          JSON.stringify({
            type: "assistant",
            timestamp: "2026-12-28T10:00:18.000Z",
            message: {
              id: "m3",
              model: "claude-sonnet-4-6",
              content: [{ type: "text", text: "ok 3" }],
              stop_reason: "end_turn",
              usage: { input_tokens: 500, cache_read_input_tokens: 2000, output_tokens: 250 },
            },
          }),
        ].join("\n"),
      );
      clearClaudeCache();
      const claudeSnap = readClaudeSessionTelemetry({
        agentId: "claude-a1",
        sessionId: "claude-sess-1",
        nativeHandle: null,
        model: "claude-sonnet-4-6",
        pricingMode: "promo",
        searchDirs: [join(dir, "claude")],
      });
      assert.ok(claudeSnap);
      assert.deepEqual(
        claudeSnap.recentSeries.map((p) => p.compacted),
        [false, true, false],
      );

      // Codex JSONL: compacted entry marks only the next generation
      const codexDir = join(dir, "codex");
      mkdirSync(codexDir, { recursive: true });
      writeFileSync(
        join(codexDir, "rollout-codex-sess-1.jsonl"),
        [
          JSON.stringify({ type: "session_meta", timestamp: "2026-12-28T10:00:00.000Z", payload: { model: "gpt-5.4" } }),
          JSON.stringify({
            type: "token_usage_record",
            timestamp: "2026-12-28T10:00:05.000Z",
            payload: {
              response_id: "r1",
              model: "gpt-5.4",
              usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 200, total_tokens: 10200 },
            },
          }),
          JSON.stringify({ type: "compacted", timestamp: "2026-12-28T10:00:08.000Z" }),
          JSON.stringify({
            type: "token_usage_record",
            timestamp: "2026-12-28T10:00:12.000Z",
            payload: {
              response_id: "r2",
              model: "gpt-5.4",
              usage: { input_tokens: 4000, cached_input_tokens: 0, output_tokens: 300, total_tokens: 4300 },
            },
          }),
          JSON.stringify({
            type: "token_usage_record",
            timestamp: "2026-12-28T10:00:18.000Z",
            payload: {
              response_id: "r3",
              model: "gpt-5.4",
              usage: { input_tokens: 4500, cached_input_tokens: 4000, output_tokens: 250, total_tokens: 4750 },
            },
          }),
        ].join("\n"),
      );
      clearCodexCache();
      const codexSnap = readCodexSessionTelemetry({
        agentId: "codex-a1",
        threadId: "codex-sess-1",
        model: "gpt-5.4",
        pricingMode: "promo",
        sessionsDirs: [codexDir],
      });
      assert.ok(codexSnap);
      assert.deepEqual(
        codexSnap.recentSeries.map((p) => p.compacted),
        [false, true, false],
      );

      // OMP JSONL: compaction entry marks only the next assistant generation
      const ompDir = join(dir, "omp", "proj");
      mkdirSync(ompDir, { recursive: true });
      writeFileSync(
        join(ompDir, "omp-sess-1.jsonl"),
        [
          JSON.stringify({
            type: "message",
            id: "o1",
            timestamp: "2026-12-28T10:00:05.000Z",
            message: {
              role: "assistant",
              model: "claude-sonnet-4-6",
              duration: 2000,
              usage: { input: 1000, cacheRead: 9000, output: 200 },
            },
          }),
          JSON.stringify({ type: "compaction", timestamp: "2026-12-28T10:00:08.000Z" }),
          JSON.stringify({
            type: "message",
            id: "o2",
            timestamp: "2026-12-28T10:00:12.000Z",
            message: {
              role: "assistant",
              model: "claude-sonnet-4-6",
              duration: 3000,
              usage: { input: 3000, cacheRead: 0, output: 300 },
            },
          }),
          JSON.stringify({
            type: "message",
            id: "o3",
            timestamp: "2026-12-28T10:00:18.000Z",
            message: {
              role: "assistant",
              model: "claude-sonnet-4-6",
              duration: 2500,
              usage: { input: 500, cacheRead: 3000, output: 250 },
            },
          }),
        ].join("\n"),
      );
      clearOmpCache();
      const ompSnap = readOmpSessionTelemetry({
        agentId: "omp-a1",
        sessionId: "omp-sess-1",
        nativeHandle: null,
        provider: "omp",
        model: "claude-sonnet-4-6",
        pricingMode: "promo",
        sessionsDir: join(dir, "omp"),
      });
      assert.ok(ompSnap);
      assert.deepEqual(
        ompSnap.recentSeries.map((p) => p.compacted),
        [false, true, false],
      );
    } finally {
      clearClaudeCache();
      clearCodexCache();
      clearOmpCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tags user turn start and turn/session end points across LumenCortex, Claude, Codex, and OMP", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-turn-markers-"));
    const { sqlite, openWritable } = createTestSqlite();
    try {
      // 1. Multi-run LumenCortex DB where sequence resets per run_id
      {
        const stateRoot = join(dir, "lc-state");
        const workDir = join(dir, "lc-work");
        mkdirSync(workDir, { recursive: true });
        const wsKey = computeLumenCortexWorkspaceKey(workDir);
        const wsDir = join(stateRoot, wsKey);
        mkdirSync(wsDir, { recursive: true });
        const dbPath = join(wsDir, "lumencortex.db");
        const db = openWritable(dbPath);
        db.exec(`
          CREATE TABLE sessions (id TEXT PRIMARY KEY, created_at TEXT, updated_at TEXT, status TEXT, provider TEXT, model TEXT, model_ref TEXT, usage_json TEXT, error_json TEXT);
          CREATE TABLE session_messages (session_id TEXT, seq INTEGER, role TEXT, content_json TEXT, created_at TEXT);
          CREATE TABLE agent_steps (session_id TEXT, step INTEGER, json TEXT);
          CREATE TABLE request_envelopes (request_id TEXT PRIMARY KEY, session_id TEXT, run_id TEXT, step INTEGER, attempt INTEGER, purpose TEXT, status TEXT, created_at TEXT, updated_at TEXT, effort_json TEXT);
          CREATE TABLE runtime_events (id TEXT PRIMARY KEY, session_id TEXT, run_id TEXT, sequence INTEGER, type TEXT, event_json TEXT);
          CREATE TABLE session_relations (parent_session_id TEXT, child_session_id TEXT);
          CREATE TABLE child_run_spend (session_id TEXT, requests INTEGER, tokens INTEGER, cost REAL, unpriced INTEGER);
        `);
        const sid = "session_lc_turns";
        db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
          sid,
          "2027-01-01T00:00:00.000Z",
          "2027-01-01T00:05:00.000Z",
          "completed",
          "local",
          "combo/claude-sonnet",
          "local/claude-sonnet",
          null,
          null,
        );
        db.prepare("INSERT INTO agent_steps VALUES (?, ?, ?)").run(sid, 1, JSON.stringify({ step: 1, finishReason: "tool_calls", modelRef: "local/claude-sonnet" }));
        db.prepare("INSERT INTO agent_steps VALUES (?, ?, ?)").run(sid, 2, JSON.stringify({ step: 2, finishReason: "stop", modelRef: "local/claude-sonnet" }));
        db.prepare("INSERT INTO agent_steps VALUES (?, ?, ?)").run(sid, 3, JSON.stringify({ step: 3, finishReason: "stop", modelRef: "local/claude-sonnet" }));
        const insertEv = db.prepare("INSERT INTO runtime_events VALUES (?, ?, ?, ?, ?, ?)");
        const mkComplete = (id: string, at: string, step: number, outTok: number) =>
          JSON.stringify({
            id,
            at,
            type: "llm.complete",
            sessionId: sid,
            data: {
              step,
              requestId: `rq-${step}`,
              modelRef: "local/claude-sonnet",
              purpose: "main",
              elapsedMs: 4000,
              usage: {
                promptTokens: 10000,
                completionTokens: outTok,
                totalTokens: 10000 + outTok,
                inputUsage: { cacheRead: { tokens: 8000, known: 1 }, ordinary: { tokens: 2000, known: 1 } },
              },
            },
          });
        // Run 1: sequences 1..10 (steps 1 -> tool -> step 2 stop)
        insertEv.run("e1", sid, "run-1", 1, "run.started", JSON.stringify({ id: "e1", at: "2027-01-01T00:00:01.000Z", data: {} }));
        insertEv.run("e2", sid, "run-1", 4, "llm.complete", mkComplete("e2", "2027-01-01T00:00:10.000Z", 1, 200));
        insertEv.run("e3", sid, "run-1", 9, "llm.complete", mkComplete("e3", "2027-01-01T00:00:20.000Z", 2, 400));
        insertEv.run("e4", sid, "run-1", 10, "session.complete", JSON.stringify({ id: "e4", at: "2027-01-01T00:00:21.000Z", data: { step: 2 } }));
        // Run 2: sequence RESETS to 1..5! (step 3 stop)
        insertEv.run("e5", sid, "run-2", 2, "session.message", JSON.stringify({ id: "e5", at: "2027-01-01T00:01:00.000Z", data: { role: "user" } }));
        insertEv.run("e6", sid, "run-2", 3, "run.started", JSON.stringify({ id: "e6", at: "2027-01-01T00:01:00.500Z", data: {} }));
        insertEv.run("e7", sid, "run-2", 5, "llm.complete", mkComplete("e7", "2027-01-01T00:01:10.000Z", 3, 600));
        insertEv.run("e8", sid, "run-2", 6, "run.stopped", JSON.stringify({ id: "e8", at: "2027-01-01T00:01:11.000Z", data: {} }));
        db.close();

        clearLumenCortexCache();
        const lcSnap = readLumenCortexSessionTelemetry({
          agentId: "agent-lc-turns",
          sessionId: sid,
          cwd: workDir,
          model: "local/claude-sonnet",
          pricingMode: "promo",
          stateRoot,
          sqlite,
        });
        assert.ok(lcSnap);
        // Must preserve true chronological order across runs (200, 400, 600 — NOT interleaved!)
        assert.deepEqual(
          lcSnap.recentSeries.map((p) => p.outputTokens),
          [200, 400, 600],
        );
        assert.deepEqual(
          lcSnap.recentSeries.map((p) => p.turnStart),
          [true, false, true],
        );
        assert.deepEqual(
          lcSnap.recentSeries.map((p) => p.turnEnd),
          [false, true, true],
        );
      }

      // 2. Claude Code: tool_use -> end_turn -> next user -> end_turn
      const claudeDir = join(dir, "claude", "proj");
      mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "claude-turns.jsonl"),
        [
          JSON.stringify({ type: "user", timestamp: "2027-01-01T00:00:00.000Z", message: { role: "user", content: "turn 1" } }),
          JSON.stringify({
            type: "assistant",
            timestamp: "2027-01-01T00:00:05.000Z",
            message: {
              id: "c1",
              model: "claude-sonnet-4-6",
              content: [{ type: "tool_use", id: "t1", name: "bash" }],
              stop_reason: "tool_use",
              usage: { input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 100 },
            },
          }),
          JSON.stringify({
            type: "user",
            timestamp: "2027-01-01T00:00:06.000Z",
            message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }] },
          }),
          JSON.stringify({
            type: "assistant",
            timestamp: "2027-01-01T00:00:10.000Z",
            message: {
              id: "c2",
              model: "claude-sonnet-4-6",
              content: [{ type: "text", text: "finished turn 1" }],
              stop_reason: "end_turn",
              usage: { input_tokens: 500, cache_read_input_tokens: 1000, output_tokens: 200 },
            },
          }),
          JSON.stringify({ type: "user", timestamp: "2027-01-01T00:01:00.000Z", message: { role: "user", content: "turn 2" } }),
          JSON.stringify({
            type: "assistant",
            timestamp: "2027-01-01T00:01:05.000Z",
            message: {
              id: "c3",
              model: "claude-sonnet-4-6",
              content: [{ type: "text", text: "finished turn 2" }],
              stop_reason: "end_turn",
              usage: { input_tokens: 300, cache_read_input_tokens: 1500, output_tokens: 150 },
            },
          }),
        ].join("\n"),
      );
      clearClaudeCache();
      const claudeSnap = readClaudeSessionTelemetry({
        agentId: "claude-turns-a",
        sessionId: "claude-turns",
        nativeHandle: null,
        model: "claude-sonnet-4-6",
        pricingMode: "promo",
        searchDirs: [join(dir, "claude")],
      });
      assert.ok(claudeSnap);
      assert.deepEqual(
        claudeSnap.recentSeries.map((p) => p.turnStart),
        [true, false, true],
      );
      assert.deepEqual(
        claudeSnap.recentSeries.map((p) => p.turnEnd),
        [false, true, true],
      );

      // 3. OMP: user -> toolUse -> stop -> user -> stop
      const ompDir = join(dir, "omp", "proj");
      mkdirSync(ompDir, { recursive: true });
      writeFileSync(
        join(ompDir, "omp-turns.jsonl"),
        [
          JSON.stringify({ type: "message", timestamp: "2027-01-01T00:00:00.000Z", message: { role: "user", content: "q1" } }),
          JSON.stringify({
            type: "message",
            id: "o1",
            timestamp: "2027-01-01T00:00:04.000Z",
            message: { role: "assistant", model: "claude-sonnet-4-6", stopReason: "toolUse", duration: 2000, usage: { input: 1000, cacheRead: 0, output: 100 } },
          }),
          JSON.stringify({
            type: "message",
            id: "o2",
            timestamp: "2027-01-01T00:00:09.000Z",
            message: { role: "assistant", model: "claude-sonnet-4-6", stopReason: "stop", duration: 2000, usage: { input: 200, cacheRead: 1000, output: 200 } },
          }),
          JSON.stringify({ type: "message", timestamp: "2027-01-01T00:01:00.000Z", message: { role: "user", content: "q2" } }),
          JSON.stringify({
            type: "message",
            id: "o3",
            timestamp: "2027-01-01T00:01:05.000Z",
            message: { role: "assistant", model: "claude-sonnet-4-6", stopReason: "stop", duration: 2000, usage: { input: 200, cacheRead: 1200, output: 150 } },
          }),
        ].join("\n"),
      );
      clearOmpCache();
      const ompSnap = readOmpSessionTelemetry({
        agentId: "omp-turns-a",
        sessionId: "omp-turns",
        nativeHandle: null,
        provider: "omp",
        model: "claude-sonnet-4-6",
        pricingMode: "promo",
        sessionsDir: join(dir, "omp"),
      });
      assert.ok(ompSnap);
      assert.deepEqual(
        ompSnap.recentSeries.map((p) => p.turnStart),
        [true, false, true],
      );
      assert.deepEqual(
        ompSnap.recentSeries.map((p) => p.turnEnd),
        [false, true, true],
      );

      // 4. Codex: task_started -> 2 gens -> task_complete -> task_started -> 1 gen -> turn_aborted
      const codexDir = join(dir, "codex");
      mkdirSync(codexDir, { recursive: true });
      writeFileSync(
        join(codexDir, "rollout-codex-turns.jsonl"),
        [
          JSON.stringify({ type: "session_meta", timestamp: "2027-01-01T00:00:00.000Z", payload: { model: "gpt-5.4" } }),
          JSON.stringify({ type: "event_msg", timestamp: "2027-01-01T00:00:01.000Z", payload: { type: "task_started" } }),
          JSON.stringify({
            type: "token_usage_record",
            timestamp: "2027-01-01T00:00:05.000Z",
            payload: {
              response_id: "cx-1",
              model: "gpt-5.4",
              usage: { input_tokens: 5000, cached_input_tokens: 3000, output_tokens: 120, total_tokens: 5120 },
            },
          }),
          JSON.stringify({
            type: "token_usage_record",
            timestamp: "2027-01-01T00:00:10.000Z",
            payload: {
              response_id: "cx-2",
              model: "gpt-5.4",
              usage: { input_tokens: 6000, cached_input_tokens: 5000, output_tokens: 180, total_tokens: 6180 },
            },
          }),
          JSON.stringify({ type: "event_msg", timestamp: "2027-01-01T00:00:11.000Z", payload: { type: "task_complete" } }),
          JSON.stringify({ type: "event_msg", timestamp: "2027-01-01T00:01:00.000Z", payload: { type: "task_started" } }),
          JSON.stringify({
            type: "token_usage_record",
            timestamp: "2027-01-01T00:01:05.000Z",
            payload: {
              response_id: "cx-3",
              model: "gpt-5.4",
              usage: { input_tokens: 7000, cached_input_tokens: 6000, output_tokens: 90, total_tokens: 7090 },
            },
          }),
          JSON.stringify({ type: "event_msg", timestamp: "2027-01-01T00:01:06.000Z", payload: { type: "turn_aborted" } }),
        ].join("\n"),
      );
      clearCodexCache();
      const codexSnap = readCodexSessionTelemetry({
        agentId: "codex-turns-a",
        threadId: "codex-turns",
        model: "gpt-5.4",
        pricingMode: "promo",
        sessionsDirs: [codexDir],
      });
      assert.ok(codexSnap);
      assert.deepEqual(
        codexSnap.recentSeries.map((p) => p.turnStart),
        [true, false, true],
      );
      assert.deepEqual(
        codexSnap.recentSeries.map((p) => p.turnEnd),
        [false, true, true],
      );

      // 5. AGY SQLite: collects step_type=14 user input steps and final planner step metadata
      const agyDbPath = join(dir, "agy-turns.db");
      const agyDb = openWritable(agyDbPath);
      agyDb.exec(`
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      `);
      const insStep = agyDb.prepare("INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)");
      insStep.run(0, 14, 3, Buffer.alloc(0));
      insStep.run(1, 15, 3, Buffer.alloc(0));
      insStep.run(2, 132, 3, Buffer.alloc(0));
      insStep.run(3, 15, 3, Buffer.alloc(0));
      insStep.run(4, 14, 3, Buffer.alloc(0));
      insStep.run(5, 15, 3, Buffer.alloc(0));
      const parsedAgy = parseOpenConversationDatabase(agyDb, "agy-turns", "cli", agyDbPath, Date.now());
      agyDb.close();
      assert.deepEqual(parsedAgy.userInputSteps, [0, 4]);
      assert.deepEqual(parsedAgy.lastStepMeta, { idx: 5, stepType: 15, status: 3 });
    } finally {
      clearLumenCortexCache();
      clearClaudeCache();
      clearCodexCache();
      clearOmpCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
