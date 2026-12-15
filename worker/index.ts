import { Hono } from "hono";
import type {
  AlertsResponse,
  ConceptDetail,
  ConceptsResponse,
  Editor,
  InsightsResponse,
  LaunchesResponse,
  CopyRow,
  MetaResponse,
  PodRow,
  FrequencyTrendResponse,
  PodsResponse,
  PostDetail,
  RankingsResponse,
  SortKey,
  SuggestionsResponse,
  TrendGrain,
  TrendsResponse,
} from "../shared/api.ts";
import { OFF_STATUSES, ZERO_TOTALS, addTotals, countTiers, cpa, ctr, dailyFrequency, funnelBand, hitRate, isHit, roas, type Totals } from "../shared/metrics.ts";
import { DEFAULT_ATTRIBUTION, type AttributionSettings } from "../shared/attribution.ts";
import { creditsPod, GROUPS } from "../shared/taxonomy.ts";
import { accessConfigured, accessMiddleware, internalReadHeaders } from "./access.ts";
import { bumpVersion, setDeployedVersion, cachedResponse, cacheResponse, dataVersion, memoize, readSnapshot, writeSnapshot } from "./cache.ts";
import type { AppEnv, Env } from "./env.ts";
import { loadAlerts, loadSuggestions } from "./alerts.ts";
import { atria } from "./atria.ts";
import { report, reports } from "./report.ts";
import { calls, isMediaBuyer } from "./calls.ts";
import { editing } from "./editing.ts";
import { connection, setWarmUp, sync } from "./meta/routes.ts";
import { adPreview, PREVIEW_FORMATS, type PreviewFormat } from "./meta/preview.ts";
import { runSync, utcDay } from "./meta/sync.ts";
import { loadHitCreatives } from "./hitsoff.ts";
import { baseline, INSIGHT_DIMENSIONS, insightRows, MATRIX_DIMENSIONS, matrix, overview, valuesOf } from "./insights.ts";
import { isPromoCampaign } from "../shared/concepts.ts";
import { daysBetween, getLatestDate, getTargets, loadConcepts, loadPostRangeTotals, loadPosts, loadPromoAds, loadPromoPosts, untaggedSpend, shiftDay, toTotals, TOTALS_SQL } from "./queries.ts";
import { loadCoverage } from "./coverage.ts";
import { loadBfcm } from "./bfcm.ts";
import { analysis, analyzeNew } from "./analysis.ts";
import { loadAddedPods, parseMembers } from "./pods.ts";
import { ensureAttributed } from "./rules.ts";
import { loadPersonas } from "./personas.ts";
import { canEditWith, loadEditAccess } from "./roles.ts";

const app = new Hono<AppEnv>().basePath("/api");

app.use("*", accessMiddleware);

// Read routes are served from memory until the data changes; any successful write marks the
// data as changed. Connection, sync and ingest routes are never cached. See worker/cache.ts.
// Ad previews are fetched from Meta each time: their links expire.
const UNCACHED = /^\/api\/((connection|sync|ingest)(\/|$)|posts\/[^/]+\/preview$)/;
// Syncs and ingest pushes mark changes themselves, only when they wrote rows.
const SELF_BUMPING = /^\/api\/(sync|ingest)(\/|$)/;
app.use("*", async (c, next) => {
  const path = new URL(c.req.url).pathname;
  setDeployedVersion(c.env.CF_VERSION_METADATA?.id);
  // Pods added in Settings, for name matching and validation in this request.
  await loadAddedPods(c.env.DB);
  // After a deploy that changed how ads are credited, re-credit once before answering.
  if (c.req.method === "GET" && !UNCACHED.test(path)) await ensureAttributed(c.env.DB);
  if (c.req.method !== "GET") {
    await next();
    if (c.res.status < 400 && !SELF_BUMPING.test(path)) await bumpVersion(c.env.DB).catch(() => undefined);
    return;
  }
  if (UNCACHED.test(path)) return next();
  // /meta includes who is signed in and the latest sync's status, so both go into its key.
  const extra =
    path === "/api/meta"
      ? `${c.get("userEmail") ?? ""}|${
          (await c.env.DB.prepare("SELECT id || ':' || status AS s FROM sync_runs ORDER BY id DESC LIMIT 1").first<{ s: string }>())?.s ?? ""
        }`
      : "";
  const version = await dataVersion(c.env.DB);
  const url = new URL(c.req.url);
  // Keyed by the deployed version too: a deploy that changes a response's shape must not serve the old one.
  const stored = `resp:${c.env.CF_VERSION_METADATA?.id ?? ""}|${url.pathname}${url.search}|${extra}`;
  const key = `${version}|${stored}`;
  const json = { "Content-Type": "application/json; charset=UTF-8" };
  const hit = cachedResponse(key);
  if (hit !== undefined) return c.body(hit, 200, { ...json, "X-Cache": "hit" });
  // Another isolate may already have computed it for this data version (1 row read).
  const shared = await readSnapshot(c.env.DB, stored, version);
  if (shared !== undefined) {
    cacheResponse(key, shared);
    return c.body(shared, 200, { ...json, "X-Cache": "stored" });
  }
  await next();
  if (c.res.status === 200) {
    const body = await c.res.clone().text();
    cacheResponse(key, body);
    await writeSnapshot(c.env.DB, stored, version, body);
  }
});
app.route("/connection", connection);
app.route("/sync", sync);
app.route("/ingest/atria", atria);
app.route("/ingest/report", report);

const DAY = /^\d{4}-\d{2}-\d{2}$/;

const groupOrder = (id: string) => {
  const i = GROUPS.findIndex((g) => g.id === id);
  return i < 0 ? GROUPS.length : i;
};

