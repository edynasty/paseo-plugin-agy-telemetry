import type { PluginTheme } from "@getpaseo/plugin";
import { memo, useMemo, useState, type ReactNode } from "react";
import { Platform, Pressable, Text, View, type LayoutChangeEvent, type ViewStyle } from "react-native";
import type { HealthBucket, HeatmapDay, SessionChartPoint } from "../shared/contracts";
import { formatCount, formatCurrency, formatDateTime, formatTokens, type CurrencyCode, type TokenUnit } from "../shared/format";
import { CHART_PALETTE, TABULAR_NUMS, withAlpha } from "./theme";
import { WebDonutChart, WebThroughputCacheChart } from "./web";

function NativeSegment({
  x1,
  y1,
  x2,
  y2,
  color,
  width = 2,
}: {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  width?: number;
}) {
  const length = Math.hypot(x2 - x1, y2 - y1);
  if (!(length > 0)) return null;
  const angle = (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
  return (
    <View
      style={{
        position: "absolute",
        left: (x1 + x2) / 2 - length / 2,
        top: (y1 + y2) / 2 - width / 2,
        width: length,
        height: width,
        borderRadius: width / 2,
        backgroundColor: color,
        transform: [{ rotate: `${angle}deg` }],
      }}
    />
  );
}

/** Dual-curve Recent Throughput & Cache chart (SVG on web, RN View-segments fallback on native). */
export function ThroughputCacheChart({
  theme,
  points,
  avgTps,
  selectedIndex,
  onSelectIndex,
  onPan,
  height = 84,
}: {
  theme: PluginTheme;
  points: readonly SessionChartPoint[];
  avgTps: number | null;
  selectedIndex: number | null;
  onSelectIndex: (index: number | null) => void;
  onPan?: (direction: -1 | 1) => void;
  height?: number;
}) {
  const [nativeWidth, setNativeWidth] = useState(260);
  const speedColor = "#3b82f6";
  const cacheColor = "#84cc16";
  const compactionColor = "#f59e0b";
  const userTurnColor = "#06b6d4";
  const turnEndColor = "#ec4899";

  if (Platform.OS === "web") {
    return (
      <View
        onLayout={(e: LayoutChangeEvent) => {
          const next = Math.round(e.nativeEvent.layout.width);
          if (next > 0 && next !== nativeWidth) setNativeWidth(next);
        }}
        style={{ width: "100%", height }}
      >
        <WebThroughputCacheChart
          points={points}
          avgTps={avgTps}
          speedColor={speedColor}
          cacheColor={cacheColor}
          compactionColor={compactionColor}
          userTurnColor={userTurnColor}
          turnEndColor={turnEndColor}
          mutedColor={theme.colors.foregroundMuted}
          width={nativeWidth > 0 ? nativeWidth : 280}
          height={height}
          selectedIndex={selectedIndex}
          onSelectIndex={onSelectIndex}
          onPan={onPan}
        />
      </View>
    );
  }

  const n = points.length;
  const maxSpeed = Math.max(
    1,
    avgTps ?? 0,
    ...points.map((p) => (p.tps && p.tps > 0 ? p.tps : 0)),
  );
  const padX = 6;
  const padY = 10;
  const w = Math.max(40, nativeWidth - padX * 2);
  const h = height - padY * 2;
  const xOf = (idx: number) => (n <= 1 ? padX + w / 2 : padX + (idx / (n - 1)) * w);
  const ySpeed = (val: number) => padY + h - (val / maxSpeed) * h;
  const yCache = (pct: number) => padY + h - (Math.max(0, Math.min(100, pct)) / 100) * h;
  const activeIdx = selectedIndex != null && selectedIndex < n ? selectedIndex : n - 1;

  return (
    <View
      onLayout={(e: LayoutChangeEvent) => {
        const next = Math.round(e.nativeEvent.layout.width);
        if (next > 0 && next !== nativeWidth) setNativeWidth(next);
      }}
      style={{ width: "100%", height, position: "relative" }}
    >
      {avgTps != null && avgTps > 0 ? (
        <View
          style={{
            position: "absolute",
            left: padX,
            right: padX,
            top: ySpeed(avgTps),
            height: 1,
            borderBottomWidth: 1,
            borderStyle: "dashed",
            borderColor: withAlpha(theme.colors.foregroundMuted, 0.45),
          }}
        />
      ) : null}
      {points.map((p, i) => {
        if (i === 0) return null;
        const prev = points[i - 1];
        return (
          <View key={`seg-${i}`} style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}>
            {prev.cacheHitPct != null && p.cacheHitPct != null ? (
              <NativeSegment
                x1={xOf(i - 1)}
                y1={yCache(prev.cacheHitPct)}
                x2={xOf(i)}
                y2={yCache(p.cacheHitPct)}
                color={cacheColor}
                width={1.75}
              />
            ) : null}
            {prev.tps != null && p.tps != null ? (
              <NativeSegment
                x1={xOf(i - 1)}
                y1={ySpeed(prev.tps)}
                x2={xOf(i)}
                y2={ySpeed(p.tps)}
                color={speedColor}
                width={2}
              />
            ) : null}
          </View>
        );
      })}
      {points.map((p, i) => {
        if (!p.compacted && !p.turnStart && !p.turnEnd) return null;
        const guideColor = p.compacted ? compactionColor : p.turnStart ? userTurnColor : turnEndColor;
        const guideAlpha = p.compacted
          ? selectedIndex === i
            ? 0.68
            : 0.38
          : selectedIndex === i
            ? 0.54
            : 0.24;
        const bothBottom = Boolean(p.compacted && p.turnEnd);
        return (
          <View key={`markers-${i}`} pointerEvents="none" style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}>
            <View
              style={{
                position: "absolute",
                left: xOf(i),
                top: padY - 3,
                height: h + 5,
                width: 1,
                borderLeftWidth: 1,
                borderStyle: "dashed",
                borderColor: withAlpha(guideColor, guideAlpha),
              }}
            />
            {p.turnStart ? (
              <View
                style={{
                  position: "absolute",
                  left: xOf(i) - 2.5,
                  top: padY - 7.5,
                  width: 5,
                  height: 5,
                  borderRadius: 2.5,
                  backgroundColor: userTurnColor,
                }}
              />
            ) : null}
            {p.turnEnd ? (
              <View
                style={{
                  position: "absolute",
                  left: xOf(i) + (bothBottom ? 3.2 : 0) - 2.5,
                  top: padY + h + 0.5,
                  width: 5,
                  height: 5,
                  borderRadius: 2.5,
                  backgroundColor: turnEndColor,
                }}
              />
            ) : null}
            {p.compacted ? (
              <View
                style={{
                  position: "absolute",
                  left: xOf(i) - (bothBottom ? 3.2 : 0) - 3,
                  top: padY + h,
                  width: 6,
                  height: 6,
                  borderRadius: 3,
                  backgroundColor: compactionColor,
                }}
              />
            ) : null}
          </View>
        );
      })}
      {selectedIndex != null && activeIdx >= 0 ? (
        <View
          style={{
            position: "absolute",
            left: xOf(activeIdx),
            top: padY - 4,
            height: h + 6,
            width: 1,
            borderLeftWidth: 1,
            borderStyle: "dashed",
            borderColor: withAlpha(theme.colors.foregroundMuted, 0.65),
          }}
        />
      ) : null}
      {activeIdx >= 0 && points[activeIdx]?.cacheHitPct != null ? (
        <View
          style={{
            position: "absolute",
            left: xOf(activeIdx) - 3.25,
            top: yCache(points[activeIdx].cacheHitPct!) - 3.25,
            width: 6.5,
            height: 6.5,
            borderRadius: 3.25,
            backgroundColor: cacheColor,
          }}
        />
      ) : null}
      {activeIdx >= 0 && points[activeIdx]?.tps != null && points[activeIdx].tps! > 0 ? (
        <View
          style={{
            position: "absolute",
            left: xOf(activeIdx) - 3.5,
            top: ySpeed(points[activeIdx].tps!) - 3.5,
            width: 7,
            height: 7,
            borderRadius: 3.5,
            backgroundColor: speedColor,
          }}
        />
      ) : null}
      <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, flexDirection: "row" }}>
        {points.map((p, i) => (
          <Pressable
            key={`hit-${i}`}
            style={{ flex: 1, height: "100%" }}
            onPress={() => onSelectIndex(selectedIndex === i ? null : i)}
          />
        ))}
      </View>
    </View>
  );
}

