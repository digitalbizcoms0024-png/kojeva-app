-- Dec 7 2026 (owner): Shameer leaves Kojeva today; Alaina and Corto join as in-house CS.
-- Shameer becomes a former pod: his data stays everywhere and his ad sets still credit him; he leaves
-- the pod leaderboard's default view, the in-house views and spend by pod for ranges ending today or later.
-- Live database only (where POD 0 exists), like the inserts below.
UPDATE pods SET active = 0, left_on = '2026-12-07' WHERE id = 'shameer' AND active = 1 AND EXISTS (SELECT 1 FROM pods WHERE id = 'pod-0');

-- Pod 4 - Alaina and Pod 6 - Corto: credited by their first name in ad set names ("Corto | Statics | …"),
-- like Andrei, Reika and Adrian. Colour slots 5 and 6 are new in POD_SLOTS. Only where POD 0 exists
-- (not on a fresh or sample database).
INSERT OR IGNORE INTO pods (id, code, name, color, kind, prefix, slot, inhouse, members)
  SELECT 'pod-4', 'PD4', 'Pod 4 - Alaina', '#55aaff', 'pod', 'POD4', 5, 1, '["Alaina"]' WHERE EXISTS (SELECT 1 FROM pods WHERE id = 'pod-0');
INSERT OR IGNORE INTO pods (id, code, name, color, kind, prefix, slot, inhouse, members)
  SELECT 'pod-6', 'PD6', 'Pod 6 - Corto', '#bb55ff', 'pod', 'POD6', 6, 1, '["Corto"]' WHERE EXISTS (SELECT 1 FROM pods WHERE id = 'pod-0');
