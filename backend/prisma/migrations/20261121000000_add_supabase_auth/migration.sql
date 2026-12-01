-- Add Supabase Auth identity fields. Existing rows keep their firebaseUid and
-- are linked explicitly after both identities are verified.
ALTER TABLE "users" ADD COLUMN "supabaseUid" TEXT,
ADD COLUMN "authEmail" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "users_supabaseUid_key" ON "users"("supabaseUid");