/** Mini 32-bar sparkline for KPI cards. */
export const MiniSparkline = memo(function MiniSparkline({
  values,
  color,
  muted,
  height = 24,
}: {
  values: readonly number[];
  color: string;
  muted: string;
  height?: number;
}) {
  const peak = Math.max(1, ...values);
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 2, height }}>
      {values.map((val, idx) => (
        <View
          key={idx}
          style={{
            flex: 1,
            height: val > 0 ? Math.max(3, (val / peak) * height) : 2,
            borderRadius: 2,
            backgroundColor: val > 0 ? color : muted,
            opacity: val > 0 ? (idx === values.length - 1 ? 1 : 0.55) : 0.28,
          }}
        />
      ))}
    </View>
  );
});

export interface DonutSliceInput {
  id: string;
  label: string;
  value: number;
  color?: string;
}

/** Cross-platform interactive Donut chart with center overlay. */
export function DonutChart({
  size = 124,
  stroke = 18,
  slices,
  trackColor,
  selectedId,
  onSelectSlice,
  children,
}: {
  size?: number;
  stroke?: number;
  slices: readonly DonutSliceInput[];
  trackColor: string;
  selectedId?: string | null;
  onSelectSlice?: (id: string) => void;
  children?: ReactNode;
}) {
  const colored = useMemo(
    () =>
      slices.map((s, i) => ({
        ...s,
        color: s.color ?? CHART_PALETTE[i % CHART_PALETTE.length],
      })),
    [slices],
  );

  if (Platform.OS === "web") {
    return (
      <View style={{ width: size, height: size, position: "relative" }}>
        <WebDonutChart
          size={size}
          stroke={stroke}
          segments={colored}
          trackColor={trackColor}
          selectedId={selectedId}
          onSelectSlice={onSelectSlice}
        />
        {children ? (
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              width: size,
              height: size,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {children}
          </View>
        ) : null}
      </View>
    );
  }

  // Pure-RN half-ring fallback
  const total = colored.reduce((s, item) => s + Math.max(0, item.value), 0);
  const arcs: Array<{ start: number; sweep: number; color: string }> = [];
  let angle = 0;
  for (const item of colored) {
    const sweep = total > 0 ? (Math.max(0, item.value) / total) * 360 : 0;
    const visible = Math.max(0, sweep - (colored.length > 1 ? 2 : 0));
    for (let offset = 0; offset < visible - 0.01; offset += 180) {
      arcs.push({ start: angle + offset, sweep: Math.min(180, visible - offset), color: item.color });
    }
    angle += sweep;
  }
  const ringStyle: ViewStyle = {
    position: "absolute",
    left: 0,
    top: 0,
    width: size,
    height: size,
    borderRadius: size / 2,
    borderWidth: stroke,
  };
  return (
    <View style={{ width: size, height: size, position: "relative" }}>
      <View style={[ringStyle, { borderColor: trackColor }]} />
      {arcs.map((arc, idx) => (
        <View
          key={idx}
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            width: size,
            height: size,
            transform: [{ rotate: `${arc.start}deg` }],
          }}
        >
          <View style={{ position: "absolute", left: size / 2, top: 0, width: size / 2, height: size, overflow: "hidden" }}>
            <View
              style={[
                ringStyle,
                {
                  left: -size / 2,
                  borderTopColor: arc.color,
                  borderRightColor: arc.color,
                  borderBottomColor: "transparent",
                  borderLeftColor: "transparent",
                  transform: [{ rotate: `${45 + arc.sweep - 180}deg` }],
                },
              ]}
            />
          </View>
        </View>
      ))}
      {children ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            width: size,
            height: size,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {children}
        </View>
      ) : null}
    </View>
  );
}

