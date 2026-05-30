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
// v3: added fpp (type=1) → 8 available modules total.

const AVAILABLE_MODULES = [
  { slug: "top10",              type: 2,  label: "Top 10 / SERP" },
  { slug: "wordstat",           type: 4,  label: "Wordstat (search volume)" },
  { slug: "suggest",            type: 7,  label: "Search suggestions" },
  { slug: "ranktracker",        type: 3,  label: "Rank tracker (recurring)" },
  { slug: "fpp",                type: 1,  label: "Fast Positions (one-shot rank check)" },
  { slug: "indexation",         type: 5,  label: "Indexation check" },
  { slug: "adwords",            type: 15, label: "Google Keyword Planner" },
  { slug: "ai-results-tracker", type: 32, label: "AI answer tracker" },
] as const;

const UNAVAILABLE_MODULES = [
  { slug: "clustering",         label: "Keyword clustering",    reason: "not exposed on apiv2 (Unknown API function)" },
  { slug: "textanalyzer",       label: "Text analyzer",         reason: "not exposed on apiv2" },
  { slug: "whois",              label: "Whois",                 reason: "not exposed on apiv2" },
  { slug: "metascanner",        label: "Meta scanner",          reason: "not exposed on apiv2" },
  { slug: "serm",               label: "SERM",                  reason: "not exposed on apiv2" },
  { slug: "serp-monitor",       label: "SERP monitor",          reason: "not exposed on apiv2" },
  { slug: "site-audit",         label: "Site audit",            reason: "not exposed on apiv2" },
  { slug: "backlink-spam",      label: "Backlink spam",         reason: "not exposed on apiv2" },
  { slug: "backlink-stats",     label: "Backlink stats",        reason: "not exposed on apiv2" },
  { slug: "webarchive-search",  label: "Webarchive search",     reason: "not exposed on apiv2" },
  { slug: "webarchive-spam",    label: "Webarchive spam",       reason: "not exposed on apiv2" },
  { slug: "webarchive-recovery",label: "Webarchive recovery",   reason: "not exposed on apiv2" },
] as const;

// All slugs used by the generic create/get tools — available modules only.
const AVAILABLE_SLUGS = AVAILABLE_MODULES.map((m) => m.slug) as [string, ...string[]];
const moduleEnum = z
  .enum(AVAILABLE_SLUGS)
  .describe(
    "Rush Analytics module slug. Available: top10, wordstat, suggest, ranktracker, fpp, indexation, adwords, ai-results-tracker. " +
      "Unavailable slugs (clustering, textanalyzer, whois, …) return \"Unknown API function\"."
  );

// ─── Shared zod fragments ─────────────────────────────────────────────────────

/** Depth enum shared by top10, fpp, ranktracker. */
const DEPTH = z.union([
  z.literal(10),
  z.literal(20),
  z.literal(30),
  z.literal(50),
  z.literal(100),
]);

/**
 * Region descriptor used in top10, ranktracker.*Regions, fpp.*Regions.
 * `device` is optional: 0 = desktop, 1 = mobile.
 */
const Region = z.object({
  type: z.string().describe('Search domain, e.g. ".ru"'),
  id:   z.number().int().describe("Yandex/Google region id (e.g. 213 = Moscow)"),
  lang: z.string().describe('Language, e.g. "ru"'),
  device: z
    .union([z.literal(0), z.literal(1)])
    .optional()
    .describe("Device type: 0 = desktop, 1 = mobile (optional)"),
});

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

function validationError(msg: string) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ isError: true, error: msg }, null, 2),
      },
    ],
    isError: true,
  };
}

/** ranktracker result views (11 total per spec). */
const RANKTRACKER_VIEWS = new Set([
  "dynamic",
  "visibility",
  "positions_history",
  "urls_history",
  "snippets_history",
  "competitors",
  "competitors_visibility",
  "competitors_leaders",
  "competitors_positions",
  "regions",
  "compare_regions",
]);

/** ai-results-tracker result views (4 special endpoints). */
const AITRACKER_VIEWS = new Set([
  "brand",
  "sources",
  "competitors_brands",
  "competitors_domains",
]);

