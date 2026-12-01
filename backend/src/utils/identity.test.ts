import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canAttachSupabaseUid,
  hasBothIdentityProofs,
  isEmptySupabasePlaceholder,
  isAllowedPortalRole,
  isPrismaUniqueConstraintError,
} from './identity';

test('portal roles are limited to WORKER and AGENT', () => {
  assert.equal(isAllowedPortalRole('WORKER'), true);
  assert.equal(isAllowedPortalRole('AGENT'), true);
  assert.equal(isAllowedPortalRole('ADMIN'), false);
  assert.equal(isAllowedPortalRole(''), false);
  assert.equal(isAllowedPortalRole(undefined), false);
});

test('a Supabase identity can be attached only when the user has none yet', () => {
  assert.equal(canAttachSupabaseUid(null, 'supabase-1'), true);
  assert.equal(canAttachSupabaseUid(undefined, 'supabase-1'), true);
  assert.equal(canAttachSupabaseUid('supabase-1', 'supabase-1'), true);
});

test('an existing Supabase identity is never reassigned to another account', () => {
  assert.equal(canAttachSupabaseUid('supabase-1', 'supabase-2'), false);
  assert.equal(canAttachSupabaseUid('supabase-1', ''), false);
});

test('linking requires both verified identities', () => {
  assert.equal(hasBothIdentityProofs('supabase-1', 'firebase-1'), true);
  assert.equal(hasBothIdentityProofs('supabase-1', undefined), false);
  assert.equal(hasBothIdentityProofs(undefined, 'firebase-1'), false);
  assert.equal(hasBothIdentityProofs('', ''), false);
});

const emptyCounts = { eventsCreated: 0, applications: 0 };

test('an empty Supabase-only row is reclaimable by a verified link', () => {
  assert.equal(
    isEmptySupabasePlaceholder({ supabaseUid: 'supabase-1', firebaseUid: null, _count: emptyCounts }),
    true
  );
});

test('an account with any history is never treated as an empty placeholder', () => {
  // Legacy identity already present.
  assert.equal(
    isEmptySupabasePlaceholder({
      supabaseUid: 'supabase-1',
      firebaseUid: 'firebase-1',
      _count: emptyCounts,
    }),
    false
  );

  // A worker or agent profile means the user did real setup work.
  assert.equal(
    isEmptySupabasePlaceholder({
      supabaseUid: 'supabase-1',
      workerProfile: { id: 'wp-1' },
      _count: emptyCounts,
    }),
    false
  );
  assert.equal(
    isEmptySupabasePlaceholder({
      supabaseUid: 'supabase-1',
      agentProfile: { id: 'ap-1' },
      _count: emptyCounts,
    }),
    false
  );

  // Events created or applications submitted are real history.
  assert.equal(
    isEmptySupabasePlaceholder({
      supabaseUid: 'supabase-1',
      _count: { eventsCreated: 1, applications: 0 },
    }),
    false
  );
  assert.equal(
    isEmptySupabasePlaceholder({
      supabaseUid: 'supabase-1',
      _count: { eventsCreated: 0, applications: 1 },
    }),
    false
  );

  // Rows without an identity, or with unknown counts, fail closed.
  assert.equal(isEmptySupabasePlaceholder({ supabaseUid: null, _count: emptyCounts }), false);
  assert.equal(isEmptySupabasePlaceholder({ supabaseUid: 'supabase-1' }), false);
  assert.equal(isEmptySupabasePlaceholder(null), false);
});

test('Prisma unique-constraint errors are recognised for 409 mapping', () => {
  assert.equal(isPrismaUniqueConstraintError({ code: 'P2002' }), true);
  assert.equal(isPrismaUniqueConstraintError({ code: 'P2003' }), false);
  assert.equal(isPrismaUniqueConstraintError(new Error('unique failed')), false);
  assert.equal(isPrismaUniqueConstraintError(null), false);
  assert.equal(isPrismaUniqueConstraintError(undefined), false);
});