/** Resolves ?range=week|month|all|custom&from=&to= against the latest synced day. */
async function resolveRange(db: D1Database, q: (k: string) => string | undefined) {
  const latest = (await getLatestDate(db)) ?? new Date().toISOString().slice(0, 10);
  const range = q("range") ?? "month";
  if (range === "custom") {
    const from = q("from");
    const to = q("to");
    if (!from || !to || !DAY.test(from) || !DAY.test(to) || from > to) return null;
    return { from, to };
  }
  if (range === "week") return { from: shiftDay(latest, -6), to: latest };
  if (range === "14d") return { from: shiftDay(latest, -13), to: latest };
  if (range === "mtd") return { from: `${latest.slice(0, 7)}-01`, to: latest };
  if (range === "all") return { from: "2000-01-01", to: latest };
  return { from: shiftDay(latest, -29), to: latest };
}

const SORTERS: Record<SortKey, (t: Totals) => number | null> = {
  spend: (t) => t.spendCents,
  purchases: (t) => t.purchases,
  roas,
  ctr,
  // Lower CPA is better, so negate it to keep "descending = best first".
  cpa: (t) => {
    const v = cpa(t);
    return v == null ? null : -v;
  },
  // Lowest frequency first: the most new eyeballs (owner, Oct 29).
  freq: (t) => {
    const v = dailyFrequency(t);
    return v == null ? null : -v;
  },
};

app.get("/meta", async (c) => {
  const db = c.env.DB;
  const [targets, latestDate, lastRun, pods, live, conn, attr, detected, editors, untagged, personas, editAccess] = await Promise.all([
    getTargets(db),
    getLatestDate(db),
    db
      .prepare("SELECT source, finished_at, status, message FROM sync_runs ORDER BY id DESC LIMIT 1")
      .first<{ source: string; finished_at: string | null; status: string; message: string | null }>(),
    db
      .prepare("SELECT id, code, name, color, kind, prefix, slot, inhouse, members, active, left_on FROM pods ORDER BY kind DESC, name")
      .all<Omit<MetaResponse["pods"][number], "inhouse" | "members" | "active" | "leftOn"> & { inhouse: number; members: string | null; active: number; left_on: string | null }>()
      .then((r) => ({
        results: r.results.map(({ left_on, ...p }) => ({
          ...p,
          inhouse: Number(p.inhouse) === 1,
          members: parseMembers(p.members),
          active: Number(p.active) !== 0,
          leftOn: left_on,
        })),
      })),
    db.prepare("SELECT 1 AS x FROM sync_runs WHERE source = 'meta' AND status = 'ok' LIMIT 1").first(),
    db.prepare("SELECT expires_at FROM meta_connections WHERE id = 1").first<{ expires_at: string | null }>(),
    db.prepare("SELECT value FROM settings WHERE key = 'attribution'").first<{ value: string }>(),
    db.prepare("SELECT value FROM settings WHERE key = 'pods_start_detected'").first<{ value: string }>(),
    db.prepare("SELECT id, name, pod_id AS podId FROM editors ORDER BY name").all<Editor>(),
    getLatestDate(db).then((l) => (l ? untaggedSpend(db, shiftDay(l, -29), l) : { posts: 0, spendCents: 0, promoCents: 0 })),
    loadPersonas(db),
    loadEditAccess(db),
  ]);
  const tz = await db.prepare("SELECT value FROM settings WHERE key = 'account_timezone'").first<{ value: string }>();
  const attribution = { ...DEFAULT_ATTRIBUTION, ...(attr ? (JSON.parse(attr.value) as Partial<AttributionSettings>) : {}) };
  const body: MetaResponse = {
    dataMode: live ? "live" : "sample",
    connectionExpiresInDays: conn?.expires_at && !c.env.META_SYSTEM_TOKEN ? Math.floor((Date.parse(conn.expires_at) - Date.now()) / 86_400_000) : null,
    accessProtected: accessConfigured(c.env),
    accountTimezone: tz?.value ?? null,
    lastSync: lastRun ? { source: lastRun.source, finishedAt: lastRun.finished_at, status: lastRun.status, message: lastRun.message } : null,
    latestDate,
    targets,
    // Always Harris, Dhia, Shameer, Ali, then the agency.
    pods: [...pods.results].sort((a, b) => groupOrder(a.id) - groupOrder(b.id)),
    attribution: {
      agencyPrefixes: attribution.agencyPrefixes,
      podsStartDate: attribution.podsStartDate ?? (detected ? (JSON.parse(detected.value) as string | null) : null),
      detected: !attribution.podsStartDate,
    },
    editors: editors.results,
    canEdit: canEditWith(c.env, c.get("userEmail"), editAccess),
    viewer: c.get("userEmail"),
    isMediaBuyer: isMediaBuyer(c.env, c.get("userEmail")),
    // The list itself is for editors only.
    editAccess: canEditWith(c.env, c.get("userEmail"), editAccess) ? editAccess : [],
    needsTagging: untagged.posts,
    promoUncreditedCents: untagged.promoCents,
    personas,
  };
  return c.json(body);
});

app.get("/alerts", async (c) => {
  const body: AlertsResponse = await loadAlerts(c.env.DB);
  return c.json(body);
});

/** Likely pods for unassigned posts. Never applied automatically. */
app.get("/suggestions", async (c) => {
  const editors = await c.env.DB.prepare("SELECT id, name, pod_id AS podId FROM editors ORDER BY name").all<Editor>();
  const body: SuggestionsResponse = { suggestions: await loadSuggestions(c.env.DB, editors.results) };
  return c.json(body);
});