/**
 * Build the result path for a given module, respecting special routing:
 *   - Standard:            /result/{module}/{id}
 *   - Ranktracker:         /result/ranktracker/{view}/{id}/{page}
 *   - AI-results-tracker:  /result/ai-results-tracker/brand/{id}
 *                          /result/ai-results-tracker/sources/{id}
 *                          /result/ai-results-tracker/competitors/brands/{id}
 *                          /result/ai-results-tracker/competitors/domains/{id}
 */
function buildResultPathV3(
  module: string,
  id: number | string,
  view: string | undefined,
  page: number | undefined
): string | { error: string } {
  if (module === "ranktracker") {
    const effectiveView = view ?? "dynamic";
    if (!RANKTRACKER_VIEWS.has(effectiveView)) {
      return {
        error:
          `Unknown ranktracker view "${effectiveView}". Valid views: ` +
          [...RANKTRACKER_VIEWS].join(", "),
      };
    }
    const effectivePage = page ?? 1;
    return `/result/ranktracker/${effectiveView}/${id}/${effectivePage}`;
  }

  if (module === "ai-results-tracker") {
    const effectiveView = view ?? "brand";
    if (!AITRACKER_VIEWS.has(effectiveView)) {
      return {
        error:
          `Unknown ai-results-tracker view "${effectiveView}". Valid views: ` +
          [...AITRACKER_VIEWS].join(", "),
      };
    }
    // competitors/brands and competitors/domains have a sub-path "competitors/"
    if (effectiveView === "competitors_brands") {
      return `/result/ai-results-tracker/competitors/brands/${id}`;
    }
    if (effectiveView === "competitors_domains") {
      return `/result/ai-results-tracker/competitors/domains/${id}`;
    }
    // brand, sources
    return `/result/ai-results-tracker/${effectiveView}/${id}`;
  }

  // Standard modules: /result/{module}/{id}
  return `/result/${module}/${id}`;
}

// ─── Tool registration ────────────────────────────────────────────────────────

