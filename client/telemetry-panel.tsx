import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { copyText, Icon, Loading, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  TIME_RANGE_KEYS,
  dashboardSummaryRpc,
  exportDashboardMarkdownRpc,
  requestEventsRpc,
  telemetrySettings,
  type DashboardSummaryResponse,
  type RequestEventRow,
  type RequestStatusFilter,
  type ResponseModelSummary,
  type SourceFilter,
  type TimeRangeKey,
} from "../shared/contracts";
import {
  formatCount,
  formatCurrency,
  formatDateTime,
  formatDurationZh,
  formatEffortLabel,
  formatPercent,
  formatSpeed,
  formatTokens,
  type CurrencyCode,
  type TokenUnit,
} from "../shared/format";
import { DonutChart, ModelHealthTimeline, ProjectHeatStrip, UsageHeatmap } from "./charts";
import type { ConsoleVisualTheme } from "./console/consoleThemes";
import { font, mono, radius, space, tabular, tint } from "./console/theme";
import { Button, Callout, ConsoleCard, ConsoleSectionHeader, Muted } from "./console/ui";
import { telemetryStore } from "./store";
import { effortToneColor, withAlpha } from "./theme";
import { WebSmoothAreaChart } from "./web";

type TelemetryChartMetric = "cost" | "requests" | "tokens" | "cache";

