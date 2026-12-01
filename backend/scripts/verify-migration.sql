-- Post-migration integrity checks for the Render PostgreSQL -> Supabase migration.
-- Safe/read-only. Run against the migrated Supabase database and compare the
-- output with the row counts captured by backup-db.sh before the cutover.

-- 1. Row counts (must match the pre-migration counts exactly).
SELECT 'users' AS table_name, count(*) AS rows FROM "users"
UNION ALL SELECT 'worker_profiles', count(*) FROM "worker_profiles"
UNION ALL SELECT 'agent_profiles', count(*) FROM "agent_profiles"
UNION ALL SELECT 'events', count(*) FROM "events"
UNION ALL SELECT 'applications', count(*) FROM "applications"
UNION ALL SELECT 'complaints', count(*) FROM "complaints"
ORDER BY table_name;

-- 2. Orphan checks (all must return 0).
SELECT count(*) AS orphan_worker_profiles FROM "worker_profiles" wp
  LEFT JOIN "users" u ON u.id = wp."userId" WHERE u.id IS NULL;
SELECT count(*) AS orphan_agent_profiles FROM "agent_profiles" ap
  LEFT JOIN "users" u ON u.id = ap."userId" WHERE u.id IS NULL;
SELECT count(*) AS orphan_events FROM "events" e
  LEFT JOIN "users" u ON u.id = e."agentId" WHERE u.id IS NULL;
SELECT count(*) AS orphan_applications FROM "applications" a
  LEFT JOIN "events" e ON e.id = a."eventId"
  LEFT JOIN "users" u ON u.id = a."workerId"
  WHERE e.id IS NULL OR u.id IS NULL;
SELECT count(*) AS orphan_complaints FROM "complaints" c
  LEFT JOIN "applications" a ON a.id = c."applicationId" WHERE a.id IS NULL;

-- 3. Duplicate checks (unique indexes must already make these 0).
SELECT count(*) AS duplicate_firebase_uids FROM (
  SELECT "firebaseUid" FROM "users" WHERE "firebaseUid" IS NOT NULL
  GROUP BY "firebaseUid" HAVING count(*) > 1
) d;
SELECT count(*) AS duplicate_supabase_uids FROM (
  SELECT "supabaseUid" FROM "users" WHERE "supabaseUid" IS NOT NULL
  GROUP BY "supabaseUid" HAVING count(*) > 1
) d;

-- 4. Identity coverage: existing users keep firebaseUid until they are explicitly
--    linked. This is expected to be "linked = 0" immediately after cutover.
SELECT
  count(*) FILTER (WHERE "firebaseUid" IS NOT NULL) AS users_with_firebase,
  count(*) FILTER (WHERE "supabaseUid" IS NOT NULL) AS users_linked_to_supabase,
  count(*) FILTER (WHERE "supabaseUid" IS NULL AND role <> 'ADMIN') AS non_admin_pending_link
FROM "users";

-- 5. Admin accounts must never be auto-created by the public login endpoint.
--    Review these manually; they are expected to exist.
SELECT id, "firebaseUid", "supabaseUid", "authEmail", "createdAt"
FROM "users" WHERE role = 'ADMIN' ORDER BY "createdAt";

-- 6. Money/workflow spot-check: payment lifecycle values survive the copy.
SELECT "paymentStatus", count(*) FROM "applications" GROUP BY "paymentStatus" ORDER BY 1;
SELECT "status", count(*) FROM "applications" GROUP BY "status" ORDER BY 1;
