import { beforeEach, describe, expect, it } from "vitest";
import type { ConceptDetail } from "../shared/api.ts";
import type { Env } from "./env.ts";
import app from "./index.ts";
import { bumpStats } from "./cache.ts";
import { attribute } from "./meta/sync.ts";
import { loadConcepts } from "./queries.ts";
import { testDb } from "./testing/db.ts";

// Owner, Dec 15: a Breakthrough's video re-uploaded into "LP Tests | …" ad sets to test landing pages is a
// new video and a new post, so only its name ties it to the winner. Real names from Meta.
const TEST = "26 NOV 2026 | VIDEO | MxA-1-AD123 - Combine Winning Ads (Greenscreen)-ADS-597 |  | Harris | AI UGC | Reaction Greenscreen";
const LP = "11 DEC 2026 | VIDEO | MxA-1-AD123 - Combine Winning Ads (Greenscreen)-ADS-597";
const ITERATION = "11 DEC 2026 | VIDEO | Kojeva ADS-597 Iteration 1 - Alt B - Creator 2 reveal only";

let env: Env;

async function ad(id: string, post: string, name: string, asset: string, adset: [string, string], campaign: string) {
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO posts (id, media_type) VALUES (?1, 'video')").bind(post),
    env.DB.prepare(
      "INSERT INTO ads (id, post_id, name, adset_id, adset_name, campaign_name, status, created_time, asset_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'ACTIVE', ?7, ?8)",
    ).bind(id, post, name, adset[0], adset[1], campaign, id === "test" ? "2026-10-01T00:00:00Z" : "2026-10-05T00:00:00Z", asset),
  ]);
}

async function spend(adId: string, from: number, to: number, dollars: number, roasX: number) {
  for (let d = from; d <= to; d++)
    await env.DB.prepare(
      "INSERT INTO ad_daily (ad_id, date, spend_cents, impressions, link_clicks, purchases, revenue_cents) VALUES (?1, ?2, ?3, 1000, 10, ?4, ?5)",
    )
      .bind(adId, `2026-10-${String(d).padStart(2, "0")}`, dollars * 100, Math.round(dollars / 25), Math.round(dollars * 100 * roasX))
      .run();
}

beforeEach(async () => {
  env = { DB: await testDb(), META_APP_ID: "x", META_AD_ACCOUNT_ID: "act_1", META_GRAPH_VERSION: "v26.0", ACCESS_TEAM_DOMAIN: "" } as Env;
  // The test (a hit), its Post ID copy in Cost Cap (same post), an LP copy (new post, new video) and
  // another creative of the same brief (ADS-597 iteration, new post): only the first three are the creative.
  await ad("test", "p-test", TEST, "v:1", ["s1", "IH | Harris | Reaction Greenscreen"], "CBO | Internal Pod | Testing #2");
  await ad("costcap", "p-test", `${TEST} | Post ID`, "v:1", ["cc", "Top Spenders #2 | $17"], "CBO | Cost Cap | Scale (New)");
  await ad("lp", "p-lp", LP, "v:2", ["lp1", "LP Tests | Listicle6 | Top Ads"], "ABO | Broad Testing");
  await ad("iter", "p-iter", ITERATION, "v:3", ["lp2", "LP Tests | Advertorial | How Long Does It last"], "ABO | Broad Testing");
  await spend("test", 1, 3, 100, 2.5);
  await spend("costcap", 4, 23, 300, 1.9);
  await spend("lp", 5, 14, 100, 1.7);
  await spend("iter", 5, 14, 50, 1.0);
  await attribute(env.DB);
  await bumpStats(env.DB);
});

describe("copies by ad code (Dec 15)", () => {
  it("counts a landing-page copy (new post, new video) toward the winner's tier, but not another creative of the brief", async () => {
    const k = (await loadConcepts(env.DB)).find((c) => c.conceptId === "s1")!;
    expect(k.status).toBe("hit");
    expect(k.copies!.spendCents).toBe((300 + 6000 + 1000) * 100);
    expect(k.tier).toBe("spend");
  });

  it("lists it on the concept card, marked as matched by ad code", async () => {
    const res = await app.fetch(new Request("https://hub.test/api/concepts/s1"), env, {} as ExecutionContext);
    const body = (await res.json()) as ConceptDetail;
    expect(body.copyRows.map((r) => [r.adId, r.own, !!r.byCode])).toEqual([
      ["costcap", false, false],
      ["lp", false, true],
      ["test", true, false],
    ]);
    expect(body.copiesDaily.reduce((n, r) => n + r.spendCents, 0)).toBe(body.concept.copies!.spendCents);
  });

  it("credits the copy's post to the creative's pod; the other creative stays unassigned", async () => {
    const rows = (
      await env.DB.prepare("SELECT post_id, pod_id, pod_source FROM assignments ORDER BY post_id").all<{ post_id: string; pod_id: string | null; pod_source: string | null }>()
    ).results;
    expect(rows).toEqual([
      { post_id: "p-iter", pod_id: null, pod_source: null },
      { post_id: "p-lp", pod_id: "harris", pod_source: "copy" },
      { post_id: "p-test", pod_id: "harris", pod_source: "adset" },
    ]);
  });

  it("never overrides a pod set by hand", async () => {
    await env.DB.prepare("UPDATE assignments SET pod_id = 'ali', pod_source = 'manual' WHERE post_id = 'p-lp'").run();
    await attribute(env.DB);
    const row = await env.DB.prepare("SELECT pod_id, pod_source FROM assignments WHERE post_id = 'p-lp'").first();
    expect(row).toEqual({ pod_id: "ali", pod_source: "manual" });
  });

  it("writes nothing when nothing changed", async () => {
    let writes = 0;
    const isWrite = (sql: string) => /^\s*(INSERT|UPDATE|DELETE)/i.test(sql);
    const db = env.DB;
    const spy = new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare")
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (!isWrite(sql) || sql.includes("settings") || sql.includes("snapshots")) return stmt;
            return new Proxy(stmt, {
              get(s, p) {
                if (p === "run") return () => ((writes++), s.run());
                if (p === "bind") return (...args: unknown[]) => { const b = s.bind(...args); return new Proxy(b, { get(bs, bp) { if (bp === "run") return () => ((writes++), bs.run()); const v = Reflect.get(bs, bp); return typeof v === "function" ? v.bind(bs) : v; } }); };
                const v = Reflect.get(s, p);
                return typeof v === "function" ? v.bind(s) : v;
              },
            });
          };
        if (prop === "batch")
          return (stmts: D1PreparedStatement[]) => ((writes += stmts.length), target.batch(stmts));
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as D1Database;
    await attribute(spy);
    expect(writes).toBe(0);
    // And the counter does see writes: a missing code is filled (plus the stats version bump).
    await db.prepare("UPDATE ads SET ad_code = NULL WHERE id = 'lp'").run();
    await attribute(spy);
    expect(writes).toBeGreaterThan(0);
  });
});
