# GigCater: Firebase/AWS → Supabase Migration

Deployment branch: `migration/supabase-auth-storage`. The Render Blueprint targets staging. Hosted staging runs Express in production mode to disable demo access, while `GIGCATER_ENV_FILE=.env.staging` selects staging configuration.

This document covers the code migration that is complete, the database/storage
data migration that still needs credentials, and the production cutover and
rollback procedure.

---

## 1. What changed in code

### Authentication
- The backend now verifies **Supabase access tokens server-side** via
  `supabase.auth.getUser()` (`backend/src/supabase.ts`), not by decoding a JWT
  locally.
- `POST /api/auth/google` accepts `{ accessToken, requestedRole }` (Supabase) as
  the primary path. The legacy `{ idToken, requestedRole }` Firebase path remains
  temporarily so the current live flow and rollback keep working.
- Both paths return the **same application JWT** (7-day, signed with
  `JWT_SECRET`). This preserves every existing route, middleware, role check,
  dashboard, event, application, attendance, and payment workflow unchanged.
- `POST /api/auth/link-legacy` attaches a Supabase identity to an existing
  Firebase account only when **both** a Supabase access token and a Firebase ID
  token verify (`hasBothIdentityProofs`). It never links by email, never merges
  accounts, never changes a role, and refuses to reassign an existing link.
- New accounts created through Supabase Google OAuth receive the normal
  Worker/Agent role selection. Admin accounts still cannot be created or
  role-switched through public endpoints.
- Frontend auth now uses Supabase Google OAuth (redirect flow). The login screen
  keeps a one-time **"Link it safely"** action for existing accounts. On logout,
  both the app JWT and the Supabase session are cleared.

### Storage
- AWS S3 presigning and the mock S3 upload endpoint are removed from app code.
- There is **one private bucket**, `gigcater-private`. Nothing in it is
  world-readable; the browser never receives a storage credential.
- Uploads go through `POST /api/upload/file` with the raw file body. The server:
  1. requires authentication and Worker/Agent role,
  2. validates the file type, MIME type, non-empty body, and per-type size limit,
  3. derives the object key from the authenticated user id (no user-supplied paths),
  4. uploads with the **service-role key** (never sent to the browser),
  5. returns only the object key — no URL.
- Reads go through `GET /api/upload/media-url?key=<objectKey>`, which:
  1. requires authentication,
  2. accepts only keys this backend generated (`user_<id>/<type>_<ts>_<name>`, plus
     the legacy `uploads/` and `private/` S3 layouts preserved by the data copy),
  3. authorizes the requester (`canReadObject` in `utils/upload-validation.ts`),
  4. returns a **short-lived signed URL** (1 hour) from the private bucket.
- Authorization rules:
  - ID proofs and anything under the legacy `private/` prefix: the owner or an Admin only.
  - Profile photos: any authenticated user (marketplace browsing), unchanged.
  - Check-in/check-out photos and payment proofs: the Worker on the application, the
    Agent who owns the application's event, and Admins. Ownership is resolved from the
    `applications` row (`workerId`, `event.agentId`) for the requested key — the key's
    owner prefix alone is never sufficient, and an object not referenced by any
    application is refused. If that lookup fails the request fails closed (503).
  - Admin accounts may read any object.
- ID proofs additionally remain streamable through
  `GET /api/profile/id-proof/:role/:userId` (owner or Admin), which keeps the
  existing "View ID Proof" buttons working without exposing the bucket.
- `GET /api/upload/diagnostics` is Admin-only and read-only: it reports bucket
  reachability and whether configuration exists, never keys or contents.
- `frontend/src/mediaUrl.ts` exposes `useMediaUrl` / `resolveMediaUrl`: it caches
  signed URLs in memory, refreshes them before expiry, returns already-stored full
  URLs (e.g. legacy S3) unchanged, and falls back to the read-only `/media` route for
  pre-migration relative keys. `SecureImage` renders an image once its URL resolves.
