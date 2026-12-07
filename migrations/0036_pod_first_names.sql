-- Pods show just the person's first name (owner, Dec 8): "Pod 2 - Adrian" → "Adrian". Display only:
-- crediting is unchanged, by members (the first name in an ad set) and prefix (POD0 / POD1 / … still work).
UPDATE pods SET name = 'Andrei' WHERE id = 'pod-0';
UPDATE pods SET name = 'Reika' WHERE id = 'pod-1';
UPDATE pods SET name = 'Adrian' WHERE id = 'pod-2';
UPDATE pods SET name = 'Alaina' WHERE id = 'pod-4';
UPDATE pods SET name = 'Corto' WHERE id = 'pod-6';
