import { useEffect, useRef, useState } from "react";
import type { ConceptCopyRow, ConceptDetail, MetaResponse } from "../../shared/api.ts";
import { addTotals, cpa, roas, ZERO_TOTALS, type Totals } from "../../shared/metrics.ts";
import { ANGLES, AWARENESS, FORMATS, MOTIVATIONS } from "../../shared/taxonomy.ts";
import { useApi } from "../api.ts";
import { dollars, int, money, ratio, shortDate } from "../format.ts";
import { PostDetailPanel } from "../pages/Rankings.tsx";
import { PlayableThumb } from "./AdPreview.tsx";
import { WinnerCall } from "./WinnerCall.tsx";
import { DailyCharts } from "./DailyCharts.tsx";
import { CpaValue, HitBadge, PodChip, RoasValue, Segmented, Tag, Thumb, useLockBodyScroll } from "./ui.tsx";

/** Opens a concept's card over the current page (an open group stays underneath; see drill.ts). */
export { conceptHref } from "../drill.ts";

const range = (from: string, to: string) => (from === to ? shortDate(from) : `${shortDate(from)} – ${shortDate(to)}`);

/** Spend, purchases, CPA and ROAS for one window, colored against the targets. */
/**
 * Every ad running the concept's creatives, by campaign and ad set, since launch (owner, Dec 10): the spend
 * behind a Spend winner or Breakthrough, and where it runs. BFCM copies are left out, as in the tiers.
 */
