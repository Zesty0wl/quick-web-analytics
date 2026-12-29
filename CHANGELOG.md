# Changelog

All notable changes to Quick Web Analytics. Dates are UTC. Database changes ship as D1 migrations in
`apps/worker/migrations`; apply them before deploying (`npx wrangler d1 migrations apply qwa --remote`).

## [Unreleased]

### Faster and lighter

- **Site pages load from daily summaries.** Each closed day's totals, hours and top rows per breakdown are now stored once in D1 (`daily_dims`). The standard reports (no filters) add up those days and read only today's events, where before every report read every event in the range. In the demo, a 30-day page that took 3.7 s and 201 R2 reads from a cold start now takes 0.9 s and 4, and a refresh while events arrive takes about 0.4 s with none.
  - **Filtered reports and hourly charts are split too:** the closed days as one query whose answer is kept until the files change, plus the days still receiving events.
  - **Web Vitals** are percentiles, which don't add up across days, so they are still worked out from the events.
- **12-month and All ranges count visitors exactly.** Ranges over 92 days used an approximate count, which in testing came out about 9% low for a year's total and further out for single days. Standard reports now add up exact daily counts.
- **Cold starts read files in parallel.** The query Worker loads the small files a batch needs whole, six at a time, where DuckDB used to ask for them a byte range at a time. Files it has already read aren't fetched again.
- **The current month is compacted nightly.** Settled days (older than two days) are folded into the month's file each night, as closed months already were. A 30-day range reads about 20 files, down from 60.
- **Fewer background requests.**
  - An open site page recounts its headline numbers at most once a minute and its sections every 5 minutes while events arrive (was every 10 and 30 seconds). The realtime panel still updates within 2 seconds.
  - The overview polls every 60 seconds (was 30), and tabs polling the same view within 15 seconds share one answer.
  - Sites write changed days to R2 every 15 minutes (was 5). Reports are unaffected: they read unwritten events straight from the site's Durable Object.
- **The tracker script never runs the Worker.** `/t.js` is now a plain static asset (`run_worker_first` excludes it), so loading it is free. It used to cost one Worker request per page load.
  - **Upgrade note:** in `apps/worker/wrangler.jsonc`, change `"run_worker_first": true` to `"run_worker_first": ["/*", "!/t.js"]`, as in `wrangler.example.jsonc`. With the old setting, `/t.js` is still served, through the Worker as before.
- **Fewer engagement reports.** A page view reports its engaged time, scroll depth and Web Vitals when the tab is first hidden, then again only when there's a lot more to say: 15 more seconds of engaged time, or 25 points more scroll depth. Smaller changes wait for the page view's final report, when the page is left or an SPA navigation starts a new one. Each tab switch used to send a report, about 2.8 per page view. A page that's discarded in the background without a final report loses at most those small changes.
- **The hourly-jobs alarm is checked by a cron trigger, not by requests.** Every Worker isolate used to ask the Scheduler Durable Object whether its alarm was armed, on its first request. Isolates start often on a busy instance, so this was thousands of Durable Object requests a day (about 6,000 on one instance, roughly a fifth of its Durable Object use) for a check that rarely matters. A new hourly cron trigger makes it instead, so the alarm chain still restarts within the hour if it ever stops.
  - **Upgrade note:** in `apps/worker/wrangler.jsonc`, add `"17 * * * *"` to `triggers.crons`, as in `wrangler.example.jsonc`. Without it, the alarm is still re-armed by the two nightly crons, so a stopped chain could go up to a day before restarting.
- **Timings in every answer.** Each query's `meta` now says how it was answered (`source`: `summary`, `split` or `direct`) and what it cost (`perf`: DuckDB time, R2 reads, cache hits, files loaded, whether DuckDB had to start). Add `?direct=1` to `/api/sites/<id>/batch` or `/query` to answer straight from the events, for comparison.

### Changed

- **Unique visitors over a range are the sum of each local day's visitors** on the standard reports, as the overview already counted them. A visitor active either side of midnight on a site whose timezone isn't UTC now counts once in each day. In testing this moved totals by under 0.2%.

### Fixed

- **Google Search data for subdomains.** A site such as `blog.example.com` with no Search Console property of its own now uses the `example.com` domain property, showing only the subdomain's pages. It used to say no property was connected.

