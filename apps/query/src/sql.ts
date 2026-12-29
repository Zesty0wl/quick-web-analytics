// Compiles a QuerySpec into one DuckDB SQL statement over the site's Parquet files.
//
// Each metric family comes from its own table (sessions, pageviews, custom, engagement, vitals) in a CTE grouped by
// the same key; CTEs are joined on that key. Filters on another table's columns are applied through session-id
// semi-joins. "vitals" isn't stored: it's one row per page view (pv) built from the engagement rows that carry Web
// Vitals, keeping each page view's latest report.
import {
  COLUMNS, SESSION_DIMENSIONS, VITAL_DIMENSIONS, encodeJsonText, propName,
  type Filter, type InternalSpec, type Metric, type RawMetric, type SessionDimension, type TableName, type VitalDimension,
} from "@qwa/shared";
import { localTimeSql } from "./tz";

export interface SqlInput {
  spec: InternalSpec;
  from: number; // unix seconds, inclusive
  to: number; // unix seconds, exclusive
  segments: [number, number][]; // tz offset segments for [from, to)
  files: Record<TableName, string[]>; // file URLs per table
  approximate: boolean;
}

type Family = TableName | "vitals";

const isSessionDim = (d: string): d is SessionDimension => (SESSION_DIMENSIONS as readonly string[]).includes(d);
const isVitalDim = (d: string): d is VitalDimension => (VITAL_DIMENSIONS as readonly string[]).includes(d);

export const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;

function source(table: TableName, files: string[]): string {
  // An empty relation with every column, so columns are always there (older files may lack newer columns).
  const cols = COLUMNS[table].map(([name, type]) => `${type === "STRING" ? "''" : "0::BIGINT"} AS ${name}`).join(", ");
  const empty = `(SELECT ${cols} WHERE false)`;
  if (files.length === 0) return empty;
  const read = `read_parquet([${files.map(quote).join(", ")}]${table === "engagement" ? ", union_by_name = true" : ""})`;
  // Engagement gained Web Vitals columns in October 2026: union by name so older files read as NULL there.
  return table === "engagement" ? `(SELECT * FROM ${read} UNION ALL BY NAME ${empty})` : read;
}

function cond(col: string, op: Filter[1], value: Filter[2]): string {
  const values = Array.isArray(value) ? value : [value];
  if (op === "contains") {
    const any = values.map((v) => `contains(lower(${col}), ${quote(v.toLowerCase())})`).join(" OR ");
    return `(${any})`;
  }
  const list = values.map(quote).join(", ");
  return op === "is" ? `${col} IN (${list})` : `${col} NOT IN (${list})`;
}

/** The column each dimension is stored in (event properties share one: see propsText). */
const DIM_COLUMN: Record<string, string> = Object.fromEntries([
  ...SESSION_DIMENSIONS.map((d) => [d, d]),
  ["page", "path"],
  ["event", "name"],
  ...VITAL_DIMENSIONS.map((d) => [d, d]),
]);

