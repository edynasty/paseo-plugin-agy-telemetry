import { createElement, useId, type ReactElement } from "react";
import { Platform } from "react-native";

export interface DualCurveWebPoint {
  tps: number | null;
  cacheHitPct: number | null;
}

interface ChartPointXY {
  x: number;
  y: number;
}

function catmullRomSpline(points: readonly ChartPointXY[]): string {
  if (points.length === 0) return "";
  if (points.length === 1) return `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
  let d = `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(points.length - 1, i + 2)];
    const c1x = p1.x + (p2.x - p0.x) / 6;
    const c1y = p1.y + (p2.y - p0.y) / 6;
    const c2x = p2.x - (p3.x - p1.x) / 6;
    const c2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C ${c1x.toFixed(2)} ${c1y.toFixed(2)}, ${c2x.toFixed(2)} ${c2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  return d;
}

interface RectTarget {
  getBoundingClientRect(): { left: number; width: number };
}

interface PointerLikeEvent {
  clientX: number;
  currentTarget: RectTarget;
}

const el = (tag: string, props: Record<string, unknown>, ...children: unknown[]): ReactElement =>
  createElement(tag as unknown as string, props, ...(children as ReactElement[]));

export function WebThroughputCacheChart(props: {
  points: readonly DualCurveWebPoint[];
  avgTps: number | null;
  speedColor: string;
  cacheColor: string;
  mutedColor: string;
  height?: number;
  selectedIndex: number | null;
  onSelectIndex?: (index: number | null) => void;
}): ReactElement | null {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  if (Platform.OS !== "web") return null;

  const {
    points,
    avgTps,
    speedColor,
    cacheColor,
    mutedColor,
    height = 84,
    selectedIndex,
    onSelectIndex,
  } = props;

  const W = 280;
  const H = height;
  const padL = 6;
  const padR = 8;
  const padT = 10;
  const padB = 10;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const n = points.length;

  const speedVals = points
    .map((p, idx) => ({ idx, val: p.tps }))
    .filter((x): x is { idx: number; val: number } => x.val != null && Number.isFinite(x.val) && x.val > 0);
  const maxSpeed = Math.max(
    1,
    avgTps ?? 0,
    ...speedVals.map((s) => s.val),
  );
  const minSpeed = 0;

  const xOf = (idx: number) => (n <= 1 ? padL + plotW / 2 : padL + (idx / (n - 1)) * plotW);
  const yOfSpeed = (v: number) => padT + plotH - ((v - minSpeed) / Math.max(1e-6, maxSpeed - minSpeed)) * plotH;
  const yOfCache = (pct: number) => padT + plotH - (Math.max(0, Math.min(100, pct)) / 100) * plotH;

  const speedCoords: ChartPointXY[] = speedVals.map((s) => ({ x: xOf(s.idx), y: yOfSpeed(s.val) }));
  const cacheCoords: ChartPointXY[] = points
    .map((p, idx) =>
      p.cacheHitPct != null && Number.isFinite(p.cacheHitPct)
        ? { x: xOf(idx), y: yOfCache(p.cacheHitPct) }
        : null,
    )
    .filter((pt): pt is ChartPointXY => pt != null);

  const speedPath = catmullRomSpline(speedCoords);
  const areaPath =
    speedCoords.length >= 2
      ? `${speedPath} L ${speedCoords[speedCoords.length - 1].x.toFixed(2)} ${(padT + plotH).toFixed(2)} L ${speedCoords[0].x.toFixed(2)} ${(padT + plotH).toFixed(2)} Z`
      : "";
  const cachePath = catmullRomSpline(cacheCoords);

  const avgY = avgTps != null && avgTps > 0 ? yOfSpeed(avgTps) : null;
  const activeIdx =
    selectedIndex != null && selectedIndex >= 0 && selectedIndex < n ? selectedIndex : n - 1;
  const activeSpeed = activeIdx >= 0 && points[activeIdx]?.tps != null ? points[activeIdx].tps! : null;
  const activeCache =
    activeIdx >= 0 && points[activeIdx]?.cacheHitPct != null ? points[activeIdx].cacheHitPct! : null;

  const gradId = `agy-speed-grad-${uid}`;

  const pickIndexFromEvent = (e: PointerLikeEvent) => {
    if (!onSelectIndex || n === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width) return;
    const relX = ((e.clientX - rect.left) / rect.width) * W;
    const clamped = Math.max(padL, Math.min(padL + plotW, relX));
    const idx = n <= 1 ? 0 : Math.round(((clamped - padL) / plotW) * (n - 1));
    onSelectIndex(Math.max(0, Math.min(n - 1, idx)));
  };

  return el(
    "svg",
    {
      viewBox: `0 0 ${W} ${H}`,
      style: { width: "100%", height: `${H}px`, display: "block", overflow: "visible", cursor: "crosshair" },
      onMouseMove: pickIndexFromEvent,
      onClick: pickIndexFromEvent,
      onMouseLeave: () => onSelectIndex?.(null),
    },
    el(
      "defs",
      {},
      el(
        "linearGradient",
        { id: gradId, x1: "0", y1: "0", x2: "0", y2: "1" },
        el("stop", { offset: "0%", stopColor: speedColor, stopOpacity: "0.30" }),
        el("stop", { offset: "100%", stopColor: speedColor, stopOpacity: "0.02" }),
      ),
    ),
    avgY != null
      ? el("line", {
          x1: padL,
          y1: avgY,
          x2: W - padR,
          y2: avgY,
          stroke: mutedColor,
          strokeOpacity: "0.5",
          strokeWidth: "1",
          strokeDasharray: "4 4",
        })
      : null,
    areaPath ? el("path", { d: areaPath, fill: `url(#${gradId})` }) : null,
    cachePath
      ? el("path", {
          d: cachePath,
          fill: "none",
          stroke: cacheColor,
          strokeWidth: "1.75",
          strokeLinecap: "round",
          strokeLinejoin: "round",
        })
      : null,
    speedPath
      ? el("path", {
          d: speedPath,
          fill: "none",
          stroke: speedColor,
          strokeWidth: "2.25",
          strokeLinecap: "round",
          strokeLinejoin: "round",
        })
      : null,
    selectedIndex != null && activeIdx >= 0
      ? el("line", {
          x1: xOf(activeIdx),
          y1: padT - 4,
          x2: xOf(activeIdx),
          y2: padT + plotH + 2,
          stroke: mutedColor,
          strokeOpacity: "0.65",
          strokeWidth: "1",
          strokeDasharray: "2 3",
        })
      : null,
    activeCache != null
      ? el(
          "g",
          {},
          el("circle", {
            cx: xOf(activeIdx),
            cy: yOfCache(activeCache),
            r: "5.2",
            fill: cacheColor,
            fillOpacity: "0.28",
          }),
          el("circle", {
            cx: xOf(activeIdx),
            cy: yOfCache(activeCache),
            r: "2.7",
            fill: cacheColor,
          }),
        )
      : null,
    activeSpeed != null && activeSpeed > 0
      ? el(
          "g",
          {},
          el("circle", {
            cx: xOf(activeIdx),
            cy: yOfSpeed(activeSpeed),
            r: "5.6",
            fill: speedColor,
            fillOpacity: "0.32",
          }),
          el("circle", {
            cx: xOf(activeIdx),
            cy: yOfSpeed(activeSpeed),
            r: "2.9",
            fill: speedColor,
          }),
        )
      : null,
  );
}

