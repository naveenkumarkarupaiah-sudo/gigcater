import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UploadValidationError,
  applicationMediaKeyFilter,
  assertValidSize,
  buildObjectKey,
  canReadApplicationMedia,
  canReadObject,
  isAllowedMimeType,
  isRestrictedFileType,
  isRestrictedObjectKey,
  isUploadFileType,
  maxBytesFor,
  parseObjectKey,
  requiresApplicationOwnership,
} from './upload-validation';

test('only known upload file types are accepted', () => {
  assert.equal(isUploadFileType('profilePhoto'), true);
  assert.equal(isUploadFileType('idProof'), true);
  assert.equal(isUploadFileType('paymentProof'), true);
  assert.equal(isUploadFileType('../../etc/passwd'), false);
  assert.equal(isUploadFileType('toString'), false);
  assert.equal(isUploadFileType(undefined), false);
});

test('ID proofs are restricted and other uploads are shared with signed-in users', () => {
  assert.equal(isRestrictedFileType('idProof'), true);
  assert.equal(isRestrictedFileType('profilePhoto'), false);
  assert.equal(isRestrictedFileType('checkInPhoto'), false);
  assert.equal(isRestrictedFileType('checkOutPhoto'), false);
  assert.equal(isRestrictedFileType('paymentProof'), false);
});

test('MIME types are enforced per file type', () => {
  assert.equal(isAllowedMimeType('profilePhoto', 'image/jpeg'), true);
  assert.equal(isAllowedMimeType('profilePhoto', 'image/png; charset=binary'), true);
  assert.equal(isAllowedMimeType('profilePhoto', 'application/pdf'), false);
  assert.equal(isAllowedMimeType('profilePhoto', 'text/html'), false);
  assert.equal(isAllowedMimeType('idProof', 'application/pdf'), true);
  assert.equal(isAllowedMimeType('idProof', 'image/webp'), true);
  assert.equal(isAllowedMimeType('idProof', 'image/svg+xml'), false);
  assert.equal(isAllowedMimeType('idProof', undefined), false);
});

test('empty and oversize uploads are rejected', () => {
  assert.throws(
    () => assertValidSize('profilePhoto', 0),
    (err: unknown) => err instanceof UploadValidationError && err.status === 400
  );

  assert.doesNotThrow(() => assertValidSize('profilePhoto', 1024));
  assert.doesNotThrow(() => assertValidSize('profilePhoto', maxBytesFor('profilePhoto')));

  assert.throws(
    () => assertValidSize('profilePhoto', maxBytesFor('profilePhoto') + 1),
    (err: unknown) => err instanceof UploadValidationError && err.status === 413
  );

  assert.throws(
    () => assertValidSize('idProof', maxBytesFor('idProof') + 1),
    (err: unknown) => err instanceof UploadValidationError && err.status === 413
  );
});

test('storage keys are scoped to the user and cannot traverse paths', () => {
  const key = buildObjectKey('user-123', 'profilePhoto', '../../secret.jpg');
  assert.match(key, /^user_user-123\/profilePhoto_\d+_secret\.jpg$/);
  assert.ok(!key.includes('..'));

  const spaces = buildObjectKey('user-123', 'idProof', 'my passport (front).pdf');
  assert.match(spaces, /^user_user-123\/idProof_\d+_my_passport__front_.pdf$/);

  // A filename consisting only of traversal segments still resolves to a safe name.
  const nested = buildObjectKey('user-123', 'checkInPhoto', '..\\..\\evil.png');
  assert.ok(!nested.includes('..'));
  assert.match(nested, /^user_user-123\/checkInPhoto_\d+_.+\.png$/);
});

test('invalid user ids are rejected when building storage keys', () => {
  assert.throws(
    () => buildObjectKey('../../admin', 'idProof', 'x.pdf'),
    (err: unknown) => err instanceof UploadValidationError && err.status === 400
  );
  assert.throws(
    () => buildObjectKey('', 'idProof', 'x.pdf'),
    (err: unknown) => err instanceof UploadValidationError && err.status === 400
  );
});

