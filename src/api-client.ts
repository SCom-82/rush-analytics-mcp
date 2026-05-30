// Rush Analytics API v2 client.
// Base: https://app.rush-analytics.ru/apiv2  — auth via `apikey` query param (GET) or body field (POST).
// Pattern: POST /create/{module} -> {id, type}; GET /result/{module}[/{view}]/{id}[/{page}] -> data | "Project is not in done status".

export interface RushResult {
  status: number;
  data: unknown;
  /** true when the result endpoint reports the task is not finished yet */
  pending: boolean;
}

/** Options for result retrieval (used by ranktracker sub-paths). */
export interface GetResultOptions {
  /** View sub-path for ranktracker (e.g. "dynamic", "visibility"). Inserted before the id. */
  view?: string;
  /** Page number for paginated results (ranktracker). */
  page?: number;
  /** Filter start date (YYYY-MM-DD), passed as query param. */
  periodStart?: string;
  /** Filter end date (YYYY-MM-DD), passed as query param. */
  periodEnd?: string;
  /**
   * Competitor domain, passed as query param.
   * Required for ranktracker view "competitors_positions" (API returns 400 without it).
   * Ignored for all other views/modules.
   */
  competitor?: string;
}

/** Maximum allowed value for maxWaitSec — guards against MCP-client timeouts (~10 min). */
export const MAX_WAIT_SEC = 540;

/**
 * Detect the "task not finished" sentinel returned by the result endpoint.
 * Only matches on a STRING payload with the exact Rush Analytics marker.
 * Narrow match to avoid false positives:
 *   - "No more free API threads" → NOT pending (thread busy error)
 *   - "Unknown API function"     → NOT pending (bad slug error)
 */
function isPending(data: unknown): boolean {
  if (typeof data !== "string") return false;
  return data.toLowerCase().includes("not in done status");
}

/**
 * Build the result path for a given module.
 * Standard:    /result/{module}/{id}
 * Ranktracker: /result/{module}/{view}/{id}[/{page}]
 */
function buildResultPath(
  module: string,
  id: number | string,
  opts?: GetResultOptions
): string {
  const parts: string[] = ["/result", module];
  if (opts?.view) parts.push(opts.view);
  parts.push(String(id));
  if (opts?.page !== undefined) parts.push(String(opts.page));
  return parts.join("/");
}

export class RushApiClient {
  private baseUrl: string;
  private apiKey: string;
  private httpTimeoutMs: number;

  constructor() {
    this.baseUrl = (process.env.RUSH_ANALYTICS_API_URL || "https://app.rush-analytics.ru/apiv2").replace(/\/$/, "");
    this.apiKey = process.env.RUSH_ANALYTICS_API_KEY || "";
    this.httpTimeoutMs = parseInt(process.env.RUSH_ANALYTICS_HTTP_TIMEOUT_MS || "30000", 10);
  }

  private assertKey() {
    if (!this.apiKey) {
      throw new Error("RUSH_ANALYTICS_API_KEY is not set in the environment");
    }
  }

  async request(
    method: string,
    path: string,
    options?: {
      body?: Record<string, unknown>;
      params?: Record<string, string | number | boolean | undefined>;
    }
  ): Promise<RushResult> {
    this.assertKey();

    const url = new URL(`${this.baseUrl}${path}`);
    // apikey always travels as a query param for GET; included in body for POST.
    if (method === "GET") {
      url.searchParams.set("apikey", this.apiKey);
    }
    if (options?.params) {
      for (const [key, value] of Object.entries(options.params)) {
        if (value !== undefined && value !== null) {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const headers: Record<string, string> = {};
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.httpTimeoutMs);

    const init: RequestInit = { method, headers, signal: controller.signal };

    if (options?.body !== undefined || method === "POST") {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify({ apikey: this.apiKey, ...(options?.body || {}) });
    }

    let response: Response;
    try {
      response = await fetch(url.toString(), init);
    } catch (err: unknown) {
      clearTimeout(timer);
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error(`Request timed out after ${this.httpTimeoutMs}ms`);
      }
      throw err;
    }
    clearTimeout(timer);

    const contentType = response.headers.get("content-type") || "";

    let data: unknown;
    if (contentType.includes("application/json")) {
      data = await response.json();
    } else {
      const text = await response.text();
      // Some numeric/JSON payloads come back without a JSON content-type — try to parse.
      // balance returns a bare number; some errors return bare strings.
      try {
        data = JSON.parse(text);
      } catch {
        data = text || null;
      }
    }

    // Check pending BEFORE throwing on !response.ok.
    // Rush Analytics returns HTTP 400 (not 200) while a task is still running —
    // the body contains "Project is not in done status". We must detect this state
    // before treating a non-2xx status as a hard error, otherwise polling never works.
    const pendingFlag = isPending(data);
    if (!response.ok && !pendingFlag) {
      // Log path + status only — do NOT include the full URL (it contains apikey in the query string).
      const errorBody =
        typeof data === "object" && data !== null ? JSON.stringify(data, null, 2) : String(data);
      throw new Error(`HTTP ${response.status} on ${path}: ${errorBody}`);
    }

    return { status: response.status, data, pending: pendingFlag };
  }

  /** POST /create/{module} with arbitrary params. Returns {id, type}. */
  createTask(module: string, body: Record<string, unknown>): Promise<RushResult> {
    return this.request("POST", `/create/${module}`, { body });
  }

  /**
   * GET /result/{module}[/{view}]/{id}[/{page}]
   * For standard modules: /result/{module}/{id}
   * For ranktracker:      /result/ranktracker/{view}/{id}[/{page}]
   */
  getResult(
    module: string,
    id: number | string,
    opts?: GetResultOptions
  ): Promise<RushResult> {
    const path = buildResultPath(module, id, opts);
    const params: Record<string, string | undefined> = {};
    if (opts?.periodStart) params["periodStart"] = opts.periodStart;
    if (opts?.periodEnd) params["periodEnd"] = opts.periodEnd;
    // competitor is only meaningful for ranktracker view=competitors_positions
    if (opts?.competitor) params["competitor"] = opts.competitor;
    return this.request("GET", path, Object.keys(params).length ? { params } : undefined);
  }

  /**
   * Poll getResult until the task is done or the timeout elapses.
   * maxWaitSec is hard-capped at MAX_WAIT_SEC (540s) to protect against MCP client timeouts.
   */
  async waitResult(
    module: string,
    id: number | string,
    intervalSec: number,
    maxWaitSec: number,
    opts?: Pick<GetResultOptions, "view" | "page">
  ): Promise<RushResult & { waitedSec: number; timedOut: boolean; cappedWait?: boolean }> {
    const cappedWait = maxWaitSec > MAX_WAIT_SEC;
    const effectiveMax = Math.min(maxWaitSec, MAX_WAIT_SEC);
    const deadline = effectiveMax * 1000;
    const intervalMs = Math.max(1, intervalSec) * 1000;
    let waited = 0;
    // First immediate check, then poll.
    while (true) {
      const r = await this.getResult(module, id, opts);
      if (!r.pending) {
        return { ...r, waitedSec: Math.round(waited / 1000), timedOut: false, ...(cappedWait ? { cappedWait } : {}) };
      }
      if (waited >= deadline) {
        return { ...r, waitedSec: Math.round(waited / 1000), timedOut: true, ...(cappedWait ? { cappedWait } : {}) };
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
      waited += intervalMs;
    }
  }
}