- The local `/media` route is retained read-only for pre-migration local files, but
  it now serves **only** legacy marketplace profile photos
  (`uploads/user_<id>/profilePhoto_<ts>_<name>`). Attendance photos, payment proofs,
  ID documents, anything under `private/`, and any other path return `404`, because
  those are reachable solely through the authenticated `media-url` / `id-proof`
  routes. `CORS_ORIGIN` accepts a comma-separated list.

### Schema
New nullable columns in `users`:
- `supabaseUid String? @unique`
- `authEmail String?` (informational only — never used for matching)

Migration: `backend/prisma/migrations/20261121000000_add_supabase_auth/migration.sql`.
No IDs, relations, or existing columns are modified.

---

## 2. Backup status and required action

A dump exists at `backups/gigcater_20261118_124306.dump` (12,030 bytes, SHA-256
`427f1ef3ebd755963bd62e3f02b9c06b11d919c2d289dc2e28ad20c1347d29b8`).

**It is too small to trust as a populated marketplace backup.** Treat it as
schema-only/partial until proven otherwise. `psql`/`pg_dump`/`pg_restore` are not
installed on this machine, so it could not be verified or a fresh dump produced.

Before any database migration, run this against the **current Render database**
with PostgreSQL client tools 16+:

```bash
DATABASE_URL='<Render external connection string>' ./backend/scripts/backup-db.sh
```

It writes a custom-format dump, SHA-256 checksum, and pre-migration row counts to
`backups/` (git-ignored). Restore-test that dump into a scratch PostgreSQL/Supabase
project and compare row counts. This is a hard go/no-go gate.

---

## 3. Manual Supabase configuration required

### 3.1 Project and database
1. Create/choose the Supabase project; note the project ref and database password.
2. Backend `DATABASE_URL`: use the **Session pooler** connection string (port
   5432) with `sslmode=require`; Prisma on Render needs a persistent connection.
3. Do not point production at the new database until the cutover window.

### 3.2 Google OAuth (Supabase Auth)
1. In Google Cloud Console, create/update an OAuth 2.0 Web client.
2. Authorized redirect URI: `https://<project-ref>.supabase.co/auth/v1/callback`.
3. In Supabase → Authentication → Providers → Google: enable it and paste the
   Google client ID and secret.
4. Supabase → Authentication → URL Configuration:
   - Site URL: `https://<frontend-service>.onrender.com`
   - Additional redirect URLs: the same production URL and `http://localhost:3000`.
5. Never place Google client secrets or the Supabase service-role key in `VITE_*`
   variables.

### 3.3 Storage bucket
Create **one** bucket (Dashboard → Storage): `gigcater-private`, **Private**.

All uploads and signed-URL generation use the service-role key server-side, so no
anonymous insert/select policies are required and no object is publicly reachable.
If a bucket with a different name is used, set `SUPABASE_BUCKET` to match.

### 3.4 Render environment variables

Backend service (secrets — set in Render dashboard, never in git):

| Variable | Value |
|---|---|
| `DATABASE_URL` | Supabase session-pooler URL, `sslmode=require` |
| `JWT_SECRET` | keep the existing strong value |
| `SUPABASE_URL` | `https://<project-ref>.supabase.co` |
| `SUPABASE_ANON_KEY` | anon public key |
| `SUPABASE_SERVICE_ROLE_KEY` | service-role secret (server only) |
| `SUPABASE_BUCKET` | `gigcater-private` (private bucket) |
| `CORS_ORIGIN` | production frontend origin (exact URL) |
| `NODE_ENV` | `production` |
| `FIREBASE_SERVICE_ACCOUNT` | keep during the linking window (optional after) |

Frontend static site:

