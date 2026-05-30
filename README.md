# rush-analytics-mcp

> **Unofficial** MCP server for [Rush Analytics](https://www.rush-analytics.ru) API v2.
> Not affiliated with or endorsed by Rush Analytics.

Exposes 9 MCP tools covering the 7 available Rush Analytics modules — Yandex/Google SERP Top-10
parsing, Wordstat keyword frequencies, search suggestions, recurring rank tracking, indexation
checks, Google Keyword Planner data, and AI answer tracking — over the standard Model Context
Protocol stdio transport.

## Installation

### With npx (recommended)

```bash
npx -y @scom-it/rush-analytics-mcp
```

### From source

```bash
git clone https://github.com/SCom-82/rush-analytics-mcp.git
cd rush-analytics-mcp
npm install
npm run build
node dist/index.js
```

## Configuration

### Environment variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `RUSH_ANALYTICS_API_KEY` | Yes (for API calls) | — | Your Rush Analytics API key |
| `RUSH_ANALYTICS_API_URL` | No | `https://app.rush-analytics.ru/apiv2` | Override the base URL |
| `RUSH_ANALYTICS_HTTP_TIMEOUT_MS` | No | `30000` | Per-request HTTP timeout in milliseconds |

The server **starts without a key** — `tools/list` and `rush_modules` work key-free.
A clear error is returned when you call any tool that makes an API request without the key set.

### Claude Desktop / MCP client config

```json
{
  "mcpServers": {
    "rush-analytics": {
      "command": "npx",
      "args": ["-y", "@scom-it/rush-analytics-mcp"],
      "env": {
        "RUSH_ANALYTICS_API_KEY": "your-api-key-here"
      }
    }
  }
}
```

## Tools

| Tool | API call | Balance cost | Description |
|---|---|---|---|
| `rush_modules` | None | Free | List available and unavailable modules. Works without API key. |
| `rush_balance` | `GET /balance` | Free | Get remaining balance (fractional units). |
| `rush_create_task` | `POST /create/{module}` | Yes | Generic: create a task in any available module. Returns `{id, type}`. |
| `rush_get_result` | `GET /result/{module}/.../{id}` | Free | Poll a task once. Returns `{pending, result}`. Supports ranktracker `view`/`page`. |
| `rush_wait_result` | Polling loop | Free | Poll until done or timeout. Returns `{pending, timedOut, waitedSec, result}`. |
| `rush_top10` | create top10 + optional wait | Yes | Top-10 SERP parsing for Yandex or Google. |
| `rush_wordstat` | create wordstat + optional wait | Yes | Yandex Wordstat keyword frequencies. |
| `rush_suggest` | create suggest + optional wait | Yes | Search suggestions (Yandex/Google/YouTube autocomplete). |
| `rush_ranktracker` | create ranktracker (create-only) | Yes | **Recurring** rank monitoring project. See warning below. |

### Rank Tracker warning

`rush_ranktracker` creates a **recurring monitoring project** that collects rank data on a
schedule and charges your balance each time data is collected. This is not a one-off task.
Make sure you intend to set up ongoing monitoring before calling this tool.

Retrieve accumulated data with `rush_get_result(module="ranktracker", view="dynamic", id=<id>, page=1)`.

Available views: `dynamic` | `visibility` | `positions_history` | `urls_history` |
`snippets_history` | `competitors` | `competitors_visibility` | `competitors_leaders` |
`competitors_positions` | `regions` | `compare_regions`.

## Available vs unavailable modules

Rush Analytics exposes **7 modules** via the `/apiv2` endpoint. Other modules visible in the UI
are not available through the API (they return `"Unknown API function"`).

### Available (7)

| Slug | Type | Description |
|---|---|---|
| `top10` | 2 | SERP Top-10 parsing (Yandex/Google) |
| `wordstat` | 4 | Yandex Wordstat search volumes |
| `suggest` | 7 | Search suggestions (autocomplete) |
| `ranktracker` | 3 | Recurring rank position monitoring |
| `indexation` | 5 | Indexation check (via generic `rush_create_task`) |
| `adwords` | 15 | Google Keyword Planner data (via generic `rush_create_task`) |
| `ai-results-tracker` | 32 | AI answer tracker (via generic `rush_create_task`) |

### Not available on apiv2

`clustering`, `textanalyzer`, `whois`, `metascanner`, `serm`, `serp-monitor`, `site-audit`,
`backlink-spam`, `backlink-stats`, `webarchive-*` — all return `"Unknown API function"`.

## Usage pattern

Rush Analytics follows a **create → poll → result** async pattern:

```
1. Create a task:
   rush_top10 / rush_wordstat / rush_suggest / rush_create_task → {id, type}

2. Poll for the result:
   rush_wait_result  — waits in-process (up to maxWaitSec, hard-capped at 540s)
     OR
   rush_get_result   — single poll, repeat manually when pending=true
```

For long-running tasks prefer the manual async pattern: create now, call `rush_get_result` again
in a later turn.

Pro accounts have **1 concurrent thread**. Sending a second `create` while one is running returns
`"No more free API threads"` — wait for the first task to finish before creating another.

## Timeout behaviour

- **Per-request HTTP timeout:** controlled by `RUSH_ANALYTICS_HTTP_TIMEOUT_MS` (default 30s).
  On timeout you get `"Request timed out after Nms"`.
- **Polling hard cap:** `maxWaitSec` is silently capped at 540 seconds to prevent MCP client
  connection timeouts. If the cap is hit, the response includes `"note": "maxWaitSec was capped to 540s"`.

## Yandex region IDs (common)

| ID | Region |
|---|---|
| 213 | Moscow |
| 2 | Saint Petersburg |
| 51 | Samara |
| 54 | Yekaterinburg |

Full region list: <https://app.rush-analytics.ru/apiRegionsYandex.php>

## Official docs

- API reference: <https://www.rush-analytics.ru/api>
- Rush Analytics homepage: <https://www.rush-analytics.ru>

---

*This is an unofficial community wrapper. Not affiliated with Rush Analytics.*
