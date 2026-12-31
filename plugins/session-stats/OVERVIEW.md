Inspect real-time token throughput, time-to-first-token (TTFT), cache hit rate sparklines, thinking effort breakdown, and estimated API cost for every Paseo agent session.

## How it works

The plugin adds a compact speed pill to the chat composer (or workspace header) that opens an anchored **Session Stats** popover showing turns, steps, active model, thinking effort, token totals, cache status, average/peak/latest throughput, and a recent throughput-and-cache sparkline chart.

- **Supported providers:** Full read-only SQLite and transcript telemetry for Antigravity (AGY), native read-only SQLite telemetry for LumenCortex (`$XDG_STATE_HOME/lumencortex/workspaces` or `~/.local/state/lumencortex/workspaces`), plus local log, cache freshness, and Paseo usage adapters for Devin (`devin-acp`), Claude Code, Codex, OMP, Pi, OpenCode, and generic Paseo providers.
- **Automatic coexistence with `agy-telemetry`:** When both plugins are installed on the same Paseo daemon, they coordinate through a shared PID heartbeat lease (`<paseoHome>/plugin-data/paseo-session-stats/owner.json`). `agy-telemetry` takes ownership of the unified split bottom capsule to prevent duplicate pills or duplicate polling, and `paseo-session-stats` automatically takes over if `agy-telemetry` is disabled or removed.

## Setup

Requires Paseo 0.18.2 or later on macOS or Linux. Open any agent conversation to see the speed pill in the composer, and click it to open the session stats popover. Display options are available in plugin settings. The plugin interface is primarily in Simplified Chinese. No separate account, API key, or build step is required.

## Settings, data access, and limits

- **Settings:** Choose token units, display currency, reference pricing mode, pill placement (composer or workspace header), and whether to show the context pill. Cost figures are estimates based on reference API pricing, not official billing statements.
- **Data access:** The daemon reads local Antigravity and LumenCortex SQLite databases (read-only, with temporary local SQLite snapshots when needed to read WAL data) and local session transcripts or Paseo usage counters for other supported providers. Lease ownership state is stored locally under Paseo's `plugin-data/paseo-session-stats` directory.
- **Network and privacy:** No data is uploaded to third-party telemetry services or model providers. All statistics are computed locally on the daemon host and sent only to connected Paseo clients for display.