| Variable | Value |
|---|---|
| `VITE_API_BASE` | `https://<backend-service>.onrender.com/api` |
| `VITE_SUPABASE_URL` | `https://<project-ref>.supabase.co` |
| `VITE_SUPABASE_ANON_KEY` | anon public key |
| `VITE_FIREBASE_*` | keep during the linking window |

The frontend needs no bucket name or storage key: media URLs are issued by the backend.

### 3.5 Local startup (backend and frontend)

The backend loads `.env` by default. `npm run dev:staging` passes `--staging`, which
loads **`.env.staging` explicitly** (`backend/src/env.ts`); `NODE_ENV=staging` or
`GIGCATER_ENV_FILE=<file>` select it too. In staging the backend refuses to start when
`DATABASE_URL` is missing or identical to the local `.env` database, and it logs only the
file name and that the URL is set — never the value.

The frontend uses Vite modes: `npm run dev` loads `.env` / `.env.local`, and
`npm run dev:staging` (`vite --mode staging`) loads `.env.staging`. `vite.config.ts`
warns with variable **names only** when `VITE_SUPABASE_URL` or
`VITE_SUPABASE_ANON_KEY` is missing for the active mode. Neither file may contain the
service-role key.

Backend build command should include Prisma generation:
`npm ci --include=dev && npm run prisma:generate && npm run build`; start: `npm start`.
These are Render dashboard settings; no deployment was changed from here.

---

## 4. Database migration (Render PostgreSQL → Supabase PostgreSQL)

Prerequisite: a verified fresh backup (§2) and a scratch restore rehearsal.

1. **Freeze writes** (stop the backend service or enable maintenance mode).
2. Take the final dump with `backup-db.sh` and record row counts.
3. Restore into the **empty** staging/Supabase database with the guarded script
   (dry run by default; refuses a non-empty target or a target equal to the source):
   ```bash
   TARGET_DATABASE_URL="$SUPABASE_DATABASE_URL" \
     ./backend/scripts/restore-to-staging.sh backups/gigcater_<stamp>.dump
   # inspect, then:
   TARGET_DATABASE_URL="$SUPABASE_DATABASE_URL" APPLY=yes VERIFY=yes \
     ./backend/scripts/restore-to-staging.sh backups/gigcater_<stamp>.dump
   ```
   `pg_restore --single-transaction --exit-on-error` restores every table, primary
   key, unique constraint and foreign key as-is; user ids and all relationships are
   preserved, and no sequence/UUID regeneration occurs.
4. Apply the new schema migration only (adds two nullable columns + one index):
   ```bash
   cd backend
   npx prisma migrate deploy
   ```
   **Never** run `prisma db push`, `prisma migrate reset`, or `prisma migrate dev`
   against production.
5. Verify with `backend/scripts/verify-migration.sql`:
   - row counts equal the pre-migration counts,
   - all orphan checks are `0`,
   - no duplicate `firebaseUid`/`supabaseUid`,
   - `ADMIN` accounts still exist with their roles,
   - payment and application status counts match.
6. Keep the Render database untouched and available for rollback.

---

## 5. Storage migration (S3 → Supabase Storage)

The current AWS bucket has two key areas: `uploads/user_<id>/...` (shared media)
and `private/user_<id>/...` (ID proofs). Preserve keys **exactly**: the backend
read policy (`parseObjectKey`) recognizes both legacy layouts, keeps `private/**`
owner/Admin-only, and the ID-proof route depends on the same keys.

Supabase Storage is S3-compatible. Using `rclone` (or `aws s3 sync` against the
Supabase S3 endpoint) with Supabase S3 access keys:

```bash
# copy both areas into the single private bucket, preserving key prefixes
rclone copy aws:gigcater-uploads supabase:gigcater-private --include "/uploads/**"
rclone copy aws:gigcater-uploads supabase:gigcater-private --include "/private/**"
```

Also copy any files under local `backend/storage/` into the same key layout for
local/test data.

Values stored as full S3 URLs keep loading from S3 while AWS remains up. To finish
the storage cutover, rewrite those columns to the **object key** (the URL path)
*after* verifying the copied objects, so the backend can sign them from the
private bucket:

