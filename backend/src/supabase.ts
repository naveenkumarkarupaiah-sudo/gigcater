/**
 * Server-only Supabase access.
 *
 * SUPABASE_SERVICE_ROLE_KEY bypasses row-level security and must never be exposed
 * to the frontend or sent to the browser. Only the upload/diagnostics/id-proof
 * routes touch these helpers.
 */
import { createClient, SupabaseClient } from '@supabase/supabase-js';

// Single private bucket. Every object (profile photos, attendance photos, payment
// proofs, ID documents) is private; the browser only ever receives short-lived
// signed URLs or bytes streamed by the backend after an authorization check.
export const STORAGE_BUCKET = () => process.env.SUPABASE_BUCKET?.trim() || 'gigcater-private';

let adminClient: SupabaseClient | null = null;
let authClient: SupabaseClient | null = null;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value || !value.trim()) {
    throw new Error(`FATAL: ${name} environment variable is missing.`);
  }
  return value.trim();
}

export function getSupabaseAdmin(): SupabaseClient {
  if (!adminClient) {
    adminClient = createClient(requireEnv('SUPABASE_URL'), requireEnv('SUPABASE_SERVICE_ROLE_KEY'), {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return adminClient;
}

/**
 * Client used ONLY to validate user access tokens. The anon key is safe to use
 * server-side; if it is absent we fall back to the service key, which can also
 * validate access tokens via auth.getUser().
 */
function getSupabaseAuthClient(): SupabaseClient {
  if (!authClient) {
    const url = requireEnv('SUPABASE_URL');
    const key = process.env.SUPABASE_ANON_KEY?.trim() || requireEnv('SUPABASE_SERVICE_ROLE_KEY');
    authClient = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return authClient;
}

export interface VerifiedSupabaseUser {
  id: string;
  email: string | null;
  emailVerified: boolean;
  provider: string | null;
}

/**
 * Verifies a Supabase access token against the Supabase Auth server. This is a
 * server-side verification (not a local signature decode), so revoked/expired
 * sessions fail closed.
 */
export async function verifySupabaseAccessToken(accessToken: string): Promise<VerifiedSupabaseUser> {
  const { data, error } = await getSupabaseAuthClient().auth.getUser(accessToken);

  if (error || !data.user?.id) {
    throw new Error('Invalid or expired Supabase access token.');
  }

  return {
    id: data.user.id,
    email: data.user.email ?? null,
    emailVerified: !!data.user.email_confirmed_at,
    provider: (data.user.app_metadata?.provider as string | undefined) ?? null,
  };
}

export async function uploadObject(
  bucket: string,
  objectKey: string,
  body: Buffer,
  contentType: string
): Promise<void> {
  // Never overwrite an existing object: keys include a timestamp and the upload
  // is scoped to the authenticated user, so a collision signals abuse or a bug.
  const { error } = await getSupabaseAdmin()
    .storage.from(bucket)
    .upload(objectKey, body, { contentType, upsert: false, cacheControl: '3600' });

  if (error) {
    throw new Error(`Storage upload failed: ${error.message}`);
  }
}

/**
 * Creates a short-lived signed URL for one object. Callers MUST authorize the
 * requester first (see canReadObject in utils/upload-validation.ts). The
 * service-role key is used to sign, but it never leaves the server.
 */
export async function createSignedObjectUrl(
  bucket: string,
  objectKey: string,
  expiresInSeconds = 3600
): Promise<{ url: string; expiresAt: string }> {
  const { data, error } = await getSupabaseAdmin()
    .storage.from(bucket)
    .createSignedUrl(objectKey, expiresInSeconds);

  if (error || !data?.signedUrl) {
    throw new Error(`Could not sign object URL: ${error?.message || 'empty response'}`);
  }

  return {
    url: data.signedUrl,
    expiresAt: new Date(Date.now() + expiresInSeconds * 1000).toISOString(),
  };
}

export async function downloadObject(bucket: string, objectKey: string): Promise<Buffer> {
  const { data, error } = await getSupabaseAdmin().storage.from(bucket).download(objectKey);
  if (error || !data) {
    throw new Error(`Storage download failed: ${error?.message || 'empty response'}`);
  }
  return Buffer.from(await data.arrayBuffer());
}

export interface BucketDiagnostics {
  bucket: string;
  reachable: boolean;
  error?: string;
}

export async function checkBucket(bucket: string): Promise<BucketDiagnostics> {
  const { error } = await getSupabaseAdmin().storage.from(bucket).list('', { limit: 1 });
  return error ? { bucket, reachable: false, error: error.message } : { bucket, reachable: true };
}