// Event properties are matched in the stored JSON text (see @qwa/shared props.ts). ClickHouse's JSON writes / as \/, so
// history imported from Plausible is brought into line with JSON.stringify's first.
const propsText = (t: string) => `replace(${t}.props, '\\/', '/')`;
const JSON_CHARS = String.raw`(?:[^"\\]|\\.)`;
/** The pattern for one property, capturing its value (still JSON-escaped). */
const propPattern = (name: string) => `[{,]"${encodeJsonText(name).replace(/[!-/:-@[-`{-~]/g, "\\$&")}":"(${JSON_CHARS}*)"`;
const hasProp = (t: string, name: string) => `regexp_matches(${propsText(t)}, ${quote(propPattern(name))})`;
const propValue = (t: string, name: string) => `regexp_extract(${propsText(t)}, ${quote(propPattern(name))}, 1)`;
/** A join giving each event a row per property it was sent with, named p.k. */
const joinPropNames = (t: string) => `CROSS JOIN unnest(regexp_extract_all(${propsText(t)}, ${quote(`[{,]"(${JSON_CHARS}+)":"`)}, 1)) AS p(k)`;
/** A filter on a property's value. An event without the property is never "is" or "contains", and always "is not". */
function propCond(t: string, name: string, op: Filter[1], value: Filter[2]): string {
  const encoded = Array.isArray(value) ? value.map(encodeJsonText) : encodeJsonText(value);
  const c = cond(propValue(t, name), op, encoded);
  return op === "is_not" ? `(NOT ${hasProp(t, name)} OR ${c})` : `(${hasProp(t, name)} AND ${c})`;
}

/** One row per page view with Web Vitals: the latest report for each (session, pv). */
const VITALS_SOURCE = `SELECT session, any_value(visitor) AS visitor, pv, max(ts) AS ts, arg_max(path, ts) AS path,
  arg_max(coalesce(inp, 0), ts) AS inp, arg_max(coalesce(inp_target, ''), ts) AS inp_target, arg_max(coalesce(inp_type, ''), ts) AS inp_type,
  arg_max(coalesce(inp_delay, 0), ts) AS inp_delay, arg_max(coalesce(inp_processing, 0), ts) AS inp_processing,
  arg_max(coalesce(inp_presentation, 0), ts) AS inp_presentation, arg_max(coalesce(lcp, 0), ts) AS lcp,
  arg_max(coalesce(lcp_element, ''), ts) AS lcp_element, arg_max(coalesce(cls, -1), ts) AS cls,
  arg_max(coalesce(ttfb, 0), ts) AS ttfb, arg_max(coalesce(fcp, 0), ts) AS fcp
  FROM src_engagement WHERE coalesce(pv, 0) <> 0 GROUP BY session, pv`;

const p75 = (expr: string) => `round(quantile_cont(${expr}, 0.75))`;

const TIME_GROUPS: string[] = ["day", "hour", "quarter_hour", "week", "month", "weekhour"];

export function buildSql(input: SqlInput): { sql: string; key: string | null } {
  const { spec, from, to, segments, files } = input;
  const filters = spec.filters ?? [];
  const groupBy = spec.groupBy ?? null;
  const distinct = (col: string) => (input.approximate ? `approx_count_distinct(${col})` : `COUNT(DISTINCT ${col})`);

  const range: Record<Family, string> = {
    sessions: `start >= ${from} AND start < ${to}`,
    pageviews: `ts >= ${from} AND ts < ${to}`,
    engagement: `ts >= ${from} AND ts < ${to}`,
    custom: `ts >= ${from} AND ts < ${to}`,
    vitals: `ts >= ${from} AND ts < ${to}`,
  };
  // Sessions referenced from event tables may have started up to a day before the range.
  const sessionsForJoin = `SELECT * FROM src_sessions WHERE start >= ${from - 86_400} AND start < ${to}`;

  const sessionFilters = filters.filter(([d]) => isSessionDim(d));
  const pageFilters = filters.filter(([d]) => d === "page");
  const eventFilters = filters.filter(([d]) => d === "event");
  const propFilters = filters.flatMap(([d, op, v]) => (propName(d) === null ? [] : [{ name: propName(d)!, op, v }]));
  const vitalFilters = filters.filter(([d]) => isVitalDim(d));
  // With an event filter, a property filter is about that event: "Signup" with plan "pro", not any event with that plan.
  const sameEvent = eventFilters.filter(([, op]) => op !== "is_not").map(([, op, v]) => ` AND ${cond("c.name", op, v)}`).join("");

  /** WHERE clauses for a CTE over `table` (aliased t). */
  function whereFor(table: Family): string[] {
    const w = [range[table].replace(/\b(start|ts)\b/g, "t.$1")];
    if (table === "sessions") {
      for (const [d, op, v] of sessionFilters) w.push(cond(`t.${DIM_COLUMN[d]}`, op, v));
    } else if (sessionFilters.length) {
      w.push(`t.session IN (SELECT session FROM (${sessionsForJoin}) s WHERE ${sessionFilters.map(([d, op, v]) => cond(`s.${DIM_COLUMN[d]}`, op, v)).join(" AND ")})`);
    }
    for (const [, op, v] of pageFilters) {
      if (table === "sessions") {
        const inner = `SELECT session FROM src_pageviews p WHERE p.ts >= ${from} AND p.ts < ${to + 86_400} AND ${cond("p.path", op === "is_not" ? "is" : op, v)}`;
        w.push(op === "is_not" ? `t.session NOT IN (${inner})` : `t.session IN (${inner})`);
      } else {
        w.push(cond("t.path", op, v));
      }
    }
    for (const [, op, v] of eventFilters) {
      if (table === "custom") {
        w.push(cond("t.name", op, v));
      } else {
        const inner = `SELECT session FROM src_custom c WHERE c.ts >= ${from - 86_400} AND c.ts < ${to + 86_400} AND ${cond("c.name", op === "is_not" ? "is" : op, v)}`;
        w.push(op === "is_not" ? `t.session NOT IN (${inner})` : `t.session IN (${inner})`);
      }
    }
    for (const { name, op, v } of propFilters) {
      if (table === "custom") {
        w.push(propCond("t", name, op, v));
      } else {
        const inner = `SELECT session FROM src_custom c WHERE c.ts >= ${from - 86_400} AND c.ts < ${to + 86_400} AND ${propCond("c", name, op === "is_not" ? "is" : op, v)}${sameEvent}`;
        w.push(op === "is_not" ? `t.session NOT IN (${inner})` : `t.session IN (${inner})`);
      }
    }
    // Grouping by a property only counts the events sent with it.
    const grouped = propName(groupBy);
    if (table === "custom" && grouped !== null) w.push(hasProp("t", grouped));
    for (const [d, op, v] of vitalFilters) {
      if (table === "vitals") {
        w.push(cond(`t.${DIM_COLUMN[d]}`, op, v));
      } else {
        const inner = `SELECT session FROM src_vitals x WHERE x.ts >= ${from} AND x.ts < ${to + 86_400} AND ${cond(`x.${DIM_COLUMN[d]}`, op === "is_not" ? "is" : op, v)}`;
        w.push(op === "is_not" ? `t.session NOT IN (${inner})` : `t.session IN (${inner})`);
      }
    }
    // Grouping by an attribution only counts page views that have one (an interaction, an LCP element).
    if (table === "vitals" && (groupBy === "inp_target" || groupBy === "inp_type")) w.push("t.inp > 0");
    if (table === "vitals" && groupBy === "lcp_element") w.push("t.lcp > 0");
    return w;
  }

  /** Grouping key expression for a CTE over `table`; may need a join to sessions for the dimension. */
  function keyFor(table: Family): { expr: string; join: string } | null {
    if (!groupBy) return null;
    const timeCol = table === "sessions" ? "t.start" : "t.ts";
    if (groupBy === "day") return { expr: `${localTimeSql(timeCol, segments)} // 86400`, join: "" };
    if (groupBy === "hour") return { expr: `${localTimeSql(timeCol, segments)} // 3600`, join: "" };
    if (groupBy === "quarter_hour") return { expr: `${localTimeSql(timeCol, segments)} // 900`, join: "" };
    if (groupBy === "weekhour") {
      const lt = localTimeSql(timeCol, segments);
      // 1970-01-01 was a Thursday, so (day + 3) % 7 makes Monday 0.
      return { expr: `((${lt} // 86400 + 3) % 7) * 24 + (${lt} // 3600) % 24`, join: "" };
    }
    // Weeks start on Monday; both return the local day number of the period's first day.
    if (groupBy === "week" || groupBy === "month") {
      return { expr: `epoch(date_trunc('${groupBy}', make_timestamp(${localTimeSql(timeCol, segments)} * 1000000)))::BIGINT // 86400`, join: "" };
    }
    if (isSessionDim(groupBy)) {
      if (table === "sessions") return { expr: `t.${groupBy}`, join: "" };
      return { expr: `s.${groupBy}`, join: `JOIN (${sessionsForJoin}) s ON s.session = t.session` };
    }
    if (groupBy === "event_property") return { expr: "p.k", join: joinPropNames("t") };
    const prop = propName(groupBy);
    if (prop !== null) return { expr: propValue("t", prop), join: "" };
    return { expr: `t.${DIM_COLUMN[groupBy]}`, join: "" };
  }

  type Cte = { table: Family; selects: string[] };
  const ctes = new Map<Family, Cte>();
  const add = (table: Family, select: string) => {
    const c = ctes.get(table) ?? { table, selects: [] };
    c.selects.push(select);
    ctes.set(table, c);
  };

  const visitorsTable: Family = groupBy === "page" ? "pageviews" : groupBy === "event" || groupBy === "event_property" || propName(groupBy) !== null ? "custom" : "sessions";
  const metricSql: Record<Metric | RawMetric, () => void> = {
    visitors: () => add(visitorsTable, `${distinct("t.visitor")} AS visitors`),
    visits: () => add("sessions", "COUNT(*) AS visits"),
    views_per_visit: () => add("sessions", "round(SUM(t.pageviews) / nullif(COUNT(*), 0), 2) AS views_per_visit"),
    bounce_rate: () => add("sessions", "round(100.0 * SUM(t.bounce) / nullif(COUNT(*), 0), 1) AS bounce_rate"),
    visit_duration: () => add("sessions", "round(AVG(t.duration)) AS visit_duration"),
    pageviews: () => add("pageviews", "COUNT(*) AS pageviews"),
    events: () => add("custom", "COUNT(*) AS events"),
    scroll_depth: () => add("engagement", "round(AVG(nullif(t.scroll_depth, 0))) AS scroll_depth"),
    time_on_page: () => add("engagement", `round(SUM(t.engaged_ms) / 1000.0 / nullif(${distinct("t.visitor")}, 0)) AS time_on_page`),
    inp: () => add("vitals", `${p75("nullif(t.inp, 0)")} AS inp`),
    lcp: () => add("vitals", `${p75("nullif(t.lcp, 0)")} AS lcp`),
    // CLS is stored × 1000, with -1 for "not measured" (0 is a valid, perfect score).
    cls: () => add("vitals", "round(quantile_cont(CASE WHEN t.cls >= 0 THEN t.cls END, 0.75) / 1000.0, 3) AS cls"),
    ttfb: () => add("vitals", `${p75("nullif(t.ttfb, 0)")} AS ttfb`),
    fcp: () => add("vitals", `${p75("nullif(t.fcp, 0)")} AS fcp`),
    inp_delay: () => add("vitals", `${p75("CASE WHEN t.inp > 0 THEN t.inp_delay END")} AS inp_delay`),
    inp_processing: () => add("vitals", `${p75("CASE WHEN t.inp > 0 THEN t.inp_processing END")} AS inp_processing`),
    inp_presentation: () => add("vitals", `${p75("CASE WHEN t.inp > 0 THEN t.inp_presentation END")} AS inp_presentation`),
    measured_views: () => add("vitals", "COUNT(*) AS measured_views"),
    // The sums behind the ratios above, for answers assembled from parts (see @qwa/shared partial.ts).
    bounces: () => add("sessions", "SUM(t.bounce) AS bounces"),
    duration_sum: () => add("sessions", "SUM(t.duration) AS duration_sum"),
    session_pageviews: () => add("sessions", "SUM(t.pageviews) AS session_pageviews"),
    engaged_ms: () => add("engagement", "SUM(t.engaged_ms) AS engaged_ms"),
    engaged_visitors: () => add("engagement", `${distinct("t.visitor")} AS engaged_visitors`),
    scroll_sum: () => add("engagement", "SUM(nullif(t.scroll_depth, 0)) AS scroll_sum"),
    scroll_n: () => add("engagement", "COUNT(nullif(t.scroll_depth, 0)) AS scroll_n"),
  };
  for (const m of spec.metrics) metricSql[m]();

  const used = new Set<Family>([...ctes.keys()]);
  for (const f of filters) {
    if (f[0] === "page") used.add("pageviews");
    if (f[0] === "event" || propName(f[0]) !== null) used.add("custom");
    if (isSessionDim(f[0])) used.add("sessions");
    if (isVitalDim(f[0])) used.add("vitals");
  }
  if (groupBy && isSessionDim(groupBy)) used.add("sessions");
  if (used.has("vitals")) used.add("engagement");

  const withs: string[] = [];
  for (const t of used) if (t !== "vitals") withs.push(`src_${t} AS (SELECT * FROM ${source(t, files[t])})`);
  if (used.has("vitals")) withs.push(`src_vitals AS (${VITALS_SOURCE})`);

  const order: Family[] = [visitorsTable, "sessions", "pageviews", "custom", "engagement", "vitals"].filter(
    (t, i, a) => ctes.has(t as Family) && a.indexOf(t) === i,
  ) as Family[];
  // One row per local day and value (for the stored daily summaries): group by the day as well.
  const perDay = spec.perDay && groupBy && !TIME_GROUPS.includes(groupBy) ? spec.perDay : 0;
  for (const t of order) {
    const c = ctes.get(t)!;
    const key = keyFor(t);
    const day = perDay ? `${localTimeSql(t === "sessions" ? "t.start" : "t.ts", segments)} // 86400 AS d, ` : "";
    withs.push(
      `m_${t} AS (SELECT ${day}${key ? `${key.expr} AS k, ` : ""}${c.selects.join(", ")} FROM src_${t} t ${key?.join ?? ""} WHERE ${whereFor(t).join(" AND ")}${key ? ` GROUP BY ${day ? "1, 2" : "1"}` : ""})`,
    );
  }

  const [main, ...rest] = order;
  // Web Vitals stay NULL where nothing was measured (0 would read as "instant").
  const vital = (m: Metric | RawMetric) => ["inp", "lcp", "cls", "ttfb", "fcp", "inp_delay", "inp_processing", "inp_presentation"].includes(m);
  const cols = spec.metrics.map((m) => (vital(m) ? `${m}` : `COALESCE(${m}, 0) AS ${m}`));
  let sql: string;
  if (!groupBy) {
    sql = `SELECT ${cols.join(", ")} FROM m_${main}${rest.map((t) => ` CROSS JOIN m_${t}`).join("")}`;
  } else if (perDay) {
    const joins = rest.map((t) => ` LEFT JOIN m_${t} USING (d, k)`).join("");
    sql = `SELECT d, k AS ${groupBy}, ${cols.join(", ")} FROM m_${main}${joins} QUALIFY row_number() OVER (PARTITION BY d ORDER BY ${spec.metrics[0]} DESC NULLS LAST, k) <= ${perDay} ORDER BY d, ${spec.metrics[0]} DESC NULLS LAST, k`;
    return { sql: `WITH ${withs.join(",\n")}\n${sql}`, key: "perday" };
  } else {
    const keyCol = propName(groupBy) === null ? groupBy : `"${groupBy.replace(/"/g, '""')}"`;
    const joins = rest.map((t) => ` LEFT JOIN m_${t} USING (k)`).join("");
    const isTime = groupBy === "day" || groupBy === "hour" || groupBy === "quarter_hour" || groupBy === "week" || groupBy === "month" || groupBy === "weekhour";
    const sortMetric = spec.metrics[0];
    const orderBy = isTime ? "k" : `${sortMetric} DESC NULLS LAST, k`;
    const limit = isTime ? "" : ` LIMIT ${spec.limit ?? 100}`;
    sql = `SELECT k AS ${keyCol}, ${cols.join(", ")} FROM m_${main}${joins} ORDER BY ${orderBy}${limit}`;
  }
  return { sql: `WITH ${withs.join(",\n")}\n${sql}`, key: groupBy };
}