export function registerCoreTools(server: McpServer, client: RushApiClient) {
  // ── rush_modules ──────────────────────────────────────────────────────────
  server.tool(
    "rush_modules",
    "List available and unavailable Rush Analytics API modules. No API call, no balance spent. Works without RUSH_ANALYTICS_API_KEY. " +
      "Only the 8 modules in `available` have working /create endpoints on apiv2. " +
      "Modules in `unavailable` return \"Unknown API function\" — do not create tasks for them. " +
      "Create typed tasks with rush_top10/rush_wordstat/rush_suggest/rush_fpp/rush_ranktracker; " +
      "use rush_create_task for indexation/adwords/ai-results-tracker. " +
      "Service tools: rush_balance (check balance), rush_status (task status by type+id), " +
      "rush_projectids (list project ids by type, free), rush_update_ranktracker (force-refresh ranktracker project, may charge balance), " +
      "rush_gds (Looker Studio aggregated views for ranktracker, read-only).",
    {},
    async () =>
      json({
        available: AVAILABLE_MODULES,
        unavailable: UNAVAILABLE_MODULES,
        base_url: "https://app.rush-analytics.ru/apiv2",
        docs:     "https://www.rush-analytics.ru/api",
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

  // ── rush_status ───────────────────────────────────────────────────────────
  server.tool(
    "rush_status",
    [
      "Get the status of a task by type+id. GET /status/{type}/{id}. ",
      "Returns {id, status, resulturl}. status values: \"Parsing\", \"Done\" (capitalized). ",
      "Useful for recurring modules (ranktracker, ai-results-tracker) where rush_wait_result is not practical. ",
      "Module type numbers: fpp=1, top10=2, ranktracker=3, wordstat=4, indexation=5, suggest=7, adwords=15, ai-results-tracker=32. ",
      "No balance spent.",
    ].join(""),
    {
      type: z
        .number()
        .int()
        .describe(
          "Numeric module type: fpp=1, top10=2, ranktracker=3, wordstat=4, indexation=5, suggest=7, adwords=15, ai-results-tracker=32"
        ),
      id: z.union([z.number(), z.string()]).describe("Task id returned by create"),
    },
    async ({ type, id }) => {
      const r = await client.request("GET", `/status/${type}/${id}`);
      return json(r.data);
    }
  );

  // ── rush_create_task ──────────────────────────────────────────────────────
  server.tool(
    "rush_create_task",
    [
      "Create a task in any available Rush Analytics module (generic, full API coverage). POST /create/{module}. ",
      "Returns {id, type}; poll results with rush_get_result or rush_wait_result. ",
      "Available modules (8): top10 (SERP), wordstat (search volume), suggest (suggestions), ",
      "ranktracker (recurring rank monitoring), fpp (Fast Positions one-shot), ",
      "indexation, adwords, ai-results-tracker. ",
      "`params` is passed verbatim into the request body alongside the api key. ",
      "Example for indexation: params={name, urls:[\"https://example.com\"], searchEngines:[\"Yandex\"]}. ",
      "Example for ai-results-tracker: params={name, brandName, country:\".ru\", language:\"ru\", ",
      "aiModels:[\"gpt\"], dataCollectionFrequency:{frequency:1}, prompts:[\"...\"], apikey omitted — added automatically}. ",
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
      "Standard modules (top10, wordstat, suggest, fpp, adwords, indexation): GET /result/{module}/{id}. ",
      "Ranktracker: GET /result/ranktracker/{view}/{id}/{page}. ",
      "  Valid views (11): dynamic | visibility | positions_history | urls_history | snippets_history | ",
      "  competitors | competitors_visibility | competitors_leaders | competitors_positions | regions | compare_regions. ",
      "  Default view: dynamic, default page: 1. ",
      "  IMPORTANT: view=\"competitors_positions\" requires `competitor` (competitor domain) — API returns 400 without it. ",
      "AI-results-tracker: use view to select endpoint — ",
      "  brand (default) → /result/ai-results-tracker/brand/{id} | ",
      "  sources → /result/ai-results-tracker/sources/{id} | ",
      "  competitors_brands → /result/ai-results-tracker/competitors/brands/{id} | ",
      "  competitors_domains → /result/ai-results-tracker/competitors/domains/{id}. ",
      "Optional periodStart/periodEnd (YYYY-MM-DD) filter date range for ranktracker and ai-results-tracker. ",
      "Optional competitor (domain string) — REQUIRED for ranktracker view=\"competitors_positions\"; ignored for all other views.",
    ].join(""),
    {
      module: moduleEnum,
      id: z.union([z.number(), z.string()]).describe("Task id returned by create"),
      view: z
        .string()
        .optional()
        .describe(
          "For ranktracker: view name (e.g. \"dynamic\"). For ai-results-tracker: brand|sources|competitors_brands|competitors_domains."
        ),
      page: z.number().int().optional().describe("For ranktracker paginated results (default 1)."),
      periodStart: z.string().optional().describe("Filter start date (YYYY-MM-DD)."),
      periodEnd:   z.string().optional().describe("Filter end date (YYYY-MM-DD)."),
      competitor: z
        .string()
        .optional()
        .describe(
          "Competitor domain (e.g. \"competitor.ru\"). REQUIRED for ranktracker view=\"competitors_positions\" — " +
          "API returns 400 without it. Ignored for all other views."
        ),
    },
    async ({ module, id, view, page, periodStart, periodEnd, competitor }) => {
      // Guard: ranktracker competitors_positions requires competitor param
      if (module === "ranktracker" && (view ?? "dynamic") === "competitors_positions" && !competitor) {
        return validationError(
          "ranktracker view 'competitors_positions' requires `competitor` (competitor domain). " +
          "Example: competitor=\"example.ru\""
        );
      }
      const pathOrError = buildResultPathV3(module, id, view, page);
      if (typeof pathOrError === "object") {
        return validationError(pathOrError.error);
      }
      const params: Record<string, string | undefined> = {};
      if (periodStart) params["periodStart"] = periodStart;
      if (periodEnd)   params["periodEnd"]   = periodEnd;
      // competitor passed only for competitors_positions
      if (competitor && module === "ranktracker" && (view ?? "dynamic") === "competitors_positions") {
        params["competitor"] = competitor;
      }
      const r = await client.request(
        "GET",
        pathOrError,
        Object.keys(params).length ? { params } : undefined
      );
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
      "For long-running tasks (large top10 sets, ranktracker data accumulation) prefer async: create → rush_get_result later. ",
      "Module-specific result routing (ranktracker 11 views, ai-results-tracker 4 views) applies here too — use `view` if needed. ",
      "IMPORTANT: ranktracker view=\"competitors_positions\" requires `competitor` (competitor domain) — API returns 400 without it.",
    ].join(""),
    {
      module: moduleEnum,
      id: z.union([z.number(), z.string()]).describe("Task id returned by create"),
      view: z
        .string()
        .optional()
        .describe(
          "For ranktracker: view name (e.g. \"dynamic\"). For ai-results-tracker: brand|sources|competitors_brands|competitors_domains."
        ),
      page: z.number().int().optional().describe("For ranktracker paginated results (default 1)."),
      intervalSec: z.number().optional().describe("Poll interval in seconds (default 8, min 1)"),
      maxWaitSec: z
        .number()
        .optional()
        .describe(`Max total wait in seconds (default 120, hard cap ${MAX_WAIT_SEC})`),
      competitor: z
        .string()
        .optional()
        .describe(
          "Competitor domain (e.g. \"competitor.ru\"). REQUIRED for ranktracker view=\"competitors_positions\" — " +
          "API returns 400 without it. Ignored for all other views."
        ),
    },
    async ({ module, id, view, page, intervalSec, maxWaitSec, competitor }) => {
      // Guard: ranktracker competitors_positions requires competitor param
      if (module === "ranktracker" && (view ?? "dynamic") === "competitors_positions" && !competitor) {
        return validationError(
          "ranktracker view 'competitors_positions' requires `competitor` (competitor domain). " +
          "Example: competitor=\"example.ru\""
        );
      }
      const pathOrError = buildResultPathV3(module, id, view, page);
      if (typeof pathOrError === "object") {
        return validationError(pathOrError.error);
      }
      // Build extra query params (competitor only for competitors_positions)
      const extraParams: Record<string, string | undefined> = {};
      if (competitor && module === "ranktracker" && (view ?? "dynamic") === "competitors_positions") {
        extraParams["competitor"] = competitor;
      }
      const hasExtra = Object.keys(extraParams).length > 0;

      // For wait_result we use a custom polling loop that reuses the pre-built path.
      const effectiveMax = clampWait(maxWaitSec, 120);
      const cappedWait = (maxWaitSec ?? 120) > MAX_WAIT_SEC;
      const intervalMs = Math.max(1, intervalSec ?? 8) * 1000;
      const deadline = effectiveMax * 1000;
      let waited = 0;
      let lastResult: { status: number; data: unknown; pending: boolean } | undefined;
      while (true) {
        lastResult = await client.request("GET", pathOrError, hasExtra ? { params: extraParams } : undefined);
        if (!lastResult.pending) {
          return json({
            pending: false,
            timedOut: false,
            waitedSec: Math.round(waited / 1000),
            ...(cappedWait ? { note: `maxWaitSec was capped to ${MAX_WAIT_SEC}s` } : {}),
            result: lastResult.data,
          });
        }
        if (waited >= deadline) {
          return json({
            pending: true,
            timedOut: true,
            waitedSec: Math.round(waited / 1000),
            ...(cappedWait ? { note: `maxWaitSec was capped to ${MAX_WAIT_SEC}s` } : {}),
            result: lastResult.data,
          });
        }
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
        waited += intervalMs;
      }
    }
  );

  // ── rush_top10 ────────────────────────────────────────────────────────────
  server.tool(
    "rush_top10",
    [
      "Create a Top-10 SERP-parsing task. Optionally wait for the result inline. ",
      "Yandex by default. Costs balance per keyword. ",
      "region.device is optional (0=desktop, 1=mobile). ",
      `Wait hard cap: ${MAX_WAIT_SEC}s. For large keyword sets prefer create + rush_get_result later.`,
    ].join(""),
    {
      name: z.string().describe("Task name"),
      keywords: z.array(z.string()).min(1).describe("Search queries to parse"),
      region: Region.describe("Region descriptor (device optional)"),
      searchEngine: z
        .enum(["Yandex", "Google"])
        .default("Yandex")
        .describe('Search engine (default "Yandex")'),
      depth: DEPTH.default(10).describe("SERP depth (default 10)"),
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
        .optional()
        .describe("Number of pages to retrieve"),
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
      // Invariant: at least one frequency type must be enabled (confirmed server-side).
      const effectiveNormal = normal ?? true;
      if (!effectiveNormal && !parenthesis && !exclamation) {
        return validationError(
          "Please choose at least one type of search volume: normal, parenthesis or exclamation"
        );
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

  // ── rush_fpp ──────────────────────────────────────────────────────────────
  server.tool(
    "rush_fpp",
    [
      "Create a Fast Positions (fpp) task — one-shot rank check for a URL across keywords. ",
      "POST /create/fpp. Returns {id, type:1}. Use rush_status(type:1, id) or rush_get_result(\"fpp\", id) for results. ",
      "At least one of yandexRegions/googleRegions must be provided (client-side guard). ",
      "keywords is a flat array of strings (NOT objects, unlike ranktracker). ",
      `Wait hard cap: ${MAX_WAIT_SEC}s.`,
    ].join(""),
    {
      name: z.string().describe("Task name"),
      url: z.string().describe('Target URL to check positions for, e.g. "https://example.com"'),
      depth: DEPTH.default(10).describe("SERP depth (default 10)"),
      yandexRegions: z
        .array(Region)
        .optional()
        .describe("Yandex regions (at least one of yandexRegions/googleRegions required)"),
      googleRegions: z
        .array(Region)
        .optional()
        .describe("Google regions (at least one of yandexRegions/googleRegions required)"),
      keywords: z
        .array(z.string())
        .min(1)
        .describe("Flat array of keyword strings (e.g. [\"купить окна\", \"окна цены\"])"),
      wait: z.boolean().default(false).describe("If true, poll until the result is ready"),
      maxWaitSec: z.number().int().optional().describe(waitResultDesc),
    },
    async ({ name, url, depth, yandexRegions, googleRegions, keywords, wait, maxWaitSec }) => {
      // Guard: at least one region type must be provided.
      if (
        (!yandexRegions || yandexRegions.length === 0) &&
        (!googleRegions || googleRegions.length === 0)
      ) {
        return validationError(
          "Validation error: at least one of yandexRegions or googleRegions must be provided. " +
            "Example: yandexRegions=[{type: \".ru\", id: 213, lang: \"ru\"}]."
        );
      }

      const body: Record<string, unknown> = { name, url, depth, keywords };
      if (yandexRegions !== undefined) body["yandexRegions"] = yandexRegions;
      if (googleRegions !== undefined) body["googleRegions"] = googleRegions;

      const created = await client.createTask("fpp", body);
      const { id, type } = extractCreated(created.data);
      if (!wait || id === undefined) {
        return json({ id, type });
      }
      const r = await client.waitResult("fpp", id as string | number, 8, clampWait(maxWaitSec, 180));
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
      "keywords is an array of objects {keyword, targeturl, group?} — not plain strings. ",
      "hour must be inside dataCollectionFrequency (not top-level). ",
      "frequency enum: 0=manual/once, 1=daily, 2=every 2 days, 3=every 3 days, 4=weekly.",
    ].join(""),
    {
      name: z.string().describe("Project name"),
      url: z.string().describe('Target website URL, e.g. "https://example.com"'),
      depth: DEPTH.default(10).describe("SERP depth (default 10)"),
      competitors: z.array(z.string()).optional().describe("Competitor domain URLs to track"),
      dataCollectionFrequency: z
        .object({
          frequency: z
            .union([
              z.literal(0),
              z.literal(1),
              z.literal(2),
              z.literal(3),
              z.literal(4),
            ])
            .describe(
              "Collection frequency: 0=manual/once, 1=daily, 2=every 2 days, 3=every 3 days, 4=weekly"
            ),
          days: z
            .string()
            .optional()
            .describe('Days of week as string, e.g. "1,2,7" (used when frequency=4)'),
          hour: z
            .number()
            .int()
            .min(0)
            .max(23)
            .optional()
            .describe("Hour of day for collection (0-23). Must be inside this object, not top-level."),
        })
        .describe("Data collection schedule (required)"),
      expertOptions: z
        .object({
          exactUrl: z.boolean().optional(),
          exactDomain: z.boolean().optional(),
          includeYandex: z.boolean().optional(),
        })
        .optional()
        .describe("Advanced matching options"),
      yandexRegions: z
        .array(Region)
        .optional()
        .describe("Yandex regions to track (at least one of yandexRegions/googleRegions required)"),
      googleRegions: z
        .array(Region)
        .optional()
        .describe("Google regions to track (at least one of yandexRegions/googleRegions required)"),
      keywords: z
        .array(
          z.object({
            keyword: z.string(),
            targeturl: z.string().describe("Target URL for this keyword"),
            group: z.string().optional().describe("Optional keyword group name"),
          })
        )
        .min(1)
        .describe("Keywords to track as objects {keyword, targeturl, group?}"),
    },
    async ({
      name,
      url,
      depth,
      competitors,
      dataCollectionFrequency,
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
        return validationError(
          "Validation error: at least one of yandexRegions or googleRegions must be provided. " +
            "Example: yandexRegions=[{type: \".ru\", id: 213, lang: \"ru\", device: 0}]."
        );
      }

      const body: Record<string, unknown> = {
        name,
        url,
        depth,
        dataCollectionFrequency,
        keywords,
      };
      if (competitors !== undefined)   body["competitors"]   = competitors;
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

  // ── rush_projectids ───────────────────────────────────────────────────────
  server.tool(
    "rush_projectids",
    [
      "Get a list of project ids, optionally filtered by module type. GET /projectids. ",
      "Free / no balance spent. Read-only. Works without specifying projecttype (returns all projects). ",
      "Useful for: 'find all my ranktracker projects to force-update or read results'. ",
      "projecttype values: 1=fpp, 2=top10, 3=ranktracker, 4=wordstat, 5=indexation, 7=suggest, 15=adwords, 32=ai-results-tracker.",
    ].join(""),
    {
      projecttype: z
        .union([
          z.literal(1),   // fpp
          z.literal(2),   // top10
          z.literal(3),   // ranktracker
          z.literal(4),   // wordstat
          z.literal(5),   // indexation
          z.literal(7),   // suggest
          z.literal(15),  // adwords
          z.literal(32),  // ai-results-tracker
        ])
        .optional()
        .describe(
          "Optional numeric module type filter: 1=fpp, 2=top10, 3=ranktracker, 4=wordstat, " +
          "5=indexation, 7=suggest, 15=adwords, 32=ai-results-tracker. Omit to get all projects."
        ),
    },
    async ({ projecttype }) => {
      const params: Record<string, number | undefined> = {};
      if (projecttype !== undefined) params["projecttype"] = projecttype;
      const r = await client.request(
        "GET",
        "/projectids",
        Object.keys(params).length ? { params } : undefined
      );
      return json(r.data);
    }
  );

  // ── rush_update_ranktracker ───────────────────────────────────────────────
  server.tool(
    "rush_update_ranktracker",
    [
      "Force-refresh (re-parse) an existing Rank Tracker project by id. POST /update/ranktracker. ",
      "This is NOT creating or editing a project — it triggers an unscheduled data collection run ",
      "for an already-existing ranktracker project. ",
      "⚠️ WARNING: This operation MAY charge balance — an unscheduled collection is billed at the project's rate. ",
      "Use with caution and only when you explicitly need fresh data outside the regular schedule. ",
      "Returns the API response (typically confirmation or error).",
    ].join(""),
    {
      projectId: z
        .number()
        .int()
        .describe("Id of the existing ranktracker project to force-refresh"),
    },
    async ({ projectId }) => {
      const r = await client.request("POST", "/update/ranktracker", {
        body: { projectId },
      });
      return json(r.data);
    }
  );

  // ── rush_gds ──────────────────────────────────────────────────────────────
  server.tool(
    "rush_gds",
    [
      "Get aggregated Looker Studio (Google Data Studio) data for a Rank Tracker project. ",
      "GET /gds/{view}/{projectid}. Read-only. Only works for ranktracker projects. ",
      "Returns pre-aggregated summaries — useful for reports without manual pagination of /result/ranktracker/*. ",
      "Available views (5): positions | visibility | tops | competitors_visibility | schema. ",
      "NOTE: this view enum is separate from the 11 ranktracker views used in rush_get_result — do not mix them up.",
    ].join(""),
    {
      view: z
        .enum(["positions", "visibility", "tops", "competitors_visibility", "schema"])
        .describe(
          "GDS view: positions | visibility | tops | competitors_visibility | schema. " +
          "This enum is distinct from the 11 ranktracker views in rush_get_result."
        ),
      projectid: z
        .union([z.number(), z.string()])
        .describe("Ranktracker project id"),
    },
    async ({ view, projectid }) => {
      const r = await client.request("GET", `/gds/${view}/${projectid}`);
      return json(r.data);
    }
  );
}