app.get("/rankings", async (c) => {
  const range = await resolveRange(c.env.DB, (k) => c.req.query(k));
  if (!range) return c.json({ error: "Invalid custom date range" }, 400);
  const sort = (c.req.query("sort") ?? "spend") as SortKey;
  const sorter = SORTERS[sort] ?? SORTERS.spend;
  const pod = c.req.query("pod") ?? "all";
  const status = c.req.query("status") ?? "all";
  const search = (c.req.query("q") ?? "").trim().toLowerCase();
  const limit = Math.min(Number(c.req.query("limit") ?? 500) || 500, 2000);

  // ?launched=2w: posts first launched since Monday of last week (as the Dashboard's "New in the last
  // 2 weeks"); ?launched=1w: in the last 7 days. Their numbers from then on.
  const launched = c.req.query("launched");
  if (launched === "2w") {
    const day = new Date(`${range.to}T00:00:00Z`).getUTCDay();
    range.from = shiftDay(range.to, -((day + 6) % 7) - 7);
  } else if (launched === "1w") range.from = shiftDay(range.to, -6);
  // Ad Swipe's campaigns (?campaigns=a,b), read below.
  const campaigns = (c.req.query("campaigns") ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  // BFCM ads show only on the BFCM page and Ad Swipe's BFCM deck (owner, Nov 25): everywhere else the list
  // leaves out copies in promo campaigns, and posts that ran only there.
  const withPromo = campaigns.some((k) => k.includes("promo"));
  let items = await loadPosts(c.env.DB, range.from, range.to, { noPromo: !withPromo });
  if (launched === "1w" || launched === "2w") items = items.filter((p) => p.firstSpend != null && p.firstSpend >= range.from);
  // All time starts at the first day anything spent, not 2000-01-01.
  const firstDay = items.reduce((min, p) => (p.firstSpend && p.firstSpend < min ? p.firstSpend : min), range.to);
  const minDays = daysBetween(firstDay > range.from ? firstDay : range.from, range.to) + 1;
  if (status === "hits_off") {
    // Every winner that no longer runs anywhere, whatever the range spent (its test post, with the hit badge).
    const latest = await getLatestDate(c.env.DB);
    const off = latest ? (await loadHitCreatives(c.env.DB, await loadConcepts(c.env.DB), latest)).filter((h) => h.offEverywhere) : [];
    const ids = new Set(off.flatMap((h) => h.testPosts));
    items = items.filter((p) => ids.has(p.postId));
  } else items = items.filter((p) => p.totals.spendCents > 0);
  if (pod === "unassigned") {
    // Promo-only posts (BFCM) are never credited to a pod, so they don't need one (owner, Nov 10).
    const promo = await loadPromoPosts(c.env.DB);
    items = items.filter((p) => !p.assignment.podId && !promo.has(p.postId));
  }
  else if (pod === "inhouse") {
    // The in-house pods: those ticked "In-house" in Settings (not the agency or partners like Trybe).
    const { results } = await c.env.DB.prepare("SELECT id FROM pods WHERE kind = 'pod' AND inhouse = 1").all<{ id: string }>();
    const inhouse = new Set(results.map((r) => r.id));
    items = items.filter((p) => p.assignment.podId != null && inhouse.has(p.assignment.podId));
  }
  else if (pod !== "all") items = items.filter((p) => creditsPod(p.assignment, pod));
  const format = c.req.query("format");
  const angle = c.req.query("angle");
  if (format) items = items.filter((p) => p.assignment.format === format);
  // Ad Swipe's Statics / Videos.
  const media = c.req.query("media");
  if (media === "image" || media === "video") items = items.filter((p) => p.mediaType === media);
  if (angle) items = items.filter((p) => p.assignment.angle === angle);
  // Ad Swipe's campaigns (?campaigns=a,b): posts with a copy in a campaign whose name contains one of
  // them (any case); with status=active, an active copy there (owner, Nov 4).
  if (campaigns.length) {
    const { results } = await c.env.DB.prepare("SELECT post_id, campaign_name, status FROM ads WHERE campaign_name IS NOT NULL").all<{
      post_id: string;
      campaign_name: string;
      status: string;
    }>();
    const there = new Set<string>();
    for (const r of results)
      if ((status !== "active" || r.status === "ACTIVE") && campaigns.some((k) => r.campaign_name.toLowerCase().includes(k))) there.add(r.post_id);
    items = items.filter((p) => there.has(p.postId));
  }
  if (status === "active") items = items.filter((p) => p.active);
  if (status === "paused") items = items.filter((p) => !p.active);
  if (status === "fatigued") items = items.filter((p) => p.fatigue);
  if (status === "hits") items = items.filter((p) => isHit(p.hit));
  if (status === "scaling") items = items.filter((p) => p.scaling);
  if (search)
    items = items.filter((p) => [p.name, p.assignment.editorName, p.assignment.angle, p.assignment.format].some((s) => s?.toLowerCase().includes(search)));

  // Purchases and the ratios rank only posts with enough spend for the range (Settings → Targets), unless ?all=1;
  // the turned-off-hits list keeps every hit.
  let minSpendCents: number | null = null;
  let belowMin = 0;
  if (sort !== "spend" && status !== "hits_off" && c.req.query("all") !== "1") {
    minSpendCents = Math.round((await getTargets(c.env.DB)).rankMinSpendPerDay * 100 * minDays);
    const before = items.length;
    items = items.filter((p) => p.totals.spendCents >= minSpendCents!);
    belowMin = before - items.length;
  }

  // Posts with no value for the sort metric (e.g. CPA with 0 purchases) go last.
  items.sort((a, b) => {
    const va = sorter(a.totals);
    const vb = sorter(b.totals);
    if (va == null && vb == null) return b.totals.spendCents - a.totals.spendCents;
    if (va == null) return 1;
    if (vb == null) return -1;
    return vb - va || b.totals.spendCents - a.totals.spendCents;
  });

  // The whole account in the range, BFCM included: the Dashboard's Spend / Purchases / CPA / ROAS tiles.
  const accountTotals = [...(await loadPostRangeTotals(c.env.DB, range.from, range.to)).values()].reduce(addTotals, ZERO_TOTALS);
  const body: RankingsResponse = {
    ...range,
    totals: items.reduce((acc, p) => addTotals(acc, p.totals), ZERO_TOTALS),
    accountTotals,
    count: items.length,
    items: items.slice(0, limit),
    minSpendCents,
    belowMin,
    minDays,
  };
  return c.json(body);
});

/** The BFCM page: the promo campaign's ads, day by day (worker/bfcm.ts). */
app.get("/bfcm", async (c) => c.json(await loadBfcm(c.env.DB)));

/** Meta's preview of one of the post's ads, for the play button (?format=, default Facebook feed). */
app.get("/posts/:id/preview", async (c) => {
  const asked = c.req.query("format") as PreviewFormat | undefined;
  const format: PreviewFormat = asked && PREVIEW_FORMATS.includes(asked) ? asked : "MOBILE_FEED_STANDARD";
  const res = await adPreview(c.env, c.env.DB, c.req.param("id"), format);
  return "error" in res ? c.json({ error: res.error }, res.status) : c.json(res);
});

app.get("/posts/:id", async (c) => {
  const db = c.env.DB;
  const postId = c.req.param("id");
  const range = await resolveRange(db, (k) => c.req.query(k));
  if (!range) return c.json({ error: "Invalid custom date range" }, 400);

  // BFCM copies are left out of the ad card (owner, Nov 25), unless the post ran only in promo campaigns
  // (opened from the BFCM page) or it's asked for with ?promo=1 (Ad Swipe's BFCM deck, whose numbers include
  // them; owner, Dec 3): then it shows them all.
  const withPromo = c.req.query("promo") === "1";
  const [kept] = withPromo ? [undefined] : await loadPosts(db, range.from, range.to, { postId, noPromo: true });
  const [summary] = kept ? [kept] : await loadPosts(db, range.from, range.to, { postId });
  if (!summary) return c.json({ error: "Not found" }, 404);
  const promoNames = kept ? (await loadPromoAds(db)).campaigns.slice(0, 90) : [];
  // Bound after the post (and the range's two dates where a query has them).
  const noPromo = (at: number) =>
    promoNames.length ? `AND (a.campaign_name IS NULL OR a.campaign_name NOT IN (${promoNames.map((_, j) => `?${j + at}`).join(",")}))` : "";

  const [copies, daily, allTime, extra] = await Promise.all([
    db
      .prepare(
        `SELECT a.id, a.name, a.campaign_name, a.adset_name, a.status, ${TOTALS_SQL}
         FROM ads a LEFT JOIN ad_daily d ON d.ad_id = a.id AND d.date BETWEEN ?2 AND ?3
         WHERE a.post_id = ?1 ${noPromo(4)} GROUP BY a.id ORDER BY spend_cents DESC`,
      )
      .bind(postId, range.from, range.to, ...promoNames)
      .all<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT d.date, ${TOTALS_SQL}
         FROM ads a CROSS JOIN ad_daily d ON d.ad_id = a.id
         WHERE a.post_id = ?1 AND d.date BETWEEN ?2 AND ?3 ${noPromo(4)}
         GROUP BY d.date ORDER BY d.date`,
      )
      .bind(postId, range.from, range.to, ...promoNames)
      .all<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT ${TOTALS_SQL}, MAX(CASE WHEN d.spend_cents > 0 THEN d.date END) AS last_spend
         FROM ads a CROSS JOIN ad_daily d ON d.ad_id = a.id WHERE a.post_id = ?1 ${noPromo(2)}`,
      )
      .bind(postId, ...promoNames)
      .first<Record<string, unknown>>(),
    // Missing is not zero: a day with spend but no stored count makes the range's count unknown.
    db
      .prepare(
        `SELECT SUM(d.outbound_clicks) AS outbound, SUM(CASE WHEN d.outbound_clicks IS NULL AND d.spend_cents > 0 THEN 1 ELSE 0 END) AS outbound_gaps,
           SUM(d.add_to_cart) AS atc, SUM(CASE WHEN d.add_to_cart IS NULL AND d.spend_cents > 0 THEN 1 ELSE 0 END) AS atc_gaps,
           SUM(d.reach) AS reach, SUM(CASE WHEN d.reach IS NULL AND d.spend_cents > 0 THEN 1 ELSE 0 END) AS reach_gaps
         FROM ads a CROSS JOIN ad_daily d ON d.ad_id = a.id
         WHERE a.post_id = ?1 AND d.date BETWEEN ?2 AND ?3 ${noPromo(4)}`,
      )
      .bind(postId, range.from, range.to, ...promoNames)
      .first<Record<string, number | null>>(),
  ]);
  const known = (sum: number | null | undefined, gaps: number | null | undefined) => (gaps ? null : Number(sum ?? 0));

  const body: PostDetail = {
    ...summary,
    allTime: toTotals(allTime ?? undefined),
    copyRows: copies.results.map(
      (r): CopyRow => ({
        adId: String(r.id),
        name: String(r.name),
        campaignName: r.campaign_name == null ? null : String(r.campaign_name),
        adsetName: r.adset_name == null ? null : String(r.adset_name),
        status: String(r.status),
        totals: toTotals(r),
      }),
    ),
    daily: daily.results.map((r) => ({ date: String(r.date), ...toTotals(r) })),
    extra: {
      outboundClicks: known(extra?.outbound, extra?.outbound_gaps),
      addToCart: known(extra?.atc, extra?.atc_gaps),
      reach: known(extra?.reach, extra?.reach_gaps),
    },
    lastSpend: allTime?.last_spend == null ? null : String(allTime.last_spend),
  };
  return c.json(body);
});

