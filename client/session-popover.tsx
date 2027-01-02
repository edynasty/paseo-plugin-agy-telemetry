import {
  useComposer,
  type PluginButtonContentProps,
  type PluginClientContext,
  type PluginComposerItemProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import { ACCOUNTS_SCREEN_CONVERSATION_PARAM, AGENT_ID_METADATA_KEY } from "../shared/console/contracts";
import { resolveSessionLastActivityMs } from "../shared/analytics-math";
import {
  DEFAULT_CHART_WINDOW_SIZE,
  TELEMETRY_AGENT_ID_METADATA_KEY,
  type ContextBreakdown,
  type SessionTelemetrySnapshot,
} from "../shared/contracts";
import {
  formatChartPointReadout,
  formatCount,
  formatCurrency,
  formatDurationZh,
  formatEffortLabel,
  formatPercent,
  formatSpeed,
  formatSpeedTriggerLabel,
  formatSpeedTriggerTitle,
  formatTokens,
  resolveChartWindow,
  stepChartWindow,
  type CurrencyCode,
  type TokenUnit,
} from "../shared/format";
import { ThroughputCacheChart } from "./charts";
import { BottomPopover } from "./console/bottom/BottomPopover";
import { isSheetLayout } from "./console/bottom/geometry";
import { closePopover } from "./console/bottom/popoverState";
import { classifyCacheStatus, formatDurationCompact } from "./console/bottom/speedLogic";
import { telemetryStore } from "./store";
import { effortToneColor, isDarkSurface, MONO_FONT, TABULAR_NUMS, withAlpha } from "./theme";

function StatRow({
  label,
  value,
  muted,
  foreground,
  valueColor,
}: {
  label: string;
  value: string;
  muted: string;
  foreground: string;
  valueColor?: string;
}) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, paddingVertical: 3 }}>
      <Text style={{ fontSize: 13, color: muted }}>{label}</Text>
      <Text style={{ fontSize: 13, fontWeight: "600", color: valueColor ?? foreground, ...TABULAR_NUMS }}>
        {value}
      </Text>
    </View>
  );
}

