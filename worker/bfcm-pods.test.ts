import { beforeEach, describe, expect, it } from "vitest";
import type { BfcmResponse } from "../shared/api.ts";
import type { Env } from "./env.ts";
import app from "./index.ts";
import { bumpStats } from "./cache.ts";
import { bfcmGroup, judgeBfcmAdset } from "./bfcm.ts";
import { DEFAULT_TARGETS, ZERO_TOTALS } from "../shared/metrics.ts";
import { testDb } from "./testing/db.ts";

// "BFCM by pod" (owner, Nov 26): promo ad sets grouped by the pod their name credits, the agency
// ("Agency | …" on this page only) or General In-house. Names are real BFCM ad sets.
let env: Env;

async function ad(id: string, adset: string, status: string, dollars: number) {
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO posts (id, media_type) VALUES (?1, 'image')").bind("p-" + id),
    env.DB.prepare(
      "INSERT INTO ads (id, post_id, name, adset_id, adset_name, campaign_name, status, created_time) VALUES (?1, ?2, ?1, ?3, ?3, 'CBO | Promo | BFCM', ?4, '2026-11-10T00:00:00Z')",
    ).bind(id, "p-" + id, adset, status),
    env.DB.prepare(
      "INSERT INTO ad_daily (ad_id, date, spend_cents, impressions, link_clicks, purchases, revenue_cents) VALUES (?1, '2026-11-20', ?2, 1000, 10, 1, ?3)",
    ).bind(id, dollars * 100, dollars * 200),
  ]);
}

beforeEach(async () => {
  env = { DB: await testDb(), META_APP_ID: "x", META_AD_ACCOUNT_ID: "act_1", META_GRAPH_VERSION: "v26.0", ACCESS_TEAM_DOMAIN: "" } as Env;
});

describe("BFCM by pod", () => {
  it("groups ad sets by pod name, Agency prefix or General In-house", () => {
    expect(bfcmGroup("Ali | Statics | Black Friday | Batch #1")).toBe("ali");
    expect(bfcmGroup("Agency | Statics | Black Friday | Batch #4")).toBe("agency");
    expect(bfcmGroup("YD | R1-S10 | Statics")).toBe("agency");
    // Copies of a pod's ads in an ad set that doesn't name the pod are General In-house (owner).
    expect(bfcmGroup("Statics | Early Black Friday | Batch #5")).toBe("general");
    expect(bfcmGroup(null)).toBe("general");
  });

  it("returns each promo ad set's days, live ads and group", async () => {
    await ad("a1", "Agency | Statics | Black Friday | Batch #4", "ACTIVE", 400);
    await ad("a2", "Agency | Statics | Black Friday | Batch #4", "PAUSED", 100);
    await ad("g1", "Statics | Black Friday | Batch #8", "ACTIVE", 300);
    await ad("s1", "Shameer | Black Friday | The Apology", "ACTIVE", 25);
    await bumpStats(env.DB);
    const res = await app.fetch(new Request("https://hub.test/api/bfcm"), env, {} as ExecutionContext);
    const body = (await res.json()) as BfcmResponse;
    const by = new Map(body.adsets.map((s) => [s.name, s]));
    expect(by.get("Agency | Statics | Black Friday | Batch #4")).toMatchObject({ group: "agency", liveAds: 1 });
    expect(by.get("Agency | Statics | Black Friday | Batch #4")!.daily.reduce((n, d) => n + d.spendCents, 0)).toBe(500 * 100);
    expect(by.get("Statics | Black Friday | Batch #8")).toMatchObject({ group: "general", liveAds: 1 });
    expect(by.get("Shameer | Black Friday | The Apology")).toMatchObject({ group: "shameer" });
  });
});

describe("BFCM ad sets judged like concepts (owner, Dec 2)", () => {
  const T = { ...DEFAULT_TARGETS };
  /** `dollars` a day at ROAS `roasX` from Nov `from` to `to`, all on one ad. */
  const run = (from: number, to: number, dollars: number, roasX: number) => {
    const daily = [];
    const ad: [string, number][] = [];
    for (let d = from; d <= to; d++) {
      const date = "2026-11-" + String(d).padStart(2, "0");
      daily.push({ ...ZERO_TOTALS, date, spendCents: dollars * 100, purchases: Math.round(dollars / 20), revenueCents: Math.round(dollars * 100 * roasX) });
      ad.push([date, dollars * 100]);
    }
    return { daily, ads: new Map([["a1", ad]]) };
  };

  it("hits on its first 3 days at target, once an ad has spent $100", () => {
    const { daily, ads } = run(10, 14, 60, 2);
    expect(judgeBfcmAdset(daily, ads, false, "2026-11-20", T)).toEqual({ status: "hit", tier: "kpi" });
  });

  it("misses below target, and is still testing before day 3", () => {
    const miss = run(10, 14, 60, 1);
    expect(judgeBfcmAdset(miss.daily, miss.ads, false, "2026-11-14", T).status).toBe("miss");
    const early = run(10, 11, 60, 2);
    expect(judgeBfcmAdset(early.daily, early.ads, false, "2026-11-11", T).status).toBe("testing");
  });

  it("turned off under $100 in total is a miss, never a hit", () => {
    const { daily, ads } = run(10, 11, 20, 5);
    expect(judgeBfcmAdset(daily, ads, true, "2026-11-20", T).status).toBe("miss");
  });

  it("becomes a Spend winner on $5k of BFCM spend near KPI", () => {
    const { daily, ads } = run(1, 25, 220, 2);
    expect(judgeBfcmAdset(daily, ads, false, "2026-11-26", T)).toEqual({ status: "hit", tier: "spend" });
  });

  it("uses the same Breakthrough ($15k) and Super Breakthrough ($50k) as the pods (owner, Dec 13)", () => {
    // 25 days at $640 = $16,000; at $2,200 = $55,000 (Caicos 040 spent $53.7k at ROAS 1.78).
    const brk = run(1, 25, 640, 1.8);
    expect(judgeBfcmAdset(brk.daily, brk.ads, false, "2026-11-26", T)).toEqual({ status: "hit", tier: "breakthrough" });
    const sup = run(1, 25, 2200, 1.8);
    expect(judgeBfcmAdset(sup.daily, sup.ads, false, "2026-11-26", T)).toEqual({ status: "hit", tier: "super_breakthrough" });
  });
});