/** GitHub-style calendar heatmap (53 weeks on desktop, 18 weeks on compact mobile). */
export function UsageHeatmap({
  theme,
  days,
  currency,
  tokenUnit,
  compact = false,
  heatmapScale,
}: {
  theme: PluginTheme;
  days: readonly HeatmapDay[];
  currency: CurrencyCode;
  tokenUnit: TokenUnit;
  compact?: boolean;
  heatmapScale?: readonly [string, string, string, string, string];
}) {
  const [metric, setMetric] = useState<"tokens" | "requests" | "cost">("tokens");
  const [selectedDay, setSelectedDay] = useState<HeatmapDay | null>(null);

  const visibleDays = useMemo(
    () => (compact && days.length > 126 ? days.slice(-126) : days),
    [compact, days],
  );

  const metricValue = (d: HeatmapDay) =>
    metric === "requests" ? d.requests : metric === "cost" ? d.costUsd : d.tokens;

  const { weeks, maxVal } = useMemo(() => {
    const out: HeatmapDay[][] = [];
    for (let i = 0; i < visibleDays.length; i += 7) {
      out.push(visibleDays.slice(i, i + 7));
    }
    let peak = 0;
    for (const d of visibleDays) {
      const v = metric === "requests" ? d.requests : metric === "cost" ? d.costUsd : d.tokens;
      if (v > peak) peak = v;
    }
    return { weeks: out, maxVal: peak };
  }, [visibleDays, metric]);

  const cellColor = (val: number) => {
    if (heatmapScale) {
      if (!(val > 0) || !(maxVal > 0)) return heatmapScale[0];
      const ratio = val / maxVal;
      if (ratio < 0.25) return heatmapScale[1];
      if (ratio < 0.5) return heatmapScale[2];
      if (ratio < 0.75) return heatmapScale[3];
      return heatmapScale[4];
    }
    if (!(val > 0) || !(maxVal > 0)) return withAlpha(theme.colors.foregroundMuted, 0.14);
    const ratio = val / maxVal;
    const base = theme.colors.statusSuccess;
    if (ratio < 0.25) return withAlpha(base, 0.3);
    if (ratio < 0.5) return withAlpha(base, 0.52);
    if (ratio < 0.75) return withAlpha(base, 0.76);
    return base;
  };

  const active = selectedDay ?? visibleDays[visibleDays.length - 1] ?? null;

  return (
    <View style={{ gap: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        <Text style={{ fontSize: 13, fontWeight: "600", color: theme.colors.foreground }}>
          {compact ? "近期用量热力图 (18周)" : "近一年用量热力图"}
        </Text>
        <View style={{ flexDirection: "row", gap: 4 }}>
          {(
            [
              ["tokens", "Token"],
              ["requests", "请求"],
              ["cost", "费用"],
            ] as const
          ).map(([key, label]) => {
            const on = metric === key;
            return (
              <Pressable
                key={key}
                onPress={() => setMetric(key)}
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  borderRadius: 6,
                  backgroundColor: on ? withAlpha(theme.colors.accent, 0.16) : theme.colors.surface2,
                  borderWidth: 1,
                  borderColor: on ? theme.colors.accent : theme.colors.border,
                }}
              >
                <Text
                  style={{
                    fontSize: 11,
                    fontWeight: "600",
                    color: on ? theme.colors.accent : theme.colors.foregroundMuted,
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View style={{ flexDirection: "row", gap: 2, overflow: "hidden" }}>
        {weeks.map((week, wIdx) => (
          <View key={wIdx} style={{ flex: 1, gap: 2 }}>
            {week.map((day, dIdx) => {
              const v = metricValue(day);
              const isSelected = selectedDay?.date === day.date;
              return (
                <Pressable
                  key={`${wIdx}-${dIdx}`}
                  onPress={() => setSelectedDay(day)}
                  style={{
                    aspectRatio: 1,
                    width: "100%",
                    minHeight: 7,
                    borderRadius: 2,
                    backgroundColor: cellColor(v),
                    borderWidth: isSelected ? 1 : 0,
                    borderColor: theme.colors.foreground,
                  }}
                />
              );
            })}
          </View>
        ))}
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        {active ? (
          <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted, ...TABULAR_NUMS }}>
            {active.date}: {formatCount(active.requests)} 次请求 · {formatTokens(active.tokens, tokenUnit)} Tokens ·{" "}
            {formatCurrency(active.costUsd, currency)}
          </Text>
        ) : (
          <View />
        )}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
          <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>低</Text>
          {(heatmapScale
            ? heatmapScale
            : [
                withAlpha(theme.colors.foregroundMuted, 0.14),
                withAlpha(theme.colors.statusSuccess, 0.4),
                withAlpha(theme.colors.statusSuccess, 0.58),
                withAlpha(theme.colors.statusSuccess, 0.78),
                theme.colors.statusSuccess,
              ]
          ).map((bg, i) => (
            <View
              key={i}
              style={{
                width: 9,
                height: 9,
                borderRadius: 2,
                backgroundColor: bg,
              }}
            />
          ))}
          <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>高</Text>
        </View>
      </View>
    </View>
  );
}

/** 32-bucket Model Health Timeline (stacked green/red bars). */
export function ModelHealthTimeline({
  theme,
  buckets,
}: {
  theme: PluginTheme;
  buckets: readonly HealthBucket[];
}) {
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const peak = Math.max(1, ...buckets.map((b) => b.success + b.error));
  const activeIdx = selectedIdx ?? buckets.length - 1;
  const active = buckets[activeIdx];

  return (
    <View style={{ gap: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <Text style={{ fontSize: 13, fontWeight: "600", color: theme.colors.foreground }}>
          模型健康时间线
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <View style={{ width: 8, height: 8, borderRadius: 2, backgroundColor: theme.colors.statusSuccess }} />
            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>成功</Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <View style={{ width: 8, height: 8, borderRadius: 2, backgroundColor: theme.colors.statusDanger }} />
            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>错误</Text>
          </View>
        </View>
      </View>

      <View style={{ flexDirection: "row", alignItems: "flex-end", height: 74, gap: 3 }}>
        {buckets.map((b, i) => {
          const total = b.success + b.error;
          const totalH = total > 0 ? Math.max(6, (total / peak) * 68) : 3;
          const errH = total > 0 && b.error > 0 ? Math.max(3, (b.error / total) * totalH) : 0;
          const okH = Math.max(0, totalH - errH);
          const isSel = selectedIdx === i;
          return (
            <Pressable
              key={i}
              onPress={() => setSelectedIdx(isSel ? null : i)}
              style={{
                flex: 1,
                height: "100%",
                justifyContent: "flex-end",
                alignItems: "center",
                backgroundColor: isSel ? withAlpha(theme.colors.accent, 0.1) : "transparent",
                borderRadius: 3,
              }}
            >
              <View style={{ width: "80%", maxWidth: 14, borderRadius: 2, overflow: "hidden" }}>
                {errH > 0 ? (
                  <View style={{ width: "100%", height: errH, backgroundColor: theme.colors.statusDanger }} />
                ) : null}
                {total === 0 ? (
                  <View
                    style={{
                      width: "100%",
                      height: 3,
                      backgroundColor: withAlpha(theme.colors.foregroundMuted, 0.2),
                    }}
                  />
                ) : okH > 0 ? (
                  <View style={{ width: "100%", height: okH, backgroundColor: theme.colors.statusSuccess }} />
                ) : null}
              </View>
            </Pressable>
          );
        })}
      </View>

      {active ? (
        <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted, ...TABULAR_NUMS }}>
          时段 {formatDateTime(active.startMs)} · 成功 {active.success} · 错误 {active.error}
          {active.retries > 0 ? ` · 重试 ${active.retries}` : ""}
        </Text>
      ) : null}
    </View>
  );
}

/** 28-bucket compact project heat strip. */
export function ProjectHeatStrip({
  theme,
  buckets,
}: {
  theme: PluginTheme;
  buckets: readonly number[];
}) {
  const peak = Math.max(1, ...buckets);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 1.5, width: 84, height: 12 }}>
      {buckets.map((v, i) => (
        <View
          key={i}
          style={{
            flex: 1,
            height: 10,
            borderRadius: 1.5,
            backgroundColor:
              v > 0
                ? withAlpha(theme.colors.accent, 0.25 + (v / peak) * 0.75)
                : withAlpha(theme.colors.foregroundMuted, 0.14),
          }}
        />
      ))}
    </View>
  );
}
