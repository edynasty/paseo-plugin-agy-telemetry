import { createElement, useId, useRef, type ReactElement } from "react";
import { Platform } from "react-native";

export interface DualCurveWebPoint {
  tps: number | null;
  cacheHitPct: number | null;
  compacted?: boolean;
  turnStart?: boolean;
  turnEnd?: boolean;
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

interface WheelLikeEvent {
  deltaX?: number;
  deltaY?: number;
  preventDefault?: () => void;
}

const el = (tag: string, props: Record<string, unknown>, ...children: unknown[]): ReactElement =>
  createElement(tag as unknown as string, props, ...(children as ReactElement[]));

export function WebThroughputCacheChart(props: {
  points: readonly DualCurveWebPoint[];
  avgTps: number | null;
  speedColor: string;
  cacheColor: string;
  compactionColor?: string;
  userTurnColor?: string;
  turnEndColor?: string;
  mutedColor: string;
  width?: number;
  height?: number;
  selectedIndex: number | null;
  onSelectIndex?: (index: number | null) => void;
  onPan?: (direction: -1 | 1) => void;
}): ReactElement | null {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const lastPanAtRef = useRef(0);
  if (Platform.OS !== "web") return null;

  const {
    points,
    avgTps,
    speedColor,
    cacheColor,
    compactionColor = "#f59e0b",
    userTurnColor = "#06b6d4",
    turnEndColor = "#ec4899",
    mutedColor,
    width = 280,
    height = 84,
    selectedIndex,
    onSelectIndex,
    onPan,
  } = props;

  const W = Math.max(120, Math.round(width));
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

  const handleWheel = (e: WheelLikeEvent) => {
    if (!onPan) return;
    const dx = Number(e.deltaX ?? 0);
    const dy = Number(e.deltaY ?? 0);
    if (Math.abs(dx) < 8 || Math.abs(dx) <= Math.abs(dy)) return;
    e.preventDefault?.();
    const nowMs = Date.now();
    if (nowMs - lastPanAtRef.current < 140) return;
    lastPanAtRef.current = nowMs;
    onPan(dx > 0 ? 1 : -1);
  };

  const markedGuides = points
    .map((p, idx) => {
      if (p.compacted) return { idx, color: compactionColor, baseOpacity: 0.38, selOpacity: 0.68 };
      if (p.turnStart) return { idx, color: userTurnColor, baseOpacity: 0.24, selOpacity: 0.54 };
      if (p.turnEnd) return { idx, color: turnEndColor, baseOpacity: 0.24, selOpacity: 0.54 };
      return null;
    })
    .filter((item): item is { idx: number; color: string; baseOpacity: number; selOpacity: number } => item != null);
  const turnStartIndices = points
    .map((p, idx) => (p.turnStart ? idx : -1))
    .filter((idx) => idx >= 0);
  const turnEndIndices = points
    .map((p, idx) => (p.turnEnd ? idx : -1))
    .filter((idx) => idx >= 0);
  const compactedIndices = points
    .map((p, idx) => (p.compacted ? idx : -1))
    .filter((idx) => idx >= 0);

  return el(
    "svg",
    {
      viewBox: `0 0 ${W} ${H}`,
      style: { width: "100%", height: `${H}px`, display: "block", overflow: "visible", cursor: "crosshair" },
      onMouseMove: pickIndexFromEvent,
      onClick: pickIndexFromEvent,
      onMouseLeave: () => onSelectIndex?.(null),
      ...(onPan ? { onWheel: handleWheel } : {}),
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
    ...markedGuides.map(({ idx, color, baseOpacity, selOpacity }) =>
      el("line", {
        key: `marker-line-${idx}`,
        x1: xOf(idx),
        y1: padT - 3,
        x2: xOf(idx),
        y2: padT + plotH + 2,
        stroke: color,
        strokeOpacity: String(selectedIndex === idx ? selOpacity : baseOpacity),
        strokeWidth: "1",
        strokeDasharray: "2 2",
      }),
    ),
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
    ...turnStartIndices.map((idx) => {
      const isSel = selectedIndex === idx;
      const cx = xOf(idx);
      const cy = padT - 5;
      return el(
        "g",
        { key: `turn-start-dot-${idx}` },
        el("circle", {
          cx,
          cy,
          r: isSel ? "4.8" : "4.0",
          fill: userTurnColor,
          fillOpacity: isSel ? "0.34" : "0.22",
        }),
        el("circle", {
          cx,
          cy,
          r: isSel ? "2.8" : "2.3",
          fill: userTurnColor,
        }),
      );
    }),
    ...turnEndIndices.map((idx) => {
      const isSel = selectedIndex === idx;
      const hasCompactHere = Boolean(points[idx]?.compacted);
      const cx = xOf(idx) + (hasCompactHere ? 3.2 : 0);
      const cy = padT + plotH + 3;
      return el(
        "g",
        { key: `turn-end-dot-${idx}` },
        el("circle", {
          cx,
          cy,
          r: isSel ? "4.8" : "4.0",
          fill: turnEndColor,
          fillOpacity: isSel ? "0.34" : "0.22",
        }),
        el("circle", {
          cx,
          cy,
          r: isSel ? "2.8" : "2.3",
          fill: turnEndColor,
        }),
      );
    }),
    ...compactedIndices.map((idx) => {
      const isSel = selectedIndex === idx;
      const hasTurnEndHere = Boolean(points[idx]?.turnEnd);
      const cx = xOf(idx) - (hasTurnEndHere ? 3.2 : 0);
      const cy = padT + plotH + 3;
      return el(
        "g",
        { key: `compact-dot-${idx}` },
        el("circle", {
          cx,
          cy,
          r: isSel ? "5.2" : "4.4",
          fill: compactionColor,
          fillOpacity: isSel ? "0.35" : "0.24",
        }),
        el("circle", {
          cx,
          cy,
          r: isSel ? "3.1" : "2.6",
          fill: compactionColor,
        }),
      );
    }),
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

/** Fritsch-Carlson monotone cubic spline (Recharts-style smooth curve with zero baseline overshoot). */
function monotoneCubicSpline(points: readonly ChartPointXY[]): string {
  const n = points.length;
  if (n === 0) return "";
  if (n === 1) return `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
  if (n === 2) {
    return `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)} L ${points[1].x.toFixed(2)} ${points[1].y.toFixed(2)}`;
  }

  const dx: number[] = [];
  const dy: number[] = [];
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const dxi = Math.max(1e-6, points[i + 1].x - points[i].x);
    const dyi = points[i + 1].y - points[i].y;
    dx.push(dxi);
    dy.push(dyi);
    slopes.push(dyi / dxi);
  }

  const m: number[] = new Array<number>(n).fill(0);
  m[0] = slopes[0];
  m[n - 1] = slopes[n - 2];
  for (let i = 1; i < n - 1; i++) {
    const s0 = slopes[i - 1];
    const s1 = slopes[i];
    if (s0 * s1 <= 0) {
      m[i] = 0;
    } else {
      const w1 = 2 * dx[i] + dx[i - 1];
      const w2 = dx[i] + 2 * dx[i - 1];
      m[i] = (w1 + w2) / (w1 / s0 + w2 / s1);
    }
  }

  // Ensure monotonicity (clamp overshoot when slope is zero or steep)
  for (let i = 0; i < n - 1; i++) {
    const s = slopes[i];
    if (Math.abs(s) < 1e-9) {
      m[i] = 0;
      m[i + 1] = 0;
    } else {
      const a = m[i] / s;
      const b = m[i + 1] / s;
      const h = Math.hypot(a, b);
      if (h > 3) {
        const t = 3 / h;
        m[i] = t * a * s;
        m[i + 1] = t * b * s;
      }
    }
  }

  let d = `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
  for (let i = 0; i < n - 1; i++) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const h = dx[i] / 3;
    const c1x = p0.x + h;
    const c1y = p0.y + m[i] * h;
    const c2x = p1.x - h;
    const c2y = p1.y - m[i + 1] * h;
    d += ` C ${c1x.toFixed(2)} ${c1y.toFixed(2)}, ${c2x.toFixed(2)} ${c2y.toFixed(2)}, ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`;
  }
  return d;
}

export function WebSmoothAreaChart(props: {
  values: readonly number[];
  peak: number;
  lineColor: string;
  mutedColor: string;
  gridColor?: string;
  width?: number;
  height?: number;
  plotTop?: number;
  plotBottom?: number;
  selectedIndex: number | null;
  onSelectIndex?: (index: number | null) => void;
}): ReactElement | null {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  if (Platform.OS !== "web") return null;

  const {
    values,
    peak,
    lineColor,
    mutedColor,
    gridColor,
    width = 640,
    height = 156,
    plotTop = 8,
    plotBottom = 6,
    selectedIndex,
    onSelectIndex,
  } = props;

  const W = Math.max(120, Math.round(width));
  const H = Math.max(60, Math.round(height));
  const padL = 4;
  const padR = 4;
  const plotW = Math.max(1, W - padL - padR);
  const plotH = Math.max(1, H - plotTop - plotBottom);
  const baselineY = plotTop + plotH;
  const n = values.length;
  const safePeak = peak > 0 ? peak : 1;

  // Align point x positions with the center of each equal-width X-axis slot (matches flex:1 labels below).
  const xOf = (idx: number) =>
    n <= 1 ? padL + plotW / 2 : padL + ((idx + 0.5) / n) * plotW;
  const yOf = (val: number) => {
    const ratio = Math.max(0, Math.min(1, (Number.isFinite(val) ? val : 0) / safePeak));
    return baselineY - ratio * plotH;
  };

  const coords: ChartPointXY[] = values.map((v, idx) => ({ x: xOf(idx), y: yOf(v) }));
  const linePath = monotoneCubicSpline(coords);
  const areaPath =
    coords.length >= 2
      ? `${linePath} L ${coords[coords.length - 1].x.toFixed(2)} ${baselineY.toFixed(2)} L ${coords[0].x.toFixed(2)} ${baselineY.toFixed(2)} Z`
      : "";

  const activeIdx =
    selectedIndex != null && selectedIndex >= 0 && selectedIndex < n ? selectedIndex : null;
  const activePt = activeIdx != null ? coords[activeIdx] : null;
  const gradId = `agy-area-grad-${uid}`;
  const strokeGrid = gridColor ?? mutedColor;

  const pickIndexFromEvent = (e: PointerLikeEvent) => {
    if (!onSelectIndex || n === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width) return;
    const relX = ((e.clientX - rect.left) / rect.width) * W;
    const clamped = Math.max(padL, Math.min(padL + plotW, relX));
    const idx = Math.floor(((clamped - padL) / plotW) * n);
    onSelectIndex(Math.max(0, Math.min(n - 1, idx)));
  };

  return el(
    "svg",
    {
      viewBox: `0 0 ${W} ${H}`,
      style: {
        width: "100%",
        height: `${H}px`,
        display: "block",
        overflow: "visible",
        cursor: "crosshair",
      },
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
        el("stop", { offset: "0%", stopColor: lineColor, stopOpacity: "0.26" }),
        el("stop", { offset: "75%", stopColor: lineColor, stopOpacity: "0.06" }),
        el("stop", { offset: "100%", stopColor: lineColor, stopOpacity: "0.00" }),
      ),
    ),
    el("line", {
      x1: padL,
      y1: plotTop,
      x2: W - padR,
      y2: plotTop,
      stroke: strokeGrid,
      strokeOpacity: "0.14",
      strokeWidth: "1",
    }),
    el("line", {
      x1: padL,
      y1: plotTop + plotH / 2,
      x2: W - padR,
      y2: plotTop + plotH / 2,
      stroke: strokeGrid,
      strokeOpacity: "0.14",
      strokeWidth: "1",
    }),
    el("line", {
      x1: padL,
      y1: baselineY,
      x2: W - padR,
      y2: baselineY,
      stroke: strokeGrid,
      strokeOpacity: "0.26",
      strokeWidth: "1",
    }),
    areaPath ? el("path", { d: areaPath, fill: `url(#${gradId})` }) : null,
    linePath
      ? el("path", {
          d: linePath,
          fill: "none",
          stroke: lineColor,
          strokeWidth: "2.2",
          strokeLinecap: "round",
          strokeLinejoin: "round",
        })
      : null,
    activePt
      ? el(
          "g",
          {},
          el("line", {
            x1: activePt.x,
            y1: plotTop - 2,
            x2: activePt.x,
            y2: baselineY,
            stroke: mutedColor,
            strokeOpacity: "0.55",
            strokeWidth: "1",
            strokeDasharray: "3 3",
          }),
          el("circle", {
            cx: activePt.x,
            cy: activePt.y,
            r: "7",
            fill: lineColor,
            fillOpacity: "0.24",
          }),
          el("circle", {
            cx: activePt.x,
            cy: activePt.y,
            r: "3.4",
            fill: lineColor,
          }),
        )
      : null,
  );
}