### Added

- **See the details sent with an event.** Click an event on a site's page and the Events section shows what was sent with it: the terms people searched for, the files they downloaded, the plan they signed up to. These properties were always stored, but nothing showed them, so details already recorded appear too, imported ones included.
  - **Values:** if an event has several properties, pick one. Each value has its total, unique visitors and change, and *Show all* is searchable. Click a value to filter the whole page to it, for example to see which countries searched for a term.
  - **API:** group by `event_property` for the property names, or `prop:<name>` for one property's values (for example `prop:plan`). `prop:<name>` also works as a filter; beside an `event` filter, it's about that same event.
  - **Agents:** the MCP `breakdown` tool has the `event_property` dimension and a `property` argument, and filters accept `prop:<name>`.
- **More date ranges: 24H and All.** The range picker is now Today · 24H · 7D · 30D · 90D · 12M · All.
  - **24H:** the last 24 whole hours (this hour so far included), compared with the 24 hours before. It moves on each hour in an open tab. On the overview it totals that window for every site, as Today does for the day.
  - **All:** from a site's first day with traffic (imported history included), or on the overview from the earliest of your sites'. Reports can now span up to about 10 years (was 800 days).
  - **15-minute buckets:** Today and 24H chart in 15 minutes by default, with Hourly as the other choice. Empty hours and quarter-hours now show as zero rather than being skipped.
  - **API:** the query spec takes optional `since`/`until` (unix seconds) to replace the start or end of the `from`/`to` dates, and a new `quarter_hour` grouping (up to 7 days). `/api/overview` and `/api/breakdown` take `since`/`until`/`csince`/`cuntil`.
  - **Agents:** the MCP tools take `period: "24h"`, and `timeseries` takes `grain: "quarter_hour"`.
- **Why was this day unusual?** The page now starts with **What happened** in plain words (how far off usual, which countries, sources and pages the change came from, and how much of it they explain), then **Why it was flagged** (the day against the same weekdays it was judged by, or the same hours of them for an hourly alert), the hours, and **Around it** (two weeks either side, the day itself carrying its alarm). The "where from" tables compare with the same weekdays as the headline (they used a four-week average, which an earlier busy spell could inflate), lead with the difference ("+19"), and the alert emails use the same comparison.
  - **Getting there:** click a spike, drop or outage alarm on a site's chart to open a page explaining it: the figure against the usual for that weekday, the last four weeks (or, for today's hourly alert, today's hours against a usual day), and the sources, pages and countries that moved most. A source or page opens that day filtered to it. Outages get a checklist. An hourly alert is explained hour by hour on any day, not just today: that day's hours against a usual one with the flagged hours banded, and the movers counted in just those hours. Other unusual days in its four-week chart carry an alarm too, one click from their own explanation, and a row above lists every unusual day in the selected range to step between them. On the overview, a site's badge covers the selected range (not just the last week), shows its latest unusual day and how many more there are ("Spike +2"), and opens the explanation. Hourly alerts also get their alarm on the Today and 24H charts, on the hours they flagged. It's the same analysis as the alert emails, at `/s/<site>/unusual/<day>`, from the new `GET /api/sites/:site/anomalies/:day`.
- **Today is compared fairly.** Today so far was compared with the whole of yesterday, so it always looked down until the evening. It's now compared with yesterday up to the same time of day (or the same day last year, up to the same time), to the nearest 5 minutes, in each site's own timezone. This covers the overview's cards and drill-down, a site's totals and the change columns in its sections, and the agent tools ("yesterday up to the same time (14:05)"). The chart's dashed line still shows the whole of yesterday, so you can see how the day went on.
- **Settings link on each site's page** (admins): opens Admin → Sites with that site's settings showing.
- **Version in the footer:** every page ends with the release, the commit it was built from ("modified" if built with uncommitted changes) and when it was built.
- **Block your own IP in one press.** A site's settings show the IP you're browsing from, with a button that adds it to the site's blocklist and saves, so your own visits stop counting. On IPv6 it offers your /64 network, which outlasts the daily change of address. New: `GET /api/admin/my-ip`.

