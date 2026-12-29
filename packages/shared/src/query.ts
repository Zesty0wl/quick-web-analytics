// The QWA query spec: used by the dashboard, the API (/api/v1) and MCP tools.
import { MAX_PROP_LEN } from "./props";

/**
 * Web Vitals measured by the QWA tracker, per page view: 75th percentiles in ms (cls unitless), INP's three parts
 * (p75 of each over page views with an interaction), and how many page views were measured.
 */
export const VITAL_METRICS = ["inp", "lcp", "cls", "ttfb", "fcp", "inp_delay", "inp_processing", "inp_presentation", "measured_views"] as const;
export type VitalMetric = (typeof VITAL_METRICS)[number];

export const METRICS = [
  "visitors", "visits", "pageviews", "views_per_visit", "bounce_rate", "visit_duration",
  "events", "scroll_depth", "time_on_page",
  ...VITAL_METRICS,
] as const;
export type Metric = (typeof METRICS)[number];
/** The traffic and engagement metrics (everything except Web Vitals). */
export const TRAFFIC_METRICS = METRICS.filter((m) => !(VITAL_METRICS as readonly string[]).includes(m)) as Exclude<Metric, VitalMetric>[];

export const SESSION_DIMENSIONS = [
  "source", "channel", "referrer", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term",
  "country", "region", "city", "browser", "browser_version", "os", "os_version", "device",
  "entry_page", "exit_page", "hostname",
] as const;
export type SessionDimension = (typeof SESSION_DIMENSIONS)[number];
/** Web Vitals attribution: the element behind each page view's slowest interaction, its type, and the LCP element. */
export const VITAL_DIMENSIONS = ["inp_target", "inp_type", "lcp_element"] as const;
export type VitalDimension = (typeof VITAL_DIMENSIONS)[number];
/** The dimensions with a fixed name. "event_property" lists the names of the properties events were sent with. */
export type NamedDimension = SessionDimension | "page" | "event" | "event_property" | VitalDimension;
export const DIMENSIONS: NamedDimension[] = [...SESSION_DIMENSIONS, "page", "event", "event_property", ...VITAL_DIMENSIONS];
/** The values of one event property, e.g. "prop:plan" for qwa("Signup", { props: { plan: "pro" } }). */
export type PropDimension = `prop:${string}`;
export type Dimension = NamedDimension | PropDimension;
/** The property a "prop:<name>" dimension is about, or null for any other dimension. */
export const propName = (d: unknown): string | null => (typeof d === "string" && d.startsWith("prop:") ? d.slice(5) : null);
export function isDimension(d: unknown): d is Dimension {
  const prop = propName(d);
  return prop === null ? (DIMENSIONS as unknown[]).includes(d) : prop.length > 0 && prop.length <= MAX_PROP_LEN;
}

/** "quarter_hour": 15-minute buckets, for ranges of up to 7 days. */
export type TimeGrain = "quarter_hour" | "hour" | "day" | "week" | "month";
export const TIME_GRAINS: TimeGrain[] = ["quarter_hour", "hour", "day", "week", "month"];
/** "weekhour": local weekday × hour of day, key = weekday (0 = Monday) * 24 + hour. */
export type GroupBy = Dimension | TimeGrain | "weekhour";
export type FilterOp = "is" | "is_not" | "contains";
export type Filter = [Dimension, FilterOp, string | string[]];

export interface QuerySpec {
  /** Inclusive local dates in the site's timezone. */
  from: string;
  to: string;
  /**
   * Optional exact bounds (unix seconds, `since` inclusive, `until` exclusive), e.g. for "the last 24 hours". Each
   * replaces the start or end of the from/to dates, which then only name the period.
   */
  since?: number;
  until?: number;
  metrics: Metric[];
  groupBy?: GroupBy | null;
  filters?: Filter[];
  limit?: number;
}

export interface QueryResult {
  rows: Record<string, string | number | null>[];
  /** `cached`: answered from the query worker's cache (same query, same data). */
  meta: {
    from: string; to: string; timezone: string; ms: number; files: number; cached?: boolean;
    /** How it was answered: stored daily summaries plus the days after them, closed days plus live days, or one query. */
    source?: "summary" | "split" | "direct";
    /** Where the time went, for queries the query worker ran (see QueryPerf). */
    perf?: QueryPerf;
  };
}

