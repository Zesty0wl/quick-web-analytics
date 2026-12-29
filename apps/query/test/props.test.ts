// Event properties are matched in their stored JSON text with regular expressions (the engine has no JSON extension),
// so these run the generated SQL on the real engine, with the values most likely to trip a pattern up.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { beforeAll, describe, expect, it } from "vitest";
import { DuckDB, init } from "@ducklings/workers";
import { canSplit, decodeJsonText, encodeJsonText, isDimension, mergeParts, summaryDimFor, validateSpec, type Filter, type GroupBy } from "@qwa/shared";
import { buildSql, quote } from "../src/sql";

const EVENTS: [session: number, visitor: number, name: string, props: string][] = [
  [1, 1, "Search", JSON.stringify({ query: "wifi", results: "12" })],
  [1, 1, "Search", JSON.stringify({ query: "wifi", results: "9" })],
  [2, 2, "Search", JSON.stringify({ query: "wifi", results: "12" })],
  [2, 2, "Search", JSON.stringify({ query: 'say "hi", {ok}', results: "0" })],
  [3, 3, "Search", JSON.stringify({ query: ',"results":"99"', results: "0" })],
  [3, 3, "Copy", JSON.stringify({ query: "wifi", "a.b": "dotted" })],
  [4, 4, "Copy", JSON.stringify({ aXb: "not dotted", path: "C:\\apps", note: "café 😀" })],
  [4, 4, "File Download", JSON.stringify({ url: "https://example.com/a.pdf" })],
  [5, 5, "File Download", '{"url":"https:\\/\\/example.com\\/a.pdf"}'], // as ClickHouse writes it
  [5, 5, "Subscribe", ""],
];

let conn: { query: (sql: string) => Promise<Record<string, unknown>[]> };
beforeAll(async () => {
  const wasm = createRequire(import.meta.url).resolve("@ducklings/workers/wasm/duckdb-workers.wasm");
  await init({ wasmModule: await WebAssembly.compile(readFileSync(wasm)) });
  conn = new DuckDB().connect() as never;
  await conn.query("CREATE TABLE custom (ts BIGINT, session BIGINT, visitor BIGINT, name VARCHAR, path VARCHAR, props VARCHAR)");
  await conn.query(`INSERT INTO custom VALUES ${EVENTS.map(([s, v, n, p]) => `(100, ${s}, ${v}, ${quote(n)}, '/', ${quote(p)})`).join(", ")}`);
  await conn.query("CREATE TABLE sessions AS SELECT DISTINCT session, visitor, 100::BIGINT AS start FROM custom");
}, 60_000);

/** Run a spec over the events above, in place of a site's Parquet files. */
async function run(groupBy: GroupBy | null, filters: Filter[] = [], metrics = ["events", "visitors"]) {
  const spec = validateSpec({ from: "1970-01-01", to: "1970-01-01", metrics, groupBy, filters });
  const { sql } = buildSql({ spec, from: 0, to: 86_400, segments: [[0, 0]], files: { sessions: [], pageviews: [], engagement: [], custom: [] }, approximate: false });
  const live = sql.replace(/src_(custom|sessions) AS \(.*\)(,?)$/gm, "src_$1 AS (SELECT * FROM $1)$2").replace(/src_(custom|sessions) AS \(SELECT \* FROM \(SELECT .*? WHERE false\)\)/g, "src_$1 AS (SELECT * FROM $1)");
  const rows = await conn.query(live);
  return rows.map((r) => (groupBy ? [decodeJsonText(String(r[groupBy])), ...metrics.map((m) => Number(r[m]))] : metrics.map((m) => Number(r[m]))));
}
const search: Filter = ["event", "is", "Search"];