app.get("/pods", async (c) => {
  const db = c.env.DB;
  const range = await resolveRange(db, (k) => c.req.query(k));
  if (!range) return c.json({ error: "Invalid custom date range" }, 400);
  const latest = await getLatestDate(db);
  const sparkDays = latest ? Array.from({ length: 7 }, (_, i) => shiftDay(latest, i - 6)) : [];
  // Promo campaigns (CBO | Promo | BFCM) stay out of every pod number here (owner, Nov 25).
  const promoAds = await loadPromoAds(db);
  const promoCampaigns = promoAds.campaigns.slice(0, 90);
  const [posts, concepts, pods, daily, targets] = await Promise.all([
    loadPosts(db, range.from, range.to, { noPromo: true }),
    loadConcepts(db),
    db.prepare("SELECT id, name, color, kind FROM pods ORDER BY kind DESC, name").all<{ id: string; name: string; color: string; kind: "pod" | "agency" }>(),
    // Each post's spend per day (once per sync), grouped by the current pods below.
    memoize(
      db,
      `post-spark-nopromo-${sparkDays[0] ?? ""}`,
      async () =>
        (
          await db
            .prepare(
              `SELECT a.post_id, d.date, SUM(d.spend_cents) AS spend_cents
               FROM ads a CROSS JOIN ad_daily d ON d.ad_id = a.id
               WHERE d.date >= ?1 ${promoCampaigns.length ? `AND (a.campaign_name IS NULL OR a.campaign_name NOT IN (${promoCampaigns.map((_, j) => `?${j + 2}`).join(",")}))` : ""}
               GROUP BY a.post_id, d.date`,
            )
            .bind(sparkDays[0] ?? "9999-12-31", ...promoCampaigns)
            .all<{ post_id: string; date: string; spend_cents: number }>()
        ).results,
      { durable: true, scope: "stats" },
    ),
    getTargets(db),
  ]);
  // A post shared with a partner counts in both lines.
  const podsOf = new Map(posts.map((p) => [p.postId, [p.assignment.podId ?? "", ...(p.assignment.coPodId ? [p.assignment.coPodId] : [])]]));
  const spendOn = new Map<string, number>();
  for (const r of daily) {
    for (const pod of podsOf.get(r.post_id) ?? [""]) {
      const k = `${pod}|${r.date}`;
      spendOn.set(k, (spendOn.get(k) ?? 0) + Number(r.spend_cents));
    }
  }

  const groups: { podId: string | null; name: string; color: string | null; kind: PodRow["kind"] }[] = [
    ...pods.results.map((p) => ({ podId: p.id, name: p.name, color: p.color, kind: p.kind })),
    { podId: null, name: "Unassigned", color: null, kind: "unassigned" },
  ];

  // Concepts count toward the period in which they first spent.
  const inRange = concepts.filter((k) => k.firstSpend >= range.from && k.firstSpend <= range.to);
  // Testing now (owner, Oct 28): every concept with an ad switched on in Meta, spending or not, whatever
  // its result so far. Read from the ads' status (per sync), so a new ad set with no spend counts too.
  const onByPod = await memoize(
    db,
    "concepts-on",
    async () => {
      const { results } = await db
        .prepare("SELECT a.concept_id, c.pod_id, c.co_pod_id, a.status FROM ads a JOIN concepts c ON c.id = a.concept_id WHERE a.concept_id IS NOT NULL")
        .all<{ concept_id: string; pod_id: string | null; co_pod_id: string | null; status: string }>();
      const on = new Map<string, string[]>();
      for (const r of results)
        if (!OFF_STATUSES.includes(r.status) && r.status !== "DISAPPROVED") on.set(r.concept_id, [r.pod_id ?? "", ...(r.co_pod_id ? [r.co_pod_id] : [])]);
      const counts: Record<string, number> = {};
      for (const pods of on.values()) for (const pod of pods) counts[pod] = (counts[pod] ?? 0) + 1;
      return counts;
    },
    { durable: true, scope: "stats" },
  );

  const rows: PodRow[] = groups.map((g) => {
    const mine = posts.filter((p) => creditsPod(p.assignment, g.podId));
    const launched = mine.filter((p) => p.firstSpend && p.firstSpend >= range.from && p.firstSpend <= range.to);
    const mineConcepts = inRange.filter((k) => creditsPod(k, g.podId));
    const statuses = mineConcepts.map((k) => k.status);
    const editors = new Map<string, PodRow["editors"][number]>();
    for (const p of mine) {
      const key = p.assignment.editorId ?? "";
      const e = editors.get(key) ?? {
        editorId: p.assignment.editorId,
        name: p.assignment.editorName ?? "No editor",
        totals: ZERO_TOTALS,
        concepts: 0,
      };
      e.totals = addTotals(e.totals, p.totals);
      if (launched.includes(p)) e.concepts++;
      editors.set(key, e);
    }
    return {
      ...g,
      totals: mine.reduce((acc, p) => addTotals(acc, p.totals), ZERO_TOTALS),
      // Spend this group shares as a partner with a pod's row, so totals across rows count it once.
      sharedCents: mine.filter((p) => g.podId != null && p.assignment.coPodId === g.podId).reduce((n, p) => n + p.totals.spendCents, 0),
      concepts: statuses.length,
      hits: statuses.filter(isHit).length,
      lateHits: statuses.filter((s) => s === "late_hit").length,
      misses: statuses.filter((s) => s === "miss").length,
      tiers: countTiers(mineConcepts.map((k) => k.tier)),
      testing: statuses.filter((s) => s === "testing").length,
      live: onByPod[g.podId ?? ""] ?? 0,
      hitRate: hitRate(statuses),
      editors: [...editors.values()].sort((a, b) => b.totals.spendCents - a.totals.spendCents),
      spark: sparkDays.map((d) => spendOn.get(`${g.podId ?? ""}|${d}`) ?? 0),
      funnelSpend: mine.reduce(
        (acc, p) => {
          const band = funnelBand(dailyFrequency(p.totals), targets) ?? "unknown";
          acc[band] += p.totals.spendCents;
          return acc;
        },
        { top: 0, middle: 0, bottom: 0, unknown: 0 },
      ),
    };
  });

  const body: PodsResponse = { ...range, rows };
  return c.json(body);
});

