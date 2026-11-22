// Builds apps/worker/public: the dashboard SPA, the QWA tracker (/t.js) and the Plausible-compat tracker files
// (under /_compat).
//
// /t.js is a plain static asset: wrangler.jsonc's run_worker_first excludes it, so loading the tracker is free and never
// runs the Worker (it used to be one billed request per page load). _headers gives it the headers the Worker route set.
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
const out = new URL("../apps/worker/public/", import.meta.url);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(new URL("../apps/web/dist/", import.meta.url), out, { recursive: true });
cpSync(new URL("../packages/tracker-compat/scripts/", import.meta.url), new URL("_compat/", out), { recursive: true });
cpSync(new URL("../packages/tracker/dist/t.js", import.meta.url), new URL("t.js", out));
writeFileSync(new URL("_headers", out), `/t.js
  Content-Type: application/javascript; charset=utf-8
  Cache-Control: public, max-age=3600
  Access-Control-Allow-Origin: *
  Cross-Origin-Resource-Policy: cross-origin
  X-Content-Type-Options: nosniff
`);
console.log("assembled", out.pathname);
