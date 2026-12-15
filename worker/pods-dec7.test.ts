import { describe, expect, it } from "vitest";
import { podsFromAdSetName } from "../shared/attribution.ts";
import { POD_SLOTS } from "../shared/taxonomy.ts";
import { loadAddedPods } from "./pods.ts";
import { testDb } from "./testing/db.ts";

// Dec 7 (owner): Shameer leaves; Pod 4 - Alaina and Pod 6 - Corto join, credited by first name.
describe("migration 0035 on a live-like database (POD 0 present)", () => {
  async function liveDb() {
    const db = await testDb();
    // A fresh database gets no POD 0 (it's added on the live one); recreate that state, then rerun 0035.
    await db.prepare(`INSERT OR IGNORE INTO pods (id, code, name, color, kind, prefix, slot, inhouse, members) VALUES ('pod-0','POD0','Pod 0 - Andrei','#eb6834','pod','POD0',2,1,'["Andrei"]')`).run();
    const { readFileSync } = await import("node:fs");
    const sql = readFileSync(new URL("../migrations/0035_pods_dec7.sql", import.meta.url), "utf8");
    for (const stmt of sql.replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean)) await db.prepare(stmt).run();
    return db;
  }

  it("retires Shameer as of Dec 7 and adds Alaina and Corto as in-house pods with new colour slots", async () => {
    const db = await liveDb();
    const shameer = await db.prepare("SELECT active, left_on FROM pods WHERE id = 'shameer'").first<{ active: number; left_on: string }>();
    expect(shameer).toEqual({ active: 0, left_on: "2026-12-07" });
    const rows = (await db.prepare("SELECT id, name, slot, inhouse, members FROM pods WHERE id IN ('pod-4','pod-6') ORDER BY id").all()).results;
    expect(rows).toEqual([
      { id: "pod-4", name: "Pod 4 - Alaina", slot: 5, inhouse: 1, members: '["Alaina"]' },
      { id: "pod-6", name: "Pod 6 - Corto", slot: 6, inhouse: 1, members: '["Corto"]' },
    ]);
    expect(POD_SLOTS[5]).toBeDefined();
    expect(POD_SLOTS[6]).toBeDefined();
  });

  it("shows the pods by first name after 0036 (owner, Dec 8), crediting unchanged", async () => {
    const db = await liveDb();
    await db.prepare(`INSERT OR IGNORE INTO pods (id, code, name, color, kind, prefix, slot, inhouse, members) VALUES ('pod-2','PD2','Pod 2 - Adrian','#7d6a00','pod','POD2',4,1,'["Adrian"]')`).run();
    const { readFileSync } = await import("node:fs");
    const sql = readFileSync(new URL("../migrations/0036_pod_first_names.sql", import.meta.url), "utf8");
    for (const stmt of sql.replace(/--.*$/gm, "").split(";").map((x) => x.trim()).filter(Boolean)) await db.prepare(stmt).run();
    const names = (await db.prepare("SELECT id, name FROM pods WHERE id LIKE 'pod-%' ORDER BY id").all<{ id: string; name: string }>()).results;
    expect(names).toEqual([
      { id: "pod-0", name: "Andrei" },
      { id: "pod-2", name: "Adrian" },
      { id: "pod-4", name: "Alaina" },
      { id: "pod-6", name: "Corto" },
    ]);
    await loadAddedPods(db);
    expect(podsFromAdSetName("Adrian | Statics | Listicle 3")?.main).toBe("PD2");
    expect(podsFromAdSetName("Pod 2 | Adrian | Static | Sorry")?.main).toBe("PD2");
  });

  it("credits their ad sets by first name", async () => {
    const db = await liveDb();
    await loadAddedPods(db);
    expect(podsFromAdSetName("Corto | Statics | Morning Puff")?.main).toBe("PD6");
    expect(podsFromAdSetName("Alaina | Statics | Morning Puff")?.main).toBe("PD4");
  });

  it("removes Corto completely with 0038 (owner, Dec 14): pod, concepts, editor link and crediting", async () => {
    const db = await liveDb();
    await db.batch([
      db.prepare("INSERT INTO posts (id, media_type) VALUES ('p-c', 'video')"),
      db.prepare("INSERT INTO ads (id, post_id, name, adset_id, adset_name, campaign_name, status) VALUES ('c1', 'p-c', 'c1', 's1', 'Corto | UGC | Spanish Re-Dubs', 'CBO | Internal Pod | Spanish | Testing #4', 'ACTIVE')"),
      db.prepare("INSERT INTO assignments (post_id, pod_id, pod_source) VALUES ('p-c', 'pod-6', 'adset')"),
      db.prepare("INSERT INTO concepts (id, adset_id, adset_name, pod_id, label) VALUES ('k-c', 's1', 'Corto | UGC | Spanish Re-Dubs', 'pod-6', 'UGC | Spanish Re-Dubs')"),
      db.prepare("UPDATE ads SET concept_id = 'k-c' WHERE id = 'c1'"),
      db.prepare("INSERT INTO editors (id, name, pod_id) VALUES ('ed-corto', 'Corto', 'pod-6')"),
    ]);
    const { readFileSync } = await import("node:fs");
    const sql = readFileSync(new URL("../migrations/0038_remove_corto.sql", import.meta.url), "utf8");
    for (const stmt of sql.replace(/--.*$/gm, "").split(";").map((x) => x.trim()).filter(Boolean)) await db.prepare(stmt).run();
    expect(await db.prepare("SELECT id FROM pods WHERE id = 'pod-6'").first()).toBeNull();
    expect(await db.prepare("SELECT id FROM concepts WHERE pod_id = 'pod-6'").first()).toBeNull();
    expect(await db.prepare("SELECT concept_id FROM ads WHERE id = 'c1'").first()).toEqual({ concept_id: null });
    expect(await db.prepare("SELECT pod_id, pod_source FROM assignments WHERE post_id = 'p-c'").first()).toEqual({ pod_id: null, pod_source: null });
    expect(await db.prepare("SELECT pod_id FROM editors WHERE id = 'ed-corto'").first()).toEqual({ pod_id: null });
    // Alaina stays.
    expect(await db.prepare("SELECT id FROM pods WHERE id = 'pod-4'").first()).toEqual({ id: "pod-4" });
    await loadAddedPods(db);
    expect(podsFromAdSetName("Corto | UGC | Spanish Re-Dubs")?.main).not.toBe("PD6");
    expect(podsFromAdSetName("Alaina | Statics | Morning Puff")?.main).toBe("PD4");
  });
});