test('object keys are parsed back to their owner and file type', () => {
  const idKey = buildObjectKey('user-123', 'idProof', 'passport.pdf');
  assert.deepEqual(parseObjectKey(idKey), {
    ownerUserId: 'user-123',
    fileType: 'idProof',
    legacyPrefix: null,
    restricted: true,
  });
  assert.equal(isRestrictedObjectKey(idKey), true);

  const photoKey = buildObjectKey('user-123', 'profilePhoto', 'me.jpg');
  assert.equal(isRestrictedObjectKey(photoKey), false);

  // Keys not produced by buildObjectKey are never signable.
  assert.equal(parseObjectKey('../../secrets/idProof_1_x.pdf'), null);
  assert.equal(parseObjectKey('private/other-user/idProof_1_x.pdf'), null);
  assert.equal(parseObjectKey('uploads/other-user/idProof_1_x.pdf'), null);
  assert.equal(parseObjectKey('user-123/unknown_1_x.pdf'), null);
  assert.equal(parseObjectKey(''), null);
});

test('legacy S3 key layouts are parsed, with private/ restricted', () => {
  const legacyPrivate = 'private/user_abc-1/idProof_1700000000000_passport.pdf';
  assert.deepEqual(parseObjectKey(legacyPrivate), {
    ownerUserId: 'abc-1',
    fileType: 'idProof',
    legacyPrefix: 'private',
    restricted: true,
  });

  const legacyPublic = 'uploads/user_abc-1/checkInPhoto_1700000000000_in.jpg';
  assert.deepEqual(parseObjectKey(legacyPublic), {
    ownerUserId: 'abc-1',
    fileType: 'checkInPhoto',
    legacyPrefix: 'uploads',
    restricted: false,
  });

  // An ID proof stored under uploads/ by mistake is still restricted.
  assert.equal(
    isRestrictedObjectKey('uploads/user_abc-1/idProof_1700000000000_passport.pdf'),
    true
  );

  // Legacy private/ documents stay owner/Admin only.
  assert.equal(
    canReadObject({ objectKey: legacyPrivate, requesterId: 'abc-1', requesterRole: 'WORKER' }),
    true
  );
  assert.equal(
    canReadObject({ objectKey: legacyPrivate, requesterId: 'agent-2', requesterRole: 'AGENT' }),
    false
  );
  // Legacy attendance photos follow the same application-scoped rule as new keys.
  assert.equal(
    canReadObject({ objectKey: legacyPublic, requesterId: 'agent-2', requesterRole: 'AGENT' }),
    false
  );
  assert.equal(
    canReadObject({
      objectKey: legacyPublic,
      requesterId: 'agent-2',
      requesterRole: 'AGENT',
      application: { workerId: 'abc-1', event: { agentId: 'agent-2' } },
    }),
    true
  );
});

test('only the owner or an admin may read an ID proof', () => {
  const idProof = buildObjectKey('worker-1', 'idProof', 'id.pdf');

  assert.equal(canReadObject({ objectKey: idProof, requesterId: 'worker-1', requesterRole: 'WORKER' }), true);
  assert.equal(canReadObject({ objectKey: idProof, requesterId: 'admin-1', requesterRole: 'ADMIN' }), true);

  // Another worker, the agent who hired them, and an anonymous requester are denied.
  assert.equal(canReadObject({ objectKey: idProof, requesterId: 'worker-2', requesterRole: 'WORKER' }), false);
  assert.equal(canReadObject({ objectKey: idProof, requesterId: 'agent-1', requesterRole: 'AGENT' }), false);
  assert.equal(canReadObject({ objectKey: idProof, requesterId: '', requesterRole: 'ADMIN' }), false);
});

test('profile photos remain readable by any signed-in user', () => {
  const photo = buildObjectKey('worker-1', 'profilePhoto', 'me.jpg');

  assert.equal(canReadObject({ objectKey: photo, requesterId: 'agent-1', requesterRole: 'AGENT' }), true);
  assert.equal(canReadObject({ objectKey: photo, requesterId: 'worker-2', requesterRole: 'WORKER' }), true);
  assert.equal(canReadObject({ objectKey: photo, requesterId: 'admin-1', requesterRole: 'ADMIN' }), true);
});

