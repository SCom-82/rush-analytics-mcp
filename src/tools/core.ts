import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RushApiClient } from "../api-client.js";
import { MAX_WAIT_SEC } from "../api-client.js";

const json = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
});

// ─── Module registry ─────────────────────────────────────────────────────────
// Empirically verified available modules on apiv2 (Pro tier, 2026-05-30).
// Unavailable modules return "Unknown API function" — do not use them.

const AVAILABLE_MODULES = [
  { slug: "top10", type: 2, label: "Top 10 / SERP" },
  { slug: "wordstat", type: 4, label: "Wordstat (search volume)" },
  { slug: "suggest", type: 7, label: "Search suggestions" },
  { slug: "ranktracker", type: 3, label: "Rank tracker (recurring)" },
  { slug: "indexation", type: 5, label: "Indexation check" },
  { slug: "adwords", type: 15, label: "Google Keyword Planner" },
  { slug: "ai-results-tracker", type: 32, label: "AI answer tracker" },
] as const;

const UNAVAILABLE_MODULES = [
  { slug: "clustering", label: "Keyword clustering", reason: "not exposed on apiv2 (Unknown API function)" },
  { slug: "textanalyzer", label: "Text analyzer", reason: "not exposed on apiv2" },
  { slug: "whois", label: "Whois", reason: "not exposed on apiv2" },
  { slug: "metascanner", label: "Meta scanner", reason: "not exposed on apiv2" },
  { slug: "serm", label: "SERM", reason: "not exposed on apiv2" },
  { slug: "serp-monitor", label: "SERP monitor", reason: "not exposed on apiv2" },
  { slug: "site-audit", label: "Site audit", reason: "not exposed on apiv2" },
  { slug: "backlink-spam", label: "Backlink spam", reason: "not exposed on apiv2" },
  { slug: "backlink-stats", label: "Backlink stats", reason: "not exposed on apiv2" },
  { slug: "webarchive-search", label: "Webarchive search", reason: "not exposed on apiv2" },
  { slug: "webarchive-spam", label: "Webarchive spam", reason: "not exposed on apiv2" },
  { slug: "webarchive-recovery", label: "Webarchive recovery", reason: "not exposed on apiv2" },
] as const;

// All slugs used by the generic create/get tools — available modules only.
const AVAILABLE_SLUGS = AVAILABLE_MODULES.map((m) => m.slug) as [string, ...string[]];
const moduleEnum = z
  .enum(AVAILABLE_SLUGS)
  .describe(
    "Rush Analytics module slug. Available: top10, wordstat, suggest, ranktracker, indexation, adwords, ai-results-tracker. " +
      "Unavailable slugs (clustering, textanalyzer, whois, …) return \"Unknown API function\"."
  );

// ─── Shared helpers ───────────────────────────────────────────────────────────

const waitResultDesc =
  `Max total wait in seconds (default 180). Hard-capped at ${MAX_WAIT_SEC}s to prevent MCP client timeouts. ` +
  "For long-running tasks prefer the async pattern: create first, then rush_get_result later.";

function clampWait(val: number | undefined, defaultSec: number): number {
  return Math.min(val ?? defaultSec, MAX_WAIT_SEC);
}

function extractCreated(data: unknown): { id: unknown; type: unknown } {
  if (data !== null && typeof data === "object") {
    const d = data as Record<string, unknown>;
    return { id: d["id"], type: d["type"] };
  }
  return { id: undefined, type: undefined };
}

function waitPayload(
  id: unknown,
  r: { pending: boolean; timedOut: boolean; waitedSec: number; cappedWait?: boolean; data: unknown }
) {
  return {
    id,
    pending: r.pending,
    timedOut: r.timedOut,
    waitedSec: r.waitedSec,
    ...(r.cappedWait ? { note: `maxWaitSec was capped to ${MAX_WAIT_SEC}s` } : {}),
    result: r.data,
  };
}

// ─── Tool registration ────────────────────────────────────────────────────────