```sql
UPDATE agent_profiles
SET photos = regexp_replace(photos,
  '^https://gigcater-uploads\.s3\.[a-z0-9-]+\.amazonaws\.com/', '')
WHERE photos LIKE 'https://gigcater-uploads.s3.%.amazonaws.com/%';
```

Apply the equivalent rewrite to `worker_profiles.profilePhotoKey` / `idProofKey`,
`applications.checkInPhoto`, `applications.checkOutPhoto` and
`applications.paymentProofKey`. Local mock URLs
(`http://localhost:<port>/media/<key>`) can be rewritten to `<key>` the same way.

Do **not** delete the AWS bucket or Firebase project until the rollback window
has closed.

---

## 6. Identity cutover

Recommended two-phase rollout to avoid duplicate accounts:

**Phase A — linking window (Firebase still enabled)**
1. Deploy the new backend with Supabase + Firebase credentials.
2. Deploy the new frontend.
3. Existing users sign in via **"Already had a GigCater account? Link it safely"**:
   Firebase popup proves the legacy identity, Supabase OAuth proves the new one,
   backend links both, role/history preserved.
4. New users can sign in normally with Google; they get Supabase-backed accounts.
5. Track coverage:
   ```sql
   SELECT count(*) FILTER (WHERE "supabaseUid" IS NULL) AS still_unlinked,
          count(*) FILTER (WHERE "supabaseUid" IS NOT NULL) AS linked
   FROM "users";
   ```
   Admin accounts must be linked too; linking never changes their role.
6. Users who skip linking and just sign in create a new, empty account. Those
   duplicates have no profiles/applications and can be removed manually after
   review; no email-based auto-merge is performed by design.

**Phase B — final cutover**
1. Freeze writes, final database dump/restore, verify.
2. Copy storage; verify a sample of profile/attendance photos load for an Agent
   and one ID proof loads for its owner and an Admin, and is refused (403) for an
   unrelated Worker or Agent.
3. Point Render `DATABASE_URL` at Supabase and redeploy.
4. Disable the Firebase login/linking path once all accounts are linked, and
   remove the Firebase login UI.
5. Keep Render PostgreSQL, Firebase, and AWS read-only for the rollback window.

---

## 7. Production cutover checklist

- [ ] Fresh production dump created, checksummed, restore-tested
- [ ] Supabase project, Google provider, redirect URLs configured
- [ ] Private storage bucket `gigcater-private` created and reachable via Admin diagnostics
- [ ] Render env vars set (no secrets in git)
- [ ] `prisma migrate deploy` rehearsed on staging and verified
- [ ] Database restored + all verification queries pass
- [ ] Storage copied with keys preserved; samples load
- [ ] Linking coverage reviewed; Admin account linked
- [ ] Writes frozen during final sync
- [ ] Health check, worker/agent/admin smoke tests, payment/check-in flows
- [ ] Rollback owner and window agreed

## 8. Rollback plan

1. Revert Render `DATABASE_URL` to the untouched Render PostgreSQL instance and
   restore the previous backend deploy; revert the frontend to the previous
   deploy (Firebase login still configured).
2. No schema rollback is required: all new columns are nullable and old code
   ignores them.
3. Preserve any rows written to Supabase after cutover before discarding that
   database; export them first if the window was not write-frozen.
4. Firebase and the AWS bucket remain intact, so login and media resolve on the
   old path. Re-enable AWS env vars only if the old upload path is needed.
5. Retain the pre-cutover dump and Supabase export for at least the agreed
   rollback period.

---

## 9. Verification results (this branch)