test('attendance and payment photos are limited to the application participants', () => {
  const checkIn = buildObjectKey('worker-1', 'checkInPhoto', 'in.jpg');
  const paymentProof = buildObjectKey('agent-1', 'paymentProof', 'proof.png');
  const application = { workerId: 'worker-1', event: { agentId: 'agent-1' } };

  // Owning worker, owning agent and an Admin are allowed.
  assert.equal(
    canReadObject({ objectKey: checkIn, requesterId: 'worker-1', requesterRole: 'WORKER', application }),
    true
  );
  assert.equal(
    canReadObject({ objectKey: checkIn, requesterId: 'agent-1', requesterRole: 'AGENT', application }),
    true
  );
  assert.equal(
    canReadObject({ objectKey: paymentProof, requesterId: 'worker-1', requesterRole: 'WORKER', application }),
    true
  );
  assert.equal(
    canReadObject({ objectKey: paymentProof, requesterId: 'admin-1', requesterRole: 'ADMIN', application }),
    true
  );

  // Another worker or another agent is denied, even though the key parses fine.
  assert.equal(
    canReadObject({ objectKey: checkIn, requesterId: 'worker-2', requesterRole: 'WORKER', application }),
    false
  );
  assert.equal(
    canReadObject({ objectKey: checkIn, requesterId: 'agent-2', requesterRole: 'AGENT', application }),
    false
  );
  assert.equal(
    canReadObject({ objectKey: paymentProof, requesterId: 'agent-2', requesterRole: 'AGENT', application }),
    false
  );
});

test('attendance and payment photos are denied without a matching application', () => {
  const checkIn = buildObjectKey('worker-1', 'checkInPhoto', 'in.jpg');
  const paymentProof = buildObjectKey('agent-1', 'paymentProof', 'proof.png');

  // The key owner is not enough: ownership must come from the application row.
  assert.equal(
    canReadObject({ objectKey: checkIn, requesterId: 'worker-1', requesterRole: 'WORKER' }),
    false
  );
  assert.equal(
    canReadObject({ objectKey: paymentProof, requesterId: 'agent-1', requesterRole: 'AGENT' }),
    false
  );
  assert.equal(
    canReadApplicationMedia({ requesterId: 'worker-1', requesterRole: 'WORKER', application: null }),
    false
  );
  // An application without a loaded event cannot authorize the agent.
  assert.equal(
    canReadApplicationMedia({ requesterId: 'agent-1', requesterRole: 'AGENT', application: { workerId: 'worker-1' } }),
    false
  );

  // Admins keep access even when the application row is unavailable.
  assert.equal(
    canReadObject({ objectKey: checkIn, requesterId: 'admin-1', requesterRole: 'ADMIN' }),
    true
  );
});

test('application-scoped lookups use only the matching application column', () => {
  assert.equal(requiresApplicationOwnership('checkInPhoto'), true);
  assert.equal(requiresApplicationOwnership('checkOutPhoto'), true);
  assert.equal(requiresApplicationOwnership('paymentProof'), true);
  assert.equal(requiresApplicationOwnership('profilePhoto'), false);
  assert.equal(requiresApplicationOwnership('idProof'), false);

  const key = 'user_abc/checkInPhoto_1700000000000_in.jpg';
  assert.deepEqual(applicationMediaKeyFilter('checkInPhoto', key), { checkInPhoto: key });
  assert.deepEqual(applicationMediaKeyFilter('checkOutPhoto', key), { checkOutPhoto: key });
  assert.deepEqual(applicationMediaKeyFilter('paymentProof', key), { paymentProofKey: key });
  assert.equal(applicationMediaKeyFilter('profilePhoto', key), null);
  assert.equal(applicationMediaKeyFilter('idProof', key), null);
});

test('malformed or unknown keys are never authorized for reading', () => {
  assert.equal(canReadObject({ objectKey: 'not-a-real-key.jpg', requesterId: 'admin-1', requesterRole: 'ADMIN' }), false);
  assert.equal(canReadObject({ objectKey: '../../etc/passwd', requesterId: 'admin-1', requesterRole: 'ADMIN' }), false);
  assert.equal(canReadObject({ objectKey: '', requesterId: 'worker-1', requesterRole: 'WORKER' }), false);
});