function ContextBreakdownSection({
  context,
  tokenUnit,
  colors,
}: {
  context: ContextBreakdown;
  tokenUnit: TokenUnit;
  colors: PluginButtonContentProps["theme"]["colors"];
}) {
  const pct = context.usedPercent ?? 0;
  const barColor =
    pct >= 80 ? colors.statusDanger : pct >= 60 ? colors.statusWarning : colors.accent;

  return (
    <View style={{ gap: 6, paddingTop: 4 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foregroundMuted }}>
          上下文窗口{context.compactionCount > 0 ? ` · 已压缩 ${context.compactionCount} 次` : ""}
        </Text>
        <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground, ...TABULAR_NUMS }}>
          {formatTokens(context.usedTokens, tokenUnit)}
          {context.maxTokens ? ` / ${formatTokens(context.maxTokens, tokenUnit)}` : ""}
          {context.usedPercent != null ? ` (${context.usedPercent.toFixed(1)}%)` : ""}
        </Text>
      </View>

      {context.maxTokens ? (
        <View
          style={{
            height: 6,
            borderRadius: 3,
            backgroundColor: withAlpha(colors.foregroundMuted, 0.16),
            overflow: "hidden",
          }}
        >
          <View
            style={{
              width: `${Math.min(100, Math.max(2, pct))}%`,
              height: "100%",
              backgroundColor: barColor,
              borderRadius: 3,
            }}
          />
        </View>
      ) : null}

      <View style={{ gap: 3 }}>
        {context.categories.map((cat) => (
          <View
            key={cat.key}
            style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}
          >
            <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>{cat.label}</Text>
            <Text
              style={{
                fontSize: 11,
                color: cat.tone === "free" ? colors.foregroundMuted : colors.foreground,
                ...TABULAR_NUMS,
              }}
            >
              {formatTokens(cat.tokens, tokenUnit)}
              {cat.percent != null ? ` (${cat.percent.toFixed(1)}%)` : ""}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

function SessionStatsBody({
  client,
  snap,
  theme,
  close,
  showHeader = true,
  standalone = false,
}: {
  client: PluginClientContext;
  snap: SessionTelemetrySnapshot | null;
  theme: PluginButtonContentProps["theme"];
  close(): void;
  showHeader?: boolean;
  standalone?: boolean;
}) {
  const { colors } = theme;
  const settings = telemetryStore.getSettings();
  const currency: CurrencyCode = settings.currency;
  const tokenUnit: TokenUnit = settings.tokenUnit;

  const [selectedPointIdx, setSelectedPointIdx] = useState<number | null>(null);
  const [pinnedWindowStart, setPinnedWindowStart] = useState<number | null>(null);
  const [showMore, setShowMore] = useState(false);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    setSelectedPointIdx(null);
    setPinnedWindowStart(null);
  }, [snap?.agentId]);

  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, []);

  if (!snap) {
    return (
      <View style={{ gap: 8 }}>
        {showHeader ? (
          <Text style={{ fontSize: 14, fontWeight: "700", color: colors.foreground }}>会话统计</Text>
        ) : null}
        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
          正在等待该会话产生模型请求或数据库记录…
        </Text>
        {!standalone ? (
          <Pressable
            onPress={() => {
              close();
              client.openScreen({ screenId: "dashboard", params: { tab: "telemetry" } });
            }}
            style={{
              alignSelf: "flex-start",
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 6,
              backgroundColor: withAlpha(colors.accent, 0.14),
            }}
          >
            <Text style={{ fontSize: 12, fontWeight: "600", color: colors.accent }}>打开完整统计看板 ↗</Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  const series = snap.recentSeries;
  const chartWindow = resolveChartWindow(series.length, DEFAULT_CHART_WINDOW_SIZE, pinnedWindowStart);
  const visibleSeries = series.slice(chartWindow.start, chartWindow.end);
  const hasHistoryNav = series.length > DEFAULT_CHART_WINDOW_SIZE;
  const hasCompactionInWindow = visibleSeries.some((p) => p.compacted);
  const hasTurnStartInWindow = visibleSeries.some((p) => p.turnStart);
  const hasTurnEndInWindow = visibleSeries.some((p) => p.turnEnd);
  const lastCompactSeriesIdx = series.reduce((acc, p, idx) => (p.compacted ? idx : acc), -1);
  const firstVisibleNum = visibleSeries.length > 0 ? visibleSeries[0].idx + 1 : 0;
  const lastVisibleNum = visibleSeries.length > 0 ? visibleSeries[visibleSeries.length - 1].idx + 1 : 0;
  const totalSeriesNum = series.length > 0 ? series[series.length - 1].idx + 1 : 0;

  const panChart = (direction: -1 | 1) => {
    const next = stepChartWindow(series.length, DEFAULT_CHART_WINDOW_SIZE, pinnedWindowStart, direction, 7);
    if (next === pinnedWindowStart) return;
    setPinnedWindowStart(next);
    setSelectedPointIdx(null);
  };

  const activePoint =
    selectedPointIdx != null && selectedPointIdx >= 0 && selectedPointIdx < visibleSeries.length
      ? visibleSeries[selectedPointIdx]
      : visibleSeries[visibleSeries.length - 1] ?? null;
  const activePointReadout = activePoint
    ? formatChartPointReadout(activePoint, { selected: selectedPointIdx != null, tokenUnit })
    : null;
  const darkSurface = isDarkSurface(theme);
  const hoveredSpeedColor = darkSurface ? "#60a5fa" : "#2563eb";
  const hoveredCacheColor = darkSurface ? "#a3e635" : "#3f6212";
  const hoveredCompactionColor = darkSurface ? "#fbbf24" : "#b45309";
  const hoveredUserTurnColor = darkSurface ? "#22d3ee" : "#0e7490";
  const hoveredTurnEndColor = darkSurface ? "#f472b6" : "#be185d";

  const chartAvgSpeed = (() => {
    const valid = visibleSeries.map((p) => p.tps).filter((v): v is number => v != null && v > 0);
    if (!valid.length) return snap.avgTps;
    return Number((valid.reduce((s, v) => s + v, 0) / valid.length).toFixed(1));
  })();

  const pctPart = (val: number) =>
    snap.totalTokens > 0 ? ` (${((val / snap.totalTokens) * 100).toFixed(1)}%)` : "";

  const isMismatch = snap.routingKind === "mismatch";
  const isFull = snap.telemetryTier === "full";
  const displayModel = snap.latestResponseModel || snap.requestedModel;
  const hasModel = Boolean(displayModel && displayModel !== "Unknown");
  const isOrchestrator =
    /orchestrator|worker-agy/i.test(snap.requestedModel) ||
    /orchestrator|worker-agy/i.test(snap.latestResponseModel);
  const thinkingSharePct =
    snap.outputTokens > 0 && snap.thinkingTokens > 0
      ? Number(((snap.thinkingTokens / snap.outputTokens) * 100).toFixed(1))
      : null;
  const recordedEffortCount = snap.byEffort.filter((e) => !e.unrecorded).length;
  const hasChart =
    series.length > 0 &&
    series.some((p) => (p.tps != null && p.tps > 0) || p.cacheHitPct != null);
  const hasRecordedEffort = snap.byEffort.some((e) => !e.unrecorded);
  const showEffortRow = Boolean(snap.latestEffort || snap.requests > 0 || snap.thinkingTokens > 0 || isFull);
  const showEffortBreakdown = snap.byEffort.length > 0 && (hasRecordedEffort || snap.thinkingTokens > 0);
  const hasSpeed = snap.avgTps != null || snap.peakTps != null || snap.latestTps != null;
  const hasMoreSection =
    snap.totalTokens > 0 ||
    snap.requests > 0 ||
    snap.toolCount > 0 ||
    showEffortBreakdown ||
    snap.context != null ||
    snap.subagents != null;
  const hasTiming =
    snap.modelTimeMs != null ||
    snap.toolTimeMs != null ||
    snap.avgTtftMs != null ||
    isFull;

  const lastActivityTimestampMs = resolveSessionLastActivityMs(snap);
  const cacheStatus =
    lastActivityTimestampMs !== null ? classifyCacheStatus(lastActivityTimestampMs, now) : null;
  const cacheStatusColor =
    cacheStatus?.tone === "success"
      ? colors.statusSuccess
      : cacheStatus?.tone === "warning"
        ? colors.statusWarning
        : colors.foregroundMuted;
  const cacheStatusLabel =
    cacheStatus?.tier === "warm"
      ? "热缓存"
      : cacheStatus?.tier === "cooling"
        ? "冷却中"
        : "可能已过期";

  return (
    <View style={{ gap: 6 }}>
      {/* Header */}
      {showHeader ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foregroundMuted }}>会话统计</Text>
            {snap.providerLabel && snap.providerLabel !== "AGY" ? (
              <View
                style={{
                  paddingHorizontal: 6,
                  paddingVertical: 1.5,
                  borderRadius: 5,
                  backgroundColor: withAlpha(colors.foregroundMuted, 0.14),
                }}
              >
                <Text style={{ fontSize: 10, fontWeight: "600", color: colors.foregroundMuted }}>
                  {snap.providerLabel}
                </Text>
              </View>
            ) : null}
          </View>
          {snap.supportsDashboard && !standalone ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              {snap.conversationId ? (
                <Pressable
                  onPress={() => {
                    close();
                    client.openScreen({
                      screenId: "dashboard",
                      params: {
                        tab: "accounts",
                        [ACCOUNTS_SCREEN_CONVERSATION_PARAM]: snap.conversationId,
                      },
                    });
                  }}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: 6,
                    backgroundColor: withAlpha(colors.foregroundMuted, 0.14),
                  }}
                >
                  <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foreground }}>账单</Text>
                </Pressable>
              ) : null}
              <Pressable
                onPress={() => {
                  close();
                  client.openScreen({
                    screenId: "dashboard",
                    params: { tab: "telemetry", conversationId: snap.conversationId },
                  });
                }}
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: 6,
                  backgroundColor: withAlpha(colors.accent, 0.14),
                }}
              >
                <Text style={{ fontSize: 11, fontWeight: "600", color: colors.accent }}>深度统计 ↗</Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}

        <StatRow
          label="轮次 / 步数"
          value={`${formatCount(snap.turnCount)} / ${formatCount(snap.stepCount)}`}
          muted={colors.foregroundMuted}
          foreground={colors.foreground}
        />

        {/* Actual backend response model */}
        {hasModel ? (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingVertical: 3 }}>
            <Text numberOfLines={1} style={{ fontSize: 13, color: colors.foregroundMuted, flexShrink: 0 }}>实际模型</Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 1, minWidth: 0 }}>
              {snap.variantSwitched ? (
                <View
                  style={{
                    paddingHorizontal: 5,
                    paddingVertical: 1,
                    borderRadius: 4,
                    backgroundColor: withAlpha(colors.statusWarning, 0.18),
                  }}
                >
                  <Text style={{ fontSize: 11, fontWeight: "700", color: colors.statusWarning }}>⇄</Text>
                </View>
              ) : null}
              <View
                style={{
                  paddingHorizontal: 7,
                  paddingVertical: 2,
                  borderRadius: 5,
                  flexShrink: 1,
                  backgroundColor: isMismatch
                    ? withAlpha(colors.statusDanger, 0.2)
                    : withAlpha("#3b82f6", 0.2),
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 12,
                    fontWeight: "600",
                    fontFamily: MONO_FONT,
                    color: isMismatch ? colors.statusDanger : "#93c5fd",
                  }}
                >
                  {displayModel}
                </Text>
              </View>
            </View>
          </View>
        ) : null}

        {/* Thinking Effort Tier row */}
        {showEffortRow ? (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingVertical: 3 }}>
            <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>思考档位</Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
              {snap.latestEffort ? (
                <>
                  {recordedEffortCount > 1 ? (
                    <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                      ×{recordedEffortCount}档
                    </Text>
                  ) : null}
                  <View
                    style={{
                      paddingHorizontal: 6,
                      paddingVertical: 2,
                      borderRadius: 5,
                      backgroundColor: withAlpha(
                        effortToneColor(snap.latestEffort, colors.foregroundMuted, colors.accent),
                        0.18,
                      ),
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: "700",
                        color: effortToneColor(snap.latestEffort, colors.foregroundMuted, colors.accent),
                      }}
                    >
                      {formatEffortLabel(snap.latestEffort)}
                    </Text>
                  </View>
                </>
              ) : (
                <View
                  style={{
                    paddingHorizontal: 6,
                    paddingVertical: 2,
                    borderRadius: 5,
                    backgroundColor: withAlpha(colors.foregroundMuted, 0.14),
                  }}
                >
                  <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted }}>
                    {isOrchestrator ? "Orchestrator 托管" : "未上报"}
                  </Text>
                </View>
              )}
              {thinkingSharePct != null ? (
                <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                  思考 {thinkingSharePct.toFixed(0)}%
                </Text>
              ) : null}
            </View>
          </View>
        ) : null}

        {snap.totalTokens > 0 || isFull ? (
          <StatRow
            label="累计 Token"
            value={formatTokens(snap.totalTokens, tokenUnit)}
            muted={colors.foregroundMuted}
            foreground={colors.foreground}
          />
        ) : null}
        {snap.costUsd != null || isFull ? (
          <StatRow
            label="API 参考费用"
            value={formatCurrency(snap.costUsd, currency)}
            muted={colors.foregroundMuted}
            foreground={colors.foreground}
          />
        ) : null}
        {cacheStatus ? (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingVertical: 3 }}>
            <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>缓存状态</Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                {formatDurationCompact(cacheStatus.ageSeconds, "zh-CN")} 前
              </Text>
              <View
                style={{
                  paddingHorizontal: 6,
                  paddingVertical: 1.5,
                  borderRadius: 5,
                  backgroundColor: withAlpha(cacheStatusColor, 0.16),
                }}
              >
                <Text style={{ fontSize: 11, fontWeight: "600", color: cacheStatusColor }}>{cacheStatusLabel}</Text>
              </View>
            </View>
          </View>
        ) : null}
        {hasSpeed || isFull ? (
          <>
            {snap.avgTps != null || isFull ? (
              <StatRow
                label="平均速度"
                value={formatSpeed(snap.avgTps)}
                muted={colors.foregroundMuted}
                foreground={colors.foreground}
              />
            ) : null}
            {snap.peakTps != null || isFull ? (
              <StatRow
                label="峰值速度"
                value={formatSpeed(snap.peakTps)}
                muted={colors.foregroundMuted}
                foreground={colors.foreground}
              />
            ) : null}
            {snap.latestTps != null || isFull ? (
              <StatRow
                label="最近速度"
                value={formatSpeed(snap.latestTps)}
                muted={colors.foregroundMuted}
                foreground={colors.foreground}
              />
            ) : null}
          </>
        ) : null}

        {/* Embedded Throughput & Cache Chart Card */}
        {hasChart ? (
          <View
            style={{
              marginTop: 6,
              marginBottom: 4,
              padding: 10,
              borderRadius: 10,
              backgroundColor: colors.surface2,
              borderWidth: 1,
              borderColor: withAlpha(colors.border, 0.8),
              gap: 6,
            }}
          >
            <View style={{ height: 16, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <Text numberOfLines={1} style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted }}>
                近期吞吐与缓存
              </Text>
              <Text numberOfLines={1} style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                {hasHistoryNav
                  ? chartAvgSpeed != null
                    ? `均值 ${chartAvgSpeed.toFixed(1)} tok/s`
                    : snap.cacheHitPct != null
                      ? `缓存 ${snap.cacheHitPct.toFixed(1)}%`
                      : `共 ${totalSeriesNum} 次`
                  : chartAvgSpeed != null
                    ? `近 ${visibleSeries.length} 次 均值 ${chartAvgSpeed.toFixed(1)} tok/s`
                    : snap.cacheHitPct != null
                      ? `近 ${visibleSeries.length} 次 缓存 ${snap.cacheHitPct.toFixed(1)}%`
                      : `近 ${visibleSeries.length} 次`}
              </Text>
            </View>

            {hasHistoryNav ? (
              <View style={{ height: 22, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="查看更早的数据"
                    disabled={!chartWindow.canGoBack}
                    onPress={() => panChart(-1)}
                    style={{
                      height: 20,
                      justifyContent: "center",
                      alignItems: "center",
                      paddingHorizontal: 6,
                      borderRadius: 4,
                      backgroundColor: withAlpha(colors.foregroundMuted, chartWindow.canGoBack ? 0.16 : 0.06),
                      opacity: chartWindow.canGoBack ? 1 : 0.4,
                    }}
                  >
                    <Text style={{ fontSize: 11, lineHeight: 13, fontWeight: "700", color: colors.foreground }}>‹</Text>
                  </Pressable>
                  <Text numberOfLines={1} style={{ fontSize: 10.5, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                    {`第 ${firstVisibleNum}–${lastVisibleNum} / ${totalSeriesNum} 次`}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="查看更新的数据"
                    disabled={!chartWindow.canGoForward}
                    onPress={() => panChart(1)}
                    style={{
                      height: 20,
                      justifyContent: "center",
                      alignItems: "center",
                      paddingHorizontal: 6,
                      borderRadius: 4,
                      backgroundColor: withAlpha(colors.foregroundMuted, chartWindow.canGoForward ? 0.16 : 0.06),
                      opacity: chartWindow.canGoForward ? 1 : 0.4,
                    }}
                  >
                    <Text style={{ fontSize: 11, lineHeight: 13, fontWeight: "700", color: colors.foreground }}>›</Text>
                  </Pressable>
                </View>
                {!chartWindow.isAtLatest ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="回到最新数据"
                    onPress={() => {
                      setPinnedWindowStart(null);
                      setSelectedPointIdx(null);
                    }}
                    style={{
                      height: 20,
                      justifyContent: "center",
                      alignItems: "center",
                      paddingHorizontal: 6,
                      borderRadius: 4,
                      backgroundColor: withAlpha(colors.accent, 0.16),
                    }}
                  >
                    <Text numberOfLines={1} style={{ fontSize: 10, lineHeight: 12, fontWeight: "600", color: colors.accent }}>回到最新</Text>
                  </Pressable>
                ) : lastCompactSeriesIdx >= 0 && !hasCompactionInWindow ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="定位到最近压缩位置"
                    onPress={() => {
                      const targetStart = Math.max(
                        0,
                        Math.min(
                          series.length - DEFAULT_CHART_WINDOW_SIZE,
                          lastCompactSeriesIdx - Math.floor(DEFAULT_CHART_WINDOW_SIZE / 2),
                        ),
                      );
                      setPinnedWindowStart(targetStart);
                      setSelectedPointIdx(lastCompactSeriesIdx - targetStart);
                    }}
                    style={{
                      height: 20,
                      justifyContent: "center",
                      alignItems: "center",
                      paddingHorizontal: 6,
                      borderRadius: 4,
                      backgroundColor: withAlpha("#f59e0b", 0.16),
                    }}
                  >
                    <Text numberOfLines={1} style={{ fontSize: 10, lineHeight: 12, fontWeight: "600", color: hoveredCompactionColor }}>
                      查看压缩
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}

            <ThroughputCacheChart
              theme={theme}
              points={visibleSeries}
              avgTps={chartAvgSpeed}
              selectedIndex={selectedPointIdx}
              onSelectIndex={setSelectedPointIdx}
              onPan={hasHistoryNav ? panChart : undefined}
              height={78}
            />

            {/* Legend (fixed single-line height to prevent hover/pan vertical jitter) */}
            <View
              style={{
                height: 16,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
                overflow: "hidden",
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  <View style={{ width: 9, height: 2.5, borderRadius: 1.5, backgroundColor: "#3b82f6" }} />
                  <Text numberOfLines={1} style={{ fontSize: 10.5, color: colors.foregroundMuted }}>速度</Text>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  <View style={{ width: 9, height: 2.5, borderRadius: 1.5, backgroundColor: "#84cc16" }} />
                  <Text numberOfLines={1} style={{ fontSize: 10.5, color: colors.foregroundMuted }}>缓存</Text>
                </View>
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexShrink: 0 }}>
                {hasTurnStartInWindow ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                    <View style={{ width: 5.5, height: 5.5, borderRadius: 2.75, backgroundColor: "#06b6d4" }} />
                    <Text numberOfLines={1} style={{ fontSize: 10.5, color: colors.foregroundMuted }}>用户</Text>
                  </View>
                ) : null}
                {hasTurnEndInWindow ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                    <View style={{ width: 5.5, height: 5.5, borderRadius: 2.75, backgroundColor: "#ec4899" }} />
                    <Text numberOfLines={1} style={{ fontSize: 10.5, color: colors.foregroundMuted }}>结束</Text>
                  </View>
                ) : null}
                {hasCompactionInWindow ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                    <View style={{ width: 5.5, height: 5.5, borderRadius: 2.75, backgroundColor: "#f59e0b" }} />
                    <Text numberOfLines={1} style={{ fontSize: 10.5, color: colors.foregroundMuted }}>压缩</Text>
                  </View>
                ) : null}
              </View>
            </View>

            {/* Fixed-height 2-row footer readout (prevents bottom-anchored popover jitter on hover) */}
            <View style={{ height: 40, justifyContent: "space-between", gap: 4 }}>
              {activePoint && activePointReadout ? (
                <>
                  <View
                    style={{
                      height: 18,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      overflow: "hidden",
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1, minWidth: 0 }}>
                      {activePointReadout.indexText ? (
                        <Text numberOfLines={1} style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                          {activePointReadout.indexText}
                        </Text>
                      ) : null}
                      {activePointReadout.speedText ? (
                        <Text numberOfLines={1} style={{ fontSize: 11, fontWeight: "600", color: hoveredSpeedColor, ...TABULAR_NUMS }}>
                          {activePointReadout.speedText}
                        </Text>
                      ) : null}
                      {activePointReadout.cacheText ? (
                        <Text numberOfLines={1} style={{ fontSize: 11, fontWeight: "600", color: hoveredCacheColor, ...TABULAR_NUMS }}>
                          {activePointReadout.cacheText}
                        </Text>
                      ) : null}
                    </View>
                    {activePointReadout.ttftText ? (
                      <Text numberOfLines={1} style={{ fontSize: 11, color: colors.foregroundMuted, flexShrink: 0, ...TABULAR_NUMS }}>
                        {activePointReadout.ttftText}
                      </Text>
                    ) : null}
                  </View>
                  <View
                    style={{
                      height: 18,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      overflow: "hidden",
                    }}
                  >
                    <Text numberOfLines={1} style={{ fontSize: 11, color: colors.foregroundMuted, flexShrink: 1, minWidth: 0, ...TABULAR_NUMS }}>
                      {activePointReadout.outputText}
                    </Text>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
                      {activePointReadout.turnStart ? (
                        <View
                          style={{
                            height: 16,
                            justifyContent: "center",
                            paddingHorizontal: 5,
                            borderRadius: 4,
                            backgroundColor: withAlpha("#06b6d4", 0.18),
                          }}
                        >
                          <Text numberOfLines={1} style={{ fontSize: 10, lineHeight: 12, fontWeight: "700", color: hoveredUserTurnColor }}>
                            用户
                          </Text>
                        </View>
                      ) : null}
                      {activePointReadout.turnEnd ? (
                        <View
                          style={{
                            height: 16,
                            justifyContent: "center",
                            paddingHorizontal: 5,
                            borderRadius: 4,
                            backgroundColor: withAlpha("#ec4899", 0.18),
                          }}
                        >
                          <Text numberOfLines={1} style={{ fontSize: 10, lineHeight: 12, fontWeight: "700", color: hoveredTurnEndColor }}>
                            结束
                          </Text>
                        </View>
                      ) : null}
                      {activePointReadout.compacted ? (
                        <View
                          style={{
                            height: 16,
                            justifyContent: "center",
                            paddingHorizontal: 5,
                            borderRadius: 4,
                            backgroundColor: withAlpha("#f59e0b", 0.18),
                          }}
                        >
                          <Text numberOfLines={1} style={{ fontSize: 10, lineHeight: 12, fontWeight: "700", color: hoveredCompactionColor }}>
                            压缩
                          </Text>
                        </View>
                      ) : null}
                      {activePoint.retries > 0 ? (
                        <View
                          style={{
                            height: 16,
                            justifyContent: "center",
                            paddingHorizontal: 5,
                            borderRadius: 4,
                            backgroundColor: withAlpha(colors.statusWarning, 0.16),
                          }}
                        >
                          <Text numberOfLines={1} style={{ fontSize: 10, lineHeight: 12, color: colors.statusWarning, ...TABULAR_NUMS }}>
                            重试×{activePoint.retries}
                          </Text>
                        </View>
                      ) : null}
                      {activePoint.effort ? (
                        <View
                          style={{
                            height: 16,
                            justifyContent: "center",
                            paddingHorizontal: 5,
                            borderRadius: 4,
                            backgroundColor: withAlpha(
                              effortToneColor(activePoint.effort, colors.foregroundMuted, colors.accent),
                              0.16,
                            ),
                          }}
                        >
                          <Text
                            numberOfLines={1}
                            style={{
                              fontSize: 10,
                              lineHeight: 12,
                              fontWeight: "700",
                              color: effortToneColor(activePoint.effort, colors.foregroundMuted, colors.accent),
                            }}
                          >
                            {formatEffortLabel(activePoint.effort)}
                          </Text>
                        </View>
                      ) : null}
                      {activePoint.tpsMode != null ? (
                        <View
                          style={{
                            height: 16,
                            justifyContent: "center",
                            paddingHorizontal: 6,
                            borderRadius: 4,
                            backgroundColor: withAlpha(colors.foregroundMuted, 0.16),
                          }}
                        >
                          <Text numberOfLines={1} style={{ fontSize: 10, lineHeight: 12, fontWeight: "600", color: colors.foreground }}>
                            {activePoint.tpsMode === "whole" ? "整包" : "流式"}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  </View>
                </>
              ) : null}
            </View>
          </View>
        ) : null}

        {snap.cacheHitPct != null || isFull ? (
          <StatRow
            label="缓存命中"
            value={formatPercent(snap.cacheHitPct)}
            muted={colors.foregroundMuted}
            foreground={colors.foreground}
          />
        ) : null}

        {/* Expandable More Stats section */}
        {hasMoreSection ? (
          <Pressable
            onPress={() => setShowMore((prev) => !prev)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingVertical: 4,
            }}
          >
            <Text style={{ fontSize: 13, fontWeight: "600", color: colors.foreground }}>
              更多统计 {showMore ? "⌄" : "›"}
            </Text>
            {!showMore && snap.errorCount > 0 ? (
              <Text style={{ fontSize: 11, fontWeight: "600", color: colors.statusDanger, ...TABULAR_NUMS }}>
                错误 {snap.errorCount}
              </Text>
            ) : null}
          </Pressable>
        ) : null}

        {showMore && hasMoreSection ? (
          <View
            style={{
              padding: 10,
              borderRadius: 8,
              backgroundColor: colors.surface1,
              borderWidth: 1,
              borderColor: colors.border,
              gap: 6,
            }}
          >
            {snap.totalTokens > 0 ? (
              <>
                <Text style={{ fontSize: 11, fontWeight: "700", color: colors.foregroundMuted }}>Token 明细</Text>
                <StatRow
                  label="新输入"
                  value={`${formatTokens(snap.inputTokens, tokenUnit)}${pctPart(snap.inputTokens)}`}
                  muted={colors.foregroundMuted}
                  foreground={colors.foreground}
                />
                <StatRow
                  label="缓存读取"
                  value={`${formatTokens(snap.cacheReadTokens, tokenUnit)}${pctPart(snap.cacheReadTokens)}`}
                  muted={colors.foregroundMuted}
                  foreground={colors.foreground}
                />
                <StatRow
                  label="输出 (含思考)"
                  value={`${formatTokens(snap.outputTokens, tokenUnit)}${pctPart(snap.outputTokens)}`}
                  muted={colors.foregroundMuted}
                  foreground={colors.foreground}
                />
                {snap.thinkingTokens > 0 ? (
                  <StatRow
                    label="思考 Token"
                    value={formatTokens(snap.thinkingTokens, tokenUnit)}
                    muted={colors.foregroundMuted}
                    foreground={colors.foreground}
                  />
                ) : null}
                {snap.cacheSavingsUsd > 0 ? (
                  <StatRow
                    label="缓存节省费用"
                    value={formatCurrency(snap.cacheSavingsUsd, currency)}
                    muted={colors.foregroundMuted}
                    foreground={colors.foreground}
                    valueColor={colors.statusSuccess}
                  />
                ) : null}
              </>
            ) : null}

            {snap.requests > 0 || snap.toolCount > 0 ? (
              <>
                {snap.totalTokens > 0 ? (
                  <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 2 }} />
                ) : null}
                <Text style={{ fontSize: 11, fontWeight: "700", color: colors.foregroundMuted }}>请求与执行</Text>
                {snap.requests > 0 ? (
                  <>
                    <StatRow
                      label="请求数 (成功 / 错误)"
                      value={`${snap.requests} (${snap.successCount} / ${snap.errorCount})`}
                      muted={colors.foregroundMuted}
                      foreground={colors.foreground}
                      valueColor={snap.errorCount > 0 ? colors.statusDanger : undefined}
                    />
                    <StatRow
                      label="自动重试 / 工具调用"
                      value={`${snap.retryCount} / ${snap.toolCount}`}
                      muted={colors.foregroundMuted}
                      foreground={colors.foreground}
                    />
                  </>
                ) : (
                  <StatRow
                    label="工具调用"
                    value={formatCount(snap.toolCount)}
                    muted={colors.foregroundMuted}
                    foreground={colors.foreground}
                  />
                )}
                {snap.p50TtftMs != null || snap.p90TtftMs != null ? (
                  <StatRow
                    label="TTFT P50 / P90"
                    value={`${formatDurationZh(snap.p50TtftMs)} / ${formatDurationZh(snap.p90TtftMs)}`}
                    muted={colors.foregroundMuted}
                    foreground={colors.foreground}
                  />
                ) : null}
              </>
            ) : null}

            {showEffortBreakdown ? (
              <>
                <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 2 }} />
                <Text style={{ fontSize: 11, fontWeight: "700", color: colors.foregroundMuted }}>按思考档位分布</Text>
                {snap.byEffort.map((eff) => {
                  const tone = effortToneColor(eff.effort, colors.foregroundMuted, colors.accent);
                  return (
                    <View
                      key={eff.effort || "__unrecorded__"}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                        paddingVertical: 2,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
                        <View
                          style={{
                            paddingHorizontal: 5,
                            paddingVertical: 1,
                            borderRadius: 4,
                            backgroundColor: withAlpha(tone, 0.16),
                          }}
                        >
                          <Text style={{ fontSize: 10, fontWeight: "700", color: tone }}>
                            {eff.unrecorded && isOrchestrator ? "Orchestrator 托管" : eff.label}
                          </Text>
                        </View>
                        <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                          {eff.requests}次 ({eff.sharePct.toFixed(0)}%)
                        </Text>
                      </View>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        {eff.errorCount > 0 ? (
                          <Text style={{ fontSize: 11, fontWeight: "700", color: colors.statusDanger, ...TABULAR_NUMS }}>
                            {eff.errorCount}错
                          </Text>
                        ) : null}
                        {eff.thinkingSharePct != null ? (
                          <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                            思 {eff.thinkingSharePct.toFixed(0)}%
                          </Text>
                        ) : null}
                        <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foreground, ...TABULAR_NUMS }}>
                          {eff.costUsd != null
                            ? formatCurrency(eff.costUsd, currency)
                            : formatTokens(eff.totalTokens, tokenUnit)}
                        </Text>
                      </View>
                    </View>
                  );
                })}
              </>
            ) : null}

            {snap.byResponseModel.length > 0 ? (
              <>
                <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 2 }} />
                <Text style={{ fontSize: 11, fontWeight: "700", color: colors.foregroundMuted }}>按实际模型分布</Text>
                {snap.byResponseModel.map((m) => (
                  <View
                    key={m.key}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      paddingVertical: 2,
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{ flex: 1, fontSize: 11, fontFamily: MONO_FONT, color: colors.foreground }}
                    >
                      {m.responseModel}
                    </Text>
                    <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                      {m.requests}次
                      {m.errorCount > 0 ? ` · ` : ""}
                    </Text>
                    {m.errorCount > 0 ? (
                      <Text style={{ fontSize: 11, fontWeight: "700", color: colors.statusDanger, ...TABULAR_NUMS }}>
                        {m.errorCount}错
                      </Text>
                    ) : null}
                    <Text style={{ fontSize: 11, color: colors.foreground, ...TABULAR_NUMS }}>
                      {m.costUsd != null ? formatCurrency(m.costUsd, currency) : formatTokens(m.totalTokens, tokenUnit)}
                    </Text>
                  </View>
                ))}
              </>
            ) : null}

            {snap.context ? (
              <>
                <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 2 }} />
                <ContextBreakdownSection context={snap.context} tokenUnit={tokenUnit} colors={colors} />
              </>
            ) : null}

            {snap.subagents ? (
              <>
                <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 2 }} />
                <StatRow
                  label={`子智能体 (${snap.subagents.count})`}
                  value={
                    snap.subagents.requests > 0 || snap.subagents.totalTokens > 0
                      ? `${snap.subagents.requests}次 · ${formatTokens(snap.subagents.totalTokens, tokenUnit)} · ${formatCurrency(snap.subagents.costUsd, currency)}`
                      : `${snap.subagents.count} 个`
                  }
                  muted={colors.foregroundMuted}
                  foreground={colors.foreground}
                />
              </>
            ) : null}
          </View>
        ) : null}

        {hasTiming ? (
          <>
            <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 4 }} />
            {snap.modelTimeMs != null || isFull ? (
              <StatRow
                label="模型用时"
                value={formatDurationZh(snap.modelTimeMs)}
                muted={colors.foregroundMuted}
                foreground={colors.foreground}
              />
            ) : null}
            {snap.toolTimeMs != null || isFull ? (
              <StatRow
                label="工具用时"
                value={formatDurationZh(snap.toolTimeMs)}
                muted={colors.foregroundMuted}
                foreground={colors.foreground}
              />
            ) : null}
            {snap.avgTtftMs != null || isFull ? (
              <StatRow
                label="首 Token 延迟"
                value={formatDurationZh(snap.avgTtftMs)}
                muted={colors.foregroundMuted}
                foreground={colors.foreground}
              />
            ) : null}
          </>
        ) : null}
      </View>
    );
}

