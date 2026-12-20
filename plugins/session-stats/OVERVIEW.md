# Paseo Session Stats

Real-time token speed, TTFT, cache hit rate sparkline, thinking effort breakdown, and estimated API cost popover for every Paseo agent session.

## Supported Providers

- **Antigravity (AGY)**: full read-only SQLite + transcript telemetry (streaming TPS, TTFT, cache status, thinking effort, routing detection, subagent rollup)
- **Devin / `devin-acp`**, **Claude Code**, **Codex**, **OMP / Pi**, **OpenCode**, and generic Paseo providers

## Coexistence with `agy-telemetry`

When installed alongside `agy-telemetry` on the same Paseo host, both plugins coordinate via a shared PID heartbeat lease (`<paseoHome>/plugin-data/paseo-session-stats/owner.json`):

- `agy-telemetry` takes ownership so you get the unified split bottom capsule without duplicate pills or duplicate polling.
- If `agy-telemetry` is uninstalled or stopped, `paseo-session-stats` automatically takes over and renders the standalone speed pill.
