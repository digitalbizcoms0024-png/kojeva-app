// BFCM page data (owner, Nov 8): every post with an ad in the promo campaign, with its numbers there
// day by day. The page derives its views (promo so far, last 3 days, latest day) and the Scale /
// Watch / Cut calls (shared/bfcm.ts) from these, so one request serves them all.
import type { BfcmAd, BfcmAdset, BfcmDay, BfcmResponse } from "../shared/api.ts";
import { podsFromAdSetName } from "../shared/attribution.ts";
import { BFCM, BFCM_AGENCY_PREFIXES, BFCM_GENERAL, bfcmEnd } from "../shared/bfcm.ts";
import {
  addTotals,
  hitStatus,
  judgeTurnedOff,
  judgingWindowEnd,
  lateHitWindow,
  OFF_STATUSES,
  winnerTier,
  ZERO_TOTALS,
  type HitStatus,
  type Targets,
  type Totals,
  type WinnerTier,
} from "../shared/metrics.ts";
import { AGENCY, podByCode } from "../shared/taxonomy.ts";
import { memoize } from "./cache.ts";
import { getLatestDate, getTargets, loadPosts, toTotals, TOTALS_SQL } from "./queries.ts";

type Row = Record<string, unknown>;

/**
 * The group a promo ad set counts for on "BFCM by pod" (owner, Nov 26): the pod its name credits (a
 * strategist's name, as everywhere), the agency when it starts with Agency / ME / QW / TV / YD, else General
 * In-house, including ad sets of copies of a pod's ads that don't name the pod.
 */
export function bfcmGroup(adsetName: string | null): string {
  const pod = podsFromAdSetName(adsetName);
  const id = pod ? podByCode(pod.main)?.id : null;
  if (id) return id;
  const first = (adsetName ?? "").split("|")[0]!.trim().toUpperCase();
  return BFCM_AGENCY_PREFIXES.includes(first) ? AGENCY.id : BFCM_GENERAL.id;
}

/**
 * One promo ad set judged like a pod's concept (owner, Dec 2): it qualifies once one of its ads has spent
 * `minTestSpend`, and is judged on its first `testWindowDays` days (or to the day it qualified); every ad
 * turned off judges it at once on all it spent (under `minTestSpend` a miss); a miss that keeps spending
 * can become a late hit. The same rules and functions as computeConceptNumbers (worker/queries.ts). Its
 * tier comes from its BFCM spend since launch.
 */
export function judgeBfcmAdset(
  daily: ({ date: string } & Totals)[],
  adSpend: Map<string, [string, number][]>,
  allOff: boolean,
  latest: string | null,
  t: Targets,
): { status: HitStatus; tier: WinnerTier | null } {
  const series = [...daily].sort((a, b) => a.date.localeCompare(b.date));
  const spent = series.filter((d) => d.spendCents > 0);
  if (!spent.length) return { status: "testing", tier: null };
  const firstSpend = spent[0]!.date;
  const lastSpend = spent[spent.length - 1]!.date;
  let qualifiedOn: string | null = null;
  for (const days of adSpend.values()) {
    let running = 0;
    for (const [date, cents] of [...days].sort((a, b) => a[0].localeCompare(b[0]))) {
      running += cents;
      if (running >= t.minTestSpend * 100) {
        if (!qualifiedOn || date < qualifiedOn) qualifiedOn = date;
        break;
      }
    }
  }
  const sum = (from = "", to = "9999-12-31") => series.reduce((acc, d) => (d.date >= from && d.date <= to ? addTotals(acc, d) : acc), ZERO_TOTALS);
  const allTime = sum();
  let windowEnd = judgingWindowEnd(firstSpend, qualifiedOn, t);
  let status = hitStatus(sum(firstSpend, windowEnd), { qualified: qualifiedOn != null, complete: latest != null && latest >= windowEnd }, t);
  if (allOff && (status === "testing" || status === "ineligible")) {
    windowEnd = lastSpend;
    status = judgeTurnedOff(status, allTime, t);
  }
  if (latest && status === "miss" && lastSpend > windowEnd && lateHitWindow(series, firstSpend, windowEnd, latest, t)) status = "late_hit";
  return { status, tier: winnerTier(status, allTime, t) };
}