function formatTelemetryBucketTick(startMs: number, spanMs: number): string {
  const d = new Date(startMs);
  if (spanMs <= 48 * 3_600_000) {
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function formatTelemetryBucketRange(startMs: number, endMs: number, spanMs: number): string {
  const s = new Date(startMs);
  const e = new Date(endMs);
  if (spanMs <= 48 * 3_600_000) {
    return `${s.getMonth() + 1}/${s.getDate()} ${String(s.getHours()).padStart(2, "0")}:${String(s.getMinutes()).padStart(2, "0")}–${String(e.getHours()).padStart(2, "0")}:${String(e.getMinutes()).padStart(2, "0")}`;
  }
  return `${s.getMonth() + 1}/${s.getDate()} – ${e.getMonth() + 1}/${e.getDate()}`;
}

function niceTelemetryPeak(maxVal: number, isRate: boolean): number {
  if (isRate) return 100;
  if (maxVal <= 0) return 1;
  const exp = Math.floor(Math.log10(maxVal));
  const base = Math.pow(10, exp);
  const ratio = maxVal / base;
  const nice = ratio <= 1 ? 1 : ratio <= 2 ? 2 : ratio <= 5 ? 5 : 10;
  return nice * base;
}

function TelemetryCcSwitchCard(props: {
  visual: ConsoleVisualTheme;
  summary: DashboardSummaryResponse;
  currency: CurrencyCode;
  tokenUnit: TokenUnit;
  compact: boolean;
  onJumpErrors: () => void;
}) {
  const { visual, summary, currency, tokenUnit, compact, onJumpErrors } = props;
  const { colors } = visual;
  const { kpis, sparklines, healthTimeline } = summary;
  const [metric, setMetric] = useState<TelemetryChartMetric>("tokens");
  const [expanded, setExpanded] = useState(true);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [plotWidth, setPlotWidth] = useState(0);

  const buckets = healthTimeline;
  const n = Math.max(
    sparklines.tokens.length,
    sparklines.requests.length,
    sparklines.cost.length,
    buckets.length,
  );
  const spanMs =
    buckets.length >= 2
      ? Math.max(1, buckets[buckets.length - 1].endMs - buckets[0].startMs)
      : Math.max(1, summary.meta.rangeEndMs - summary.meta.rangeStartMs);

  const cacheSeries = useMemo(
    () =>
      sparklines.cacheHitPct && sparklines.cacheHitPct.length === n
        ? sparklines.cacheHitPct
        : new Array<number>(n).fill(kpis.cacheHitPct ?? 0),
    [sparklines.cacheHitPct, n, kpis.cacheHitPct],
  );

  const rawValues = useMemo(() => {
    if (metric === "cost") return sparklines.cost;
    if (metric === "requests") return sparklines.requests;
    if (metric === "cache") return cacheSeries;
    return sparklines.tokens;
  }, [metric, sparklines, cacheSeries]);

  const peak = useMemo(() => {
    const maxVal = Math.max(0, ...rawValues);
    return niceTelemetryPeak(maxVal, metric === "cache");
  }, [rawValues, metric]);

  const formatMetricVal = useCallback(
    (m: TelemetryChartMetric, val: number) => {
      if (m === "cost") return formatCurrency(val, currency);
      if (m === "requests") return formatCount(Math.round(val));
      if (m === "cache") return `${val.toFixed(1)}%`;
      return formatTokens(Math.round(val), tokenUnit);
    },
    [currency, tokenUnit],
  );

  const metricMeta: Record<TelemetryChartMetric, { label: string; color: string }> = {
    cost: { label: "API 参考费用", color: visual.seriesPalette[3] ?? colors.accent },
    requests: { label: "请求次数", color: visual.seriesPalette[0] ?? colors.accent },
    tokens: { label: "累计 Token", color: colors.accent },
    cache: { label: "缓存命中率", color: colors.statusSuccess },
  };

  const activeColor = metricMeta[metric].color;
  const axisTicks = [peak, peak / 2, 0].map((v) =>
    metric === "cost"
      ? formatCurrency(v, currency)
      : metric === "requests"
        ? formatCount(Math.round(v))
        : metric === "cache"
          ? `${Math.round(v)}%`
          : formatTokens(Math.round(v), tokenUnit),
  );
  const topLabel = axisTicks[0] ?? "";
  const axisWidth = Math.max(34, topLabel.length * 7.2);
  const chartHeight = 160;
  const plotTop = 8;
  const plotHeight = chartHeight - plotTop - 4;
  const activeIdx =
    hoveredIdx != null && hoveredIdx >= 0 && hoveredIdx < rawValues.length ? hoveredIdx : null;
  const lastActiveIdx = useMemo(() => {
    for (let i = rawValues.length - 1; i >= 0; i--) {
      if ((rawValues[i] ?? 0) > 0) return i;
    }
    return Math.max(0, rawValues.length - 1);
  }, [rawValues]);
  const readoutIdx = activeIdx ?? lastActiveIdx;
  const readoutBucket = buckets[readoutIdx];
  const tickStep = Math.max(1, Math.ceil(n / (compact ? 5 : 8)));

  const kpiCells: Array<{
    key: TelemetryChartMetric;
    label: string;
    value: string;
    sub: string;
    badge?: { text: string; tone: "danger" | "success"; onPress?: () => void };
  }> = [
    {
      key: "cost",
      label: "API 参考费用",
      value: formatCurrency(kpis.costUsd, currency),
      sub: `均价 ${formatCurrency(kpis.avgCostUsd, currency)}/次${
        kpis.cacheSavingsUsd > 0 ? ` · 省 ${formatCurrency(kpis.cacheSavingsUsd, currency)}` : ""
      }`,
    },
    {
      key: "requests",
      label: "总请求数",
      value: formatCount(kpis.requests),
      sub: `成功 ${formatCount(kpis.successCount)}${kpis.retryCount > 0 ? ` · 重试 ${kpis.retryCount}` : ""}`,
      badge:
        kpis.errorCount > 0
          ? { text: `错误 ${formatCount(kpis.errorCount)}`, tone: "danger", onPress: onJumpErrors }
          : undefined,
    },
    {
      key: "tokens",
      label: "累计 Token",
      value: formatTokens(kpis.totalTokens, tokenUnit),
      sub: `入 ${formatTokens(kpis.inputTokens, tokenUnit)} · 缓 ${formatTokens(kpis.cacheReadTokens, tokenUnit)} · 出 ${formatTokens(kpis.outputTokens, tokenUnit)}`,
    },
    {
      key: "cache",
      label: "缓存命中率",
      value: formatPercent(kpis.cacheHitPct),
      sub: `均速 ${formatSpeed(kpis.avgTps)} · TTFT ${formatDurationZh(kpis.avgTtftMs)}`,
    },
  ];

  const colWidth = n > 0 && plotWidth > 0 ? plotWidth / n : 0;
  const tooltipWidth = Math.min(200, plotWidth);
  const tooltipCenter = activeIdx != null ? (activeIdx + 0.5) * colWidth : 0;
  const rightPos = tooltipCenter + Math.max(12, colWidth / 2 + 6);
  const leftPos = tooltipCenter - Math.max(12, colWidth / 2 + 6) - tooltipWidth;
  const tooltipLeft =
    tooltipCenter < plotWidth / 2
      ? rightPos + tooltipWidth <= plotWidth
        ? rightPos
        : Math.max(0, leftPos)
      : leftPos >= 0
        ? leftPos
        : Math.min(plotWidth - tooltipWidth, rightPos);

  return (
    <ConsoleCard visual={visual} style={{ marginBottom: expanded ? 0 : space.sm }}>
      {/* Top 4-column CC Switch KPI strip */}
      <View
        accessibilityRole="tablist"
        style={{
          flexDirection: "row",
          flexWrap: compact ? "wrap" : "nowrap",
        }}
      >
        {kpiCells.map((cell, idx) => {
          const active = cell.key === metric;
          const cellColor = metricMeta[cell.key].color;
          const showRightBorder = compact ? idx % 2 === 0 : idx < kpiCells.length - 1;
          return (
            <Pressable
              key={cell.key}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              onPress={() => {
                setMetric(cell.key);
                if (!expanded) setExpanded(true);
              }}
              style={(state) => ({
                flex: compact ? undefined : 1,
                width: compact ? "50%" : undefined,
                minWidth: 0,
                paddingHorizontal: compact ? space.md : space.lg,
                paddingTop: space.md + 2,
                paddingBottom: space.md + 2,
                gap: 4,
                backgroundColor: active
                  ? tint(cellColor, visual.isDark ? 0.05 : 0.03)
                  : (state as { hovered?: boolean }).hovered
                    ? tint(colors.foreground, 0.03)
                    : "transparent",
                borderRightWidth: showRightBorder ? 1 : 0,
                borderRightColor: tint(colors.foreground, 0.06),
                borderBottomWidth: compact && idx < 2 ? 1 : 0,
                borderBottomColor: tint(colors.foreground, 0.06),
              })}
            >
              <Text
                numberOfLines={1}
                style={{
                  ...font.caption,
                  color: active ? colors.foreground : colors.foregroundMuted,
                  fontWeight: active ? "600" : "500",
                }}
              >
                {cell.label}
              </Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, flexWrap: "wrap" }}>
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: compact ? 20 : 24,
                    lineHeight: compact ? 24 : 28,
                    fontWeight: "700",
                    color: colors.foreground,
                    ...tabular,
                  }}
                >
                  {cell.value}
                </Text>
                {cell.badge ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={(event) => {
                      event.stopPropagation?.();
                      cell.badge?.onPress?.();
                    }}
                    style={(state) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 2,
                      paddingHorizontal: 6,
                      paddingVertical: 2,
                      borderRadius: 5,
                      backgroundColor: (state as { hovered?: boolean }).hovered
                        ? withAlpha(colors.statusDanger, 0.22)
                        : withAlpha(colors.statusDanger, 0.14),
                    })}
                  >
                    <Text style={{ fontSize: 11, fontWeight: "700", color: colors.statusDanger, ...tabular }}>
                      {cell.badge.text}
                    </Text>
                    <Icon name="ArrowUpRight" size={11} color={colors.statusDanger} />
                  </Pressable>
                ) : null}
              </View>
              <Text numberOfLines={1} style={{ fontSize: 11, lineHeight: 15, color: colors.foregroundMuted, ...tabular }}>
                {cell.sub}
              </Text>
              {active ? (
                <View
                  pointerEvents="none"
                  style={{
                    position: "absolute",
                    left: compact ? space.md : space.lg,
                    right: compact ? space.md : space.lg,
                    bottom: 0,
                    height: 2.5,
                    borderRadius: 2,
                    backgroundColor: cellColor,
                  }}
                />
              ) : null}
            </Pressable>
          );
        })}
      </View>

      {/* Collapse / expand divider with centered chevron */}
      <View
        style={{
          height: 1,
          backgroundColor: tint(colors.foreground, 0.08),
          alignItems: "center",
          justifyContent: "center",
          zIndex: 5,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={expanded ? "收起趋势曲线" : "展开趋势曲线"}
          onPress={() => setExpanded((v) => !v)}
          style={(state) => ({
            width: 24,
            height: 24,
            borderRadius: 12,
            alignItems: "center",
            justifyContent: "center",
            borderWidth: 1,
            borderColor: (state as { hovered?: boolean }).hovered ? activeColor : visual.borderStrong,
            backgroundColor: colors.surface2,
          })}
        >
          <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={13} color={colors.foregroundMuted} />
        </Pressable>
      </View>

      {/* Collapsible smooth area curve */}
      {expanded ? (
        <View style={{ paddingHorizontal: space.lg, paddingTop: space.md, paddingBottom: space.lg, gap: space.sm }}>
          <View
            style={{
              flexDirection: compact ? "column" : "row",
              alignItems: compact ? "flex-start" : "baseline",
              justifyContent: "space-between",
              gap: compact ? 2 : space.md,
            }}
          >
            <Text style={{ ...font.small, fontWeight: "600", color: colors.foregroundMuted }}>
              {`${metricMeta[metric].label} · ${spanMs <= 48 * 3_600_000 ? "按小时趋势" : "趋势曲线"}`}
            </Text>
            {readoutBucket ? (
              <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted, ...tabular }}>
                {`${formatTelemetryBucketRange(readoutBucket.startMs, readoutBucket.endMs, spanMs)}   `}
                <Text style={{ color: colors.foreground, fontWeight: "600" }}>
                  {formatMetricVal(metric, rawValues[readoutIdx] ?? 0)}
                </Text>
              </Text>
            ) : null}
          </View>

          <View style={{ flexDirection: "row", gap: space.sm }}>
            <View style={{ width: axisWidth, height: chartHeight }}>
              {axisTicks.map((label, i) => (
                <Text
                  key={i}
                  style={{
                    ...font.caption,
                    ...tabular,
                    color: colors.foregroundMuted,
                    position: "absolute",
                    right: 0,
                    top: plotTop + (i * plotHeight) / 2 - 8,
                    lineHeight: 16,
                  }}
                >
                  {label}
                </Text>
              ))}
            </View>
            <View style={{ flex: 1 }} onLayout={(e) => setPlotWidth(e.nativeEvent.layout.width)}>
              <View style={{ height: chartHeight }}>
                {Platform.OS === "web" ? (
                  <WebSmoothAreaChart
                    values={rawValues}
                    peak={peak}
                    lineColor={activeColor}
                    mutedColor={colors.foregroundMuted}
                    gridColor={colors.foreground}
                    width={plotWidth > 0 ? plotWidth : 640}
                    height={chartHeight}
                    plotTop={plotTop}
                    plotBottom={4}
                    selectedIndex={activeIdx}
                    onSelectIndex={setHoveredIdx}
                  />
                ) : (
                  <View style={{ flex: 1, flexDirection: "row", alignItems: "flex-end", gap: 2, paddingTop: plotTop, paddingBottom: 4 }}>
                    {rawValues.map((v, i) => {
                      const barH = peak > 0 && v > 0 ? Math.max(3, Math.min(1, v / peak) * plotHeight) : 0;
                      const isSel = i === activeIdx;
                      return (
                        <Pressable
                          key={i}
                          onPress={() => setHoveredIdx((curr) => (curr === i ? null : i))}
                          style={{ flex: 1, height: "100%", justifyContent: "flex-end", alignItems: "center" }}
                        >
                          {barH > 0 ? (
                            <View
                              style={{
                                width: "70%",
                                height: barH,
                                borderTopLeftRadius: 2,
                                borderTopRightRadius: 2,
                                backgroundColor: isSel ? activeColor : tint(activeColor, 0.45),
                              }}
                            />
                          ) : null}
                        </Pressable>
                      );
                    })}
                  </View>
                )}
              </View>

              {/* X-axis ticks */}
              <View style={{ flexDirection: "row", marginTop: space.xs, height: 16 }}>
                {buckets.map((b, i) => (
                  <View key={b.startMs} style={{ flex: 1, alignItems: "center" }}>
                    {i % tickStep === 0 || i === buckets.length - 1 ? (
                      <View pointerEvents="none" style={{ position: "absolute", width: 56, alignItems: "center" }}>
                        <Text numberOfLines={1} style={{ ...font.caption, ...tabular, color: colors.foregroundMuted }}>
                          {formatTelemetryBucketTick(b.startMs, spanMs)}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                ))}
              </View>

              {/* Hover tooltip */}
              {activeIdx != null && buckets[activeIdx] && colWidth > 0 ? (
                <View
                  pointerEvents="none"
                  style={{
                    position: "absolute",
                    zIndex: 10,
                    top: 0,
                    left: tooltipLeft,
                    width: tooltipWidth,
                    padding: space.sm + 2,
                    gap: 3,
                    borderRadius: radius.md,
                    borderWidth: 1,
                    borderColor: visual.borderStrong,
                    backgroundColor: colors.surface2,
                    shadowColor: "#000000",
                    shadowOpacity: visual.isDark ? 0.35 : 0.08,
                    shadowRadius: 10,
                    shadowOffset: { width: 0, height: 4 },
                    elevation: 4,
                  }}
                >
                  <Text numberOfLines={1} style={{ ...font.caption, ...tabular, color: colors.foregroundMuted, marginBottom: 2 }}>
                    {formatTelemetryBucketRange(buckets[activeIdx].startMs, buckets[activeIdx].endMs, spanMs)}
                  </Text>
                  {(["cost", "requests", "tokens", "cache"] as const).map((m) => {
                    const v =
                      m === "cost"
                        ? sparklines.cost[activeIdx] ?? 0
                        : m === "requests"
                          ? sparklines.requests[activeIdx] ?? 0
                          : m === "cache"
                            ? cacheSeries[activeIdx] ?? 0
                            : sparklines.tokens[activeIdx] ?? 0;
                    return (
                      <View key={m} style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                        <Text
                          numberOfLines={1}
                          style={{
                            ...font.caption,
                            color: m === metric ? colors.foreground : colors.foregroundMuted,
                            flex: 1,
                          }}
                        >
                          {metricMeta[m].label}
                        </Text>
                        <Text
                          numberOfLines={1}
                          style={{
                            ...font.caption,
                            ...tabular,
                            color: colors.foreground,
                            fontWeight: m === metric ? "600" : "400",
                          }}
                        >
                          {formatMetricVal(m, v)}
                        </Text>
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </View>
          </View>
        </View>
      ) : null}
    </ConsoleCard>
  );
}

const RANGE_LABELS: Record<TimeRangeKey, string> = {
  "24h": "24小时",
  today: "今天",
  yesterday: "昨天",
  week: "本周",
  "7d": "7天",
  month: "本月",
  "30d": "30天",
  all: "全部",
};

const SOURCE_LABELS: Record<SourceFilter, string> = {
  all: "全部来源",
  cli: "Paseo / CLI",
  app: "Desktop",
};

const STATUS_FILTER_LABELS: Record<RequestStatusFilter, string> = {
  all: "全部状态",
  ok: "成功",
  error: "错误",
  cache_anomaly: "缓存异常",
  routing_diff: "路由变体",
};

export interface TelemetryPanelMeta {
  readonly scannedDbCount: number;
  readonly errorCount: number;
  readonly loading: boolean;
}

export interface TelemetryPanelProps {
  hostTheme: PluginSurfaceProps["theme"];
  visual: ConsoleVisualTheme;
  compact: boolean;
  mode: "telemetry" | "logs";
  logsErrorsOnly: boolean;
  onLogsErrorsOnlyChange(errorsOnly: boolean): void;
  conversationFilter: string | null;
  onConversationFilterChange(next: string | null): void;
  refreshSignal: number;
  exportSignal: number;
  onSwitchToLogs(options?: { errorsOnly?: boolean }): void;
  onMetaChange?(meta: TelemetryPanelMeta): void;
}

function SegmentedButton({
  visual,
  label,
  active,
  danger,
  disabled,
  onPress,
}: {
  visual: ConsoleVisualTheme;
  label: string;
  active?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onPress(): void;
}) {
  const { colors } = visual;
  const tone = danger ? colors.statusDanger : colors.accent;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={(state) => {
        const hovered = (state as { hovered?: boolean }).hovered;
        return {
          paddingHorizontal: 10,
          height: 28,
          borderRadius: radius.sm,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: active
            ? colors.surface1
            : hovered || state.pressed
              ? tint(colors.foreground, 0.06)
              : "transparent",
          borderWidth: 1,
          borderColor: active
            ? danger
              ? withAlpha(tone, 0.45)
              : visual.borderStrong
            : "transparent",
          opacity: disabled ? 0.45 : 1,
        };
      }}
    >
      <Text
        numberOfLines={1}
        style={{
          fontSize: 12,
          fontWeight: active ? "600" : "500",
          color: active ? (danger ? colors.statusDanger : colors.foreground) : colors.foregroundMuted,
          ...tabular,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function FilterChip({
  visual,
  label,
  onRemove,
}: {
  visual: ConsoleVisualTheme;
  label: string;
  onRemove(): void;
}) {
  const { colors } = visual;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onRemove}
      style={(state) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        paddingHorizontal: 9,
        height: 26,
        borderRadius: radius.sm,
        backgroundColor: (state as { hovered?: boolean }).hovered
          ? tint(colors.accent, 0.2)
          : tint(colors.accent, 0.13),
        borderWidth: 1,
        borderColor: tint(colors.accent, 0.35),
      })}
    >
      <Text numberOfLines={1} style={{ fontSize: 11, fontWeight: "600", color: colors.accent }}>
        {label}
      </Text>
      <Icon name="X" size={11} color={colors.accent} />
    </Pressable>
  );
}

function RoutingTag({
  row,
  visual,
}: {
  row: Pick<ResponseModelSummary, "routingKind" | "routingBadge">;
  visual: ConsoleVisualTheme;
}) {
  if (row.routingKind === "matched" || row.routingKind === "unknown" || !row.routingBadge) return null;
  const color = row.routingKind === "mismatch" ? visual.colors.statusDanger : visual.colors.accent;
  return (
    <View
      style={{
        paddingHorizontal: 6,
        paddingVertical: 1.5,
        borderRadius: 4,
        backgroundColor: withAlpha(color, 0.15),
      }}
    >
      <Text style={{ fontSize: 10, fontWeight: "700", color }}>{row.routingBadge}</Text>
    </View>
  );
}

export function TelemetryPanel({
  hostTheme,
  visual,
  compact,
  mode,
  logsErrorsOnly,
  onLogsErrorsOnlyChange,
  conversationFilter,
  onConversationFilterChange,
  refreshSignal,
  exportSignal,
  onSwitchToLogs,
  onMetaChange,
}: TelemetryPanelProps) {
  const { colors } = visual;
  const toast = useToast();

  // Build a PluginTheme proxy whose colors mirror the active ConsoleVisualTheme
  // so shared charts (UsageHeatmap, ModelHealthTimeline, ProjectHeatStrip) stay seamlessly themed.
  const chartTheme = useMemo<PluginSurfaceProps["theme"]>(
    () => ({
      ...hostTheme,
      colors: {
        ...hostTheme.colors,
        ...visual.colors,
      },
    }),
    [hostTheme, visual.colors],
  );

  const settingsState = useSettings(telemetrySettings);
  const settings = settingsState.status === "ready" ? settingsState.values : telemetryStore.getSettings();
  const currency: CurrencyCode = settings.currency;
  const tokenUnit: TokenUnit = settings.tokenUnit;
  const pricingMode = settings.pricingMode;

  useEffect(() => {
    if (settingsState.status === "ready") {
      telemetryStore.setSettings(settingsState.values);
    }
  }, [settingsState]);

  const [range, setRange] = useState<TimeRangeKey>("all");
  const [source, setSource] = useState<SourceFilter>("all");
  const [modelViewMode, setModelViewMode] = useState<"response" | "grouped">("response");
  const [modelFilter, setModelFilter] = useState<string | null>(null);
  const [responseModelFilter, setResponseModelFilter] = useState<string | null>(null);
  const [effortFilter, setEffortFilter] = useState<string | null>(null);
  const [projectFilter, setProjectFilter] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<RequestStatusFilter>("all");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [expandedParents, setExpandedParents] = useState<Record<string, boolean>>({});
  const [expandedEventId, setExpandedEventId] = useState<string | null>(null);

  const [summary, setSummary] = useState<DashboardSummaryResponse | null>(null);
  const [loadingSummary, setLoadingSummary] = useState(true);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  const [eventsData, setEventsData] = useState<{
    total: number;
    page: number;
    pageSize: number;
    availableEfforts: string[];
    items: RequestEventRow[];
  } | null>(null);
  const [loadingEvents, setLoadingEvents] = useState(false);

  const fetchSummary = useRpc(dashboardSummaryRpc);
  const fetchEvents = useRpc(requestEventsRpc);
  const exportMarkdown = useRpc(exportDashboardMarkdownRpc);

  const loadSummary = useCallback(
    async (forceRefresh = false) => {
      setLoadingSummary(true);
      setSummaryError(null);
      try {
        const res = await fetchSummary({
          range,
          source,
          pricingMode,
          modelFilter,
          responseModelFilter,
          effortFilter,
          projectFilter,
          conversationId: conversationFilter,
          forceRefresh,
        });
        setSummary(res);
      } catch (err) {
        setSummaryError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingSummary(false);
      }
    },
    [
      fetchSummary,
      range,
      source,
      pricingMode,
      modelFilter,
      responseModelFilter,
      effortFilter,
      projectFilter,
      conversationFilter,
    ],
  );

  const loadEvents = useCallback(async () => {
    setLoadingEvents(true);
    try {
      const res = await fetchEvents({
        range,
        source,
        tab: logsErrorsOnly ? "errors" : "requests",
        search,
        modelFilter,
        responseModelFilter,
        effortFilter,
        projectFilter,
        conversationId: conversationFilter,
        statusFilter,
        page,
        pageSize: 50,
        pricingMode,
      });
      setEventsData({
        total: res.total,
        page: res.page,
        pageSize: res.pageSize,
        availableEfforts: res.availableEfforts ?? [],
        items: res.items,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingEvents(false);
    }
  }, [
    fetchEvents,
    range,
    source,
    pricingMode,
    logsErrorsOnly,
    statusFilter,
    modelFilter,
    responseModelFilter,
    effortFilter,
    projectFilter,
    conversationFilter,
    search,
    page,
    toast,
  ]);

  useEffect(() => {
    void loadSummary(false);
  }, [loadSummary]);

  useEffect(() => {
    if (mode === "logs") {
      void loadEvents();
    }
  }, [mode, loadEvents]);

  // Respond to parent unified header refresh clicks.
  const prevRefreshRef = useRef(refreshSignal);
  useEffect(() => {
    if (prevRefreshRef.current === refreshSignal) return;
    prevRefreshRef.current = refreshSignal;
    void loadSummary(true);
    if (mode === "logs") {
      void loadEvents();
    }
  }, [refreshSignal, loadSummary, loadEvents, mode]);

  const handleExport = useCallback(async () => {
    try {
      const res = await exportMarkdown({
        range,
        source,
        currency,
        tokenUnit,
        pricingMode,
        modelFilter,
        responseModelFilter,
        effortFilter,
        projectFilter,
        conversationId: conversationFilter,
      });
      await copyText(res.markdown);
      toast.show("已复制 Markdown 统计报告到剪贴板", { variant: "success" });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [
    exportMarkdown,
    range,
    source,
    currency,
    tokenUnit,
    pricingMode,
    modelFilter,
    responseModelFilter,
    effortFilter,
    projectFilter,
    conversationFilter,
    toast,
  ]);

  // Respond to parent unified header export clicks.
  const prevExportRef = useRef(exportSignal);
  useEffect(() => {
    if (prevExportRef.current === exportSignal) return;
    prevExportRef.current = exportSignal;
    void handleExport();
  }, [exportSignal, handleExport]);

  const kpis = summary?.kpis;
  const errorCount = kpis?.errorCount ?? 0;
  const scannedDbCount = summary?.meta.scannedDbs ?? 0;

  useEffect(() => {
    onMetaChange?.({
      scannedDbCount,
      errorCount,
      loading: loadingSummary || loadingEvents,
    });
  }, [scannedDbCount, errorCount, loadingSummary, loadingEvents, onMetaChange]);

  const drillToResponseModel = (rm: string, unrecorded: boolean) => {
    setResponseModelFilter(unrecorded ? "__unrecorded__" : rm);
    setModelFilter(null);
    setPage(1);
    onLogsErrorsOnlyChange(false);
    onSwitchToLogs({ errorsOnly: false });
  };

  const drillToModelId = (m: string) => {
    if (m === "__other__") return;
    setModelFilter((prev) => (prev === m ? null : m));
    setResponseModelFilter(null);
    setPage(1);
  };

  const hasDrilldownFilters = Boolean(
    modelFilter || responseModelFilter || effortFilter || projectFilter || conversationFilter,
  );

  const clearAllFilters = () => {
    setModelFilter(null);
    setResponseModelFilter(null);
    setEffortFilter(null);
    setProjectFilter(null);
    onConversationFilterChange(null);
    setPage(1);
  };

  const totalPages = eventsData ? Math.max(1, Math.ceil(eventsData.total / eventsData.pageSize)) : 1;

  return (
    <View style={{ gap: space.lg }}>
      {/* Unified Filter Toolbar */}
      <View style={{ gap: space.sm }}>
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: space.sm,
          }}
        >
          {/* Time range segmented well */}
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 2,
              padding: 3,
              borderRadius: radius.md,
              backgroundColor: visual.subtleSurface,
              borderWidth: 1,
              borderColor: colors.border,
            }}
          >
            {TIME_RANGE_KEYS.map((key) => (
              <SegmentedButton
                key={key}
                visual={visual}
                label={RANGE_LABELS[key]}
                active={range === key}
                onPress={() => {
                  setRange(key);
                  setPage(1);
                }}
              />
            ))}
          </View>

          {/* Source segmented well */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 2,
              padding: 3,
              borderRadius: radius.md,
              backgroundColor: visual.subtleSurface,
              borderWidth: 1,
              borderColor: colors.border,
            }}
          >
            {(["all", "cli", "app"] as const).map((src) => (
              <SegmentedButton
                key={src}
                visual={visual}
                label={SOURCE_LABELS[src]}
                active={source === src}
                onPress={() => {
                  setSource(src);
                  setPage(1);
                }}
              />
            ))}
          </View>
        </View>

        {/* Active Drilldown Chips */}
        {hasDrilldownFilters ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2, alignItems: "center" }}>
            <Icon name="Filter" size={12} color={colors.foregroundMuted} />
            <Text style={{ ...font.caption, color: colors.foregroundMuted }}>筛选条件</Text>
            {conversationFilter ? (
              <FilterChip
                visual={visual}
                label={`会话 ${conversationFilter.slice(0, 8)}…`}
                onRemove={() => onConversationFilterChange(null)}
              />
            ) : null}
            {modelFilter ? (
              <FilterChip
                visual={visual}
                label={`模型: ${modelFilter}`}
                onRemove={() => setModelFilter(null)}
              />
            ) : null}
            {responseModelFilter ? (
              <FilterChip
                visual={visual}
                label={`实际模型: ${responseModelFilter}`}
                onRemove={() => setResponseModelFilter(null)}
              />
            ) : null}
            {effortFilter ? (
              <FilterChip
                visual={visual}
                label={`档位: ${effortFilter === "__unrecorded__" ? "未记录" : formatEffortLabel(effortFilter)}`}
                onRemove={() => {
                  setEffortFilter(null);
                  setPage(1);
                }}
              />
            ) : null}
            {projectFilter ? (
              <FilterChip
                visual={visual}
                label={`项目: ${projectFilter.split("/").pop() || projectFilter}`}
                onRemove={() => setProjectFilter(null)}
              />
            ) : null}
            <Pressable
              accessibilityRole="button"
              onPress={clearAllFilters}
              style={{ paddingHorizontal: 6, paddingVertical: 4 }}
            >
              <Text style={{ ...font.caption, color: colors.foregroundMuted, fontWeight: "500" }}>清除全部</Text>
            </Pressable>
          </View>
        ) : null}
      </View>

      {summaryError ? (
        <Callout
          colors={colors}
          tone="danger"
          icon="CircleAlert"
          title={`加载统计数据失败：${summaryError}`}
          action={<Button colors={colors} size="sm" label="重试" onPress={() => void loadSummary()} />}
        />
      ) : null}

      {loadingSummary && !summary ? (
        <View style={{ minHeight: 220, justifyContent: "center" }}>
          <Loading />
        </View>
      ) : null}

      {/* =========================== TELEMETRY MODE =========================== */}
      {mode === "telemetry" && summary && kpis ? (
        <View style={{ gap: space.lg }}>
          {/* CC Switch unified 4-KPI strip + collapsible smooth area curve */}
          <TelemetryCcSwitchCard
            visual={visual}
            summary={summary}
            currency={currency}
            tokenUnit={tokenUnit}
            compact={compact}
            onJumpErrors={() => {
              onLogsErrorsOnlyChange(true);
              onSwitchToLogs({ errorsOnly: true });
            }}
          />

          {/* Activity Heatmap + Health Timeline */}
          <View style={{ flexDirection: compact ? "column" : "row", gap: space.md }}>
            <ConsoleCard visual={visual} style={{ flex: 1.55, padding: space.md + 2 }}>
              <UsageHeatmap
                theme={chartTheme}
                days={summary.heatmap.days}
                currency={currency}
                tokenUnit={tokenUnit}
                compact={compact}
                heatmapScale={visual.heatmapScale}
              />
            </ConsoleCard>
            <ConsoleCard visual={visual} style={{ flex: 1, padding: space.md + 2 }}>
              <ModelHealthTimeline theme={chartTheme} buckets={summary.healthTimeline} />
            </ConsoleCard>
          </View>

          {/* Token & Cost Distribution Donuts */}
          <View style={{ flexDirection: compact ? "column" : "row", gap: space.md }}>
            <ConsoleCard visual={visual} style={{ flex: 1, padding: space.md + 2, gap: space.md }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <Text style={{ ...font.body, fontWeight: "600", color: colors.foreground }}>Token 分布</Text>
                <Text style={{ ...font.caption, color: colors.foregroundMuted }}>点击筛选模型</Text>
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.lg, flexWrap: "wrap" }}>
                <DonutChart
                  size={122}
                  stroke={16}
                  trackColor={tint(colors.foreground, 0.08)}
                  slices={summary.tokenDistribution.map((d, idx) => ({
                    id: d.modelId,
                    label: d.label,
                    value: d.tokens,
                    color: visual.seriesPalette[idx % visual.seriesPalette.length],
                  }))}
                  selectedId={modelFilter}
                  onSelectSlice={drillToModelId}
                >
                  <Text style={{ fontSize: 12, fontWeight: "700", color: colors.foreground, ...tabular }}>
                    {formatTokens(kpis.totalTokens, tokenUnit)}
                  </Text>
                  <Text style={{ fontSize: 10, color: colors.foregroundMuted }}>Tokens</Text>
                </DonutChart>
                <View style={{ flex: 1, minWidth: 160, gap: 6 }}>
                  {summary.tokenDistribution.map((slice, idx) => {
                    const selected = modelFilter === slice.modelId;
                    return (
                      <Pressable
                        key={slice.modelId}
                        onPress={() => drillToModelId(slice.modelId)}
                        style={(state) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 7,
                          paddingHorizontal: 6,
                          paddingVertical: 3,
                          borderRadius: 5,
                          backgroundColor: selected
                            ? tint(colors.accent, 0.14)
                            : (state as { hovered?: boolean }).hovered
                              ? tint(colors.foreground, 0.04)
                              : "transparent",
                        })}
                      >
                        <View
                          style={{
                            width: 8,
                            height: 8,
                            borderRadius: 2.5,
                            backgroundColor: visual.seriesPalette[idx % visual.seriesPalette.length],
                          }}
                        />
                        <Text numberOfLines={1} style={{ flex: 1, ...font.caption, color: colors.foreground }}>
                          {slice.label}
                        </Text>
                        <Text style={{ ...font.caption, color: colors.foregroundMuted, ...tabular }}>
                          {formatTokens(slice.tokens, tokenUnit)} ({slice.pct.toFixed(1)}%)
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            </ConsoleCard>

            <ConsoleCard visual={visual} style={{ flex: 1, padding: space.md + 2, gap: space.md }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <Text style={{ ...font.body, fontWeight: "600", color: colors.foreground }}>费用分布</Text>
                <Text style={{ ...font.caption, color: colors.foregroundMuted }}>点击筛选模型</Text>
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.lg, flexWrap: "wrap" }}>
                <DonutChart
                  size={122}
                  stroke={16}
                  trackColor={tint(colors.foreground, 0.08)}
                  slices={summary.costDistribution.map((d, idx) => ({
                    id: d.modelId,
                    label: d.label,
                    value: d.costUsd ?? 0,
                    color: visual.seriesPalette[idx % visual.seriesPalette.length],
                  }))}
                  selectedId={modelFilter}
                  onSelectSlice={drillToModelId}
                >
                  <Text style={{ fontSize: 12, fontWeight: "700", color: colors.foreground, ...tabular }}>
                    {formatCurrency(kpis.costUsd, currency)}
                  </Text>
                  <Text style={{ fontSize: 10, color: colors.foregroundMuted }}>{currency}</Text>
                </DonutChart>
                <View style={{ flex: 1, minWidth: 160, gap: 6 }}>
                  {summary.costDistribution.map((slice, idx) => {
                    const selected = modelFilter === slice.modelId;
                    return (
                      <Pressable
                        key={slice.modelId}
                        onPress={() => drillToModelId(slice.modelId)}
                        style={(state) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 7,
                          paddingHorizontal: 6,
                          paddingVertical: 3,
                          borderRadius: 5,
                          backgroundColor: selected
                            ? tint(colors.accent, 0.14)
                            : (state as { hovered?: boolean }).hovered
                              ? tint(colors.foreground, 0.04)
                              : "transparent",
                        })}
                      >
                        <View
                          style={{
                            width: 8,
                            height: 8,
                            borderRadius: 2.5,
                            backgroundColor: visual.seriesPalette[idx % visual.seriesPalette.length],
                          }}
                        />
                        <Text numberOfLines={1} style={{ flex: 1, ...font.caption, color: colors.foreground }}>
                          {slice.label}
                        </Text>
                        <Text style={{ ...font.caption, color: colors.foregroundMuted, ...tabular }}>
                          {formatCurrency(slice.costUsd, currency)} ({slice.pct.toFixed(1)}%)
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            </ConsoleCard>
          </View>

          {/* Actual Response Model / Routing Variants Table */}
          <View style={{ gap: space.sm }}>
            <ConsoleSectionHeader
              visual={visual}
              title="实际模型与路由变体"
              count={summary.responseModels.length}
              right={
                <View
                  style={{
                    flexDirection: "row",
                    gap: 2,
                    padding: 2,
                    borderRadius: radius.sm,
                    backgroundColor: visual.subtleSurface,
                    borderWidth: 1,
                    borderColor: colors.border,
                  }}
                >
                  <SegmentedButton
                    visual={visual}
                    label="平铺"
                    active={modelViewMode === "response"}
                    onPress={() => setModelViewMode("response")}
                  />
                  <SegmentedButton
                    visual={visual}
                    label="按请求分组"
                    active={modelViewMode === "grouped"}
                    onPress={() => setModelViewMode("grouped")}
                  />
                </View>
              }
            />
            <ConsoleCard visual={visual} style={{ overflow: "hidden" }}>
              {modelViewMode === "response" ? (
                <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                  <View style={{ minWidth: compact ? 700 : 940 }}>
                    <View
                      style={{
                        flexDirection: "row",
                        paddingVertical: 9,
                        paddingHorizontal: space.md,
                        backgroundColor: visual.subtleSurface,
                        borderBottomWidth: 1,
                        borderColor: colors.border,
                      }}
                    >
                      <Text style={{ flex: 2.4, ...font.caption, fontWeight: "600", color: colors.foregroundMuted }}>
                        实际模型 (responseModel)
                      </Text>
                      <Text style={{ flex: 0.9, ...font.caption, fontWeight: "600", color: colors.foregroundMuted, textAlign: "right" }}>
                        请求数
                      </Text>
                      <Text style={{ flex: 0.65, ...font.caption, fontWeight: "600", color: colors.foregroundMuted, textAlign: "right" }}>
                        错误
                      </Text>
                      <Text style={{ flex: 1, ...font.caption, fontWeight: "600", color: colors.foregroundMuted, textAlign: "right" }}>
                        总 Token
                      </Text>
                      <Text style={{ flex: 1, ...font.caption, fontWeight: "600", color: colors.foregroundMuted, textAlign: "right" }}>
                        缓存
                      </Text>
                      <Text style={{ flex: 0.85, ...font.caption, fontWeight: "600", color: colors.foregroundMuted, textAlign: "right" }}>
                        命中率
                      </Text>
                      <Text style={{ flex: 1.05, ...font.caption, fontWeight: "600", color: colors.foregroundMuted, textAlign: "right" }}>
                        平均速度
                      </Text>
                      <Text style={{ flex: 1.05, ...font.caption, fontWeight: "600", color: colors.foregroundMuted, textAlign: "right" }}>
                        峰值
                      </Text>
                      <Text style={{ flex: 0.85, ...font.caption, fontWeight: "600", color: colors.foregroundMuted, textAlign: "right" }}>
                        TTFT
                      </Text>
                      <Text style={{ flex: 1, ...font.caption, fontWeight: "600", color: colors.foregroundMuted, textAlign: "right" }}>
                        费用
                      </Text>
                    </View>

                    {summary.responseModels.map((row, idx) => (
                      <Pressable
                        key={row.key}
                        onPress={() => drillToResponseModel(row.responseModel, row.unrecorded)}
                        style={(state) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          paddingVertical: 11,
                          paddingHorizontal: space.md,
                          borderTopWidth: idx === 0 ? 0 : 1,
                          borderColor: tint(colors.foreground, 0.06),
                          backgroundColor: (state as { hovered?: boolean }).hovered
                            ? tint(colors.foreground, 0.03)
                            : "transparent",
                        })}
                      >
                        <View style={{ flex: 2.4, flexDirection: "row", alignItems: "center", gap: 6, paddingRight: 8 }}>
                          <Text
                            numberOfLines={1}
                            style={{
                              ...font.small,
                              fontFamily: mono,
                              color: row.unrecorded ? colors.foregroundMuted : colors.foreground,
                            }}
                          >
                            {row.responseModel}
                          </Text>
                          <RoutingTag row={row} visual={visual} />
                        </View>
                        <Text style={{ flex: 0.9, ...font.small, color: colors.foreground, textAlign: "right", ...tabular }}>
                          {formatCount(row.requests)}
                        </Text>
                        <Text
                          style={{
                            flex: 0.65,
                            ...font.small,
                            fontWeight: row.errorCount > 0 ? "700" : "400",
                            color: row.errorCount > 0 ? colors.statusDanger : colors.foregroundMuted,
                            textAlign: "right",
                            ...tabular,
                          }}
                        >
                          {formatCount(row.errorCount)}
                        </Text>
                        <Text style={{ flex: 1, ...font.small, color: colors.foreground, textAlign: "right", ...tabular }}>
                          {formatTokens(row.totalTokens, tokenUnit)}
                        </Text>
                        <Text style={{ flex: 1, ...font.small, color: colors.foregroundMuted, textAlign: "right", ...tabular }}>
                          {formatTokens(row.cacheReadTokens, tokenUnit)}
                        </Text>
                        <Text style={{ flex: 0.85, ...font.caption, color: colors.foregroundMuted, textAlign: "right", ...tabular }}>
                          {formatPercent(row.cacheHitPct)}
                        </Text>
                        <Text style={{ flex: 1.05, ...font.caption, color: colors.foreground, textAlign: "right", ...tabular }}>
                          {formatSpeed(row.avgTps)}
                        </Text>
                        <Text style={{ flex: 1.05, ...font.caption, color: colors.foregroundMuted, textAlign: "right", ...tabular }}>
                          {formatSpeed(row.peakTps)}
                        </Text>
                        <Text style={{ flex: 0.85, ...font.caption, color: colors.foregroundMuted, textAlign: "right", ...tabular }}>
                          {formatDurationZh(row.avgTtftMs)}
                        </Text>
                        <Text style={{ flex: 1, ...font.caption, fontWeight: "600", color: colors.foreground, textAlign: "right", ...tabular }}>
                          {formatCurrency(row.costUsd, currency)}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                </ScrollView>
              ) : (
                <View>
                  {summary.parentModels.map((parent, idx) => {
                    const expanded = Boolean(expandedParents[parent.modelId]) || parent.variantCount >= 2;
                    return (
                      <View
                        key={parent.modelId}
                        style={{
                          borderTopWidth: idx === 0 ? 0 : 1,
                          borderColor: colors.border,
                        }}
                      >
                        <Pressable
                          onPress={() =>
                            setExpandedParents((prev) => ({
                              ...prev,
                              [parent.modelId]: !(prev[parent.modelId] ?? parent.variantCount >= 2),
                            }))
                          }
                          style={(state) => ({
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            flexWrap: "wrap",
                            gap: 10,
                            paddingVertical: 11,
                            paddingHorizontal: space.md,
                            backgroundColor: (state as { hovered?: boolean }).hovered
                              ? tint(colors.foreground, 0.03)
                              : visual.subtleSurface,
                          })}
                        >
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                            <Icon
                              name={expanded ? "ChevronDown" : "ChevronRight"}
                              size={14}
                              color={colors.foregroundMuted}
                            />
                            <Text style={{ ...font.small, fontWeight: "600", color: colors.foreground }}>
                              {parent.modelName}
                            </Text>
                            {parent.variantCount > 1 ? (
                              <View
                                style={{
                                  paddingHorizontal: 6,
                                  paddingVertical: 1.5,
                                  borderRadius: 4,
                                  backgroundColor: withAlpha(colors.accent, 0.15),
                                }}
                              >
                                <Text style={{ fontSize: 10, fontWeight: "700", color: colors.accent }}>
                                  {parent.variantCount} 个变体
                                </Text>
                              </View>
                            ) : null}
                          </View>
                          <View style={{ flexDirection: "row", gap: 14, flexWrap: "wrap" }}>
                            <Text style={{ ...font.caption, color: colors.foreground, ...tabular }}>
                              {formatCount(parent.requests)} 次
                            </Text>
                            {parent.errorCount > 0 ? (
                              <Text style={{ ...font.caption, fontWeight: "700", color: colors.statusDanger, ...tabular }}>
                                {parent.errorCount} 错
                              </Text>
                            ) : null}
                            <Text style={{ ...font.caption, color: colors.foreground, ...tabular }}>
                              {formatTokens(parent.totalTokens, tokenUnit)}
                            </Text>
                            <Text style={{ ...font.caption, color: colors.foregroundMuted, ...tabular }}>
                              命中 {formatPercent(parent.cacheHitPct)}
                            </Text>
                            <Text style={{ ...font.caption, color: colors.foreground, ...tabular }}>
                              {formatSpeed(parent.avgTps)}
                            </Text>
                            <Text style={{ ...font.caption, fontWeight: "600", color: colors.foreground, ...tabular }}>
                              {formatCurrency(parent.costUsd, currency)}
                            </Text>
                          </View>
                        </Pressable>

                        {expanded ? (
                          <View style={{ borderTopWidth: 1, borderColor: tint(colors.foreground, 0.06) }}>
                            {parent.variants.map((v, vIdx) => (
                              <Pressable
                                key={v.key}
                                onPress={() => drillToResponseModel(v.responseModel, v.unrecorded)}
                                style={(state) => ({
                                  flexDirection: "row",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                  flexWrap: "wrap",
                                  gap: 8,
                                  paddingVertical: 9,
                                  paddingHorizontal: space.lg,
                                  borderTopWidth: vIdx === 0 ? 0 : 1,
                                  borderColor: tint(colors.foreground, 0.05),
                                  backgroundColor: (state as { hovered?: boolean }).hovered
                                    ? tint(colors.foreground, 0.03)
                                    : "transparent",
                                })}
                              >
                                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                                  <Icon name="CornerDownRight" size={12} color={colors.foregroundMuted} />
                                  <Text style={{ ...font.caption, fontFamily: mono, color: colors.foreground }}>
                                    {v.responseModel}
                                  </Text>
                                  <RoutingTag row={v} visual={visual} />
                                  <Text style={{ ...font.caption, color: colors.foregroundMuted, ...tabular }}>
                                    ({v.sharePct.toFixed(1)}%)
                                  </Text>
                                </View>
                                <View style={{ flexDirection: "row", gap: 12, flexWrap: "wrap" }}>
                                  <Text style={{ ...font.caption, color: colors.foreground, ...tabular }}>
                                    {formatCount(v.requests)} 次
                                  </Text>
                                  <Text
                                    style={{
                                      ...font.caption,
                                      fontWeight: v.errorCount > 0 ? "700" : "400",
                                      color: v.errorCount > 0 ? colors.statusDanger : colors.foregroundMuted,
                                      ...tabular,
                                    }}
                                  >
                                    {v.errorCount} 错
                                  </Text>
                                  <Text style={{ ...font.caption, color: colors.foreground, ...tabular }}>
                                    {formatTokens(v.totalTokens, tokenUnit)}
                                  </Text>
                                  <Text style={{ ...font.caption, color: colors.foregroundMuted, ...tabular }}>
                                    缓存 {formatTokens(v.cacheReadTokens, tokenUnit)} ({formatPercent(v.cacheHitPct)})
                                  </Text>
                                  <Text style={{ ...font.caption, color: colors.foreground, ...tabular }}>
                                    均 {formatSpeed(v.avgTps)} / 峰 {formatSpeed(v.peakTps)}
                                  </Text>
                                  <Text style={{ ...font.caption, color: colors.foregroundMuted, ...tabular }}>
                                    TTFT {formatDurationZh(v.avgTtftMs)}
                                  </Text>
                                  <Text style={{ ...font.caption, fontWeight: "600", color: colors.foreground, ...tabular }}>
                                    {formatCurrency(v.costUsd, currency)}
                                  </Text>
                                </View>
                              </Pressable>
                            ))}
                          </View>
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              )}
            </ConsoleCard>
          </View>

          {/* Thinking Effort Distribution Table */}
          {summary.efforts.length > 0 ? (
            <View style={{ gap: space.sm }}>
              <ConsoleSectionHeader
                visual={visual}
                title="思考档位 (Effort) 分布"
                count={summary.efforts.length}
              />
              <ConsoleCard visual={visual} style={{ overflow: "hidden" }}>
                <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                  <View style={{ minWidth: compact ? 640 : 900 }}>
                    <View
                      style={{
                        flexDirection: "row",
                        paddingVertical: 9,
                        paddingHorizontal: space.md,
                        backgroundColor: visual.subtleSurface,
                        borderBottomWidth: 1,
                        borderColor: colors.border,
                      }}
                    >
                      <Text style={{ flex: 1.5, ...font.caption, fontWeight: "600", color: colors.foregroundMuted }}>
                        思考档位
                      </Text>
                      <Text style={{ flex: 0.9, ...font.caption, fontWeight: "600", color: colors.foregroundMuted, textAlign: "right" }}>
                        请求数
                      </Text>
                      <Text style={{ flex: 0.65, ...font.caption, fontWeight: "600", color: colors.foregroundMuted, textAlign: "right" }}>
                        错误
                      </Text>
                      <Text style={{ flex: 1, ...font.caption, fontWeight: "600", color: colors.foregroundMuted, textAlign: "right" }}>
                        总 Token
                      </Text>
                      <Text style={{ flex: 1.4, ...font.caption, fontWeight: "600", color: colors.foregroundMuted, textAlign: "right" }}>
                        思考 Token
                      </Text>
                      <Text style={{ flex: 0.85, ...font.caption, fontWeight: "600", color: colors.foregroundMuted, textAlign: "right" }}>
                        命中率
                      </Text>
                      <Text style={{ flex: 1.05, ...font.caption, fontWeight: "600", color: colors.foregroundMuted, textAlign: "right" }}>
                        平均速度
                      </Text>
                      <Text style={{ flex: 1.05, ...font.caption, fontWeight: "600", color: colors.foregroundMuted, textAlign: "right" }}>
                        峰值
                      </Text>
                      <Text style={{ flex: 0.85, ...font.caption, fontWeight: "600", color: colors.foregroundMuted, textAlign: "right" }}>
                        TTFT
                      </Text>
                      <Text style={{ flex: 1, ...font.caption, fontWeight: "600", color: colors.foregroundMuted, textAlign: "right" }}>
                        费用
                      </Text>
                    </View>

                    {summary.efforts.map((row, idx) => {
                      const key = row.unrecorded ? "__unrecorded__" : row.effort;
                      const selected = effortFilter === key;
                      const tone = effortToneColor(row.effort, colors.foregroundMuted, colors.accent);
                      return (
                        <Pressable
                          key={key}
                          onPress={() => {
                            setEffortFilter((prev) => (prev === key ? null : key));
                            setPage(1);
                          }}
                          style={(state) => ({
                            flexDirection: "row",
                            alignItems: "center",
                            paddingVertical: 10,
                            paddingHorizontal: space.md,
                            borderTopWidth: idx === 0 ? 0 : 1,
                            borderColor: tint(colors.foreground, 0.06),
                            backgroundColor: selected
                              ? tint(colors.accent, 0.12)
                              : (state as { hovered?: boolean }).hovered
                                ? tint(colors.foreground, 0.03)
                                : "transparent",
                          })}
                        >
                          <View style={{ flex: 1.5, flexDirection: "row", alignItems: "center", gap: 6, paddingRight: 8 }}>
                            <View
                              style={{
                                paddingHorizontal: 6,
                                paddingVertical: 1.5,
                                borderRadius: 5,
                                backgroundColor: withAlpha(tone, 0.16),
                              }}
                            >
                              <Text style={{ fontSize: 11, fontWeight: "700", color: tone }}>{row.label}</Text>
                            </View>
                            <Text style={{ ...font.caption, color: colors.foregroundMuted, ...tabular }}>
                              ({row.sharePct.toFixed(1)}%)
                            </Text>
                          </View>
                          <Text style={{ flex: 0.9, ...font.small, color: colors.foreground, textAlign: "right", ...tabular }}>
                            {formatCount(row.requests)}
                          </Text>
                          <Text
                            style={{
                              flex: 0.65,
                              ...font.small,
                              fontWeight: row.errorCount > 0 ? "700" : "400",
                              color: row.errorCount > 0 ? colors.statusDanger : colors.foregroundMuted,
                              textAlign: "right",
                              ...tabular,
                            }}
                          >
                            {formatCount(row.errorCount)}
                          </Text>
                          <Text style={{ flex: 1, ...font.small, color: colors.foreground, textAlign: "right", ...tabular }}>
                            {formatTokens(row.totalTokens, tokenUnit)}
                          </Text>
                          <Text style={{ flex: 1.4, ...font.caption, color: colors.foreground, textAlign: "right", ...tabular }}>
                            {row.thinkingTokens > 0 ? formatTokens(row.thinkingTokens, tokenUnit) : "--"}
                            {row.thinkingSharePct != null ? ` (${row.thinkingSharePct.toFixed(1)}%)` : ""}
                          </Text>
                          <Text style={{ flex: 0.85, ...font.caption, color: colors.foregroundMuted, textAlign: "right", ...tabular }}>
                            {formatPercent(row.cacheHitPct)}
                          </Text>
                          <Text style={{ flex: 1.05, ...font.caption, color: colors.foreground, textAlign: "right", ...tabular }}>
                            {formatSpeed(row.avgTps)}
                          </Text>
                          <Text style={{ flex: 1.05, ...font.caption, color: colors.foregroundMuted, textAlign: "right", ...tabular }}>
                            {formatSpeed(row.peakTps)}
                          </Text>
                          <Text style={{ flex: 0.85, ...font.caption, color: colors.foregroundMuted, textAlign: "right", ...tabular }}>
                            {formatDurationZh(row.avgTtftMs)}
                          </Text>
                          <Text style={{ flex: 1, ...font.caption, fontWeight: "600", color: colors.foreground, textAlign: "right", ...tabular }}>
                            {formatCurrency(row.costUsd, currency)}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </ScrollView>
              </ConsoleCard>
            </View>
          ) : null}

          {/* Project Usage Distribution */}
          {summary.projects.length > 0 ? (
            <View style={{ gap: space.sm }}>
              <ConsoleSectionHeader
                visual={visual}
                title="项目用量分布"
                count={summary.projects.length}
              />
              <ConsoleCard visual={visual} style={{ overflow: "hidden" }}>
                {summary.projects.slice(0, 15).map((p, idx) => {
                  const key = p.unassigned ? "__unassigned__" : p.projectPath || p.projectName;
                  const selected = projectFilter === key;
                  return (
                    <Pressable
                      key={p.id}
                      onPress={() => {
                        setProjectFilter((prev) => (prev === key ? null : key));
                        setPage(1);
                      }}
                      style={(state) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: 10,
                        paddingVertical: 10,
                        paddingHorizontal: space.md,
                        borderTopWidth: idx === 0 ? 0 : 1,
                        borderColor: tint(colors.foreground, 0.06),
                        backgroundColor: selected
                          ? tint(colors.accent, 0.12)
                          : (state as { hovered?: boolean }).hovered
                            ? tint(colors.foreground, 0.03)
                            : "transparent",
                      })}
                    >
                      <View style={{ flex: 1.4, minWidth: 160, gap: 2 }}>
                        <Text numberOfLines={1} style={{ ...font.small, fontWeight: "600", color: colors.foreground }}>
                          {p.projectName}
                        </Text>
                        {p.projectPath ? (
                          <Text numberOfLines={1} style={{ fontSize: 11, fontFamily: mono, color: colors.foregroundMuted }}>
                            {p.projectPath}
                          </Text>
                        ) : null}
                      </View>
                      <ProjectHeatStrip theme={chartTheme} buckets={p.heatBuckets} />
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
                        <Text style={{ ...font.caption, color: colors.foregroundMuted, ...tabular }}>
                          {p.conversations} 会话 · {formatCount(p.requests)} 次
                        </Text>
                        {p.errorCount > 0 ? (
                          <Text style={{ ...font.caption, fontWeight: "700", color: colors.statusDanger, ...tabular }}>
                            {p.errorCount} 错
                          </Text>
                        ) : null}
                        <Text style={{ ...font.caption, fontWeight: "600", color: colors.foreground, ...tabular }}>
                          {formatTokens(p.totalTokens, tokenUnit)} ({p.sharePct.toFixed(1)}%)
                        </Text>
                        <Text style={{ ...font.caption, fontWeight: "700", color: colors.foreground, ...tabular }}>
                          {formatCurrency(p.costUsd, currency)}
                        </Text>
                      </View>
                    </Pressable>
                  );
                })}
              </ConsoleCard>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* =========================== LOGS MODE =========================== */}
      {mode === "logs" ? (
        <ConsoleCard visual={visual} style={{ padding: space.md + 2, gap: space.md }}>
          {/* Mode toggle + Search + Status Filters */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
            <View
              style={{
                flexDirection: "row",
                gap: 2,
                padding: 3,
                borderRadius: radius.md,
                backgroundColor: visual.subtleSurface,
                borderWidth: 1,
                borderColor: colors.border,
              }}
            >
              <SegmentedButton
                visual={visual}
                label="全部请求"
                active={!logsErrorsOnly}
                onPress={() => {
                  onLogsErrorsOnlyChange(false);
                  setPage(1);
                }}
              />
              <SegmentedButton
                visual={visual}
                label={`仅错误${errorCount > 0 ? ` (${errorCount})` : ""}`}
                active={logsErrorsOnly}
                danger={errorCount > 0}
                onPress={() => {
                  onLogsErrorsOnlyChange(true);
                  setPage(1);
                }}
              />
            </View>

            <View
              style={{
                flex: 1,
                minWidth: 200,
                height: 34,
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingHorizontal: 10,
                borderRadius: radius.md,
                backgroundColor: visual.subtleSurface,
                borderWidth: 1,
                borderColor: colors.border,
              }}
            >
              <Icon name="Search" size={14} color={colors.foregroundMuted} />
              <TextInput
                value={search}
                onChangeText={(txt) => {
                  setSearch(txt);
                  setPage(1);
                }}
                placeholder="搜索模型、实际模型、项目或错误信息…"
                placeholderTextColor={colors.foregroundMuted}
                style={{
                  flex: 1,
                  color: colors.foreground,
                  fontSize: 12,
                  paddingVertical: 0,
                }}
              />
              {search.length > 0 ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="清除搜索"
                  onPress={() => {
                    setSearch("");
                    setPage(1);
                  }}
                >
                  <Icon name="X" size={13} color={colors.foregroundMuted} />
                </Pressable>
              ) : null}
            </View>
          </View>

          {/* Status & Effort Secondary Filter Strip */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
            {!logsErrorsOnly ? (
              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  gap: 2,
                  padding: 3,
                  borderRadius: radius.md,
                  backgroundColor: visual.subtleSurface,
                  borderWidth: 1,
                  borderColor: colors.border,
                }}
              >
                {(["all", "ok", "error", "cache_anomaly", "routing_diff"] as const).map((st) => (
                  <SegmentedButton
                    key={st}
                    visual={visual}
                    label={STATUS_FILTER_LABELS[st]}
                    active={statusFilter === st}
                    danger={st === "error"}
                    onPress={() => {
                      setStatusFilter(st);
                      setPage(1);
                    }}
                  />
                ))}
              </View>
            ) : null}

            {(() => {
              const effortOptions =
                eventsData?.availableEfforts?.length
                  ? eventsData.availableEfforts
                  : (summary?.efforts ?? []).filter((e) => !e.unrecorded).map((e) => e.effort);
              const list =
                effortFilter && effortFilter !== "__unrecorded__" && !effortOptions.includes(effortFilter)
                  ? [effortFilter, ...effortOptions]
                  : effortOptions;
              if (!list.length && !effortFilter) return null;
              return (
                <View
                  style={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    alignItems: "center",
                    gap: 2,
                    padding: 3,
                    borderRadius: radius.md,
                    backgroundColor: visual.subtleSurface,
                    borderWidth: 1,
                    borderColor: colors.border,
                  }}
                >
                  <SegmentedButton
                    visual={visual}
                    label="全部档位"
                    active={!effortFilter}
                    onPress={() => {
                      setEffortFilter(null);
                      setPage(1);
                    }}
                  />
                  {list.map((eff) => (
                    <SegmentedButton
                      key={eff}
                      visual={visual}
                      label={formatEffortLabel(eff)}
                      active={effortFilter === eff}
                      onPress={() => {
                        setEffortFilter((prev) => (prev === eff ? null : eff));
                        setPage(1);
                      }}
                    />
                  ))}
                </View>
              );
            })()}
          </View>

          {loadingEvents ? (
            <View style={{ paddingVertical: space.xl }}>
              <Loading />
            </View>
          ) : null}

          {eventsData && !loadingEvents ? (
            <View style={{ gap: space.sm }}>
              {/* Pagination header */}
              <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: space.sm }}>
                <Text style={{ ...font.caption, color: colors.foregroundMuted, ...tabular }}>
                  共 {formatCount(eventsData.total)} 条记录 · 第 {eventsData.page} / {totalPages} 页
                </Text>
                <View style={{ flexDirection: "row", gap: space.xs }}>
                  <Button
                    colors={colors}
                    size="sm"
                    variant="secondary"
                    icon="ChevronLeft"
                    label={compact ? "" : "上一页"}
                    accessibilityLabel="上一页"
                    disabled={page <= 1}
                    onPress={() => setPage((p) => Math.max(1, p - 1))}
                  />
                  <Button
                    colors={colors}
                    size="sm"
                    variant="secondary"
                    icon="ChevronRight"
                    label={compact ? "" : "下一页"}
                    accessibilityLabel="下一页"
                    disabled={page >= totalPages}
                    onPress={() => setPage((p) => (p < totalPages ? p + 1 : p))}
                  />
                </View>
              </View>

              {eventsData.items.length === 0 ? (
                <View style={{ paddingVertical: space.xl, alignItems: "center", gap: space.xs }}>
                  <Muted colors={colors}>当前筛选条件下暂无请求记录。</Muted>
                  {hasDrilldownFilters || search.length > 0 ? (
                    <Button
                      colors={colors}
                      size="sm"
                      variant="ghost"
                      label="重置筛选条件"
                      onPress={() => {
                        clearAllFilters();
                        setSearch("");
                        setStatusFilter("all");
                        onLogsErrorsOnlyChange(false);
                      }}
                    />
                  ) : null}
                </View>
              ) : null}

              <View
                style={{
                  borderWidth: 1,
                  borderColor: colors.border,
                  borderRadius: radius.md,
                  overflow: "hidden",
                }}
              >
                {eventsData.items.map((ev, idx) => {
                  const isOpen = expandedEventId === ev.id;
                  const anomalyLabel =
                    ev.cacheAnomaly === "cleared"
                      ? "缓存归零"
                      : ev.cacheAnomaly === "dropped"
                        ? "命中骤降"
                        : ev.cacheAnomaly === "missed"
                          ? "未命中"
                          : null;
                  return (
                    <View
                      key={ev.id}
                      style={{
                        borderTopWidth: idx === 0 ? 0 : 1,
                        borderColor: ev.status === "error" ? withAlpha(colors.statusDanger, 0.3) : tint(colors.foreground, 0.06),
                        backgroundColor:
                          ev.status === "error"
                            ? withAlpha(colors.statusDanger, 0.03)
                            : "transparent",
                      }}
                    >
                      <Pressable
                        onPress={() => setExpandedEventId(isOpen ? null : ev.id)}
                        style={(state) => ({
                          paddingVertical: 10,
                          paddingHorizontal: space.md,
                          gap: 6,
                          backgroundColor: (state as { hovered?: boolean }).hovered
                            ? tint(colors.foreground, 0.03)
                            : "transparent",
                        })}
                      >
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            flexWrap: "wrap",
                            gap: 6,
                          }}
                        >
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <Icon
                              name={isOpen ? "ChevronDown" : "ChevronRight"}
                              size={12}
                              color={colors.foregroundMuted}
                            />
                            <View
                              style={{
                                width: 7,
                                height: 7,
                                borderRadius: 4,
                                backgroundColor:
                                  ev.status === "error"
                                    ? colors.statusDanger
                                    : ev.status === "success"
                                      ? colors.statusSuccess
                                      : colors.foregroundMuted,
                              }}
                            />
                            <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...tabular }}>
                              {formatDateTime(ev.timestampMs)}
                            </Text>
                            <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>
                              {ev.model}
                            </Text>
                            {ev.responseModel && ev.responseModel !== ev.model ? (
                              <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                                <Icon name="CornerDownRight" size={11} color={colors.accent} />
                                <Text style={{ fontSize: 11, fontFamily: mono, color: colors.accent }}>
                                  {ev.responseModel}
                                </Text>
                              </View>
                            ) : null}
                            {ev.effort ? (
                              <View
                                style={{
                                  paddingHorizontal: 5,
                                  paddingVertical: 1,
                                  borderRadius: 4,
                                  backgroundColor: withAlpha(
                                    effortToneColor(ev.effort, colors.foregroundMuted, colors.accent),
                                    0.16,
                                  ),
                                }}
                              >
                                <Text
                                  style={{
                                    fontSize: 10,
                                    fontWeight: "700",
                                    color: effortToneColor(ev.effort, colors.foregroundMuted, colors.accent),
                                  }}
                                >
                                  {formatEffortLabel(ev.effort)}
                                </Text>
                              </View>
                            ) : null}
                            {ev.variantSwitched ? (
                              <View
                                style={{
                                  paddingHorizontal: 5,
                                  paddingVertical: 1,
                                  borderRadius: 4,
                                  backgroundColor: withAlpha(colors.statusWarning, 0.16),
                                }}
                              >
                                <Text style={{ fontSize: 10, fontWeight: "700", color: colors.statusWarning }}>
                                  {ev.variantSwitchFrom ? `切换自 ${ev.variantSwitchFrom}` : "路由切换"}
                                </Text>
                              </View>
                            ) : null}
                            {ev.compacted ? (
                              <View
                                style={{
                                  paddingHorizontal: 5,
                                  paddingVertical: 1,
                                  borderRadius: 4,
                                  backgroundColor: withAlpha(colors.accent, 0.14),
                                }}
                              >
                                <Text style={{ fontSize: 10, fontWeight: "600", color: colors.accent }}>压缩后</Text>
                              </View>
                            ) : null}
                            {ev.streamStall ? (
                              <View
                                style={{
                                  paddingHorizontal: 5,
                                  paddingVertical: 1,
                                  borderRadius: 4,
                                  backgroundColor: withAlpha(colors.statusDanger, 0.16),
                                }}
                              >
                                <Text style={{ fontSize: 10, fontWeight: "700", color: colors.statusDanger }}>断流超时</Text>
                              </View>
                            ) : null}
                            {anomalyLabel ? (
                              <View
                                style={{
                                  paddingHorizontal: 5,
                                  paddingVertical: 1,
                                  borderRadius: 4,
                                  backgroundColor: withAlpha(colors.statusWarning, 0.16),
                                }}
                              >
                                <Text style={{ fontSize: 10, fontWeight: "700", color: colors.statusWarning }}>
                                  {anomalyLabel}
                                </Text>
                              </View>
                            ) : null}
                          </View>

                          <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                            <Text style={{ fontSize: 11, color: colors.foreground, ...tabular }}>
                              {formatSpeed(ev.tps)}
                              {ev.ttftMs != null ? ` · TTFT ${formatDurationZh(ev.ttftMs)}` : ""}
                            </Text>
                            <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...tabular }}>
                              入 {formatTokens(ev.inputTokens, tokenUnit)} · 缓 {formatTokens(ev.cacheReadTokens, tokenUnit)} (
                              {formatPercent(ev.cacheHitPct)}) · 出 {formatTokens(ev.outputTokens, tokenUnit)}
                            </Text>
                            <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground, ...tabular }}>
                              {formatCurrency(ev.costUsd, currency)}
                            </Text>
                          </View>
                        </View>

                        {ev.error ? (
                          <Text
                            numberOfLines={isOpen ? undefined : 2}
                            style={{ fontSize: 12, color: colors.statusDanger, fontFamily: mono, paddingLeft: 18 }}
                          >
                            {ev.error}
                          </Text>
                        ) : null}
                      </Pressable>

                      {isOpen ? (
                        <View
                          style={{
                            paddingVertical: space.sm + 2,
                            paddingHorizontal: space.lg,
                            borderTopWidth: 1,
                            borderColor: tint(colors.foreground, 0.06),
                            backgroundColor: visual.subtleSurface,
                            gap: 6,
                          }}
                        >
                          <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...tabular }}>
                            会话: {ev.conversationId} · 来源: {ev.source.toUpperCase()}
                            {ev.effort ? ` · 思考档位: ${formatEffortLabel(ev.effort)}` : ""}
                            {ev.projectName ? ` · 项目: ${ev.projectName}` : ""}
                            {ev.serviceTier ? ` · 层级: ${ev.serviceTier}` : ""}
                          </Text>
                          <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...tabular }}>
                            Thinking: {formatTokens(ev.thinkingTokens, tokenUnit)} · Response:{" "}
                            {formatTokens(ev.responseTokens, tokenUnit)} · 流式耗时: {formatDurationZh(ev.streamingMs)} ·
                            总耗时: {formatDurationZh(ev.durationMs)}
                            {ev.requestId ? ` · Request ID: ${ev.requestId}` : ""}
                          </Text>
                          {ev.cacheAnomalyDetail ? (
                            <Text style={{ fontSize: 11, color: colors.statusWarning }}>{ev.cacheAnomalyDetail}</Text>
                          ) : null}
                          {ev.retryErrors.length > 0 ? (
                            <Text style={{ fontSize: 11, color: colors.statusWarning }}>
                              重试错误: {ev.retryErrors.join(" | ")}
                            </Text>
                          ) : null}
                          <View style={{ flexDirection: "row", paddingTop: 2 }}>
                            <Button
                              colors={colors}
                              size="sm"
                              variant="secondary"
                              icon="Copy"
                              label={ev.error ? "复制错误信息" : "复制请求 JSON"}
                              onPress={() => {
                                const detail = JSON.stringify(ev, null, 2);
                                void copyText(ev.error || detail).then(() =>
                                  toast.show(ev.error ? "已复制错误信息" : "已复制请求详情", { variant: "success" }),
                                );
                              }}
                            />
                          </View>
                        </View>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            </View>
          ) : null}
        </ConsoleCard>
      ) : null}
    </View>
  );
}
