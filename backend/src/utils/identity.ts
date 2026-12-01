/**
 * Identity-linking rules for the Firebase -> Supabase Auth migration.
 *
 * A legacy account is attached to a Supabase identity ONLY after the caller has
 * verified BOTH:
 *   1. a Firebase ID token proving ownership of the legacy identity, and
 *   2. a Supabase access token proving ownership of the new identity.
 *
 * Email is never used to match accounts: it can be unverified, changed, or shared
 * between users. These helpers are pure so the rules are unit-testable without
 * touching Firebase, Supabase, or the database.
 */

export type PortalRole = 'WORKER' | 'AGENT';

export function isAllowedPortalRole(role: unknown): role is PortalRole {
  return role === 'WORKER' || role === 'AGENT';
}

/**
 * A Supabase identity may be attached to a user only when that user has no
 * Supabase identity yet, or already points at the exact same identity. An
 * existing link is never silently reassigned to a different account.
 */
export function canAttachSupabaseUid(
  existingSupabaseUid: string | null | undefined,
  incomingSupabaseUid: string
): boolean {
  if (!incomingSupabaseUid) return false;
  return !existingSupabaseUid || existingSupabaseUid === incomingSupabaseUid;
}

/** Linking requires proof of BOTH identities. Missing either one fails closed. */
export function hasBothIdentityProofs(
  verifiedSupabaseUserId: string | null | undefined,
  verifiedFirebaseUid: string | null | undefined
): boolean {
  return !!verifiedSupabaseUserId && !!verifiedFirebaseUid;
}

/**
 * A Prisma unique-constraint violation (P2002) means two requests raced to
 * attach the same identity. It is a conflict the caller can resolve by
 * retrying, never a server error, and no data is corrupted by it.
 */
export function isPrismaUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

export interface LinkableAccountShape {
  firebaseUid?: string | null;
  supabaseUid?: string | null;
  workerProfile?: unknown;
  agentProfile?: unknown;
  /** Required: the caller must load real counts, so "unknown" is never "empty". */
  _count?: { eventsCreated?: number; applications?: number } | null;
}

/**
 * True only for the throwaway row created when an existing user signed in with
 * Supabase BEFORE linking their legacy Firebase account. Such a row has a
 * Supabase identity, no Firebase identity, and no marketplace history. Its
 * Supabase link may be released so linking can attach it to the legacy account;
 * a row with any history is never treated as a placeholder.
 */
export function isEmptySupabasePlaceholder(account: LinkableAccountShape | null | undefined): boolean {
  if (!account) return false;
  if (!account.supabaseUid) return false;
  if (account.firebaseUid) return false;
  if (account.workerProfile || account.agentProfile) return false;
  if (!account._count) return false;
  if ((account._count.eventsCreated ?? 0) > 0) return false;
  if ((account._count.applications ?? 0) > 0) return false;
  return true;
}