| Check | Result |
|---|---|
| Backend TypeScript compile (`tsc`) | **PASS** |
| Backend unit tests (`npm test`) | **PASS** — 32/32 (includes media authorization, linking/placeholder, `P2002`, env-file tests) |
| Frontend TypeScript + Vite production build | **PASS** (vite warned that `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` are absent from the local env; warn-only, names not values) |
| Prisma client generated with new fields | **PASS** |
| No S3/AWS SDK or presigned-upload imports left in app code | **PASS** |
| Unused `@aws-sdk/*` dependencies removed from backend | **PASS** (package.json, lockfile and node_modules) |
| Storage read-authorization tests (ID proofs owner/Admin; attendance/payment photos restricted to application worker, owning Agent, Admin; malformed/legacy keys) | **PASS** |
| Staging env loading (`.env.staging` selected by `--staging`; refuses missing or local-equal `DATABASE_URL`) | **PASS** — unit tests; no values printed |
| Frontend local env configuration | **FAIL (configuration, not code)** — `frontend/.env.local` contains only `VITE_FIREBASE_*`; `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` and `VITE_API_BASE` are absent, so local Supabase sign-in cannot work until they are added. `frontend/.env.staging` does not exist yet (template provided). |
| Authorization tests unchanged and passing | **PASS** |
| Backup checksum recorded | **PASS** (verify not possible: no PG tools) |
| Supabase OAuth end-to-end login | **NOT TESTED** — requires project + Google credentials |
| Supabase access-token verification against real Auth | **NOT TESTED** — requires project |
| Real storage upload + signed-URL read / owner-vs-other-user ID-proof access | **NOT TESTED** — requires the bucket and keys |
| Database restore, migration, row-count/orphan verification | **NOT TESTED** — requires production dump + Supabase DB |
| Linking fixes: empty-placeholder reclaim and `P2002`→409 (unit level) | **PASS** |
| Legacy account linking with real Firebase + Supabase tokens | **NOT TESTED** — requires both projects |
| Render deployment/env validation | **NOT TESTED** — deployment intentionally untouched |
| S3 → Supabase Storage copy | **NOT TESTED** — requires AWS + Supabase S3 credentials |
| Existing 12 KB dump validity/restorability | **NOT TESTED** — no PG tools; size is suspicious |
| Production smoke tests (dashboards, events, payments) | **NOT TESTED** — no deployed environment with credentials |
| Staging smoke suite (`backend/scripts/staging-smoke.mjs`) | **NOT TESTED** — harness added and syntax/behaviour checked, but no staging backend, Supabase project or keys exist yet |

**FAIL:** none in the tests or builds that could run. The only failure is a local
configuration gap (frontend `VITE_SUPABASE_*` unset in `.env.local`), reported above;
it is not a code defect and was not fixed because the values are secrets.

## 10. Unresolved blockers

1. Supabase project ref, keys, and database connection string.
2. Google OAuth client configured against the Supabase callback.
3. Private storage bucket `gigcater-private` created (or `SUPABASE_BUCKET` set to the real name).
4. A verified fresh production dump (the existing one is not sufficient).
5. PostgreSQL client tools (`pg_dump`/`pg_restore`/`psql`) on the machine running
   the migration.
6. AWS keys/bucket access for the one-time file copy.
7. Approval for commit/push, production database migration, Render env changes,
   and deployment.

## 11. Requested approval

The code migration is complete and locally verified on
`migration/supabase-auth-storage`; no deployment, commit, or production data was
touched. The single next approval requested is to **commit this branch and deploy
the backend + frontend to a staging Render environment with the Supabase
credentials**, so OAuth, token verification, storage, and the staging database
restore can be executed and verified before production cutover.

---

## 12. Staging integration test

Configuration templates (names + placeholders only, never real secrets):
- `backend/.env.staging.example` → copy to `backend/.env.staging` (git-ignored).
- `frontend/.env.staging.example` → copy to `frontend/.env.staging` (git-ignored).

Run the integration suite against a real staging backend + Supabase project:

```bash
cd backend
node scripts/staging-smoke.mjs
```

