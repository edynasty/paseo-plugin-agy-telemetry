import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { StepTiming } from "./database";

export interface TranscriptMetrics {
  turnCount: number;
  stepCount: number;
  toolCount: number;
  toolTimeMs: number | null;
}

const INTERRUPTED_STREAM_RE = /^Error: The stream was interrupted/i;
const MAX_TRANSCRIPT_CACHE = 64;
const transcriptCache = new Map<string, { stamp: string; metrics: TranscriptMetrics }>();

export function clearTranscriptCache(): void {
  transcriptCache.clear();
}

function mergeIntervalsDuration(intervals: Array<[number, number]>): number | null {
  if (!intervals.length) return null;
  intervals.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let cur: [number, number] = [intervals[0][0], intervals[0][1]];
  for (let i = 1; i < intervals.length; i++) {
    const [start, end] = intervals[i];
    if (start > cur[1]) {
      total += cur[1] - cur[0];
      cur = [start, end];
    } else {
      cur[1] = Math.max(cur[1], end);
    }
  }
  total += cur[1] - cur[0];
  return total;
}

function parseContentTime(content: string, label: string): number | null {
  const m = content.match(new RegExp(`${label}:\\s*([^\\r\\n]+)`));
  if (!m) return null;
  const ms = Date.parse(m[1].trim());
  return Number.isFinite(ms) ? ms : null;
}

export function readTranscriptMetrics(
  appDataDir: string,
  conversationId: string,
  stepTimes: Map<number, StepTiming>,
): TranscriptMetrics | null {
  const path = join(appDataDir, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
  if (!existsSync(path)) return null;

  let st;
  try {
    st = statSync(path);
    if (!st.isFile() || st.size > 48 * 1024 * 1024) return null;
  } catch {
    return null;
  }
  const stamp = `${st.mtimeMs}:${st.size}`;
  const cached = transcriptCache.get(path);
  if (cached && cached.stamp === stamp) {
    return cached.metrics;
  }

  try {
    const raw = readFileSync(path, "utf8");
    const lines = raw.split("\n");
    const steps: Array<{
      type?: string;
      step_index?: number;
      content?: string;
      tool_calls?: unknown[];
    }> = [];

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object") steps.push(parsed);
      } catch {
        /* ignore partial line while streaming */
      }
    }

    let turnCount = 0;
    let toolCount = 0;
    const intervals: Array<[number, number]> = [];
    let maxStepIndex = -1;

    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (typeof s.step_index === "number" && s.step_index > maxStepIndex) {
        maxStepIndex = s.step_index;
      }
      if (s.type === "USER_INPUT") {
        if (!INTERRUPTED_STREAM_RE.test(String(s.content || "").trim())) {
          turnCount += 1;
        }
        continue;
      }
      if (s.type === "PLANNER_RESPONSE" && Array.isArray(s.tool_calls) && s.tool_calls.length > 0) {
        toolCount += s.tool_calls.length;
        for (let c = 0; c < s.tool_calls.length; c++) {
          const resultStep = steps[i + 1 + c];
          const resIdx = typeof resultStep?.step_index === "number" ? resultStep.step_index : null;
          const timing = resIdx != null ? stepTimes.get(resIdx) : undefined;
          const content = resultStep?.type === "GENERIC" && typeof resultStep.content === "string" ? resultStep.content : "";
          const start = timing?.startedMs ?? timing?.createdMs ?? (content ? parseContentTime(content, "Created At") : null);
          const end = timing?.completedMs ?? timing?.finishedMs ?? (content ? parseContentTime(content, "Completed At") : null);
          if (start != null && end != null && Number.isFinite(start) && Number.isFinite(end) && end >= start) {
            intervals.push([start, end]);
          }
        }
      }
    }

    const metrics: TranscriptMetrics = {
      turnCount,
      stepCount: Math.max(steps.length, maxStepIndex + 1),
      toolCount,
      toolTimeMs: mergeIntervalsDuration(intervals),
    };
    if (transcriptCache.size >= MAX_TRANSCRIPT_CACHE) {
      const oldestKey = transcriptCache.keys().next().value;
      if (oldestKey !== undefined) transcriptCache.delete(oldestKey);
    }
    transcriptCache.set(path, { stamp, metrics });
    return metrics;
  } catch {
    return null;
  }
}