export function registerCoreTools(server: McpServer, client: RushApiClient) {
  // ── rush_modules ──────────────────────────────────────────────────────────
  server.tool(
    "rush_modules",
    "List available and unavailable Rush Analytics API modules. No API call, no balance spent. Works without RUSH_ANALYTICS_API_KEY. " +
      "Only the 7 modules in `available` have working /create endpoints on apiv2. " +
      "Modules in `unavailable` return \"Unknown API function\" — do not create tasks for them.",
    {},
    async () =>
      json({
        available: AVAILABLE_MODULES,
        unavailable: UNAVAILABLE_MODULES,
        base_url: "https://app.rush-analytics.ru/apiv2",
        docs: "https://www.rush-analytics.ru/api",
      })
  );

  // ── rush_balance ──────────────────────────────────────────────────────────
  server.tool(
    "rush_balance",
    "Get the remaining Rush Analytics balance (fractional number of available units). Free / no balance spent.",
    {},
    async () => {
      const r = await client.request("GET", "/balance");
      return json({ balance: r.data });
    }
  );

  // ── rush_create_task ──────────────────────────────────────────────────────
  server.tool(
    "rush_create_task",
    [
      "Create a task in any available Rush Analytics module (generic, full API coverage). POST /create/{module}. ",
      "Returns {id, type}; poll results with rush_get_result or rush_wait_result. ",
      "Available modules: top10 (SERP), wordstat (search volume), suggest (suggestions), ",
      "ranktracker (recurring rank monitoring), indexation, adwords, ai-results-tracker. ",
      "`params` is passed verbatim into the request body alongside the api key. ",
      "Example for indexation: params={name, urls:[\"https://example.com\"], searchEngines:[\"Yandex\"]}. ",
      "Unavailable slugs (clustering, textanalyzer, whois, …) will return \"Unknown API function\".",
    ].join(""),
    {
      module: moduleEnum,
      params: z
        .record(z.any())
        .describe(
          "Module-specific fields passed verbatim as request body (without apikey — added automatically). " +
            "See rush_modules for slugs and Rush Analytics docs for each module's schema."
        ),
    },
    async ({ module, params }) => {
      const r = await client.createTask(module, params);
      const { id, type } = extractCreated(r.data);
      return json({ id, type });
    }
  );

  // ── rush_get_result ───────────────────────────────────────────────────────
  server.tool(
    "rush_get_result",
    [
      "Get a task result (single poll). While unfinished Rush returns \"Project is not in done status\" — `pending` flag is set. ",
      "For standard modules: GET /result/{module}/{id}. ",
      "For ranktracker use `view` (e.g. \"dynamic\", \"visibility\", \"positions_history\") and optional `page` — ",
      "the path becomes /result/ranktracker/{view}/{id}/{page}. ",
      "Available views: dynamic | visibility | positions_history | urls_history | snippets_history | ",
      "competitors | competitors_visibility | competitors_leaders | competitors_positions | regions | compare_regions. ",
      "Optional `periodStart`/`periodEnd` (YYYY-MM-DD) filter ranktracker date range.",
    ].join(""),
    {
      module: moduleEnum,
      id: z.union([z.number(), z.string()]).describe("Task id returned by create"),
      view: z
        .string()
        .optional()
        .describe("For ranktracker only: result view name (e.g. \"dynamic\"). Inserted as subpath."),
      page: z.number().int().optional().describe("For paginated results (ranktracker). Default 1."),
      periodStart: z.string().optional().describe("Filter start date (YYYY-MM-DD), ranktracker only."),
      periodEnd: z.string().optional().describe("Filter end date (YYYY-MM-DD), ranktracker only."),
    },
    async ({ module, id, view, page, periodStart, periodEnd }) => {
      const r = await client.getResult(module, id, { view, page, periodStart, periodEnd });
      return json({ pending: r.pending, result: r.data });
    }
  );

  // ── rush_wait_result ──────────────────────────────────────────────────────
  server.tool(
    "rush_wait_result",
    [
      "Poll a task until it finishes or the timeout elapses. Convenience wrapper around rush_get_result. ",
      "Returns the final result plus {waitedSec, timedOut, pending}. ",
      `Hard-capped at ${MAX_WAIT_SEC}s. `,
      "For long-running tasks (large top10 sets, ranktracker data accumulation) prefer async: create → rush_get_result later.",
    ].join(""),
    {
      module: moduleEnum,
      id: z.union([z.number(), z.string()]).describe("Task id returned by create"),
      view: z.string().optional().describe("For ranktracker: result view name (e.g. \"dynamic\")."),
      page: z.number().int().optional().describe("For paginated results (ranktracker)."),
      intervalSec: z.number().optional().describe("Poll interval in seconds (default 8, min 1)"),
      maxWaitSec: z
        .number()
        .optional()
        .describe(`Max total wait in seconds (default 120, hard cap ${MAX_WAIT_SEC})`),
    },
    async ({ module, id, view, page, intervalSec, maxWaitSec }) => {
      const r = await client.waitResult(
        module,
        id,
        intervalSec ?? 8,
        clampWait(maxWaitSec, 120),
        { view, page }
      );
      return json({
        pending: r.pending,
        timedOut: r.timedOut,
        waitedSec: r.waitedSec,
        ...(r.cappedWait ? { note: `maxWaitSec was capped to ${MAX_WAIT_SEC}s` } : {}),
        result: r.data,
      });
    }
  );

  // ── rush_top10 ────────────────────────────────────────────────────────────
  server.tool(
    "rush_top10",
    [
      "Create a Top-10 SERP-parsing task. Optionally wait for the result inline. ",
      "Yandex by default. Costs balance per keyword. ",
      `Wait hard cap: ${MAX_WAIT_SEC}s. For large keyword sets prefer create + rush_get_result later.`,
    ].join(""),
    {
      name: z.string().describe("Task name"),
      keywords: z.array(z.string()).min(1).describe("Search queries to parse"),
      region: z
        .object({
          type: z.string().describe('Search domain, e.g. ".ru"'),
          id: z.number().int().describe("Yandex/Google region id (e.g. 213 = Moscow)"),
          lang: z.string().describe('Language, e.g. "ru"'),
        })
        .describe("Region descriptor"),
      searchEngine: z
        .enum(["Yandex", "Google"])
        .default("Yandex")
        .describe('Search engine (default "Yandex")'),
      depth: z
        .union([
          z.literal(10),
          z.literal(20),
          z.literal(30),
          z.literal(50),
          z.literal(100),
        ])
        .default(10)
        .describe("SERP depth (default 10)"),
      wait: z.boolean().default(false).describe("If true, poll until the result is ready"),
      maxWaitSec: z.number().int().optional().describe(waitResultDesc),
    },
    async ({ name, keywords, region, searchEngine, depth, wait, maxWaitSec }) => {
      const created = await client.createTask("top10", {
        name,
        depth,
        searchEngine,
        region,
        keywords,
      });
      const { id, type } = extractCreated(created.data);
      if (!wait || id === undefined) {
        return json({ id, type });
      }
      const r = await client.waitResult("top10", id as string | number, 8, clampWait(maxWaitSec, 180));
      return json(waitPayload(id, r));
    }
  );

  // ── rush_wordstat ─────────────────────────────────────────────────────────
  server.tool(
    "rush_wordstat",
    [
      "Create a Wordstat task (Yandex keyword search volumes). Optionally wait for the result inline. ",
      "IMPORTANT: at least one of normal/parenthesis/exclamation must be true (default: normal=true). ",
      "Region is a plain integer `regionid` (e.g. 213 for Moscow) — NOT an object. ",
      `Wait hard cap: ${MAX_WAIT_SEC}s.`,
    ].join(""),
    {
      name: z.string().describe("Task name"),
      keywords: z.array(z.string()).min(1).describe("Keywords to look up"),
      regionid: z.number().int().describe("Yandex region id as a plain integer (e.g. 213 = Moscow, 51 = Samara)"),
      projecttype: z
        .enum(["Keywords", "SearchVolume"])
        .default("SearchVolume")
        .describe('Task type (default "SearchVolume")'),
      pages: z
        .number()
        .int()
        .min(1)
        .max(40)
        .optional()
        .describe("Number of pages to retrieve (1-40)"),
      normal: z
        .boolean()
        .default(true)
        .describe("Include broad match frequencies (default true). At least one of normal/parenthesis/exclamation must be true."),
      parenthesis: z
        .boolean()
        .optional()
        .describe("Include phrase match frequencies (operator: parentheses)"),
      exclamation: z
        .boolean()
        .optional()
        .describe("Include exact match frequencies (operator: !)"),
      stopwords: z.array(z.string()).optional().describe("Words to exclude"),
      wordorder: z.boolean().optional().describe("Respect word order in phrase"),
      minimumwordstat: z.number().int().optional().describe("Minimum frequency threshold"),
      wait: z.boolean().default(false).describe("Poll until ready"),
      maxWaitSec: z.number().int().optional().describe(waitResultDesc),
    },
    async ({
      name,
      keywords,
      regionid,
      projecttype,
      pages,
      normal,
      parenthesis,
      exclamation,
      stopwords,
      wordorder,
      minimumwordstat,
      wait,
      maxWaitSec,
    }) => {
      // Invariant: at least one frequency type must be enabled.
      const effectiveNormal = normal ?? true;
      if (!effectiveNormal && !parenthesis && !exclamation) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  isError: true,
                  error:
                    "Validation error: at least one of normal/parenthesis/exclamation must be true. " +
                    "Set normal=true (the default) or enable parenthesis/exclamation.",
                },
                null,
                2
              ),
            },
          ],
          isError: true,
        };
      }
      const body: Record<string, unknown> = {
        name,
        keywords,
        regionid,
        projecttype,
        normal: effectiveNormal,
      };
      if (parenthesis !== undefined) body["parenthesis"] = parenthesis;
      if (exclamation !== undefined) body["exclamation"] = exclamation;
      if (pages !== undefined) body["pages"] = pages;
      if (stopwords !== undefined) body["stopwords"] = stopwords;
      if (wordorder !== undefined) body["wordorder"] = wordorder;
      if (minimumwordstat !== undefined) body["minimumwordstat"] = minimumwordstat;

      const created = await client.createTask("wordstat", body);
      const { id, type } = extractCreated(created.data);
      if (!wait || id === undefined) {
        return json({ id, type });
      }
      const r = await client.waitResult("wordstat", id as string | number, 8, clampWait(maxWaitSec, 180));
      return json(waitPayload(id, r));
    }
  );

  // ── rush_suggest ──────────────────────────────────────────────────────────
  server.tool(
    "rush_suggest",
    [
      "Create a search suggestions task (Yandex/Google/YouTube autocomplete). Optionally wait for the result inline. ",
      "Result is a map: { \"<keyword>\": [\"suggestion1\", ...] }. ",
      "Note: slug is `suggest` (not `suggestions`); result path is /result/suggest/. ",
      `Wait hard cap: ${MAX_WAIT_SEC}s.`,
    ].join(""),
    {
      name: z.string().describe("Task name"),
      keywords: z.array(z.string()).min(1).describe("Keywords to expand with suggestions"),
      yandexRegionId: z
        .number()
        .int()
        .describe("Yandex region id as a plain integer (e.g. 213 = Moscow)"),
      depth: z
        .union([z.literal(1), z.literal(2), z.literal(3)])
        .default(1)
        .describe("Suggestion depth 1-3 (default 1)"),
      googleRegion: z
        .object({ country: z.string(), language: z.string() })
        .optional()
        .describe("Optional Google region (e.g. {country: \".ru\", language: \"ru\"})"),
      youtubeRegion: z
        .object({ country: z.string(), language: z.string() })
        .optional()
        .describe("Optional YouTube region"),
      stopwords: z.array(z.string()).optional().describe("Words to exclude from suggestions"),
      wait: z.boolean().default(false).describe("Poll until ready"),
      maxWaitSec: z.number().int().optional().describe(waitResultDesc),
    },
    async ({
      name,
      keywords,
      yandexRegionId,
      depth,
      googleRegion,
      youtubeRegion,
      stopwords,
      wait,
      maxWaitSec,
    }) => {
      const body: Record<string, unknown> = { name, keywords, yandexRegionId, depth };
      if (googleRegion !== undefined) body["googleRegion"] = googleRegion;
      if (youtubeRegion !== undefined) body["youtubeRegion"] = youtubeRegion;
      if (stopwords !== undefined) body["stopwords"] = stopwords;

      const created = await client.createTask("suggest", body);
      const { id, type } = extractCreated(created.data);
      if (!wait || id === undefined) {
        return json({ id, type });
      }
      const r = await client.waitResult("suggest", id as string | number, 8, clampWait(maxWaitSec, 180));
      return json(waitPayload(id, r));
    }
  );

  // ── rush_ranktracker ──────────────────────────────────────────────────────
  server.tool(
    "rush_ranktracker",
    [
      "Create a Rank Tracker monitoring project. CREATE-ONLY — no inline wait (this is a recurring project, not a one-off task). ",
      "WARNING: Rank Tracker is a RECURRING monitoring project. It collects data on a schedule and ",
      "charges balance each time data is collected. Make sure you intend to set up ongoing monitoring. ",
      "Returns {id, type:3} immediately. Retrieve results later with rush_get_result using ",
      "module=\"ranktracker\" and a `view` (e.g. \"dynamic\", \"visibility\", \"positions_history\"). ",
      "At least one of yandexRegions/googleRegions must be provided. ",
      "keywords is an array of objects {keyword, targeturl} — not plain strings.",
    ].join(""),
    {
      name: z.string().describe("Project name"),
      url: z.string().describe('Target website URL, e.g. "https://example.com"'),
      dataCollectionFrequency: z
        .object({
          frequency: z
            .union([z.literal(0), z.literal(1), z.literal(2), z.literal(4)])
            .describe("Collection frequency: 0=manual/once, 1=daily, 2=every 2 days, 4=weekly"),
          days: z.string().describe('Days of week as string, e.g. "0" or "1,3,5"'),
        })
        .describe("Data collection schedule (required)"),
      hour: z
        .number()
        .int()
        .min(0)
        .max(23)
        .optional()
        .describe("Hour of day for collection (0-23)"),
      competitors: z.array(z.string()).optional().describe("Competitor domain URLs to track"),
      expertOptions: z
        .object({
          exactUrl: z.boolean().optional(),
          exactDomain: z.boolean().optional(),
          includeYandex: z.boolean().optional(),
        })
        .optional()
        .describe("Advanced matching options"),
      yandexRegions: z
        .array(
          z.object({
            type: z.string().describe('Search domain, e.g. ".ru"'),
            id: z.number().int().describe("Yandex region id (e.g. 213 = Moscow)"),
            lang: z.string().describe('Language, e.g. "ru"'),
            device: z.union([z.literal(0), z.literal(1)]).describe("0=desktop, 1=mobile"),
          })
        )
        .optional()
        .describe("Yandex regions to track (at least one of yandexRegions/googleRegions required)"),
      googleRegions: z
        .array(
          z.object({
            type: z.string(),
            id: z.number().int(),
            lang: z.string(),
            device: z.union([z.literal(0), z.literal(1)]),
          })
        )
        .optional()
        .describe("Google regions to track (at least one of yandexRegions/googleRegions required)"),
      keywords: z
        .array(
          z.object({
            keyword: z.string(),
            targeturl: z.string().describe("Target URL for this keyword"),
          })
        )
        .min(1)
        .describe("Keywords to track as objects {keyword, targeturl}"),
    },
    async ({
      name,
      url,
      dataCollectionFrequency,
      hour,
      competitors,
      expertOptions,
      yandexRegions,
      googleRegions,
      keywords,
    }) => {
      // Invariant: at least one region type must be provided.
      if (
        (!yandexRegions || yandexRegions.length === 0) &&
        (!googleRegions || googleRegions.length === 0)
      ) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  isError: true,
                  error:
                    "Validation error: at least one of yandexRegions or googleRegions must be provided. " +
                    "Example: yandexRegions=[{type: \".ru\", id: 213, lang: \"ru\", device: 0}].",
                },
                null,
                2
              ),
            },
          ],
          isError: true,
        };
      }

      const body: Record<string, unknown> = { name, url, dataCollectionFrequency, keywords };
      if (hour !== undefined) body["hour"] = hour;
      if (competitors !== undefined) body["competitors"] = competitors;
      if (expertOptions !== undefined) body["expertOptions"] = expertOptions;
      if (yandexRegions !== undefined) body["yandexRegions"] = yandexRegions;
      if (googleRegions !== undefined) body["googleRegions"] = googleRegions;

      const created = await client.createTask("ranktracker", body);
      const { id, type } = extractCreated(created.data);
      return json({
        id,
        type,
        note:
          "Rank Tracker project created. Data accumulates on schedule. " +
          "Retrieve results with rush_get_result(module=\"ranktracker\", view=\"dynamic\", id=<id>, page=1). " +
          "Available views: dynamic | visibility | positions_history | urls_history | snippets_history | " +
          "competitors | competitors_visibility | competitors_leaders | competitors_positions | regions | compare_regions.",
      });
    }
  );
}