describe("event properties", () => {
  it("lists the properties an event was sent with", async () => {
    expect(await run("event_property", [search])).toEqual([["query", 5, 3], ["results", 5, 3]]);
    expect((await run("event_property")).map(([name]) => name).sort()).toEqual(["a.b", "aXb", "note", "path", "query", "results", "url"]);
    expect(await run("event_property", [["event", "is", "Subscribe"]])).toEqual([]);
  });

  it("counts a property's values, whatever characters are in them", async () => {
    expect(await run("prop:query", [search])).toEqual([["wifi", 3, 2], [',"results":"99"', 1, 1], ['say "hi", {ok}', 1, 1]]);
    expect(await run("prop:results", [search])).toEqual([["0", 2, 2], ["12", 2, 2], ["9", 1, 1]]);
    expect(await run("prop:path")).toEqual([["C:\\apps", 1, 1]]);
    expect(await run("prop:note")).toEqual([["café 😀", 1, 1]]);
  });

  it("matches names exactly", async () => {
    expect(await run("prop:a.b")).toEqual([["dotted", 1, 1]]);
    expect(await run("prop:quer")).toEqual([]);
    for (const odd of ['x"y', "it's", "a\\b", "(", "😀", "[{,]", "a b"]) expect(await run(`prop:${odd}`)).toEqual([]);
  });

  it("counts imported and new events with the same value together", async () => {
    expect(await run("prop:url")).toEqual([["https://example.com/a.pdf", 2, 2]]);
    expect(await run("event", [["prop:url", "is", "https://example.com/a.pdf"]])).toEqual([["File Download", 2, 2]]);
  });

  it("filters events and visits by a property", async () => {
    expect(await run("event", [["prop:query", "is", "wifi"]])).toEqual([["Search", 3, 2], ["Copy", 1, 1]]);
    expect(await run("prop:query", [search, ["prop:query", "contains", 'SAY "HI"']])).toEqual([['say "hi", {ok}', 1, 1]]);
    expect(await run("event", [["prop:query", "is_not", "wifi"]])).toEqual([["File Download", 2, 2], ["Search", 2, 2], ["Copy", 1, 1], ["Subscribe", 1, 1]]);
    // Visits with that event sent with that value: visitor 3 copied "wifi" but never searched for it.
    expect(await run(null, [["prop:query", "is", "wifi"]], ["visits"])).toEqual([[3]]);
    expect(await run(null, [search, ["prop:query", "is", "wifi"]], ["visits"])).toEqual([[2]]);
    expect(await run(null, [["prop:query", "is_not", "wifi"]], ["visits"])).toEqual([[2]]);
  });

  it("checks what's asked for", () => {
    const spec = (q: object) => validateSpec({ from: "2026-11-01", to: "2026-11-14", metrics: ["events"], ...q });
    expect(isDimension("prop:")).toBe(false);
    expect(isDimension(`prop:${"x".repeat(301)}`)).toBe(false);
    expect(() => spec({ groupBy: "prop:" })).toThrow();
    expect(() => spec({ groupBy: "prop:plan", metrics: ["bounce_rate"] })).toThrow();
    expect(() => spec({ filters: [["event_property", "is", "plan"]] })).toThrow(/prop:plan/);
    // Counts add up, so days can be answered separately; the daily summaries don't hold properties.
    expect(canSplit(spec({ groupBy: "prop:plan", filters: [["prop:plan", "contains", "p"]] }))).toBe(true);
    expect(summaryDimFor(spec({ groupBy: "prop:plan" }))).toBeNull();
    expect(mergeParts(spec({ groupBy: "prop:plan" }), [[{ "prop:plan": "pro", events: 2 }], [{ "prop:plan": "pro", events: 1 }]])).toEqual([{ "prop:plan": "pro", events: 3 }]);
  });

  it("decodes text as it was sent, and leaves broken text alone", () => {
    for (const s of ["plain", 'a "b"', "tab\t", "C:\\x", "é😀"]) expect(decodeJsonText(encodeJsonText(s))).toBe(s);
    expect(decodeJsonText("cut\\")).toBe("cut\\");
  });
});
