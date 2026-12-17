See Antigravity (AGY) token usage, cache behavior, and model routing in Paseo. The session popover shows throughput and timing for the current session. The dashboard aggregates AGY CLI and Desktop usage and lets you filter requests and inspect errors.

## Setup

Requires Paseo 0.20.2 or later and Antigravity session data on the selected daemon host. Open **AGY 统计看板** in the sidebar or run `/telemetry` in a chat. The plugin interface is primarily in Simplified Chinese. No separate account or API key is required.

## Settings, data access, and limits

- **Session stats:** The composer pill or workspace header opens the session view. Other supported providers can show session stats when their local logs or Paseo usage counters are available; the historical dashboard is AGY-only.
- **Display:** Choose token units, currency, reference pricing, and whether to include AGY Desktop data. Costs and savings are estimates, not billing figures.
- **Data access:** The daemon reads local Antigravity databases and transcripts, and reads supported providers' local session logs and Paseo records for their session stats. It queries the source databases read-only and can create a temporary local SQLite snapshot to read WAL data. Paseo sends the derived stats, model and project metadata, and error details to the connected client for display. The plugin does not upload these data to a telemetry service or send them to model providers. Copying an error or report writes it to the client clipboard only when requested.

Adapted from [WhiteBr1ck/agy-powertools](https://github.com/WhiteBr1ck/agy-powertools).