- **Drill into the overview's totals.** Click any card at the top of the overview (Visitors, Pageviews, Avg. visit, Bounce rate, Events) to see what's behind it across all sites:
  - **Chart:** a full-size chart of that metric against the comparison period. Click a day (or week, on long ranges) to narrow everything below to it, compared with the matching day before.
  - **Tables:** by site with a trend line each, and by what explains the metric: events by name, pages, sources, countries or entry pages. Every column sorts. Search, pick a site, or combine the same event, source or country across sites. Counts list the biggest movers first, in the direction the total moved.
  - **Navigation:** a row opens that site already filtered to it, and the panel's address (`?k=events`) can be shared.
  - **API:** a new endpoint, `POST /api/breakdown`, answers one breakdown across all your sites in one call.
- **The dashboard updates itself.** You never need to reload to see new data.
  - **Pushed live:** a site's page keeps a WebSocket open to that site's Durable Object, which pushes the realtime panel at most every 2 seconds while events arrive. Hibernation means an idle connection costs nothing, and the page asks for a fresh snapshot after 25 quiet seconds so "visitors now" falls when traffic stops.
  - **Reports follow:** each push carries a data version. Reports that include today refresh when it moves on, the headline numbers and chart within about a minute and the sections within 5 minutes, and only while they're on screen. Past ranges never refetch.
  - **Hidden tabs:** the connection closes while the tab is hidden and catches up when you return. If it can't connect, the page polls every 10 seconds instead.
  - **Midnight:** "Today", "Last 7 days" and the other presets move on at midnight in the site's timezone in a tab left open.
- **Google Search section** on each site's page, from Search Console:
  - clicks, impressions, click-through rate and average position, with change against the comparison period and a daily chart
  - top queries, pages, countries and devices; click a query to see which pages Google showed for it
  - read live (cached at the edge for 3 hours, a day for settled ranges), following the date range and a page filter
- **Speed section**, from PageSpeed Insights and the Chrome UX Report:
  - nightly tests of each active site's home page on mobile and desktop
  - Lighthouse score with its history, lab metrics and the biggest suggested fixes
  - real Chrome visitors' Core Web Vitals (LCP, INP, CLS) against Google's thresholds, and a six-month weekly trend
  - admins can test on demand
- **Core Web Vitals measured by QWA itself** on every page view, on every site, with no Google account needed:
  - **What's measured:** INP, LCP, CLS, TTFB and FCP. For INP, the element behind the slowest interaction (e.g. `nav > button.menu-toggle`), the interaction type, and its input delay, processing and presentation times. For LCP, the element (and image file name). Only element descriptions are sent, never text.
  - **Queries:** new metrics (p75 `inp`, `lcp`, `cls`, `ttfb`, `fcp`, the three INP parts, `measured_views`) and dimensions (`inp_target`, `inp_type`, `lcp_element`).
  - **Dashboard:** the Speed section leads with real visits: p75s against Google's thresholds, the slowest interactions, and pages busiest first. It switches between mobile and desktop and follows the date range and filters.
  - **Agents:** new MCP tools `web_vitals` and `slow_interactions`; `get_summary` includes Web Vitals; the `investigate_inp` prompt starts from this data.
  - **Tracker size:** grows from about 2 KB to 3 KB gzipped.