/**
 * What one query cost the query worker. `r2Reads`/`r2Kb`: byte ranges fetched from R2 one at a time; `cacheHits`: ranges
 * served from the Cache API; `prefetched`/`prefetchMs`: whole files loaded in parallel before the queries ran (counted
 * on the first query of a batch); `cold`: DuckDB had to start for this query.
 */
export interface QueryPerf { duckMs: number; r2Reads: number; r2Kb: number; cacheHits: number; ioMs: number; prefetched?: number; prefetchKb?: number; prefetchMs?: number; cold?: boolean }

/** Which metrics can be computed for a given grouping. */
export function allowedMetrics(groupBy: GroupBy | null | undefined): readonly Metric[] {
  if (groupBy === "page") return ["visitors", "pageviews", "scroll_depth", "time_on_page", ...VITAL_METRICS];
  if (groupBy === "event" || groupBy === "event_property" || propName(groupBy) !== null) return ["visitors", "events"];
  if ((VITAL_DIMENSIONS as readonly string[]).includes(groupBy ?? "")) return VITAL_METRICS;
  return METRICS;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function validateSpec(input: unknown): QuerySpec {
  if (!input || typeof input !== "object") throw new Error("query must be an object");
  const q = input as Record<string, unknown>;
  if (typeof q.from !== "string" || !DATE.test(q.from)) throw new Error("from must be YYYY-MM-DD");
  if (typeof q.to !== "string" || !DATE.test(q.to)) throw new Error("to must be YYYY-MM-DD");
  if (q.from > q.to) throw new Error("from must not be after to");
  const bound = (v: unknown, name: string) => {
    if (v === undefined || v === null) return undefined;
    if (!Number.isInteger(v) || (v as number) < 0) throw new Error(`${name} must be unix seconds`);
    return v as number;
  };
  const since = bound(q.since, "since");
  const until = bound(q.until, "until");
  if (since !== undefined && until !== undefined && since >= until) throw new Error("since must be before until");
  const groupBy = (q.groupBy ?? null) as GroupBy | null;
  if (groupBy === "quarter_hour") {
    const span = since !== undefined && until !== undefined ? (until - since) / 86_400 : (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 + 1;
    if (span > 7) throw new Error("15-minute buckets are limited to 7 days; use hour or a shorter range");
  }
  if (groupBy !== null && groupBy !== "weekhour" && !TIME_GRAINS.includes(groupBy as TimeGrain) && !isDimension(groupBy)) {
    throw new Error(`unknown groupBy: ${groupBy}`);
  }
  const metrics = Array.isArray(q.metrics) && q.metrics.length ? (q.metrics as string[]) : ["visitors"];
  const allowed = allowedMetrics(groupBy);
  for (const m of metrics) {
    if (!allowed.includes(m as Metric)) throw new Error(`metric ${m} is not available when grouping by ${groupBy ?? "nothing"}`);
  }
  const filters = Array.isArray(q.filters) ? (q.filters as unknown[]) : [];
  for (const f of filters) {
    if (!Array.isArray(f) || f.length !== 3) throw new Error("filter must be [dimension, op, value]");
    const [dim, op, value] = f;
    if (!isDimension(dim)) throw new Error(`unknown filter dimension: ${dim}`);
    if (dim === "event_property") throw new Error("filter by one property's values with prop:<name>, e.g. prop:plan");
    if (op !== "is" && op !== "is_not" && op !== "contains") throw new Error(`unknown filter op: ${op}`);
    const values = Array.isArray(value) ? value : [value];
    if (values.length === 0 || values.length > 50 || values.some((v) => typeof v !== "string" || v.length > 500)) {
      throw new Error("filter value must be a string or a list of up to 50 strings");
    }
  }
  const limit = q.limit === undefined ? undefined : Number(q.limit);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 1000)) throw new Error("limit must be 1–1000");
  return { from: q.from, to: q.to, ...(since !== undefined ? { since } : {}), ...(until !== undefined ? { until } : {}), metrics: metrics as Metric[], groupBy, filters: filters as Filter[], limit };
}
