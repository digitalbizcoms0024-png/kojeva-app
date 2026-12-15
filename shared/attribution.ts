// Decides which pod (or the agency) a post belongs to.
// See docs/NAMING.md → "How a post gets its pod".
import { parseAdName, suggestPodCode } from "./naming.ts";
import { AGENCY, allPods, type Group, type PodCode } from "./taxonomy.ts";

export type PodSource = "manual" | "name" | "adset" | "era" | "copy";

export interface AttributionAd {
  name: string;
  adsetName: string | null;
  createdTime: string | null;
}

export interface AttributionSettings {
  /** First segment of agency ad set names, e.g. "ME" in "ME | R2-S12 | Statics". */
  agencyPrefixes: string[];
  /** When the pods started. Untraceable posts created earlier are the agency's. */
  podsStartDate: string | null;
}

export const DEFAULT_ATTRIBUTION: AttributionSettings = {
  agencyPrefixes: ["ME", "QW", "TV", "YD"],
  podsStartDate: null,
};

/**
 * Pod named in an ad set: a built-in strategist as a separate word ("IH | Harris | KOJEVA 3" → HAR),
 * or an added pod's prefix as one of the "|" parts ("TRYBE | Larissa V | Jawline Angle" → Trybe).
 * A part matches its prefix ignoring case, spaces and punctuation ("Pod 0" → POD0), or by its first
 * word ("Caicos Pod" → CAICOS).
 */
export function podFromAdSetName(adsetName: string | null): PodCode | null {
  return podsFromAdSetName(adsetName)?.main ?? null;
}

/**
 * Who an ad set name credits: one pod, or an in-house pod together with a partner
 * ("Shameer | Trybe | UGC | …" → Shameer, partner Trybe), which both count it in full (owner, Oct 29).
 * Two in-house pods, or two partners, in one name is ambiguous; left for a human.
 */
export function podsFromAdSetName(adsetName: string | null): { main: PodCode; partner: PodCode | null } | null {
  if (!adsetName) return null;
  const words = new Set(adsetName.toUpperCase().split(/[^A-Z]+/).filter(Boolean));
  const parts = new Set(
    adsetName
      .split("|")
      .flatMap((s) => {
        const up = s.trim().toUpperCase();
        return [up.replace(/[^A-Z0-9]/g, ""), up.split(/[^A-Z0-9]+/).filter(Boolean)[0] ?? ""];
      })
      .filter(Boolean),
  );
  // A pod's strategist named in the ad set credits that pod, over another in-house added pod matched only
  // by its prefix ("Pod 0 | Reika | …" → POD 1, Reika's, after Pod 0 was split by person; owner, Nov 11).
  // Partners (Trybe) still count beside it, and built-in pods by name as before.
  const named = (p: Group) => (p.members ?? []).some((m) => m.toUpperCase().split(/[^A-Z]+/).filter(Boolean).every((w) => words.has(w)));
  const byMember = allPods().filter(named);
  const found = allPods().filter(
    (p) =>
      byMember.includes(p) ||
      ((p.prefix ? parts.has(p.prefix.toUpperCase()) : words.has(p.name.toUpperCase())) && !(byMember.length > 0 && p.prefix && p.inhouse !== false)),
  );
  if (found.length === 1) return { main: found[0]!.code, partner: null };
  const inhouse = found.filter((p) => p.inhouse !== false);
  const partners = found.filter((p) => p.inhouse === false);
  if (found.length === 2 && inhouse.length === 1 && partners.length === 1) return { main: inhouse[0]!.code, partner: partners[0]!.code };
  return null;
}

/** "QW  | 12 ROUND 3 | …" → true when "QW" is an agency prefix. */
export function isAgencyAdSet(adsetName: string | null, prefixes: string[]): boolean {
  const first = adsetName?.split("|")[0]?.trim().toUpperCase();
  return Boolean(first && prefixes.some((p) => p.toUpperCase() === first));
}

/** The earliest ad in an ad set that names a strategist: when the pods started. */
export function detectPodsStart(ads: AttributionAd[]): string | null {
  let first: string | null = null;
  for (const a of ads)
    if (a.createdTime && podFromAdSetName(a.adsetName) && (!first || a.createdTime < first)) first = a.createdTime;
  return first;
}

/**
 * Pod for a post from its ads (all copies). First match wins:
 * pod code in a standard ad name → strategist in an ad set → agency ad set prefix →
 * strategist in the ad name → configured legacy prefix → created before pods started (agency).
 * Ad sets are checked earliest ad first, so a winner copied into an unnamed Scale ad set
 * keeps the pod that made it.
 */
export function attributePod(
  ads: AttributionAd[],
  legacyPrefixMap: Record<string, PodCode> = {},
  settings: AttributionSettings = DEFAULT_ATTRIBUTION,
): { podCode: PodCode; partnerCode?: PodCode | null; source: Exclude<PodSource, "manual">; reason: string } | null {
  const ordered = [...ads].sort((a, b) => (a.createdTime ?? "").localeCompare(b.createdTime ?? ""));
  const origin = ordered[0];
  if (!origin) return null;

  const parsed = parseAdName(origin.name);
  if (parsed.podCode) return { podCode: parsed.podCode, source: "name", reason: "pod code in ad name" };

  for (const ad of ordered) {
    const pods = podsFromAdSetName(ad.adsetName);
    if (pods) return { podCode: pods.main, partnerCode: pods.partner, source: "adset", reason: `ad set "${ad.adsetName}"` };
  }
  for (const ad of ordered) {
    if (isAgencyAdSet(ad.adsetName, settings.agencyPrefixes))
      return { podCode: AGENCY.code, source: "adset", reason: `agency ad set "${ad.adsetName}"` };
  }

  const fromName = suggestPodCode(parsed, legacyPrefixMap);
  if (fromName) return { podCode: fromName.podCode, source: "name", reason: fromName.reason };

  if (settings.podsStartDate && origin.createdTime && origin.createdTime < settings.podsStartDate)
    return { podCode: AGENCY.code, source: "era", reason: "launched before the pods started" };
  return null;
}

/**
 * Pods for posts that nothing names (`open`), from another post of the same creative: one sharing an ad
 * code (`adCode`) whose pod is known (owner, Dec 15: landing-page test copies are new posts in "LP Tests | …"
 * ad sets). The earliest post with a pod wins, so the copies follow the pod that made the creative.
 */
export function copyCredit(
  posts: { postId: string; createdTime: string; codes: (string | null)[]; podId: string | null; coPodId: string | null; open: boolean }[],
): Map<string, { podId: string; coPodId: string | null }> {
  const byCode = new Map<string, { podId: string; coPodId: string | null; createdTime: string }>();
  for (const p of posts) {
    if (!p.podId) continue;
    for (const code of p.codes) {
      if (!code) continue;
      const had = byCode.get(code);
      if (!had || p.createdTime < had.createdTime) byCode.set(code, { podId: p.podId, coPodId: p.coPodId, createdTime: p.createdTime });
    }
  }
  const out = new Map<string, { podId: string; coPodId: string | null }>();
  for (const p of posts) {
    if (!p.open) continue;
    const found = p.codes
      .map((c) => (c ? byCode.get(c) : undefined))
      .filter((x) => !!x)
      .sort((a, b) => a.createdTime.localeCompare(b.createdTime))[0];
    if (found) out.set(p.postId, { podId: found.podId, coPodId: found.coPodId });
  }
  return out;
}
