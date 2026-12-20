import type { PluginTheme } from "@getpaseo/plugin";
import { Platform, type TextStyle } from "react-native";

export const MONO_FONT = Platform.select({
  ios: "Menlo",
  android: "monospace",
  default: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
});

export const TABULAR_NUMS: TextStyle = {
  fontVariant: ["tabular-nums"],
};

export const CHART_PALETTE = [
  "#3b82f6",
  "#22c55e",
  "#a855f7",
  "#f59e0b",
  "#06b6d4",
  "#ec4899",
  "#64748b",
] as const;

export function withAlpha(color: string, alpha: number): string {
  const clamped = Math.max(0, Math.min(1, alpha));
  const raw = String(color || "").trim();
  if (raw.startsWith("#")) {
    let hex = raw.slice(1);
    if (hex.length === 3) {
      hex = hex
        .split("")
        .map((c) => c + c)
        .join("");
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      if ([r, g, b].every(Number.isFinite)) {
        return `rgba(${r}, ${g}, ${b}, ${clamped})`;
      }
    }
  }
  const rgbMatch = raw.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (rgbMatch) {
    return `rgba(${rgbMatch[1]}, ${rgbMatch[2]}, ${rgbMatch[3]}, ${clamped})`;
  }
  return raw;
}

export function isDarkSurface(theme: PluginTheme): boolean {
  const raw = String(theme.colors.surface0 || "").trim();
  if (raw.startsWith("#")) {
    let hex = raw.slice(1);
    if (hex.length === 3) {
      hex = hex
        .split("")
        .map((c) => c + c)
        .join("");
    }
    if (hex.length >= 6) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      return lum < 0.5;
    }
  }
  return true;
}

export function effortToneColor(effort: string, fallbackMuted: string, accent: string): string {
  const norm = String(effort || "").trim().toLowerCase();
  if (norm === "max" || norm === "xhigh") return "#a855f7";
  if (norm === "high") return accent;
  if (norm === "medium") return "#10b981";
  if (norm === "low" || norm === "minimal") return "#f59e0b";
  if (norm === "thinking") return "#06b6d4";
  if (norm === "auto") return "#6366f1";
  return fallbackMuted;
}
