Inspect Antigravity (AGY) token usage, cache behavior, model routing, and per-session throughput in Paseo, alongside built-in multi-account routing, quota tracking, subagent and artifact panels, and automatic context compaction.

## How it works

The plugin combines four workflows in a unified workspace screen and a split composer capsule:

- **Telemetry and session stats:** Reads local Antigravity CLI and Desktop SQLite databases and transcripts to show per-session speed, TTFT, cache hit rate, routing variants, request logs, error breakdowns, and historical usage charts. Multi-provider session stats also read local logs and Paseo usage records for supported providers.
- **Multi-account console and quota:** Manages multiple Antigravity profiles under Paseo's `plugin-data/antigravity-accounts` directory, tracks Gemini and Claude/GPT quota windows via the local `agy` CLI, and optionally displays Google AI Ultra monthly allowance from the local `omp` CLI when signed into the same email.
- **Automatic context compaction:** Supports native AGY auto-compact threshold overrides (`AGY_CLI_AUTO_COMPACT_OVERRIDE` on AGY 1.5.32+), optional mid-turn PreInvocation brake hooks, and end-of-turn fallback compaction.
- **Automatic coexistence:** If standalone `antigravity-accounts`, `paseo-agy-auto-compact`, or `paseo-session-stats` plugins are enabled on the same Paseo daemon, this plugin detects them automatically and yields overlapping hooks, usage sources, polling timers, and duplicate UI so both plugins run without conflict.

## Setup

Requires Paseo 0.20.2 or later on macOS or Linux. Open **Antigravity Console** (or **AGY Telemetry** when coexisting with an external console plugin) in the sidebar, open **AGY Powertools** in plugin settings, or run `/telemetry` in a chat. Account routing and quota features require the local `agy` CLI; Ultra monthly allowance additionally reads from `omp usage --json` when `omp` is installed and signed in. The plugin interface is primarily in Simplified Chinese, with English support for core console controls.

## Capabilities, settings, data access, and limits

- **Settings:** Configure token units, currency, reference pricing mode, Desktop App log inclusion, capsule placement, multi-account fallback strategy, and auto-compact thresholds, triggers, cooldowns, and custom prompts. Cost and savings figures are estimates based on reference pricing, not official billing statements.
- **Data access and local writes:** Session databases and transcripts are queried read-only (with temporary local SQLite snapshots when needed to read WAL state). Account profile metadata, quota cache, and auto-compact settings are stored locally under Paseo's `plugin-data` directory. Installing the optional PreInvocation brake hook writes an entry to `~/.gemini/config/hooks.json` and copies the local brake script into `plugin-data/paseo-agy-auto-compact` only when explicitly triggered by the user.
- **Network and privacy:** No data is uploaded to third-party telemetry services. Account sign-in and quota checks invoke the locally installed `agy` (and optionally `omp`) CLI directly on the daemon host. Copying an error or Markdown report writes to the client clipboard only on user action.

Adapted in part from [WhiteBr1ck/agy-powertools](https://github.com/WhiteBr1ck/agy-powertools).
