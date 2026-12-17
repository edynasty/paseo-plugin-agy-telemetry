import { useRpc, useSettings, type PluginScreenProps } from "@getpaseo/plugin/client";
import { copyText, Icon, Loading, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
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
import { DonutChart, MiniSparkline, ModelHealthTimeline, ProjectHeatStrip, UsageHeatmap } from "./charts";
import { telemetryStore } from "./store";
import { CHART_PALETTE, effortToneColor, MONO_FONT, TABULAR_NUMS, withAlpha } from "./theme";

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
  app: "Desktop App",
};

const STATUS_FILTER_LABELS: Record<RequestStatusFilter, string> = {
  all: "全部状态",
  ok: "成功",
  error: "错误",
  cache_anomaly: "缓存异常",
  routing_diff: "路由变体/差异",
};

function Card({
  theme,
  children,
  style,
}: {
  theme: PluginScreenProps["theme"];
  children: React.ReactNode;
  style?: Record<string, unknown>;
}) {
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 12,
        padding: 14,
        gap: 10,
        ...(style ?? {}),
      }}
    >
      {children}
    </View>
  );
}

function PillButton({
  theme,
  label,
  active,
  danger,
  onPress,
}: {
  theme: PluginScreenProps["theme"];
  label: string;
  active?: boolean;
  danger?: boolean;
  onPress: () => void;
}) {
  const toneColor = danger ? theme.colors.statusDanger : theme.colors.accent;
  return (
    <Pressable
      onPress={onPress}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 7,
        backgroundColor: active ? withAlpha(toneColor, 0.16) : theme.colors.surface2,
        borderWidth: 1,
        borderColor: active ? toneColor : theme.colors.border,
      }}
    >
      <Text
        style={{
          fontSize: 12,
          fontWeight: active ? "700" : "500",
          color: active ? toneColor : theme.colors.foregroundMuted,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function RoutingTag({
  row,
  theme,
}: {
  row: Pick<ResponseModelSummary, "routingKind" | "routingBadge">;
  theme: PluginScreenProps["theme"];
}) {
  if (row.routingKind === "matched" || row.routingKind === "unknown" || !row.routingBadge) return null;
  const color = row.routingKind === "mismatch" ? theme.colors.statusDanger : theme.colors.accent;
  return (
    <View
      style={{
        paddingHorizontal: 5,
        paddingVertical: 1,
        borderRadius: 4,
        backgroundColor: withAlpha(color, 0.16),
      }}
    >
      <Text style={{ fontSize: 10, fontWeight: "700", color }}>{row.routingBadge}</Text>
    </View>
  );
}

export function DashboardScreen(props: PluginScreenProps & { onOpenSettings?: () => void }) {
  const { theme, layout, params, onOpenSettings } = props;
  const { colors } = theme;
  const toast = useToast();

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

  const fetchSummary = useRpc(dashboardSummaryRpc);
  const fetchEvents = useRpc(requestEventsRpc);
  const exportMd = useRpc(exportDashboardMarkdownRpc);

  const [tab, setTab] = useState<"overview" | "requests" | "errors">("overview");
  const [range, setRange] = useState<TimeRangeKey>("30d");
  const [source, setSource] = useState<SourceFilter>("all");
  const [modelFilter, setModelFilter] = useState<string | null>(null);
  const [responseModelFilter, setResponseModelFilter] = useState<string | null>(null);
  const [effortFilter, setEffortFilter] = useState<string | null>(null);
  const [projectFilter, setProjectFilter] = useState<string | null>(null);
  const [conversationFilter, setConversationFilter] = useState<string | null>(params.conversationId ?? null);

  useEffect(() => {
    if (params.conversationId) {
      setConversationFilter(params.conversationId);
    }
  }, [params.conversationId]);

  const [modelViewMode, setModelViewMode] = useState<"response" | "grouped">("response");
  const [expandedParents, setExpandedParents] = useState<Record<string, boolean>>({});
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<RequestStatusFilter>("all");
  const [page, setPage] = useState(1);
  const [expandedEventId, setExpandedEventId] = useState<string | null>(null);

  const [refreshTick, setRefreshTick] = useState(0);
  const [forceNextRefresh, setForceNextRefresh] = useState(false);

  const [summary, setSummary] = useState<DashboardSummaryResponse | null>(null);
  const [loadingSummary, setLoadingSummary] = useState(true);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  const [eventsData, setEventsData] = useState<{
    total: number;
    page: number;
    pageSize: number;
    items: RequestEventRow[];
    availableEfforts: string[];
  } | null>(null);
  const [loadingEvents, setLoadingEvents] = useState(false);

  const loadOverview = useCallback(async () => {
    setLoadingSummary(true);
    setSummaryError(null);
    try {
      const res = await fetchSummary({
        range,
        source,
        modelFilter,
        responseModelFilter,
        effortFilter,
        projectFilter,
        conversationId: conversationFilter,
        pricingMode,
        forceRefresh: forceNextRefresh,
      });
      setSummary(res);
    } catch (err) {
      setSummaryError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingSummary(false);
      setForceNextRefresh(false);
    }
  }, [
    fetchSummary,
    range,
    source,
    modelFilter,
    responseModelFilter,
    effortFilter,
    projectFilter,
    conversationFilter,
    pricingMode,
    forceNextRefresh,
  ]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview, refreshTick]);

  const loadEventsTab = useCallback(async () => {
    if (tab === "overview") return;
    setLoadingEvents(true);
    try {
      const res = await fetchEvents({
        range,
        source,
        tab: tab === "errors" ? "errors" : "requests",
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
        items: res.items,
        availableEfforts: res.availableEfforts ?? [],
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "加载请求事件失败");
    } finally {
      setLoadingEvents(false);
    }
  }, [
    tab,
    fetchEvents,
    range,
    source,
    search,
    modelFilter,
    responseModelFilter,
    effortFilter,
    projectFilter,
    conversationFilter,
    statusFilter,
    page,
    pricingMode,
    toast,
  ]);

  useEffect(() => {
    void loadEventsTab();
  }, [loadEventsTab, refreshTick]);

  const handleRefresh = () => {
    setForceNextRefresh(true);
    setRefreshTick((t) => t + 1);
  };

  const handleExportMd = async () => {
    try {
      const res = await exportMd({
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
      toast.error(err instanceof Error ? err.message : "导出失败");
    }
  };

  const drillToResponseModel = (respModel: string, unrecorded: boolean) => {
    setResponseModelFilter(unrecorded ? "__unrecorded__" : respModel);
    setModelFilter(null);
    setPage(1);
    setTab("requests");
  };

  const drillToModelId = (modelId: string) => {
    if (modelId === "__other__") return;
    setModelFilter((prev) => (prev === modelId ? null : modelId));
    setResponseModelFilter(null);
    setPage(1);
  };

  const kpis = summary?.kpis;
  const errorCount = kpis?.errorCount ?? 0;
  const pad = layout.compact ? 12 : 20;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.surface0 }}
      contentContainerStyle={{ padding: pad, gap: 14, maxWidth: 1280, alignSelf: "center", width: "100%" }}
    >
      {/* Top Bar */}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
        <View style={{ gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Icon name="Activity" size={18} color={colors.accent} />
            <Text style={{ fontSize: 18, fontWeight: "700", color: colors.foreground }}>
              AGY Powertools 统计看板
            </Text>
          </View>
          {summary ? (
            <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
              已扫描 {summary.meta.scannedDbs} 个会话库 (CLI {summary.meta.cliDbCount} / Desktop {summary.meta.appDbCount}) ·{" "}
              {currency} · {pricingMode === "standard" ? "标准单价" : "默认单价"}
            </Text>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Pressable
            onPress={handleRefresh}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 7,
              backgroundColor: colors.surface2,
              borderWidth: 1,
              borderColor: colors.border,
            }}
          >
            <Icon name="RefreshCw" size={13} color={colors.foreground} />
            <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>刷新</Text>
          </Pressable>

          <Pressable
            onPress={() => void handleExportMd()}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 7,
              backgroundColor: colors.surface2,
              borderWidth: 1,
              borderColor: colors.border,
            }}
          >
            <Icon name="Copy" size={13} color={colors.foreground} />
            <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>导出报告</Text>
          </Pressable>

          {onOpenSettings ? (
            <Pressable
              onPress={onOpenSettings}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 7,
                backgroundColor: colors.surface2,
                borderWidth: 1,
                borderColor: colors.border,
              }}
            >
              <Icon name="Settings2" size={13} color={colors.foreground} />
              <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>设置</Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Filter & Time Range Toolbar */}
      <View style={{ gap: 8 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
          {TIME_RANGE_KEYS.map((key) => (
            <PillButton
              key={key}
              theme={theme}
              label={RANGE_LABELS[key]}
              active={range === key}
              onPress={() => {
                setRange(key);
                setPage(1);
              }}
            />
          ))}
          <View style={{ width: 8 }} />
          {(["all", "cli", "app"] as const).map((src) => (
            <PillButton
              key={src}
              theme={theme}
              label={SOURCE_LABELS[src]}
              active={source === src}
              onPress={() => {
                setSource(src);
                setPage(1);
              }}
            />
          ))}
        </View>

        {/* Active Drilldown Filter Chips */}
        {modelFilter || responseModelFilter || effortFilter || projectFilter || conversationFilter ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
            <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>当前筛选:</Text>
            {conversationFilter ? (
              <PillButton
                theme={theme}
                label={`会话 ${conversationFilter.slice(0, 8)}… ✕`}
                active
                onPress={() => setConversationFilter(null)}
              />
            ) : null}
            {modelFilter ? (
              <PillButton
                theme={theme}
                label={`模型: ${modelFilter} ✕`}
                active
                onPress={() => setModelFilter(null)}
              />
            ) : null}
            {responseModelFilter ? (
              <PillButton
                theme={theme}
                label={`实际模型: ${responseModelFilter} ✕`}
                active
                onPress={() => setResponseModelFilter(null)}
              />
            ) : null}
            {effortFilter ? (
              <PillButton
                theme={theme}
                label={`思考档位: ${effortFilter === "__unrecorded__" ? "未记录" : formatEffortLabel(effortFilter)} ✕`}
                active
                onPress={() => {
                  setEffortFilter(null);
                  setPage(1);
                }}
              />
            ) : null}
            {projectFilter ? (
              <PillButton
                theme={theme}
                label={`项目: ${projectFilter.split("/").pop() || projectFilter} ✕`}
                active
                onPress={() => setProjectFilter(null)}
              />
            ) : null}
          </View>
        ) : null}
      </View>

      {/* Tab Bar */}
      <View
        style={{
          flexDirection: "row",
          gap: 4,
          padding: 4,
          borderRadius: 10,
          backgroundColor: colors.surface1,
          borderWidth: 1,
          borderColor: colors.border,
          alignSelf: "flex-start",
        }}
      >
        {(
          [
            ["overview", "概览"],
            ["requests", "请求事件"],
            ["errors", `错误记录${errorCount > 0 ? ` (${errorCount})` : ""}`],
          ] as const
        ).map(([id, label]) => {
          const active = tab === id;
          return (
            <Pressable
              key={id}
              onPress={() => {
                setTab(id);
                setPage(1);
              }}
              style={{
                paddingHorizontal: 14,
                paddingVertical: 6,
                borderRadius: 7,
                backgroundColor: active ? colors.surface2 : "transparent",
                borderWidth: active ? 1 : 0,
                borderColor: colors.border,
              }}
            >
              <Text
                style={{
                  fontSize: 13,
                  fontWeight: active ? "700" : "500",
                  color:
                    id === "errors" && errorCount > 0
                      ? colors.statusDanger
                      : active
                        ? colors.foreground
                        : colors.foregroundMuted,
                  ...TABULAR_NUMS,
                }}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {summaryError ? (
        <Card theme={theme}>
          <Text style={{ color: colors.statusDanger, fontSize: 13 }}>加载统计数据失败：{summaryError}</Text>
        </Card>
      ) : null}

      {loadingSummary && !summary ? (
        <View style={{ minHeight: 220, justifyContent: "center" }}>
          <Loading />
        </View>
      ) : null}

      {/* =========================== OVERVIEW TAB =========================== */}
      {tab === "overview" && summary && kpis ? (
        <View style={{ gap: 14 }}>
          {/* 3 KPI Cards */}
          <View style={{ flexDirection: layout.compact ? "column" : "row", gap: 12 }}>
            {/* KPI 1: Requests & Speed */}
            <Card theme={theme} style={{ flex: 1 }}>
              <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foregroundMuted }}>请求次数</Text>
                <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                  成功 {formatCount(kpis.successCount)}
                  {kpis.retryCount > 0 ? ` · 重试 ${kpis.retryCount}` : ""}
                </Text>
              </View>
              <View style={{ flexDirection: "row", alignItems: "baseline", gap: 10 }}>
                <Text style={{ fontSize: 26, fontWeight: "800", color: colors.foreground, ...TABULAR_NUMS }}>
                  {formatCount(kpis.requests)}
                </Text>
                {kpis.errorCount > 0 ? (
                  <Pressable onPress={() => setTab("errors")}>
                    <Text style={{ fontSize: 13, fontWeight: "700", color: colors.statusDanger, ...TABULAR_NUMS }}>
                      错误 {formatCount(kpis.errorCount)} ↗
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              <MiniSparkline
                values={summary.sparklines.requests}
                color={colors.accent}
                muted={colors.foregroundMuted}
              />
              <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                均速 {formatSpeed(kpis.avgTps)} · 峰值 {formatSpeed(kpis.peakTps)} · TTFT {formatDurationZh(kpis.avgTtftMs)}
              </Text>
            </Card>

            {/* KPI 2: Tokens & Cache */}
            <Card theme={theme} style={{ flex: 1 }}>
              <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foregroundMuted }}>累计 Token</Text>
                <View
                  style={{
                    paddingHorizontal: 6,
                    paddingVertical: 1.5,
                    borderRadius: 5,
                    backgroundColor: withAlpha(colors.statusSuccess, 0.14),
                  }}
                >
                  <Text style={{ fontSize: 11, fontWeight: "700", color: colors.statusSuccess, ...TABULAR_NUMS }}>
                    缓存命中 {formatPercent(kpis.cacheHitPct)}
                  </Text>
                </View>
              </View>
              <Text style={{ fontSize: 26, fontWeight: "800", color: colors.foreground, ...TABULAR_NUMS }}>
                {formatTokens(kpis.totalTokens, tokenUnit)}
              </Text>
              <MiniSparkline
                values={summary.sparklines.tokens}
                color={colors.statusSuccess}
                muted={colors.foregroundMuted}
              />
              <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                输入 {formatTokens(kpis.inputTokens, tokenUnit)} · 缓存 {formatTokens(kpis.cacheReadTokens, tokenUnit)} · 输出{" "}
                {formatTokens(kpis.outputTokens, tokenUnit)}
              </Text>
            </Card>

            {/* KPI 3: Cost & Savings */}
            <Card theme={theme} style={{ flex: 1 }}>
              <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foregroundMuted }}>API 参考费用</Text>
                {kpis.cacheSavingsUsd > 0 ? (
                  <Text style={{ fontSize: 11, fontWeight: "600", color: colors.statusSuccess, ...TABULAR_NUMS }}>
                    缓存省 {formatCurrency(kpis.cacheSavingsUsd, currency)}
                  </Text>
                ) : null}
              </View>
              <Text style={{ fontSize: 26, fontWeight: "800", color: colors.foreground, ...TABULAR_NUMS }}>
                {formatCurrency(kpis.costUsd, currency)}
              </Text>
              <MiniSparkline
                values={summary.sparklines.cost}
                color="#a855f7"
                muted={colors.foregroundMuted}
              />
              <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                均价 {formatCurrency(kpis.avgCostUsd, currency)} / 次
                {kpis.cacheAnomalyCount > 0 ? ` · 缓存异常 ${kpis.cacheAnomalyCount}` : ""}
                {kpis.routingVariantCount > 0 ? ` · 路由变体 ${kpis.routingVariantCount}` : ""}
              </Text>
            </Card>
          </View>

          {/* Heatmap + Health Timeline */}
          <View style={{ flexDirection: layout.compact ? "column" : "row", gap: 12 }}>
            <Card theme={theme} style={{ flex: 1.5 }}>
              <UsageHeatmap theme={theme} days={summary.heatmap.days} currency={currency} tokenUnit={tokenUnit} compact={layout.compact} />
            </Card>
            <Card theme={theme} style={{ flex: 1 }}>
              <ModelHealthTimeline theme={theme} buckets={summary.healthTimeline} />
            </Card>
          </View>

          {/* Token & Cost Distribution Donuts */}
          <View style={{ flexDirection: layout.compact ? "column" : "row", gap: 12 }}>
            <Card theme={theme} style={{ flex: 1 }}>
              <Text style={{ fontSize: 13, fontWeight: "600", color: colors.foreground }}>Token 分布（点击筛选模型）</Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 16, flexWrap: "wrap" }}>
                <DonutChart
                  size={122}
                  stroke={17}
                  trackColor={withAlpha(colors.foregroundMuted, 0.14)}
                  slices={summary.tokenDistribution.map((d) => ({
                    id: d.modelId,
                    label: d.label,
                    value: d.tokens,
                  }))}
                  selectedId={modelFilter}
                  onSelectSlice={drillToModelId}
                >
                  <Text style={{ fontSize: 12, fontWeight: "800", color: colors.foreground, ...TABULAR_NUMS }}>
                    {formatTokens(kpis.totalTokens, tokenUnit)}
                  </Text>
                  <Text style={{ fontSize: 10, color: colors.foregroundMuted }}>Tokens</Text>
                </DonutChart>
                <View style={{ flex: 1, minWidth: 160, gap: 5 }}>
                  {summary.tokenDistribution.map((slice, idx) => (
                    <Pressable
                      key={slice.modelId}
                      onPress={() => drillToModelId(slice.modelId)}
                      style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
                    >
                      <View
                        style={{
                          width: 9,
                          height: 9,
                          borderRadius: 2.5,
                          backgroundColor: CHART_PALETTE[idx % CHART_PALETTE.length],
                        }}
                      />
                      <Text
                        numberOfLines={1}
                        style={{ flex: 1, fontSize: 12, color: colors.foreground }}
                      >
                        {slice.label}
                      </Text>
                      <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                        {formatTokens(slice.tokens, tokenUnit)} ({slice.pct.toFixed(1)}%)
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            </Card>

            <Card theme={theme} style={{ flex: 1 }}>
              <Text style={{ fontSize: 13, fontWeight: "600", color: colors.foreground }}>费用分布（点击筛选模型）</Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 16, flexWrap: "wrap" }}>
                <DonutChart
                  size={122}
                  stroke={17}
                  trackColor={withAlpha(colors.foregroundMuted, 0.14)}
                  slices={summary.costDistribution.map((d) => ({
                    id: d.modelId,
                    label: d.label,
                    value: d.costUsd ?? 0,
                  }))}
                  selectedId={modelFilter}
                  onSelectSlice={drillToModelId}
                >
                  <Text style={{ fontSize: 12, fontWeight: "800", color: colors.foreground, ...TABULAR_NUMS }}>
                    {formatCurrency(kpis.costUsd, currency)}
                  </Text>
                  <Text style={{ fontSize: 10, color: colors.foregroundMuted }}>{currency}</Text>
                </DonutChart>
                <View style={{ flex: 1, minWidth: 160, gap: 5 }}>
                  {summary.costDistribution.map((slice, idx) => (
                    <Pressable
                      key={slice.modelId}
                      onPress={() => drillToModelId(slice.modelId)}
                      style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
                    >
                      <View
                        style={{
                          width: 9,
                          height: 9,
                          borderRadius: 2.5,
                          backgroundColor: CHART_PALETTE[idx % CHART_PALETTE.length],
                        }}
                      />
                      <Text
                        numberOfLines={1}
                        style={{ flex: 1, fontSize: 12, color: colors.foreground }}
                      >
                        {slice.label}
                      </Text>
                      <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                        {formatCurrency(slice.costUsd, currency)} ({slice.pct.toFixed(1)}%)
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            </Card>
          </View>

          {/* Effort Level Distribution Card */}
          {summary.efforts.length > 0 ? (
            <Card theme={theme}>
              <View style={{ gap: 2 }}>
                <Text style={{ fontSize: 14, fontWeight: "700", color: colors.foreground }}>
                  思考档位 (Effort) 分布
                </Text>
                <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
                  统计不同思考档位的请求占比、思考 Token 比例、吞吐速度与费用 · 点击任意行按档位筛选
                  {summary.efforts.some((e) => e.unrecorded)
                    ? " · Orchestrator 等服务端托管模型不单独上报档位，归入「未记录」"
                    : ""}
                </Text>
              </View>
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <View style={{ minWidth: layout.compact ? 640 : 860, gap: 2 }}>
                  <View
                    style={{
                      flexDirection: "row",
                      paddingVertical: 8,
                      paddingHorizontal: 10,
                      borderBottomWidth: 1,
                      borderColor: colors.border,
                    }}
                  >
                    <Text style={{ flex: 1.5, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted }}>
                      思考档位
                    </Text>
                    <Text style={{ flex: 0.9, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted, textAlign: "right" }}>
                      请求数
                    </Text>
                    <Text style={{ flex: 0.7, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted, textAlign: "right" }}>
                      错误
                    </Text>
                    <Text style={{ flex: 1, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted, textAlign: "right" }}>
                      总 Token
                    </Text>
                    <Text style={{ flex: 1.4, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted, textAlign: "right" }}>
                      思考 Token
                    </Text>
                    <Text style={{ flex: 0.9, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted, textAlign: "right" }}>
                      命中率
                    </Text>
                    <Text style={{ flex: 1.1, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted, textAlign: "right" }}>
                      平均速度
                    </Text>
                    <Text style={{ flex: 1.1, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted, textAlign: "right" }}>
                      峰值速度
                    </Text>
                    <Text style={{ flex: 0.9, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted, textAlign: "right" }}>
                      TTFT
                    </Text>
                    <Text style={{ flex: 1, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted, textAlign: "right" }}>
                      费用
                    </Text>
                  </View>

                  {summary.efforts.map((row) => {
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
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          paddingVertical: 10,
                          paddingHorizontal: 10,
                          borderRadius: selected ? 6 : 0,
                          backgroundColor: selected ? withAlpha(colors.accent, 0.12) : "transparent",
                          borderBottomWidth: 1,
                          borderColor: selected ? colors.accent : withAlpha(colors.border, 0.55),
                        }}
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
                          <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                            ({row.sharePct.toFixed(1)}%)
                          </Text>
                        </View>
                        <Text style={{ flex: 0.9, fontSize: 13, color: colors.foreground, textAlign: "right", ...TABULAR_NUMS }}>
                          {formatCount(row.requests)}
                        </Text>
                        <Text
                          style={{
                            flex: 0.7,
                            fontSize: 13,
                            fontWeight: row.errorCount > 0 ? "700" : "400",
                            color: row.errorCount > 0 ? colors.statusDanger : colors.foregroundMuted,
                            textAlign: "right",
                            ...TABULAR_NUMS,
                          }}
                        >
                          {formatCount(row.errorCount)}
                        </Text>
                        <Text style={{ flex: 1, fontSize: 13, color: colors.foreground, textAlign: "right", ...TABULAR_NUMS }}>
                          {formatTokens(row.totalTokens, tokenUnit)}
                        </Text>
                        <Text style={{ flex: 1.4, fontSize: 12, color: colors.foreground, textAlign: "right", ...TABULAR_NUMS }}>
                          {row.thinkingTokens > 0 ? formatTokens(row.thinkingTokens, tokenUnit) : "--"}
                          {row.thinkingSharePct != null ? ` (${row.thinkingSharePct.toFixed(1)}%)` : ""}
                        </Text>
                        <Text style={{ flex: 0.9, fontSize: 12, color: colors.foregroundMuted, textAlign: "right", ...TABULAR_NUMS }}>
                          {formatPercent(row.cacheHitPct)}
                        </Text>
                        <Text style={{ flex: 1.1, fontSize: 12, color: colors.foreground, textAlign: "right", ...TABULAR_NUMS }}>
                          {formatSpeed(row.avgTps)}
                        </Text>
                        <Text style={{ flex: 1.1, fontSize: 12, color: colors.foregroundMuted, textAlign: "right", ...TABULAR_NUMS }}>
                          {formatSpeed(row.peakTps)}
                        </Text>
                        <Text style={{ flex: 0.9, fontSize: 12, color: colors.foregroundMuted, textAlign: "right", ...TABULAR_NUMS }}>
                          {formatDurationZh(row.avgTtftMs)}
                        </Text>
                        <Text style={{ flex: 1, fontSize: 12, fontWeight: "600", color: colors.foreground, textAlign: "right", ...TABULAR_NUMS }}>
                          {formatCurrency(row.costUsd, currency)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </ScrollView>
            </Card>
          ) : null}

          {/* Actual Response Model / Routing Variants Table (Image 2 + Grouped View) */}
          <Card theme={theme}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
              <View style={{ gap: 2 }}>
                <Text style={{ fontSize: 14, fontWeight: "700", color: colors.foreground }}>
                  实际模型与路由变体统计
                </Text>
                <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
                  展示真实返回的 responseModel（如 -s / -a / -control / -r）· 红字为错误次数 · 点击任意行查看请求明细
                </Text>
              </View>
              <View style={{ flexDirection: "row", gap: 6 }}>
                <PillButton
                  theme={theme}
                  label="实际模型平铺"
                  active={modelViewMode === "response"}
                  onPress={() => setModelViewMode("response")}
                />
                <PillButton
                  theme={theme}
                  label="按请求模型分组对照"
                  active={modelViewMode === "grouped"}
                  onPress={() => setModelViewMode("grouped")}
                />
              </View>
            </View>

            {modelViewMode === "response" ? (
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <View style={{ minWidth: layout.compact ? 680 : 880, gap: 2 }}>
                  {/* Header row */}
                  <View
                    style={{
                      flexDirection: "row",
                      paddingVertical: 8,
                      paddingHorizontal: 10,
                      borderBottomWidth: 1,
                      borderColor: colors.border,
                    }}
                  >
                    <Text style={{ flex: 2.4, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted }}>
                      实际模型 (responseModel)
                    </Text>
                    <Text style={{ flex: 1, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted, textAlign: "right" }}>
                      请求数
                    </Text>
                    <Text style={{ flex: 0.7, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted, textAlign: "right" }}>
                      错误
                    </Text>
                    <Text style={{ flex: 1, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted, textAlign: "right" }}>
                      总 Token
                    </Text>
                    <Text style={{ flex: 1, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted, textAlign: "right" }}>
                      缓存 Token
                    </Text>
                    <Text style={{ flex: 0.9, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted, textAlign: "right" }}>
                      命中率
                    </Text>
                    <Text style={{ flex: 1.1, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted, textAlign: "right" }}>
                      平均速度
                    </Text>
                    <Text style={{ flex: 1.1, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted, textAlign: "right" }}>
                      峰值速度
                    </Text>
                    <Text style={{ flex: 0.9, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted, textAlign: "right" }}>
                      TTFT
                    </Text>
                    <Text style={{ flex: 1, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted, textAlign: "right" }}>
                      费用
                    </Text>
                  </View>

                  {summary.responseModels.map((row) => (
                    <Pressable
                      key={row.key}
                      onPress={() => drillToResponseModel(row.responseModel, row.unrecorded)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        paddingVertical: 11,
                        paddingHorizontal: 10,
                        borderBottomWidth: 1,
                        borderColor: withAlpha(colors.border, 0.55),
                      }}
                    >
                      <View style={{ flex: 2.4, flexDirection: "row", alignItems: "center", gap: 6, paddingRight: 8 }}>
                        <Text
                          numberOfLines={1}
                          style={{
                            fontSize: 13,
                            fontFamily: MONO_FONT,
                            color: row.unrecorded ? colors.foregroundMuted : colors.foreground,
                          }}
                        >
                          {row.responseModel}
                        </Text>
                        <RoutingTag row={row} theme={theme} />
                      </View>
                      <Text style={{ flex: 1, fontSize: 13, color: colors.foreground, textAlign: "right", ...TABULAR_NUMS }}>
                        {formatCount(row.requests)}
                      </Text>
                      <Text
                        style={{
                          flex: 0.7,
                          fontSize: 13,
                          fontWeight: row.errorCount > 0 ? "700" : "400",
                          color: row.errorCount > 0 ? colors.statusDanger : colors.foregroundMuted,
                          textAlign: "right",
                          ...TABULAR_NUMS,
                        }}
                      >
                        {formatCount(row.errorCount)}
                      </Text>
                      <Text style={{ flex: 1, fontSize: 13, color: colors.foreground, textAlign: "right", ...TABULAR_NUMS }}>
                        {formatTokens(row.totalTokens, tokenUnit)}
                      </Text>
                      <Text style={{ flex: 1, fontSize: 13, color: colors.foreground, textAlign: "right", ...TABULAR_NUMS }}>
                        {formatTokens(row.cacheReadTokens, tokenUnit)}
                      </Text>
                      <Text style={{ flex: 0.9, fontSize: 12, color: colors.foregroundMuted, textAlign: "right", ...TABULAR_NUMS }}>
                        {formatPercent(row.cacheHitPct)}
                      </Text>
                      <Text style={{ flex: 1.1, fontSize: 12, color: colors.foreground, textAlign: "right", ...TABULAR_NUMS }}>
                        {formatSpeed(row.avgTps)}
                      </Text>
                      <Text style={{ flex: 1.1, fontSize: 12, color: colors.foregroundMuted, textAlign: "right", ...TABULAR_NUMS }}>
                        {formatSpeed(row.peakTps)}
                      </Text>
                      <Text style={{ flex: 0.9, fontSize: 12, color: colors.foregroundMuted, textAlign: "right", ...TABULAR_NUMS }}>
                        {formatDurationZh(row.avgTtftMs)}
                      </Text>
                      <Text style={{ flex: 1, fontSize: 12, fontWeight: "600", color: colors.foreground, textAlign: "right", ...TABULAR_NUMS }}>
                        {formatCurrency(row.costUsd, currency)}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </ScrollView>
            ) : (
              <View style={{ gap: 8 }}>
                {summary.parentModels.map((parent) => {
                  const expanded = Boolean(expandedParents[parent.modelId]) || parent.variantCount >= 2;
                  return (
                    <View
                      key={parent.modelId}
                      style={{
                        borderWidth: 1,
                        borderColor: colors.border,
                        borderRadius: 9,
                        backgroundColor: colors.surface2,
                        overflow: "hidden",
                      }}
                    >
                      <Pressable
                        onPress={() =>
                          setExpandedParents((prev) => ({
                            ...prev,
                            [parent.modelId]: !(prev[parent.modelId] ?? parent.variantCount >= 2),
                          }))
                        }
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          flexWrap: "wrap",
                          gap: 10,
                          padding: 10,
                        }}
                      >
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                            {expanded ? "⌄" : "›"}
                          </Text>
                          <Text style={{ fontSize: 13, fontWeight: "700", color: colors.foreground }}>
                            {parent.modelName}
                          </Text>
                          {parent.variantCount > 1 ? (
                            <View
                              style={{
                                paddingHorizontal: 6,
                                paddingVertical: 1.5,
                                borderRadius: 4,
                                backgroundColor: withAlpha(colors.accent, 0.16),
                              }}
                            >
                              <Text style={{ fontSize: 10, fontWeight: "700", color: colors.accent }}>
                                {parent.variantCount} 个变体
                              </Text>
                            </View>
                          ) : null}
                        </View>
                        <View style={{ flexDirection: "row", gap: 14, flexWrap: "wrap" }}>
                          <Text style={{ fontSize: 12, color: colors.foreground, ...TABULAR_NUMS }}>
                            {formatCount(parent.requests)} 次
                          </Text>
                          {parent.errorCount > 0 ? (
                            <Text style={{ fontSize: 12, fontWeight: "700", color: colors.statusDanger, ...TABULAR_NUMS }}>
                              {parent.errorCount} 错
                            </Text>
                          ) : null}
                          <Text style={{ fontSize: 12, color: colors.foreground, ...TABULAR_NUMS }}>
                            {formatTokens(parent.totalTokens, tokenUnit)}
                          </Text>
                          <Text style={{ fontSize: 12, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                            命中 {formatPercent(parent.cacheHitPct)}
                          </Text>
                          <Text style={{ fontSize: 12, color: colors.foreground, ...TABULAR_NUMS }}>
                            {formatSpeed(parent.avgTps)}
                          </Text>
                          <Text style={{ fontSize: 12, fontWeight: "700", color: colors.foreground, ...TABULAR_NUMS }}>
                            {formatCurrency(parent.costUsd, currency)}
                          </Text>
                        </View>
                      </Pressable>

                      {expanded ? (
                        <View style={{ borderTopWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
                          {parent.variants.map((v) => (
                            <Pressable
                              key={v.key}
                              onPress={() => drillToResponseModel(v.responseModel, v.unrecorded)}
                              style={{
                                flexDirection: "row",
                                alignItems: "center",
                                justifyContent: "space-between",
                                flexWrap: "wrap",
                                gap: 8,
                                paddingVertical: 8,
                                paddingHorizontal: 14,
                                borderBottomWidth: 1,
                                borderColor: withAlpha(colors.border, 0.45),
                              }}
                            >
                              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                                <Text style={{ fontSize: 12, fontFamily: MONO_FONT, color: colors.foreground }}>
                                  ↳ {v.responseModel}
                                </Text>
                                <RoutingTag row={v} theme={theme} />
                                <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                                  ({v.sharePct.toFixed(1)}%)
                                </Text>
                              </View>
                              <View style={{ flexDirection: "row", gap: 12, flexWrap: "wrap" }}>
                                <Text style={{ fontSize: 12, color: colors.foreground, ...TABULAR_NUMS }}>
                                  {formatCount(v.requests)} 次
                                </Text>
                                <Text
                                  style={{
                                    fontSize: 12,
                                    fontWeight: v.errorCount > 0 ? "700" : "400",
                                    color: v.errorCount > 0 ? colors.statusDanger : colors.foregroundMuted,
                                    ...TABULAR_NUMS,
                                  }}
                                >
                                  {v.errorCount} 错
                                </Text>
                                <Text style={{ fontSize: 12, color: colors.foreground, ...TABULAR_NUMS }}>
                                  {formatTokens(v.totalTokens, tokenUnit)}
                                </Text>
                                <Text style={{ fontSize: 12, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                                  缓存 {formatTokens(v.cacheReadTokens, tokenUnit)} ({formatPercent(v.cacheHitPct)})
                                </Text>
                                <Text style={{ fontSize: 12, color: colors.foreground, ...TABULAR_NUMS }}>
                                  均 {formatSpeed(v.avgTps)} / 峰 {formatSpeed(v.peakTps)}
                                </Text>
                                <Text style={{ fontSize: 12, color: colors.foreground, ...TABULAR_NUMS }}>
                                  TTFT {formatDurationZh(v.avgTtftMs)}
                                </Text>
                                <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground, ...TABULAR_NUMS }}>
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
          </Card>

          {/* Project Usage Table */}
          {summary.projects.length > 0 ? (
            <Card theme={theme}>
              <Text style={{ fontSize: 14, fontWeight: "700", color: colors.foreground }}>
                项目用量分布（点击按项目筛选）
              </Text>
              <View style={{ gap: 6 }}>
                {summary.projects.slice(0, 15).map((p) => {
                  const selected = projectFilter === (p.projectPath || p.projectName);
                  return (
                    <Pressable
                      key={p.id}
                      onPress={() => {
                        const key = p.unassigned ? "__unassigned__" : p.projectPath || p.projectName;
                        setProjectFilter((prev) => (prev === key ? null : key));
                      }}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: 10,
                        paddingVertical: 8,
                        paddingHorizontal: 10,
                        borderRadius: 8,
                        backgroundColor: selected ? withAlpha(colors.accent, 0.14) : colors.surface2,
                        borderWidth: 1,
                        borderColor: selected ? colors.accent : withAlpha(colors.border, 0.6),
                      }}
                    >
                      <View style={{ flex: 1.4, minWidth: 150, gap: 2 }}>
                        <Text numberOfLines={1} style={{ fontSize: 13, fontWeight: "600", color: colors.foreground }}>
                          {p.projectName}
                        </Text>
                        {p.projectPath ? (
                          <Text numberOfLines={1} style={{ fontSize: 10, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                            {p.projectPath}
                          </Text>
                        ) : null}
                      </View>
                      <ProjectHeatStrip theme={theme} buckets={p.heatBuckets} />
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
                        <Text style={{ fontSize: 12, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                          {p.conversations} 会话 · {formatCount(p.requests)} 次
                        </Text>
                        {p.errorCount > 0 ? (
                          <Text style={{ fontSize: 12, fontWeight: "700", color: colors.statusDanger, ...TABULAR_NUMS }}>
                            {p.errorCount} 错
                          </Text>
                        ) : null}
                        <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground, ...TABULAR_NUMS }}>
                          {formatTokens(p.totalTokens, tokenUnit)} ({p.sharePct.toFixed(1)}%)
                        </Text>
                        <Text style={{ fontSize: 12, fontWeight: "700", color: colors.foreground, ...TABULAR_NUMS }}>
                          {formatCurrency(p.costUsd, currency)}
                        </Text>
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            </Card>
          ) : null}
        </View>
      ) : null}

      {/* =========================== REQUESTS / ERRORS TABS =========================== */}
      {tab !== "overview" ? (
        <Card theme={theme}>
          {/* Search & Status Filters */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <TextInput
              value={search}
              onChangeText={(txt) => {
                setSearch(txt);
                setPage(1);
              }}
              placeholder="搜索模型、实际返回模型、项目或错误信息..."
              placeholderTextColor={colors.foregroundMuted}
              style={{
                flex: 1,
                minWidth: 220,
                height: 34,
                paddingHorizontal: 10,
                borderRadius: 7,
                backgroundColor: colors.surface2,
                borderWidth: 1,
                borderColor: colors.border,
                color: colors.foreground,
                fontSize: 12,
              }}
            />
            {tab === "requests"
              ? (["all", "ok", "error", "cache_anomaly", "routing_diff"] as const).map((st) => (
                  <PillButton
                    key={st}
                    theme={theme}
                    label={STATUS_FILTER_LABELS[st]}
                    active={statusFilter === st}
                    danger={st === "error"}
                    onPress={() => {
                      setStatusFilter(st);
                      setPage(1);
                    }}
                  />
                ))
              : null}
          </View>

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
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>思考档位:</Text>
                <PillButton
                  theme={theme}
                  label="全部档位"
                  active={!effortFilter}
                  onPress={() => {
                    setEffortFilter(null);
                    setPage(1);
                  }}
                />
                {list.map((eff) => (
                  <PillButton
                    key={eff}
                    theme={theme}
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

          {loadingEvents ? (
            <View style={{ padding: 20 }}>
              <Loading />
            </View>
          ) : null}

          {eventsData && !loadingEvents ? (
            <View style={{ gap: 6 }}>
              <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                  共 {formatCount(eventsData.total)} 条记录 · 第 {eventsData.page} /{" "}
                  {Math.max(1, Math.ceil(eventsData.total / eventsData.pageSize))} 页
                </Text>
                <View style={{ flexDirection: "row", gap: 6 }}>
                  <PillButton
                    theme={theme}
                    label="上一页"
                    onPress={() => setPage((p) => Math.max(1, p - 1))}
                  />
                  <PillButton
                    theme={theme}
                    label="下一页"
                    onPress={() =>
                      setPage((p) =>
                        p * eventsData.pageSize < eventsData.total ? p + 1 : p,
                      )
                    }
                  />
                </View>
              </View>

              {eventsData.items.length === 0 ? (
                <Text style={{ fontSize: 13, color: colors.foregroundMuted, paddingVertical: 16 }}>
                  当前筛选条件下暂无记录。
                </Text>
              ) : null}

              {eventsData.items.map((ev) => {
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
                      borderWidth: 1,
                      borderColor: ev.status === "error" ? withAlpha(colors.statusDanger, 0.45) : colors.border,
                      borderRadius: 8,
                      backgroundColor: colors.surface2,
                      overflow: "hidden",
                    }}
                  >
                    <Pressable
                      onPress={() => setExpandedEventId(isOpen ? null : ev.id)}
                      style={{
                        padding: 10,
                        gap: 6,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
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
                          <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                            {formatDateTime(ev.timestampMs)}
                          </Text>
                          <Text style={{ fontSize: 12, fontWeight: "700", color: colors.foreground }}>
                            {ev.model}
                          </Text>
                          {ev.responseModel && ev.responseModel !== ev.model ? (
                            <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: colors.accent }}>
                              ↳ {ev.responseModel}
                            </Text>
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
                                ⇄ {ev.variantSwitchFrom ? `从 ${ev.variantSwitchFrom}` : "切换"}
                              </Text>
                            </View>
                          ) : null}
                          {ev.compacted ? (
                            <View
                              style={{
                                paddingHorizontal: 5,
                                paddingVertical: 1,
                                borderRadius: 4,
                                backgroundColor: withAlpha(colors.accent, 0.16),
                              }}
                            >
                              <Text style={{ fontSize: 10, color: colors.accent }}>压缩后</Text>
                            </View>
                          ) : null}
                          {ev.streamStall ? (
                            <View
                              style={{
                                paddingHorizontal: 5,
                                paddingVertical: 1,
                                borderRadius: 4,
                                backgroundColor: withAlpha(colors.statusDanger, 0.18),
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
                                backgroundColor: withAlpha(colors.statusWarning, 0.18),
                              }}
                            >
                              <Text style={{ fontSize: 10, fontWeight: "700", color: colors.statusWarning }}>
                                {anomalyLabel}
                              </Text>
                            </View>
                          ) : null}
                        </View>

                        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                          <Text style={{ fontSize: 11, color: colors.foreground, ...TABULAR_NUMS }}>
                            {formatSpeed(ev.tps)}
                            {ev.ttftMs != null ? ` · TTFT ${formatDurationZh(ev.ttftMs)}` : ""}
                          </Text>
                          <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                            入 {formatTokens(ev.inputTokens, tokenUnit)} · 缓 {formatTokens(ev.cacheReadTokens, tokenUnit)} (
                            {formatPercent(ev.cacheHitPct)}) · 出 {formatTokens(ev.outputTokens, tokenUnit)}
                          </Text>
                          <Text style={{ fontSize: 12, fontWeight: "700", color: colors.foreground, ...TABULAR_NUMS }}>
                            {formatCurrency(ev.costUsd, currency)}
                          </Text>
                        </View>
                      </View>

                      {ev.error ? (
                        <Text
                          numberOfLines={isOpen ? undefined : 2}
                          style={{ fontSize: 12, color: colors.statusDanger, fontFamily: MONO_FONT }}
                        >
                          {ev.error}
                        </Text>
                      ) : null}
                    </Pressable>

                    {isOpen ? (
                      <View
                        style={{
                          padding: 10,
                          borderTopWidth: 1,
                          borderColor: colors.border,
                          backgroundColor: colors.surface1,
                          gap: 6,
                        }}
                      >
                        <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
                          会话: {ev.conversationId} · 来源: {ev.source.toUpperCase()}
                          {ev.effort ? ` · 思考档位: ${formatEffortLabel(ev.effort)}` : ""}
                          {ev.projectName ? ` · 项目: ${ev.projectName}` : ""}
                          {ev.serviceTier ? ` · 层级: ${ev.serviceTier}` : ""}
                        </Text>
                        <Text style={{ fontSize: 11, color: colors.foregroundMuted, ...TABULAR_NUMS }}>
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
                        <Pressable
                          onPress={() => {
                            const detail = JSON.stringify(ev, null, 2);
                            void copyText(ev.error || detail).then(() =>
                              toast.show(ev.error ? "已复制错误信息" : "已复制请求详情", { variant: "success" }),
                            );
                          }}
                          style={{
                            alignSelf: "flex-start",
                            paddingHorizontal: 8,
                            paddingVertical: 4,
                            borderRadius: 6,
                            backgroundColor: colors.surface2,
                            borderWidth: 1,
                            borderColor: colors.border,
                          }}
                        >
                          <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foreground }}>
                            {ev.error ? "复制错误信息" : "复制请求 JSON"}
                          </Text>
                        </Pressable>
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}
        </Card>
      ) : null}
    </ScrollView>
  );
}