It loads `backend/.env.staging` (override with `SMOKE_ENV_FILE`), requires no
manual edits, and prints `PASS`/`FAIL`/`SKIP` per check plus a summary. It exits
`2` without running anything when configuration is missing, and `1` on any FAIL.

What it exercises end-to-end:
1. Backend health + real Supabase session exchange via `POST /api/auth/google`;
   an invalid Supabase token must be rejected with 401.
2. `GET /api/auth/me` shows the persisted `supabaseUid`.
3. Uploads: profile photo, PDF ID proof, check-in/out photos, payment proof;
   an unsupported MIME type must be rejected (415).
4. Signed URLs: an Agent can load a shared profile photo, and the signed URL
   actually serves the private object bytes.
5. ID proof: owner allowed; another user denied (403) both via `media-url` and
   the byte-stream route; malformed keys rejected (400); Admin allowed when
   `STAGING_ADMIN_APP_TOKEN` is supplied.
6. Attendance/payment media: owning Agent and owning Worker allowed; a second
   Agent and a second Worker denied (403); Admin allowed when configured. This
   exercises the database-backed authorization, which unit tests cover only as
   pure predicates.
7. Worker and Agent profiles persist and read back.
8. Full workflow: event → application → approval → check-in → check-out →
   COMPLETED/rating → mark-paid with proof → worker confirms PAID.
9. Authorization negatives: Worker cannot create events; a second Agent cannot
   change another Agent's application; role switching keeps the same account.
10. Admin diagnostics confirm the single bucket `gigcater-private` is reachable.

### Staging smoke-test prerequisites

1. **Isolated environment.** `STAGING_API_BASE` must be a running staging backend
   pointed at a staging database, and `SUPABASE_URL` must be the staging Supabase
   project. Never point either at production.
2. **Isolated identities.** Unless a `STAGING_*_ACCESS_TOKEN` is supplied, the script
   uses the staging service-role key to create four throwaway, email-confirmed users:
   `<run>-worker@example.com`, `<run>-agent@example.com`, `<run>-agent2@example.com`
   and `<run>-worker2@example.com`, each with a random password, and obtains Supabase
   sessions through the password grant. `worker2` provides the cross-Worker negative
   checks.
3. **OAuth tokens.** Google OAuth is browser-only. To exercise a genuine Google-issued
   session, sign in once against staging and export the resulting Supabase access
   token as `STAGING_WORKER_ACCESS_TOKEN` / `STAGING_AGENT_ACCESS_TOKEN` etc. These are
   secrets: keep them local and never paste them into issues, logs or commits.
4. **Admin (optional).** No Admin is created. Sign in as the existing staging Admin
   and set `STAGING_ADMIN_APP_TOKEN` (the GigCater app JWT) plus
   `STAGING_ADMIN_USER_ID`. Admin-only checks report `SKIP` without them.
5. **Cleanup.** The script deletes only the Supabase identities it created, and only
   after checking that each email starts with the run id and ends in
   `@example.com`; nothing else is deleted. GigCater rows (users, events,
   applications) are left in place — the run prints staging-only SQL for review, and
   that SQL must never be run against production. The test event is cancelled (not
   deleted) and any existing Admin account is untouched.

Anything the environment cannot test is reported `SKIP` with the missing variable
name. `SKIP` is never reported as a pass.

## 13. Sensitive media permission review

| Object | Stored where | Reader policy |
|---|---|---|
| `paymentProof` (bank/UPI screenshot, may show names, UPI IDs, transaction IDs) | `applications.paymentProofKey` | the Worker on the application, the Agent that owns the event, Admins |
| `checkInPhoto` / `checkOutPhoto` (worker face + geotagged location/timestamp) | `applications.checkInPhoto` / `checkOutPhoto` | the Worker on the application, the Agent that owns the event, Admins |
| `idProof` / agent `originalProofDoc` | `worker_profiles.idProofKey`, `agent_profiles.originalProofDoc` | owner, Admins |
| `profilePhoto`, agent `photos` | profile tables | any signed-in user (marketplace browsing) |