/**
 * Average daily frequency per pod by week, the last 8 Monday-start weeks to the latest synced day.
 * Per post per week once per sync (stats), grouped by the current pods here, so tag edits don't re-read ad_daily.
 */
app.get("/pods/frequency", async (c) => {
  const db = c.env.DB;
  const latest = await getLatestDate(db);
  if (!latest) return c.json({ weeks: [], pods: {} } satisfies FrequencyTrendResponse);
  const monday = shiftDay(latest, -((new Date(`${latest}T00:00:00Z`).getUTCDay() + 6) % 7));
  const weeks = Array.from({ length: 8 }, (_, i) => shiftDay(monday, (i - 7) * 7));
  const [rows, assigned] = await Promise.all([
    memoize(
      db,
      `post-week-reach-${weeks[0]}`,
      async () =>
        (
          await db
            .prepare(
              `SELECT a.post_id, date(d.date, 'weekday 0', '-6 days') AS w,
                 SUM(d.reach) AS reach, SUM(CASE WHEN d.reach IS NOT NULL THEN d.impressions END) AS impr
               FROM ads a CROSS JOIN ad_daily d ON d.ad_id = a.id
               WHERE d.date >= ?1 AND d.reach > 0 GROUP BY a.post_id, w`,
            )
            .bind(weeks[0])
            .all<{ post_id: string; w: string; reach: number; impr: number }>()
        ).results,
      { durable: true, scope: "stats" },
    ),
    db.prepare("SELECT post_id, pod_id, co_pod_id FROM assignments").all<{ post_id: string; pod_id: string | null; co_pod_id: string | null }>(),
  ]);
  // A post shared with a partner counts for both, as everywhere.
  const podsOf = new Map(assigned.results.map((r) => [r.post_id, [r.pod_id ?? "", ...(r.co_pod_id ? [r.co_pod_id] : [])]]));
  const pods: FrequencyTrendResponse["pods"] = {};
  for (const r of rows) {
    const i = weeks.indexOf(r.w);
    if (i < 0) continue;
    for (const pod of podsOf.get(r.post_id) ?? [""]) {
      const points = (pods[pod] ??= weeks.map(() => ({ reachImpressions: 0, reach: 0 })));
      points[i]!.reach += Number(r.reach);
      points[i]!.reachImpressions += Number(r.impr);
    }
  }
  return c.json({ weeks, pods } satisfies FrequencyTrendResponse);
});