export function createSessionStatsPopover(
  client: PluginClientContext,
  options?: { standalone?: boolean },
) {
  const standalone = options?.standalone ?? false;
  return function SessionStatsPopover(props: PluginButtonContentProps) {
    const { theme, layout, close } = props;
    useSyncExternalStore(telemetryStore.subscribe, telemetryStore.snapshot);
    const agentId =
      props.context === "agent"
        ? props.agentId
        : telemetryStore.getWorkspaceActiveAgent(props.workspaceId);
    const snap = agentId ? telemetryStore.getSession(agentId) ?? null : null;
    const cardWidth = layout.compact ? undefined : 324;

    return (
      <ScrollView
        style={{ width: cardWidth, maxHeight: layout.compact ? 480 : 560 }}
        contentContainerStyle={{ padding: 14 }}
      >
        <SessionStatsBody
          client={client}
          snap={snap}
          theme={theme}
          close={close}
          showHeader
          standalone={standalone}
        />
      </ScrollView>
    );
  };
}

function readComposerMetadataAgentId(metadata: Readonly<Record<string, unknown>> | null | undefined): string | null {
  if (!metadata || typeof metadata !== "object") return null;
  for (const key of [AGENT_ID_METADATA_KEY, TELEMETRY_AGENT_ID_METADATA_KEY, "paseo.agentId"] as const) {
    const raw = metadata[key];
    if (typeof raw === "string" && raw.length > 0) return raw;
  }
  return null;
}

