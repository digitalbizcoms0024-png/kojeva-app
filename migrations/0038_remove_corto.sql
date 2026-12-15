-- Dec 14 2026 (owner): remove Corto (pod-6) from the hub completely, as Settings → Pods & agency →
-- Remove does (DELETE /api/pods/:id in worker/editing.ts): his ads go back to automatic crediting
-- ("Corto | …" ad sets now credit no pod), his concepts and editor link go, the pod row goes. The
-- rules fingerprint covers the pods table, so the first request after deploy re-credits every ad.
-- Each statement only touches pod-6 rows, so it does nothing where Corto was never added.
UPDATE assignments SET pod_id = NULL, pod_source = NULL WHERE pod_id = 'pod-6';
UPDATE assignments SET co_pod_id = NULL WHERE co_pod_id = 'pod-6';
UPDATE concepts SET co_pod_id = NULL WHERE co_pod_id = 'pod-6';
UPDATE editors SET pod_id = NULL WHERE pod_id = 'pod-6';
UPDATE ads SET concept_id = NULL WHERE concept_id IN (SELECT id FROM concepts WHERE pod_id = 'pod-6');
DELETE FROM concept_calls WHERE concept_id IN (SELECT id FROM concepts WHERE pod_id = 'pod-6');
DELETE FROM concepts WHERE pod_id = 'pod-6';
DELETE FROM pods WHERE id = 'pod-6';