/** Concepts that started testing in the period (and pod): what Creative Insights counts. */
async function insightConcepts(db: D1Database, range: { from: string; to: string }, pod: string | undefined) {
  return (await loadConcepts(db)).filter((k) => k.firstSpend >= range.from && k.firstSpend <= range.to && (!pod || creditsPod(k, pod)));
}

/** Concept results grouped by one dimension. Same period rule as the Pods tab. */
app.get("/insights", async (c) => {
  const db = c.env.DB;
  const range = await resolveRange(db, (k) => c.req.query(k));
  if (!range) return c.json({ error: "Invalid custom date range" }, 400);
  const dimension = INSIGHT_DIMENSIONS.find((d) => d === c.req.query("dimension")) ?? "angle";
  const concepts = await insightConcepts(db, range, c.req.query("pod"));
  const body: InsightsResponse = { ...range, dimension, rows: insightRows(concepts, dimension), baseline: baseline(concepts) };
  return c.json(body);
});

/** What to make more of, and where test spend found nothing. */
app.get("/insights/overview", async (c) => {
  const db = c.env.DB;
  const range = await resolveRange(db, (k) => c.req.query(k));
  if (!range) return c.json({ error: "Invalid custom date range" }, 400);
  return c.json(overview(await insightConcepts(db, range, c.req.query("pod")), range));
});

/** Hit rate for each pair of two dimensions (default angle × format). */
app.get("/insights/matrix", async (c) => {
  const db = c.env.DB;
  const range = await resolveRange(db, (k) => c.req.query(k));
  if (!range) return c.json({ error: "Invalid custom date range" }, 400);
  const rows = MATRIX_DIMENSIONS.find((d) => d === c.req.query("rows")) ?? "angle";
  const cols = MATRIX_DIMENSIONS.find((d) => d === c.req.query("cols")) ?? "format";
  if (rows === cols) return c.json({ error: "Pick two different dimensions" }, 400);
  return c.json(matrix(await insightConcepts(db, range, c.req.query("pod")), rows, cols, range));
});

/**
 * Spend, purchases and revenue over time, by day or week (Monday start), for the account or one
 * pod (?pod=<id> or ?pod=unassigned).
 */
app.get("/trends", async (c) => {
  const db = c.env.DB;
  const range = await resolveRange(db, (k) => c.req.query(k));
  if (!range) return c.json({ error: "Invalid custom date range" }, 400);
  const span = Math.round((Date.parse(range.to) - Date.parse(range.from === "2000-01-01" ? range.to : range.from)) / 86_400_000);
  const grain: TrendGrain =
    c.req.query("grain") === "day" ? "day" : c.req.query("grain") === "week" || range.from === "2000-01-01" || span > 62 ? "week" : "day";
  const pod = c.req.query("pod") || null;
  const bucket = (col: string) => (grain === "week" ? `date(${col}, 'weekday 0', '-6 days')` : col);
  const podSql = pod === "unassigned" ? "AND s.pod_id IS NULL" : pod ? "AND (s.pod_id = ?3 OR s.co_pod_id = ?3)" : "";
  const binds = pod && pod !== "unassigned" ? [range.from, range.to, pod] : [range.from, range.to];
  const query = () =>
    db
      .prepare(
        `SELECT ${bucket("d.date")} AS b, ${TOTALS_SQL}
         FROM ads a CROSS JOIN ad_daily d ON d.ad_id = a.id ${pod ? "LEFT JOIN assignments s ON s.post_id = a.post_id" : ""}
         WHERE d.date BETWEEN ?1 AND ?2 ${podSql} GROUP BY b ORDER BY b`,
      )
      .bind(...binds)
      .all<Record<string, unknown>>();
  // The whole account doesn't depend on tags: once per sync. One pod's follows its tags: per edit.
  const meta = pod ? await query() : await memoize(db, `trend-${range.from}-${range.to}-${grain}`, query, { durable: true, scope: "stats" });
  const body: TrendsResponse = {
    ...range,
    grain,
    pod,
    points: meta.results.map((r) => ({ start: String(r.b), totals: toTotals(r) })),
  };
  return c.json(body);
});

/** Monday of the week a day falls in. */
function mondayOf(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  return shiftDay(day, -((d.getUTCDay() + 6) % 7));
}