function Copies({ rows, meta }: { rows: ConceptCopyRow[]; meta: MetaResponse }) {
  if (rows.length === 0) return null;
  const total = rows.reduce<Totals>((acc, r) => addTotals(acc, r.totals), ZERO_TOTALS);
  type Group = { key: string; campaign: string; adset: string; own: boolean; byCode: boolean; ads: number; live: number; totals: Totals };
  const groups = new Map<string, Group>();
  for (const r of rows) {
    const key = `${r.campaignName ?? ""}|${r.adsetName ?? ""}`;
    const g = groups.get(key) ?? { key, campaign: r.campaignName ?? "—", adset: r.adsetName ?? "—", own: false, byCode: false, ads: 0, live: 0, totals: ZERO_TOTALS };
    g.own ||= r.own;
    g.byCode ||= !!r.byCode;
    g.ads++;
    if (r.status === "ACTIVE") g.live++;
    g.totals = addTotals(g.totals, r.totals);
    groups.set(key, g);
  }
  const list = [...groups.values()].sort((a, b) => b.totals.spendCents - a.totals.spendCents);
  const campaigns = new Set(list.map((g) => g.campaign)).size;
  return (
    <section>
      <h3 className="mb-1 font-extrabold text-ink">
        All copies · {rows.length} {rows.length === 1 ? "ad" : "ads"} in {campaigns} {campaigns === 1 ? "campaign" : "campaigns"}
      </h3>
      <p className="mb-2 text-xs text-ink-3">
        Every ad running its image or video, or with the same ad code (copies made as new posts, like landing-page tests), in any campaign, since launch: the spend behind its winner tier. BFCM copies are left out.
      </p>
      <Numbers t={total} meta={meta} />
      <table className="mt-3 w-full text-sm">
        <thead className="kicker text-left">
          <tr className="border-b-2 border-divider">
            <th className="py-1.5 pr-2 font-normal">Campaign · ad set</th>
            <th className="py-1.5 pr-2 text-right font-normal">Ads</th>
            <th className="py-1.5 pr-2 text-right font-normal">Spend</th>
            <th className="py-1.5 pr-2 text-right font-normal">Purch.</th>
            <th className="py-1.5 text-right font-normal">ROAS</th>
          </tr>
        </thead>
        <tbody>
          {list.map((g) => (
            <tr key={g.key} className="border-b border-divider align-top">
              <td className="py-1.5 pr-2">
                <div className="font-semibold text-ink">{g.campaign}</div>
                <div className="text-xs text-ink-3">
                  {g.adset}
                  {g.own && " · the test"}
                  {g.byCode && " · same ad code"}
                </div>
              </td>
              <td className="num py-1.5 pr-2 text-right text-ink-2" title={`${g.live} running now`}>
                {g.ads}
                {g.live > 0 && <span className="text-xs text-ink-3"> · {g.live} on</span>}
              </td>
              <td className="num py-1.5 pr-2 text-right font-bold text-ink">{money(g.totals.spendCents)}</td>
              <td className="num py-1.5 pr-2 text-right text-ink">{int(g.totals.purchases)}</td>
              <td className="py-1.5 text-right">
                <RoasValue value={roas(g.totals)} target={meta.targets.targetRoas} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Numbers({ t, meta }: { t: Totals; meta: MetaResponse }) {
  return (
    <dl className="grid grid-cols-2 gap-0.5 sm:grid-cols-4 border-2 border-divider bg-divider [&>div]:bg-page [&>div]:px-3 [&>div]:py-2">
      <div>
        <dt className="kicker">Spend</dt>
        <dd className="num font-bold text-ink">{money(t.spendCents)}</dd>
      </div>
      <div>
        <dt className="kicker">Purchases</dt>
        <dd className="num font-bold text-ink">{int(t.purchases)}</dd>
      </div>
      <div>
        <dt className="kicker">CPA</dt>
        <dd className="font-bold">
          <CpaValue value={cpa(t)} target={meta.targets.targetCpa} warnMax={meta.targets.cpaWarnMax} />
        </dd>
      </div>
      <div>
        <dt className="kicker">ROAS</dt>
        <dd className="font-bold">
          <RoasValue value={roas(t)} target={meta.targets.targetRoas} />
        </dd>
      </div>
    </dl>
  );
}

/**
 * A concept's card, sliding in from the right over whatever page is open: its result and why,
 * the numbers it was judged on, its tags, its ads and its daily spend. Esc or the backdrop closes it.
 */
export function ConceptDrawer({
  conceptId,
  meta,
  onClose,
  back,
}: {
  conceptId: string;
  meta: MetaResponse;
  onClose: () => void;
  /** When opened from a group's side card: return to it (Esc does too). */
  back?: { label: string; onBack: () => void };
}) {
  const [reload, setReload] = useState(0);
  const { data, error } = useApi<ConceptDetail>(`/api/concepts/${encodeURIComponent(conceptId)}${reload ? `?r=${reload}` : ""}`);
  const panel = useRef<HTMLDivElement>(null);
  // An ad's full card (every copy, performance, Gemini analysis) opens over the concept (owner, Nov 20).
  const [adPost, setAdPost] = useState<string | null>(null);
  const openAd = (postId: string) => {
    setAdPost(postId);
    panel.current?.scrollTo({ top: 0 });
  };
  useLockBodyScroll();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && (adPost ? setAdPost(null) : back ? back.onBack() : onClose());
    window.addEventListener("keydown", onKey);
    panel.current?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, back, adPost]);

  const k = data?.concept;
  const t = meta.targets;
  const top = data?.ads[0];
  const persona = k?.personaId ? meta.personas.find((p) => p.id === k.personaId)?.name : null;
  const sinceLaunch = k?.lateWindow && k.lateWindow.from === k.firstSpend;

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label={k ? `Concept ${k.label}` : "Concept"}>
      <button className="absolute inset-0 bg-black/40" aria-label="Close" onClick={onClose} />
      <div ref={panel} tabIndex={-1} className="slide-in drawer-scroll relative flex h-full w-full max-w-[640px] flex-col overflow-y-auto bg-page shadow-xl outline-none">
        <div className="sticky top-0 z-10 flex items-start justify-between gap-3 border-b-2 border-divider bg-page px-5 py-4">
          {adPost ? (
            <div className="min-w-0">
              <button type="button" onClick={() => setAdPost(null)} className="link mb-1 block max-w-full truncate text-left text-sm" title={k?.label}>
                ← Back to {k?.label ?? "concept"}
              </button>
              <div className="kicker">Ad</div>
              <h2 className="text-xl font-extrabold text-ink">Ad details</h2>
            </div>
          ) : (
          <div className="min-w-0">
            {back && (
              <button type="button" onClick={back.onBack} className="link mb-1 block max-w-full truncate text-left text-sm" title={back.label}>
                ← Back to {back.label}
              </button>
            )}
            <div className="kicker">Concept</div>
            <h2 className="truncate text-xl font-extrabold text-ink" title={k?.label}>
              {k?.label ?? "Loading…"}
            </h2>
            {k && (
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <PodChip podId={k.podId} coPodId={k.coPodId} />
                <HitBadge status={k.status} stillRunning={k.stillRunning} tier={k.tier} />
                <span className="text-xs text-ink-3">{k.adsetName}</span>
                {k.retestedIn.length > 0 && (
                  // A duplicate ad set merged into this concept (mergeRetests): its numbers count here.
                  <span className="text-xs text-ink-2" title="A duplicate of this concept's ad set; its ads count in this concept">
                    · Re-tested in {k.retestedIn.join(", ")}
                  </span>
                )}
              </div>
            )}
          </div>
          )}
          <button onClick={onClose} className="btn btn-secondary shrink-0" aria-label="Close concept">
            ✕
          </button>
        </div>

        {adPost && (
          <div className="px-5 py-5">
            <PostDetailPanel postId={adPost} range="all" targets={t} canEdit={meta.canEdit} />
          </div>
        )}
        {!adPost && error && <p className="px-5 py-6 text-sm text-ink-3">Couldn't load this concept: {error.message}</p>}
        {!adPost && k && data && (
          <div className="flex flex-col gap-6 px-5 py-5">
            {top && (
              <div className="flex gap-4">
                <PlayableThumb
                  postId={top.postId}
                  name={top.name}
                  mediaType={top.mediaType}
                  label={top.mediaType === "image" ? "Image" : "Video"}
                  url={top.thumbnailUrl}
                  className="h-48 w-36 shrink-0"
                />
                <button type="button" onClick={() => openAd(top.postId)} className="min-w-0 self-start text-left text-sm text-ink-2 hover:underline" title="Open the ad">
                  <div className="font-bold text-ink">{top.name}</div>
                  <div className="mt-1">
                    {k.ads} {k.ads === 1 ? "ad" : "ads"} · first spend {shortDate(k.firstSpend)}
                    {k.lastSpend && ` · last spend ${shortDate(k.lastSpend)}`}
                  </div>
                  <div className="mt-1">{money(k.allTime.spendCents)} spent since launch</div>
                  <div className="link mt-2">Open the ad card →</div>
                </button>
              </div>
            )}

            <WinnerCall k={k} meta={meta} onChanged={() => setReload((n) => n + 1)} />

            <section>
              <h3 className="mb-1 font-extrabold text-ink">Test · {range(k.firstSpend, k.windowEnd)}</h3>
              <p className="mb-2 text-xs text-ink-3">
                {k.turnedOff
                  ? `Every ad is turned off (last spend ${shortDate(k.windowEnd)}), so the test ended there and was judged on everything it spent.`
                  : k.qualifiedOn
                  ? `Judged from first spend to day ${t.testWindowDays}${k.windowEnd === k.qualifiedOn && k.qualifiedOn > k.firstSpend ? `, extended to ${shortDate(k.qualifiedOn)} when an ad reached $${t.minTestSpend}` : ""}.`
                  : `No single ad has spent $${t.minTestSpend} yet, so it isn't judged.`}{" "}
                Hit = CPA ≤ ${t.targetCpa} {t.hitRule === "both" ? "and" : "or"} ROAS ≥ {t.targetRoas}.
              </p>
              <Numbers t={k.window} meta={meta} />
            </section>

            {k.lateWindow && (
              <section>
                <h3 className="mb-1 font-extrabold text-ink">
                  Late hit · {range(k.lateWindow.from, k.lateWindow.to)}
                </h3>
                <p className="mb-2 text-xs text-ink-3">
                  {sinceLaunch ? "Its totals since launch reached target." : `${t.lateWindowDays} days in a row reached target after the test missed.`}
                </p>
                <Numbers t={k.lateWindow.totals} meta={meta} />
              </section>
            )}

            <section>
              <h3 className="mb-2 font-extrabold text-ink">Since launch</h3>
              <Numbers t={k.allTime} meta={meta} />
            </section>

            <Copies rows={data.copyRows ?? []} meta={meta} />

            {(k.angle || k.format || k.awareness || persona || k.atriaThemes.length > 0 || k.beliefGroups.length > 0 || k.motivations.length > 0) && (
              <section>
                <h3 className="mb-2 font-extrabold text-ink">Tags</h3>
                <div className="flex flex-wrap gap-1.5">
                  {k.angle && <Tag>Angle: {ANGLES[k.angle] ?? k.angle}</Tag>}
                  {k.format && <Tag>Format: {FORMATS[k.format] ?? k.format}</Tag>}
                  {k.awareness && <Tag tone="ink">{AWARENESS[k.awareness] ?? k.awareness}</Tag>}
                  {persona && <Tag tone="outline">Persona: {persona}</Tag>}
                  {k.beliefGroups.map((b) => (
                    <Tag key={b} tone="outline">
                      {b}
                    </Tag>
                  ))}
                  {k.motivations.map((m) => (
                    <Tag key={m} tone="accent">
                      {MOTIVATIONS[m] ?? m}
                    </Tag>
                  ))}
                  {k.atriaThemes.map((th) => (
                    <Tag key={th}>{th}</Tag>
                  ))}
                </div>
              </section>
            )}

            <section>
              <h3 className="mb-2 font-extrabold text-ink">Ads · {data.ads.length}</h3>
              <ul className="flex flex-col">
                {data.ads.map((a) => (
                  <li key={a.adId} className="border-b border-divider py-2.5">
                    <button type="button" onClick={() => openAd(a.postId)} className="flex w-full items-center gap-3 text-left hover:underline">
                      <Thumb mediaType={a.mediaType} label="" url={a.thumbnailUrl} className="h-14 w-11 shrink-0" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-semibold text-ink" title={a.name}>
                          {a.name}
                        </span>
                        <span className="num block text-xs text-ink-3">
                          {a.status === "ACTIVE" ? "Active" : a.status.toLowerCase().replace(/_/g, " ")} · test {money(a.window.spendCents)},{" "}
                          {int(a.window.purchases)} purch. · since launch {money(a.allTime.spendCents)}, CPA {dollars(cpa(a.allTime))}, ROAS{" "}
                          {ratio(roas(a.allTime))}
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>

            <Daily test={data.daily} copies={data.copiesDaily ?? []} hasCopies={(data.copyRows ?? []).some((r) => !r.own && r.totals.spendCents > 0)} targetRoas={t.targetRoas} />
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Daily spend and CPA. With copies elsewhere (a scaling ad set), "All copies" is the default: every ad running
 * its creatives, BFCM left out, like the All copies box; "The test" is the concept's own ads (owner, Dec 11).
 */
function Daily({ test, copies, hasCopies, targetRoas }: { test: ConceptDetail["daily"]; copies: ConceptDetail["daily"]; hasCopies: boolean; targetRoas: number }) {
  const [view, setView] = useState<"copies" | "test">("copies");
  const shown = hasCopies && view === "copies" ? copies : test;
  if (shown.length === 0 && test.length === 0) return null;
  return (
    <section>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-extrabold text-ink">Daily</h3>
        {hasCopies && (
          <Segmented
            label="Daily chart covers"
            value={view}
            onChange={setView}
            options={[
              { value: "copies", label: "All copies", title: "Every ad running its image or video, in any campaign but BFCM" },
              { value: "test", label: "The test", title: "Only the concept's own ads, in its testing ad set" },
            ]}
          />
        )}
      </div>
      <DailyCharts daily={shown} targetRoas={targetRoas} />
    </section>
  );
}
