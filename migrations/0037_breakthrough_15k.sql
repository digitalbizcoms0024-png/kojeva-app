-- Breakthrough from $15,000 instead of $20,000 (owner, Dec 13), where the saved targets still hold
-- the old default; a value someone chose in Settings stays. Super Breakthrough ($50,000) and
-- $100k Elite ($100,000) come from the defaults (shared/metrics.ts DEFAULT_TARGETS).
UPDATE settings SET value = json_set(value, '$.breakthroughMinSpend', 15000)
 WHERE key = 'targets' AND json_extract(value, '$.breakthroughMinSpend') = 20000;