Implemented in `GET /api/upload/media-url`: for `checkInPhoto`, `checkOutPhoto`
and `paymentProof` the route loads the application row by the requested key in the
**matching column only** (`checkInPhoto` / `checkOutPhoto` / `paymentProofKey`) and
authorizes from `application.workerId`, `application.event.agentId`, or Admin. A key
that no application references is refused; a database error fails closed with 503
instead of falling back to the key prefix. `canReadObject` in
`utils/upload-validation.ts` refuses these file types unless that application
context is supplied, so a future caller cannot accidentally get the old permissive
behaviour. `upload-validation.test.ts` covers the negative cases: other Worker,
other Agent, missing application, and wrong-column lookups.

Residual legacy bypass: absolute S3 URLs already stored in the database still load
directly from S3 while AWS remains up, so they must be rewritten to object keys at
cutover. The local `/media` route is no longer a general bypass: it is restricted to
legacy profile-photo keys only and returns `404` for attendance, payment and ID
paths, which are authorized solely by the backend routes above.

## 13a. Firebase → Supabase linking corrections

- An existing user's first Supabase sign-in still creates an empty Supabase-only
  row (no automatic email matching, by design). Linking now reclaims it: if the
  conflicting row has a Supabase identity, no Firebase identity, no Worker/Agent
  profile, and zero created events and applications, its `supabaseUid` is released
  and the verified identity is attached to the legacy account. The row is **not**
  deleted, and any row with real history still returns 409. This removes the
  permanent block that previously required manual SQL.
- Prisma `P2002` unique-constraint violations on account creation or the link
  update are mapped to `409` with a retry message instead of `500`.
- Both-identity verification is unchanged: linking still requires a verified
  Firebase ID token **and** a verified Supabase access token, never changes a role,
  and never matches on email.

## 14. Firebase → Supabase linking audit

Rules reviewed in `backend/src/routes/auth.ts` and `utils/identity.ts`:

- Preferred path (`/api/auth/google` with `accessToken`) looks users up **only** by
  `supabaseUid`. No email matching anywhere, so a shared/renamed/unverified email
  cannot take over an account.
- `/api/auth/link-legacy` requires a verified Supabase token **and** a verified
  Firebase token. Linking never changes the role, never copies profile data and
  never merges two existing accounts; it only sets `supabaseUid`/`authEmail` on the
  legacy row.
- Reassignment is blocked both ways: a legacy user that already has a different
  `supabaseUid` returns 409, and a Supabase identity already attached to another
  user row returns 409 (plus the DB unique index as a hard backstop).
- Privilege escalation is not reachable through linking: roles are copied from the
  existing row, Admin accounts are refused by `/switch-role` and by `/google`
  role switching, and only `WORKER`/`AGENT` are accepted as requested roles.
  `authenticate` re-reads the role from PostgreSQL on every request, so a stale
  7-day JWT cannot retain an old role after a switch or demotion.
- Duplicate-account behaviour: a user who skips linking and signs in with Google
  gets a new empty Supabase-only account. That row no longer blocks linking — it is
  recognised as an empty placeholder (no Firebase identity, no profile, zero events
  and applications), its Supabase link is released, and the identity is attached to
  the verified legacy account. Rows with any history are never reclaimed; they keep
  returning 409 and require manual review.
- Concurrency: a `P2002` from two simultaneous creates or link updates is answered
  with `409` (retry), never `500`. No data is corrupted; a retry sees the winner.
- Coverage: `identity.test.ts` asserts the role whitelist, the both-proofs rule,
  that an existing link is never reassigned, the empty-placeholder predicate (and
  that rows with any history are rejected), and the `P2002` mapping. The full HTTP
  flows still require real Firebase/Supabase tokens and remain in the staging smoke
  suite.