export async function loadBfcm(db: D1Database): Promise<BfcmResponse> {
  const latest = await getLatestDate(db);
  const like = `%${BFCM.campaign}%`;
  // The promo's ads and their days change only with a sync: once per sync (stats version).
  const [ads, days, adDays] = await memoize(
    db,
    "bfcm-adsets-2",
    () =>
      Promise.all([
        db
          .prepare("SELECT id, post_id, adset_name, status FROM ads WHERE campaign_name LIKE ?1")
          .bind(like)
          .all<{ id: string; post_id: string; adset_name: string | null; status: string }>()
          .then((r) => r.results),
        db
          .prepare(
            `SELECT a.post_id, d.date, ${TOTALS_SQL},
               SUM(d.outbound_clicks) AS outbound, SUM(CASE WHEN d.spend_cents > 0 AND d.outbound_clicks IS NULL THEN 1 ELSE 0 END) AS outbound_gaps,
               SUM(d.add_to_cart) AS atc, SUM(CASE WHEN d.spend_cents > 0 AND d.add_to_cart IS NULL THEN 1 ELSE 0 END) AS atc_gaps
             FROM ads a CROSS JOIN ad_daily d ON d.ad_id = a.id
             WHERE a.campaign_name LIKE ?1 AND d.date BETWEEN ?2 AND ?3
             GROUP BY a.post_id, d.date ORDER BY d.date`,
          )
          .bind(like, BFCM.from, BFCM.to ?? "9999-12-31")
          .all<Row>()
          .then((r) => r.results),
        // Each ad's days, for "BFCM by pod": its ad set's numbers and the day one of its ads reached the
        // test minimum (each ad-day is one row already, so no GROUP BY).
        db
          .prepare(
            `SELECT a.id, a.adset_name, d.date, d.spend_cents, d.impressions, d.link_clicks, d.purchases, d.revenue_cents,
               d.reach, CASE WHEN d.reach IS NOT NULL THEN d.impressions ELSE 0 END AS reach_impressions
             FROM ads a CROSS JOIN ad_daily d ON d.ad_id = a.id
             WHERE a.campaign_name LIKE ?1 AND d.date BETWEEN ?2 AND ?3`,
          )
          .bind(like, BFCM.from, BFCM.to ?? "9999-12-31")
          .all<Row>()
          .then((r) => r.results),
      ]),
    { durable: true, scope: "stats" },
  );
  const to = latest ? bfcmEnd(latest) : BFCM.from;
  if (ads.length === 0) return { from: BFCM.from, to, latest, ads: [], adsets: [] };

  // Grouped and judged after the cache, from the current pods and targets (Settings can change both).
  const targets = await getTargets(db);
  const adsets = new Map<string, BfcmAdset & { adSpend: Map<string, [string, number][]>; on: boolean; byDay: Map<string, Totals> }>();
  const adsetOf = (name: string | null) => {
    const key = name ?? "(no ad set)";
    let s = adsets.get(key);
    if (!s)
      adsets.set(
        key,
        (s = { name: key, group: bfcmGroup(name), liveAds: 0, daily: [], status: "testing", tier: null, adSpend: new Map(), on: false, byDay: new Map() }),
      );
    return s;
  };
  for (const a of ads) {
    const s = adsetOf(a.adset_name);
    if (a.status === "ACTIVE") s.liveAds++;
    if (!OFF_STATUSES.includes(a.status)) s.on = true;
  }
  for (const r of adDays) {
    const s = adsetOf(r.adset_name == null ? null : String(r.adset_name));
    const date = String(r.date);
    const t = toTotals(r);
    s.byDay.set(date, addTotals(s.byDay.get(date) ?? ZERO_TOTALS, t));
    const list = s.adSpend.get(String(r.id)) ?? [];
    list.push([date, t.spendCents]);
    s.adSpend.set(String(r.id), list);
  }
  for (const s of adsets.values()) {
    s.daily = [...s.byDay].map(([date, t]) => ({ date, ...t })).sort((a, b) => a.date.localeCompare(b.date));
    Object.assign(s, judgeBfcmAdset(s.daily, s.adSpend, !s.on, latest, targets));
  }

  // Names, media and fatigue from the post list (cached); fatigue looks at every copy of the post.
  const posts = new Map((await loadPosts(db, BFCM.from, to)).map((p) => [p.postId, p]));
  const byPost = new Map<string, BfcmAd>();
  for (const a of ads) {
    const p = posts.get(a.post_id);
    const ad = byPost.get(a.post_id) ?? {
      postId: a.post_id,
      name: p?.name ?? a.post_id,
      mediaType: p?.mediaType ?? "video",
      thumbnailUrl: p?.thumbnailUrl ?? null,
      podId: p?.assignment.podId ?? null,
      adsets: [],
      active: false,
      fatigue: p?.fatigue ?? null,
      daily: [],
    };
    if (a.adset_name && !ad.adsets.includes(a.adset_name)) ad.adsets.push(a.adset_name);
    if (a.status === "ACTIVE") ad.active = true;
    byPost.set(a.post_id, ad);
  }
  for (const r of days) {
    const ad = byPost.get(String(r.post_id));
    if (!ad) continue;
    const day: BfcmDay = {
      date: String(r.date),
      ...toTotals(r),
      outboundClicks: Number(r.outbound_gaps) > 0 ? null : Number(r.outbound ?? 0),
      addToCart: Number(r.atc_gaps) > 0 ? null : Number(r.atc ?? 0),
    };
    ad.daily.push(day);
  }
  return { from: BFCM.from, to, latest, ads: [...byPost.values()], adsets: [...adsets.values()].map(({ adSpend: _a, on: _o, byDay: _b, ...s }) => s) };
}