- **Agent access (MCP)** at `/mcp`, so AI agents can read your analytics:
  - **Tokens:** personal access tokens, created under the new **Account → Agent access** page. They're read-only, can be limited to some sites, can expire, and show when they were last used. The page has setup snippets for Claude Code, Cursor and Codex.
  - **Tools:** `list_sites`, `get_summary`, `breakdown`, `timeseries`, `realtime`, `anomalies`, `search_console`, `speed`, `speed_test` (PageSpeed on any page) and `crux` (Chrome's real-user Core Web Vitals for any URL).
  - **Prompts:** `investigate_inp` and `weekly_review`.
  - **Numbers:** tools use the dashboard's own routes as the token's owner, so they always match.
  - **OAuth sign-in** for clients that "Connect", such as Claude Desktop and claude.ai custom connectors. This is the MCP authorization spec: protected-resource and authorization-server metadata, dynamic client registration, PKCE (S256), rotating refresh tokens with reuse detection, and a consent page behind your normal sign-in where you can limit the connection to some sites. Connected apps are listed under Account → Agent access, and can be disconnected there.
- **Admin → Google:** guided setup in the browser:
  - links to turn on the APIs and create the service account
  - upload its key file and paste the API key, each checked with Google before it's saved
  - grant access per site, with an *Open in Search Console* link for each and a live connected status
  - choose a different Search Console property per site, or turn it off
- Credentials can also be set as the Worker secrets `GOOGLE_SERVICE_ACCOUNT` and `GOOGLE_API_KEY`, which take precedence.
- **AGENTS.md:** a deployment runbook for AI coding agents, now the recommended way to deploy. It covers:
  - the Cloudflare API token's permissions
  - every step with a check
  - the points where the agent must ask the person
  - Access setup through the API
  - cost brakes, alert emails and Google data (including a `gcloud` route)
- `CLAUDE.md` points Claude Code at `AGENTS.md`.
- **Admin → Sites → Install: "Copy prompt for your agent".** A prompt for the site's coding agent that adds or updates the snippet in the right place for the framework (Next.js, Astro, WordPress, static generators…). It also handles a Content-Security-Policy, replaces an old Plausible tag when the site is migrating, offers custom events, and verifies events arrive.

### Changed

- **The hourly jobs run on a Durable Object alarm instead of a cron trigger.** These are the "so far today" anomaly check and the overnight PageSpeed tests.
  - The hourly cron added in 0.2.0 never fired on our production account, while the nightly crons on the same Worker ran normally.
  - The new `Scheduler` Durable Object books its next run each time it runs, and the Worker re-arms it if it ever stops.
  - Admin → Alerts shows when the hourly check last ran.
- **Hourly alert emails chart the hours that matter.** Instead of four weeks of daily totals, where a partial "today" looked small, they show today's visits hour by hour beside a usual day for that weekday, with the hours that set off the alert in red. Their "How this was spotted" note now describes the hourly check, not the nightly one.
- **The hourly check also catches bursts:** 4× the usual for the last three hours, at least 200 extra visits, and the same strength threshold.
  - Until now it only compared the day so far, which dilutes a sharp rise. On issinfo.net, a pass of the ISS sent Melbourne's searchers to the site and produced 10.7× the usual visits in three hours. The day as a whole was only 2.9×.
  - Tested against 30 days of all 22 sites, it adds about one alert a month.
- **"Today" is live everywhere.** Site pages, breakdowns and agent tools include events from the last few minutes, not only what's been written to storage, which happens every 5 minutes. For ranges reaching today, the site's Durable Object hands the query Worker fresh copies of its not-yet-written day files, rebuilt at most every 5 seconds, which replace the stored copies for that query.
- **Line charts scale to what's drawn.** With a partial "today", the comparison line is only drawn as far as today goes, and its later values (e.g. a busy evening yesterday) no longer stretch the axis.
- **Realtime layout:** the visitors-per-minute bars fill the space beside the live lists, and live list rows inset their text like table rows.
- **Tracker badges reflect the last 48 hours** instead of 14 days. "QWA + Plausible" becomes "QWA tracker" two days after the last event from the old Plausible script. While a few still arrive (e.g. from cached pages), the site card and Admin → Sites say when the last one came.
- **Tracker badge on each site's page** (admins): next to the timezone, it shows whether events are arriving through the QWA tracker, the Plausible script, or both, with the same 48-hour rule and "last seen" tooltip as the site cards.
- **Faster, cheaper report loading:**
  - **Batched queries:** a site's page sends its reports' queries together, one request per moment rather than one per report (about 26 requests became 7). The server checks sign-in once, fetches the Durable Object's live data once, and streams each answer back as soon as it's ready.
  - **Cached answers:** the query Worker keeps answers in memory, keyed by the query and every file it reads (R2 ETags and a tag for the live data). An answer is reused until the data behind it changes, and never served stale. The browser also keeps answers for past ranges for good.
  - **Fewer D1 round trips:** signed-in users and their site grants are cached for 30 seconds per Worker isolate, and the "last seen" write no longer holds up the response. Changes to users apply at once in the isolate that made them and within 30 seconds elsewhere.
  - **Shared map data:** the Geography country table reuses the map's query.
- **Smaller, faster dashboard:**
  - **Code splitting:** the first page load fetches about 96 KB gzipped instead of 169 KB. The site page, Admin, Account and the Google sections load their code when first opened.
  - **Precomputed map:** the world map's shapes are projected at build time (`npm run map -w apps/web`) instead of in the browser on every load.
  - **Asset caching:** hashed assets are served `immutable`, so browsers never re-check them.
- **The overview and Admin poll less.** The overview's D1 reads run in parallel, and closed days' totals are reused for 5 minutes, so each 30-second poll only asks the sites for today. Admin → Sites checks every site every 30 seconds instead of 15, and catches up when you switch back to the tab.
- The top bar and section bar line up with the page's content column on wide screens.
- The accent colour picker moved from the top bar to the Admin page.
- PageSpeed tests are spread over 02:10–07:10 UTC, six sites per hour, so no single run is long. A failed test is retried once, and one strategy failing no longer loses the other.

### Upgrade notes

- **Apply migration `0011_daily_dims`** (the daily summaries), then deploy both Workers (`npm run deploy`).
- **Summaries build themselves.** The hourly job summarises about 12 site-months per run, oldest first, so a long history takes a few hours; until a site is done its reports are answered from the events as before. To build them at once, an admin can `POST /api/admin/summarise?months=24` (repeat until it answers `"done": true`).
- **Changing a site's timezone** rebuilds its summaries over the following hours.
- **Add the Scheduler to `apps/worker/wrangler.jsonc`** (see `wrangler.example.jsonc`). Add `{ "name": "SCHEDULER", "class_name": "Scheduler" }` to `durable_objects.bindings`, add `{ "tag": "v2", "new_sqlite_classes": ["Scheduler"] }` to `migrations`, and remove `"10 * * * *"` from `triggers.crons`.
- Apply migrations `0007_google` (adds `sites.gsc_property` and the `speed_runs` table), `0008_settings` (credentials saved from the dashboard), `0009_api_tokens` and `0010_oauth`.
- **Live updates need nothing new in Cloudflare.** The WebSocket (`/api/sites/<id>/live`) is a dashboard path, behind the same Access application. Deploy both Workers together with `npm run deploy`, which deploys the query Worker first.
- **Deploy both Workers** (`npm run deploy`): the query Worker reads the new Web Vitals columns. Older Parquet files keep working as they are.
- **Add `<hostname>/mcp`, `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, `/oauth/register` and `/oauth/token` to the public-paths (bypass) Access application,** and the `MCP_LIMITER` rate-limit binding from `wrangler.example.jsonc`.

### Fixed

- **Realtime bar chart:** the per-minute bars now scroll along once a minute instead of reshuffling every 10 seconds. Buckets start on whole clock minutes (they slid with the current second), the chart keeps a fixed height rather than following the lists beside it, and its scale changes in steps of at most 25%, so the tallest bar always fills most of the height.
- **Hourly alert emails:** the "where from" tables for a three-hour burst or drop now count just those three hours against the usual for them (they counted the whole day so far).
- **Chart alarms** each open their own day. Several anomalies on one point (a week or month), or on neighbouring days, drew alarms on top of each other, so a click could open a different day from the one you meant. Now there's one alarm per point (the most unusual), and alarms that would overlap are lifted clear of each other.
- **Section links** on a site's page land on the section, just below the header, however tall the header has wrapped and as sections load on the way.

## [0.2.0] - 2026-10-09

### Added
- **Anomaly alerts.**
  - **Nightly check:** each site's visitors are compared with the same weekday over the previous six weeks. Spikes, drops and possible outages (a busy site suddenly getting almost no visits) are flagged, and a run of unusual days counts once. The thresholds were calibrated on real sites to give about two alerts a week across 22 sites.
  - **Hourly "so far today" check:** at 10 past each hour, the day so far is compared with the same time on those weekdays. It also checks for a tracker that has gone quiet for three normally busy hours, so most alerts arrive within the hour. It uses stricter thresholds, alerts at most once per site per day, and the nightly check doesn't repeat what it already sent.
  - **On the dashboard:** an alarm icon on the site chart, with the reason in the tooltip, and a Spike/Drop/Outage tag on site cards.
- **Alert emails through Cloudflare Email Sending.** Each email covers:
  - visitors against the usual for that weekday, and a four-week bar chart that renders in Gmail and Outlook
  - the baseline weekdays and the day's other metrics
  - the sources, pages and countries that drove the change, or a what-to-check list for a possible outage
- **Choosing who gets alerts:** an Alerts bell on each site page. Admins also get an Admin → Alerts panel with an "every site" switch, a site checklist, a test email built from real data, and a "check now" button.
- **Cost brakes.**
  - A daily event limit per site (default 3,000,000; set in Admin → Sites → Settings, 0 = none). Past it, recording pauses until midnight UTC, admins get an email, and the dashboard says so. Further events are dropped before they reach storage.
  - `INGEST_PAUSED` emergency stop.
  - Docs for an edge rate-limit rule and billing alerts.
- **Moving to a new hostname without breaking snippets:** `APP_HOST` and `LEGACY_APP_HOSTS`. Old hostnames keep serving `/t.js` and `/e`, and redirect everything else, keeping the path.
- **Site switcher:** the site name on the site page and in the header is a searchable dropdown.
- **Overview:**
  - compact totals with sparklines beside the heading
  - a larger live chart where hovering a minute shows which sites made it up
- **Look and feel:**
  - card look by default, with the flat grid kept as an option
  - brighter in-row table bars
  - loading indicators with elapsed time
- `npm run demo`: a local demo with eight synthetic sites, about 13 months of history and live traffic. Screenshots are generated from it.

### Changed
- **Fewer storage writes per event** (the main cost at scale):
  - the events table no longer uses `AUTOINCREMENT`, rebuilt once per site automatically
  - daily per-tracker counts are recomputed from stored events at each flush instead of updated on every event
  - "day needs rewriting" markers are written once per flush
- **Logging:** the main Worker no longer writes Cloudflare's automatic per-request log line. Every error and warning is still kept.
- **Plausible-compat docs and the installation check** work with any old or new dashboard hostname.

### Fixed
- **Live "visitors per minute" bars were mostly empty:** fractional minute buckets were being dropped.
- **Dashboard queries could fail in bursts with "the Workers runtime canceled this request because it detected that your Worker's code had hung".** A query cut off by its caller (e.g. a closed tab) left DuckDB waiting forever, and every query queued behind it was cancelled. Queries now always run to completion (`waitUntil`). Waiting is done on each request's own timer, and a stuck query lock is reset after 55 seconds.
- **While a new date range loaded,** tiles and tables briefly compared old results with new ones, and the chart drew old buckets with new labels.
- The chart's y-axis no longer mixes number formats ("10k" next to "7,500").

### Upgrade notes
- **Apply migrations 0003–0006.**
- **For alert emails:**
  - Onboard a domain or subdomain in Cloudflare Email Sending.
  - Add `"send_email": [{ "name": "EMAIL" }]` and set `ALERT_FROM`, plus optionally `ALERT_REPLY_TO` and `APP_HOST`, in `apps/worker/wrangler.jsonc`.
  - Then use Admin → Alerts → Send me a test email.
- **Add the hourly cron** `"10 * * * *"` to `triggers.crons` (see `wrangler.example.jsonc`).
- **Logging (optional):** to stop the per-request log line, set `observability.logs.invocation_logs` to `false` (also in the example config).

## [0.1.0] - 2026-10-08

First public release.

- **Tracking and ingestion:**
  - cookieless tracking with a daily-rotating salted visitor hash
  - a 2 KB tracker (`/t.js`, `/e`) with custom events, outbound links, file downloads and engagement
- **Storage and queries:**
  - per-site Durable Objects for sessions and realtime
  - Parquet in R2 with monthly compaction
  - DuckDB-WASM queries in a separate Worker
- **Dashboard:**
  - an all-sites overview and a detailed per-site page with filters, comparisons, realtime map, sources, pages, campaigns, events, devices, geography, heatmap and day by day
- **Access and sharing:**
  - Cloudflare Access sign-in with per-site sharing
- **Migration from Plausible:**
  - Plausible-compatible ingestion, with mirror and passthrough modes
  - history import from Plausible CE
- **Docs:**
  - deployment, architecture and migration guides

[0.2.0]: https://github.com/Zesty0wl/quick-web-analytics/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Zesty0wl/quick-web-analytics/releases/tag/v0.1.0
