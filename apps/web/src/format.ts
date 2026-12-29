import { propName, type Dimension, type Metric, type NamedDimension } from "@qwa/shared";

const compactFmt = new Intl.NumberFormat("en-GB", { notation: "compact", maximumFractionDigits: 1 });
const wholeFmt = new Intl.NumberFormat("en-GB");

export const compact = (n: number) => (Math.abs(n) >= 10_000 ? compactFmt.format(n) : wholeFmt.format(Math.round(n)));
export const whole = (n: number) => wholeFmt.format(Math.round(n));

export function duration(seconds: number): string {
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

export function metricValue(metric: Metric, v: number | string | null | undefined, opts: { compact?: boolean } = {}): string {
  const n = Number(v ?? 0);
  switch (metric) {
    case "bounce_rate":
    case "scroll_depth":
      return `${Math.round(n)}%`;
    case "visit_duration":
    case "time_on_page":
      return duration(n);
    case "views_per_visit":
      return n.toFixed(2);
    case "inp":
    case "lcp":
    case "ttfb":
    case "fcp":
    case "inp_delay":
    case "inp_processing":
    case "inp_presentation":
      if (v === null || v === undefined) return "–";
      return n < 1000 ? `${Math.round(n)} ms` : `${(n / 1000).toFixed(1)} s`;
    case "cls":
      return v === null || v === undefined ? "–" : n.toFixed(2);
    default:
      return opts.compact ? compact(n) : whole(n);
  }
}

export const METRIC_LABELS: Record<Metric, string> = {
  visitors: "Visitors",
  visits: "Visits",
  pageviews: "Pageviews",
  views_per_visit: "Views per visit",
  bounce_rate: "Bounce rate",
  visit_duration: "Visit duration",
  events: "Events",
  scroll_depth: "Scroll depth",
  time_on_page: "Time on page",
  inp: "INP",
  lcp: "LCP",
  cls: "CLS",
  ttfb: "TTFB",
  fcp: "FCP",
  inp_delay: "Input delay",
  inp_processing: "Processing",
  inp_presentation: "Presentation delay",
  measured_views: "Measured views",
};

const DIMENSION_LABELS: Record<NamedDimension, string> = {
  source: "Source", channel: "Channel", referrer: "Referrer",
  utm_source: "UTM source", utm_medium: "UTM medium", utm_campaign: "UTM campaign", utm_content: "UTM content", utm_term: "UTM term",
  country: "Country", region: "Region", city: "City",
  browser: "Browser", browser_version: "Browser version", os: "OS", os_version: "OS version", device: "Device",
  entry_page: "Entry page", exit_page: "Exit page", hostname: "Hostname", page: "Page", event: "Event", event_property: "Event property",
  inp_target: "Slow interaction on", inp_type: "Interaction", lcp_element: "LCP element",
};
/** What to call a dimension: event properties go by the name they were sent with. */
export const dimensionLabel = (d: Dimension): string => propName(d) ?? DIMENSION_LABELS[d as NamedDimension] ?? d;

/** For these metrics a decrease is good news. */
export const LOWER_IS_BETTER = new Set<Metric>(["bounce_rate", "inp", "lcp", "cls", "ttfb", "fcp", "inp_delay", "inp_processing", "inp_presentation"]);

export function change(current: number, previous: number): number | null {
  if (!previous) return current ? null : 0;
  return ((current - previous) / previous) * 100;
}

// ---- countries ----
const regionNames = (() => {
  try {
    return new Intl.DisplayNames(["en-GB"], { type: "region" });
  } catch {
    return null;
  }
})();

export function flag(cc: string): string {
  if (!/^[A-Z]{2}$/.test(cc)) return "🌐";
  return String.fromCodePoint(...[...cc].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

export function countryName(cc: string): string {
  if (!cc) return "Unknown";
  try {
    return regionNames?.of(cc) ?? cc;
  } catch {
    return cc;
  }
}

/** Human label for a breakdown value. */
export function displayValue(dim: Dimension, value: string): string {
  if (!value) return dim === "source" || dim === "referrer" ? "Direct / none" : dim.startsWith("utm_") ? "(not set)" : "Unknown";
  if (dim === "country") return countryName(value);
  return value;
}

/** A link to the live thing a value refers to, if there is one. */
export function liveUrl(dim: Dimension, value: string, siteDomain: string): string | null {
  if (!value) return null;
  if (dim === "page" || dim === "entry_page" || dim === "exit_page") {
    return value.startsWith("/") ? `https://${siteDomain}${value}` : null;
  }
  if (dim === "hostname") return `https://${value}`;
  if (dim === "referrer") return `https://${value}`;
  if (propName(dim) !== null) return /^https?:\/\/\S+$/i.test(value) ? value : null;
  if (dim === "source" && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(value)) return `https://${value}`;
  return null;
}

/**
 * Which tracker a site is using, from when each front door last sent an event. Both count as current for 48 hours,
 * so the badge reads "QWA tracker" two days after the last old-Plausible-script event, not a fortnight.
 */
export function trackerState(s: { qwa14d?: number; plausible14d?: number; qwaLastAt?: number | null; plausibleLastAt?: number | null }): {
  label: string; qwaOnly: boolean; plausibleNote: string | null;
} {
  const now = Date.now() / 1000;
  const RECENT = 48 * 3600;
  const q = s.qwaLastAt ?? null, p = s.plausibleLastAt ?? null;
  const qRecent = q !== null && now - q < RECENT, pRecent = p !== null && now - p < RECENT;
  // Plausible seen in the last fortnight: worth a "last seen" note while a migration settles.
  const plausibleNote = p !== null && now - p < 14 * 86_400 ? `Plausible script last seen ${ago(p)}` : null;
  if (qRecent && pRecent) return { label: "QWA + Plausible", qwaOnly: false, plausibleNote };
  if (qRecent) return { label: "QWA tracker", qwaOnly: true, plausibleNote };
  if (pRecent) return { label: "Plausible script", qwaOnly: false, plausibleNote };
  // Quiet for two days: name whichever sent the last event.
  if (q !== null || p !== null) return (q ?? 0) >= (p ?? 0) ? { label: "QWA tracker", qwaOnly: true, plausibleNote } : { label: "Plausible script", qwaOnly: false, plausibleNote };
  return { label: "No recent events", qwaOnly: false, plausibleNote: null };
}

export function ago(ts: number | null | undefined): string {
  if (!ts) return "never";
  const s = Math.max(0, Math.round(Date.now() / 1000 - ts));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} days ago`;
}

/** "Visitors 3.1× the usual Tuesday (2,410 vs about 780)", matching the alert emails. */
export function describeAnomaly(a: { day: string; kind: "spike" | "drop" | "outage"; value: number; expected: number; metric?: string; detail?: { hour: number; window: string } | null }): string {
  const weekday = new Date(`${a.day}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" });
  if (a.metric === "intraday" && a.detail) {
    const h = (x: number) => `${String(((x % 24) + 24) % 24).padStart(2, "0")}:00`;
    if (a.detail.window === "last3h" && a.kind === "spike") {
      return `A burst: ${whole(a.value)} visits between ${h(a.detail.hour - 3)} and ${h(a.detail.hour)}, ${(a.expected ? a.value / a.expected : 0).toFixed(1)}× a usual ${weekday} for those hours (about ${whole(a.expected)})`;
    }
    if (a.detail.window === "last3h") return `${a.value === 0 ? "No visits" : `Only ${whole(a.value)} visits`} between ${h(a.detail.hour - 3)} and ${h(a.detail.hour)}, against about ${whole(a.expected)} on a usual ${weekday}. Is the tracker still installed?`;
    const ratio = a.expected ? a.value / a.expected : 0;
    return `So far today (to ${h(a.detail.hour)}): ${whole(a.value)} visits, ${a.kind === "spike" ? (ratio >= 2 ? `${ratio.toFixed(1)}×` : `+${Math.round((ratio - 1) * 100)}% on`) : `${Math.round((1 - ratio) * 100)}% below`} a usual ${weekday} by then (about ${whole(a.expected)})`;
  }
  if (a.kind === "outage") return `Almost no visitors (${whole(a.value)}) on a ${weekday} that usually has about ${whole(a.expected)}. Is the tracker still installed?`;
  if (a.kind === "spike") {
    const ratio = a.expected ? a.value / a.expected : 0;
    return `Visitors ${ratio >= 2 ? `${ratio.toFixed(1)}×` : `+${Math.round((ratio - 1) * 100)}% on`} the usual ${weekday} (${whole(a.value)} vs about ${whole(a.expected)})`;
  }
  return `Visitors ${Math.round((1 - a.value / Math.max(1, a.expected)) * 100)}% below the usual ${weekday} (${whole(a.value)} vs about ${whole(a.expected)})`;
}

export const ANOMALY_LABEL = { spike: "Unusual spike", drop: "Unusual drop", outage: "Possible outage" } as const;