/** Concepts launched (first spend) per pod per Monday–Sunday week; ?weeks=8 (max 26). */
app.get("/launches", async (c) => {
  const db = c.env.DB;
  const n = Math.min(Math.max(Number(c.req.query("weeks") ?? 8) || 8, 1), 26);
  const [latest, concepts, pods] = await Promise.all([
    getLatestDate(db),
    loadConcepts(db),
    db.prepare("SELECT id, name, kind FROM pods").all<{ id: string; name: string; kind: "pod" | "agency" }>(),
  ]);
  const current = mondayOf(latest ?? new Date().toISOString().slice(0, 10));
  const weeks = Array.from({ length: n }, (_, i) => shiftDay(current, (i - n + 1) * 7));
  const index = new Map(weeks.map((w, i) => [w, i]));
  const rows = [...pods.results]
    .sort((a, b) => groupOrder(a.id) - groupOrder(b.id))
    .map((p) => ({ podId: p.id, name: p.name, kind: p.kind, counts: weeks.map(() => 0) }));
  const byPod = new Map(rows.map((r) => [r.podId, r]));
  for (const k of concepts) {
    const i = index.get(mondayOf(k.firstSpend));
    if (i === undefined) continue;
    for (const pod of [k.podId, ...(k.coPodId ? [k.coPodId] : [])]) {
      const row = byPod.get(pod);
      if (row) row.counts[i]!++;
    }
  }
  const body: LaunchesResponse = { weeks, rows };
  return c.json(body);
});

/** Concepts that first spent in the range, newest first. ?pod=<id> narrows to one pod. */
/** One concept's card: its result, each of its ads, and its days (each ad's days read by key). */
/**
 * Every ad running one of a concept's creatives, matched like winner tiers (computeCopyTotals): the same
 * image or video (asset_id), else the same post, or the same ad code (adCode). Promo campaigns (BFCM) left out, as in the tiers. Read on
 * opening a concept card only: the matching ads, then each one's days by key, in chunks of 90.
 */
async function conceptCopies(
  db: D1Database,
  own: { id: string; post_id: string; asset_id: string | null; ad_code: string | null }[],
): Promise<{ rows: ConceptDetail["copyRows"]; daily: ConceptDetail["daily"] }> {
  const assets = [...new Set(own.map((a) => a.asset_id).filter((x): x is string => !!x))];
  const posts = [...new Set(own.filter((a) => !a.asset_id).map((a) => a.post_id))];
  const codes = [...new Set(own.map((a) => a.ad_code).filter((x): x is string => !!x))];
  type AdRow = { id: string; name: string; status: string; campaign_name: string | null; adset_name: string | null };
  const found = new Map<string, AdRow & { byCode: boolean }>();
  // Same creative first; then the same ad code (copies launched as new posts, Dec 15), marked as such.
  for (const [col, list] of [["asset_id", assets], ["post_id", posts], ["ad_code", codes]] as const)
    for (let i = 0; i < list.length; i += 90) {
      const chunk = list.slice(i, i + 90);
      const { results } = await db
        .prepare(`SELECT id, name, status, campaign_name, adset_name FROM ads WHERE ${col} IN (${chunk.map((_, j) => `?${j + 1}`).join(",")})`)
        .bind(...chunk)
        .all<AdRow>();
      for (const r of results)
        if (!isPromoCampaign(r.campaign_name) && !found.has(r.id)) found.set(r.id, { ...r, byCode: col === "ad_code" });
    }
  const ids = [...found.keys()];
  // Per ad per day (the same rows a per-ad total reads): totals per ad, and the Daily chart's "All copies" (owner, Dec 11).
  const totals = new Map<string, Totals>();
  const byDay = new Map<string, Totals>();
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const { results } = await db
      .prepare(
        `SELECT a.id, d.date, d.spend_cents, d.impressions, d.link_clicks, d.purchases, d.revenue_cents
         FROM ads a CROSS JOIN ad_daily d ON d.ad_id = a.id WHERE a.id IN (${chunk.map((_, j) => `?${j + 1}`).join(",")})`,
      )
      .bind(...chunk)
      .all<Record<string, unknown>>();
    for (const r of results) {
      const t = toTotals(r);
      totals.set(String(r.id), addTotals(totals.get(String(r.id)) ?? ZERO_TOTALS, t));
      byDay.set(String(r.date), addTotals(byDay.get(String(r.date)) ?? ZERO_TOTALS, t));
    }
  }
  const ownIds = new Set(own.map((a) => a.id));
  const rows = [...found.values()]
    .map((r) => ({
      adId: r.id,
      name: r.name,
      status: r.status,
      campaignName: r.campaign_name,
      adsetName: r.adset_name,
      own: ownIds.has(r.id),
      byCode: r.byCode && !ownIds.has(r.id),
      totals: totals.get(r.id) ?? { ...ZERO_TOTALS },
    }))
    .sort((a, b) => b.totals.spendCents - a.totals.spendCents);
  return { rows, daily: dailyRows(byDay) };
}

function dailyRows(byDay: Map<string, Totals>): ConceptDetail["daily"] {
  return [...byDay]
    .filter(([, t]) => t.spendCents > 0 || t.purchases > 0)
    .map(([date, t]) => ({ date, ...t }))
    .sort((x, y) => x.date.localeCompare(y.date));
}

app.get("/concepts/:id", async (c) => {
  const db = c.env.DB;
  const id = c.req.param("id");
  const concept = (await loadConcepts(db)).find((k) => k.conceptId === id);
  if (!concept) return c.json({ error: "Concept not found" }, 404);
  const [ads, days] = await Promise.all([
    db
      .prepare(
        `SELECT a.id, a.post_id, a.asset_id, a.ad_code, a.name, a.status, a.campaign_name, p.media_type, p.thumbnail_url
         FROM ads a JOIN posts p ON p.id = a.post_id WHERE a.concept_id = ?1`,
      )
      .bind(id)
      .all<{ id: string; post_id: string; asset_id: string | null; ad_code: string | null; name: string; status: string; campaign_name: string | null; media_type: string; thumbnail_url: string | null }>(),
    db
      .prepare(
        `SELECT a.id, d.date, d.spend_cents, d.impressions, d.link_clicks, d.purchases, d.revenue_cents
         FROM ads a CROSS JOIN ad_daily d ON d.ad_id = a.id WHERE a.concept_id = ?1`,
      )
      .bind(id)
      .all<Record<string, unknown>>(),
  ]);
  const zero = () => ({ ...ZERO_TOTALS });
  const perAd = new Map(ads.results.map((a) => [a.id, { window: zero(), allTime: zero() }]));
  const byDay = new Map<string, Totals>();
  for (const r of days.results) {
    const t = toTotals(r);
    const date = String(r.date);
    const ad = perAd.get(String(r.id));
    if (ad) {
      ad.allTime = addTotals(ad.allTime, t);
      if (date >= concept.firstSpend && date <= concept.windowEnd) ad.window = addTotals(ad.window, t);
    }
    byDay.set(date, addTotals(byDay.get(date) ?? ZERO_TOTALS, t));
  }
  const copies = await conceptCopies(db, ads.results);
  const body: ConceptDetail = {
    concept,
    copyRows: copies.rows,
    ads: ads.results
      .map((a) => ({
        adId: a.id,
        postId: a.post_id,
        name: a.name,
        status: a.status,
        campaignName: a.campaign_name,
        mediaType: a.media_type,
        thumbnailUrl: a.thumbnail_url,
        ...perAd.get(a.id)!,
      }))
      .sort((x, y) => y.allTime.spendCents - x.allTime.spendCents),
    daily: dailyRows(byDay),
    copiesDaily: copies.daily,
  };
  return c.json(body);
});