export function resolveComposerSessionSnapshot(
  client: PluginClientContext,
  composer: ReturnType<typeof useComposer>,
  lockedAgentId?: string | null,
): SessionTelemetrySnapshot | null {
  if (composer.context !== "agent") return null;
  const metaAgentId = readComposerMetadataAgentId(composer.agent.metadata);
  if (metaAgentId) {
    return telemetryStore.getSession(metaAgentId) ?? null;
  }
  return telemetryStore.resolveComposerSession(
    composer,
    (id) => client.composers({ agentId: id }),
    lockedAgentId,
  );
}

export function useResolvedComposerAgentId(
  client: PluginClientContext | null,
  composer: ReturnType<typeof useComposer>,
  enabled = true,
): string | null {
  useSyncExternalStore(telemetryStore.subscribe, telemetryStore.snapshot);
  const lockedAgentIdRef = useRef<string | null>(null);
  const lockedProviderRef = useRef<string | null>(null);
  const lockedHadMetaIdRef = useRef(false);

  if (!enabled || composer.context !== "agent") {
    if (composer.context !== "agent") {
      lockedAgentIdRef.current = null;
      lockedProviderRef.current = null;
      lockedHadMetaIdRef.current = false;
    }
    return null;
  }

  const provider = composer.agent.provider ?? null;
  const metaAgentId = readComposerMetadataAgentId(composer.agent.metadata);
  if (
    (lockedProviderRef.current && provider && lockedProviderRef.current !== provider) ||
    (lockedHadMetaIdRef.current && !metaAgentId)
  ) {
    lockedAgentIdRef.current = null;
    lockedProviderRef.current = null;
    lockedHadMetaIdRef.current = false;
  }

  if (metaAgentId) {
    lockedAgentIdRef.current = metaAgentId;
    lockedProviderRef.current = provider;
    lockedHadMetaIdRef.current = true;
    return metaAgentId;
  }

  if (!client) {
    return lockedAgentIdRef.current;
  }

  const resolvedId = telemetryStore.resolveComposerAgentId(
    composer,
    (id) => client.composers({ agentId: id }),
    lockedAgentIdRef.current,
  );
  if (resolvedId) {
    lockedAgentIdRef.current = resolvedId;
    lockedProviderRef.current = provider;
    lockedHadMetaIdRef.current = false;
    return resolvedId;
  }
  lockedAgentIdRef.current = null;
  lockedProviderRef.current = null;
  lockedHadMetaIdRef.current = false;
  return null;
}