export interface WebDonutSegment {
  id: string;
  label: string;
  value: number;
  color: string;
}

export function WebDonutChart(props: {
  size: number;
  stroke: number;
  segments: readonly WebDonutSegment[];
  trackColor: string;
  selectedId?: string | null;
  onSelectSlice?: (id: string) => void;
}): ReactElement | null {
  if (Platform.OS !== "web") return null;
  const { size, stroke, segments, trackColor, selectedId, onSelectSlice } = props;
  const r = (size - stroke) / 2;
  const cx = size / 2;
  const cy = size / 2;
  const circ = 2 * Math.PI * r;
  const total = segments.reduce((s, seg) => s + Math.max(0, seg.value), 0);

  let offset = 0;
  const circles =
    total > 0
      ? segments
          .filter((s) => s.value > 0)
          .map((seg) => {
            const len = (seg.value / total) * circ;
            const dashOffset = -offset;
            offset += len;
            const dimmed = selectedId && selectedId !== seg.id;
            return el("circle", {
              key: seg.id,
              cx,
              cy,
              r,
              fill: "none",
              stroke: seg.color,
              strokeWidth: selectedId === seg.id ? stroke + 2 : stroke,
              strokeDasharray: `${Math.max(1, len - (segments.length > 1 ? 2 : 0))} ${circ}`,
              strokeDashoffset: dashOffset,
              transform: `rotate(-90 ${cx} ${cy})`,
              opacity: dimmed ? 0.35 : 1,
              style: onSelectSlice ? { cursor: "pointer", transition: "opacity 150ms" } : undefined,
              onClick: onSelectSlice ? () => onSelectSlice(seg.id) : undefined,
            });
          })
      : [];

  return el(
    "svg",
    {
      width: size,
      height: size,
      viewBox: `0 0 ${size} ${size}`,
      style: { display: "block", overflow: "visible" },
    },
    el("circle", {
      cx,
      cy,
      r,
      fill: "none",
      stroke: trackColor,
      strokeWidth: stroke,
    }),
    ...circles,
  );
}