app.get("/concepts", async (c) => {
  const db = c.env.DB;
  const range = await resolveRange(db, (k) => c.req.query(k));
  if (!range) return c.json({ error: "Invalid custom date range" }, 400);
  const pod = c.req.query("pod");
  // ?angle= / ?format= narrow to one tag; "none" means untagged.
  const tag = (q: string | undefined, v: string | null) => q === undefined || (q === "none" ? v === null : v === q);
  const angle = c.req.query("angle");
  const format = c.req.query("format");
  const many = (q: string | undefined, vs: string[]) => q === undefined || (q === "none" ? vs.length === 0 : vs.includes(q));
  const multi = (["atria_theme", "atria_desire", "atria_hook", "atria_persona", "belief", "motivation"] as const).map((d) => [d, c.req.query(d)] as const);
  const awareness = c.req.query("awareness");
  const persona = c.req.query("persona");
  const rows = (await loadConcepts(db))
    .filter(
      (k) =>
        k.firstSpend >= range.from &&
        k.firstSpend <= range.to &&
        (!pod || creditsPod(k, pod)) &&
        tag(angle, k.angle) &&
        tag(format, k.format) &&
        tag(awareness, k.awareness) &&
        tag(persona, k.personaId) &&
        multi.every(([d, q]) => many(q, valuesOf(k, d).filter((v): v is string => v != null))),
    )
    .sort((a, b) => b.firstSpend.localeCompare(a.firstSpend) || b.window.spendCents - a.window.spendCents);
  const body: ConceptsResponse = { ...range, rows };
  return c.json(body);
});

/** Running ads by persona × awareness level (?range, ?pod). */
app.get("/coverage", async (c) => {
  const range = await resolveRange(c.env.DB, (k) => c.req.query(k));
  if (!range) return c.json({ error: "Invalid custom date range" }, 400);
  return c.json(await loadCoverage(c.env.DB, range.from, range.to, c.req.query("pod") || undefined));
});

// Mounted last so the read routes above take precedence.
app.route("/reports", reports);
app.route("/", calls);
app.route("/", editing);
app.route("/", analysis);

app.notFound((c) => c.json({ error: "Not found" }, 404));

// Errors come back as JSON the page can show. D1's free-plan daily limits get a plain explanation.
app.onError((err, c) => {
  const msg = err instanceof Error ? err.message : String(err);
  const limit = /limit|exceeded|quota/i.test(msg) && /D1|row|read|write|operation/i.test(msg);
  console.error(err);
  return c.json(
    {
      error: limit
        ? "The database's free daily limit is used up (Cloudflare D1). It resets at 00:00 UTC; the hub works again after that."
        : `Server error: ${msg || "unknown"}`,
    },
    limit ? 503 : 500,
  );
});

/**
 * The dashboard's first reads, made one at a time right after a sync. A sync changes the ad numbers,
 * and the dashboard's eight panels would otherwise each rebuild them in parallel in one isolate on the
 * next visit; together they ran out of Worker resources and every panel answered 503 (Oct 23–24).
 * Done here, the results are stored (snapshots), and visits read them. A failure only skips the warm-up.
 */
export const WARM_PATHS = [
  "/api/rankings?range=month&sort=spend&limit=5",
  "/api/pods?range=month",
  "/api/coverage?range=month",
  "/api/alerts?v=0",
  "/api/trends?range=month",
];
export async function warmDashboard(env: Env, ctx: ExecutionContext): Promise<number> {
  let warmed = 0;
  for (const path of WARM_PATHS) {
    try {
      const res = await app.fetch(new Request(`https://warm-up.internal${path}`, { headers: internalReadHeaders() }), env, ctx);
      if (res.ok) warmed++;
      await res.body?.cancel();
    } catch (e) {
      console.error(`warm-up ${path}`, e);
    }
  }
  return warmed;
}

setWarmUp(warmDashboard);

/** The live hub's address: kojeva-hub.<account>.workers.dev. */
const LIVE_HOST = /^kojeva-hub\./;

export default {
  // A preview build must never serve the live address (it reads the preview database). If one is
  // ever deployed there by mistake, every API call says so instead of showing sample data.
  fetch(req: Request, env: Env, ctx: ExecutionContext) {
    if (env.HUB_ENV === "preview" && LIVE_HOST.test(new URL(req.url).hostname))
      return Response.json(
        { error: "The preview build is running on the live address. Roll back in Cloudflare → Workers & Pages → kojeva-hub → Deployments." },
        { status: 503 },
      );
    return app.fetch(req, env, ctx);
  },
  /** Nightly: refresh ads and re-pull the last 7 days (Meta keeps revising recent days). */
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    // After the sync and warm-up, Gemini analyzes new ads that reached the spend threshold (capped per night).
    ctx.waitUntil(
      runSync(env, { since: utcDay(-6), until: utcDay(0), ads: true })
        .then(() => warmDashboard(env, ctx))
        .then(() => analyzeNew(env, env.DB))
        .catch(() => undefined),
    );
  },
} satisfies ExportedHandler<Env>;