export function useComposerSessionSnapshot(
  client: PluginClientContext,
  composer: ReturnType<typeof useComposer>,
  enabled = true,
): SessionTelemetrySnapshot | null {
  const resolvedId = useResolvedComposerAgentId(client, composer, enabled);
  if (!resolvedId) return null;
  return telemetryStore.getSession(resolvedId) ?? null;
}

export interface SessionStatsBottomTriggerProps extends PluginComposerItemProps {
  client: PluginClientContext;
  splitPosition?: "right" | "solo";
  standalone?: boolean;
  snapshot?: SessionTelemetrySnapshot | null;
}

export function SessionStatsBottomTrigger({
  client,
  theme,
  layout,
  splitPosition = "solo",
  standalone = false,
  snapshot,
}: SessionStatsBottomTriggerProps) {
  const { colors } = theme;
  const composer = useComposer();
  useSyncExternalStore(telemetryStore.subscribe, telemetryStore.snapshot);
  const settings = telemetryStore.getSettings();
  const shouldResolve =
    snapshot === undefined &&
    composer.context === "agent" &&
    settings.showSpeedPill &&
    settings.speedPillPlacement === "composer";
  const resolvedSnap = useComposerSessionSnapshot(client, composer, shouldResolve);

  if (composer.context !== "agent" || !settings.showSpeedPill || settings.speedPillPlacement !== "composer") {
    return null;
  }

  const snap = snapshot !== undefined ? snapshot : resolvedSnap;
  if (!snap) return null;

  const label = formatSpeedTriggerLabel({ ...snap, tokenUnit: settings.tokenUnit }, "composer");
  if (!label) return null;

  const title = formatSpeedTriggerTitle({ ...snap, tokenUnit: settings.tokenUnit });
  const popoverKey = `telemetry-speed:${snap.agentId}`;
  const compactSheet = isSheetLayout(layout);

  const splitTriggerOverrides = compactSheet
    ? splitPosition === "right"
      ? {
          width: "100%",
          minHeight: 44,
          paddingVertical: 10,
          paddingHorizontal: 12,
          justifyContent: "center" as const,
          gap: 6,
          borderRadius: 0,
        }
      : {
          width: "100%",
          minHeight: 44,
          paddingVertical: 10,
          paddingHorizontal: 14,
          gap: 8,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: withAlpha(colors.foreground, 0.03),
        }
    : splitPosition === "right"
      ? {
          height: 24,
          paddingVertical: 0,
          paddingLeft: 8,
          paddingRight: 9,
          gap: 4,
          borderRadius: 0,
        }
      : {
          height: 26,
          paddingVertical: 0,
          paddingHorizontal: 9,
          gap: 5,
          borderRadius: 999,
        };

  return (
    <BottomPopover
      popoverKey={popoverKey}
      theme={theme}
      layout={layout}
      preferredWidth={336}
      contentPadding={14}
      contentGap={6}
      title={snap.providerLabel && snap.providerLabel !== "AGY" ? `会话统计 · ${snap.providerLabel}` : "会话统计"}
      icon={<Icon name="Activity" size={16} color={colors.accent} />}
      accessibilityLabel={title}
      closeLabel="关闭"
      containerStyle={
        compactSheet
          ? splitPosition === "right"
            ? { flex: 1, minWidth: 0 }
            : { width: "100%", marginTop: 4 }
          : undefined
      }
      triggerStyle={({ open: isOpen, pressed }) => ({
        ...splitTriggerOverrides,
        ...(compactSheet && splitPosition === "solo" && (isOpen || pressed)
          ? { backgroundColor: withAlpha(colors.foreground, isOpen ? 0.08 : 0.06) }
          : {}),
      })}
      trigger={() => (
        <>
          <Icon name="Activity" size={compactSheet ? 15 : 13} color={colors.accent} />
          <Text
            numberOfLines={1}
            style={{
              fontSize: compactSheet ? 13 : 12,
              lineHeight: compactSheet ? 18 : 16,
              fontWeight: "500",
              color: colors.foreground,
              ...(compactSheet && splitPosition === "solo" ? { flex: 1 } : {}),
              ...TABULAR_NUMS,
            }}
          >
            {label}
          </Text>
          {compactSheet && splitPosition === "solo" ? (
            <Icon name="ChevronRight" size={15} color={colors.foregroundMuted} />
          ) : null}
        </>
      )}
    >
      <SessionStatsBody
        client={client}
        snap={snap}
        theme={theme}
        close={() => closePopover(popoverKey)}
        showHeader={!compactSheet}
        standalone={standalone}
      />
    </BottomPopover>
  );
}

export function createSessionStatsComposerItem(
  client: PluginClientContext,
  options?: { standalone?: boolean },
) {
  const standalone = options?.standalone ?? false;
  return function SessionStatsComposerItem(props: PluginComposerItemProps) {
    return <SessionStatsBottomTrigger {...props} client={client} standalone={standalone} />;
  };
}

export function ContextBreakdownPopover(props: PluginButtonContentProps) {
  const { theme, layout } = props;
  const { colors } = theme;
  const agentId = props.context === "agent" ? props.agentId : null;
  useSyncExternalStore(telemetryStore.subscribe, telemetryStore.snapshot);
  const snap = agentId ? telemetryStore.getSession(agentId) : null;
  const settings = telemetryStore.getSettings();

  return (
    <ScrollView
      style={{ width: layout.compact ? undefined : 300, maxHeight: 420 }}
      contentContainerStyle={{ padding: 14, gap: 8 }}
    >
      <Text style={{ fontSize: 14, fontWeight: "700", color: colors.foreground }}>上下文窗口占比</Text>
      {snap?.context ? (
        <ContextBreakdownSection context={snap.context} tokenUnit={settings.tokenUnit} colors={colors} />
      ) : (
        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>暂无上下文窗口快照。</Text>
      )}
    </ScrollView>
  );
}
