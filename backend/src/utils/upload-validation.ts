/**
 * Upload validation and read authorization for Supabase Storage.
 *
 * The bucket is private, so every read is authorized here on the server:
 *   - ID proofs are restricted to their owner and to Admins.
 *   - Profile photos are readable by any authenticated user (marketplace browsing).
 *   - Check-in/check-out and payment photos are restricted to the worker the
 *     application belongs to, the Agent who owns the application's event, and
 *     Admins. Ownership is resolved from the database application record, never
 *     from the filename/key alone.
 *
 * Validation happens before anything is written to storage, so a malicious
 * client cannot upload an arbitrary file type or oversize payload by calling the
 * API directly. Keys are always derived from the authenticated user id plus a
 * timestamp, never from user-supplied paths.
 */

export type UploadFileType =
  | 'profilePhoto'
  | 'idProof'
  | 'checkInPhoto'
  | 'checkOutPhoto'
  | 'paymentProof';

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const ID_TYPES = [...IMAGE_TYPES, 'application/pdf'];

const FILE_RULES: Record<UploadFileType, { mimeTypes: string[]; maxBytes: number; restricted: boolean }> = {
  profilePhoto: { mimeTypes: IMAGE_TYPES, maxBytes: 8 * 1024 * 1024, restricted: false },
  idProof: { mimeTypes: ID_TYPES, maxBytes: 10 * 1024 * 1024, restricted: true },
  checkInPhoto: { mimeTypes: IMAGE_TYPES, maxBytes: 8 * 1024 * 1024, restricted: false },
  checkOutPhoto: { mimeTypes: IMAGE_TYPES, maxBytes: 8 * 1024 * 1024, restricted: false },
  paymentProof: { mimeTypes: IMAGE_TYPES, maxBytes: 8 * 1024 * 1024, restricted: false },
};

export class UploadValidationError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'UploadValidationError';
    this.status = status;
  }
}

export function isUploadFileType(value: unknown): value is UploadFileType {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(FILE_RULES, value);
}

export function isRestrictedFileType(fileType: UploadFileType): boolean {
  return FILE_RULES[fileType].restricted;
}

export function isAllowedMimeType(fileType: UploadFileType, contentType: string | undefined): boolean {
  if (!contentType) return false;
  // Drop parameters such as "; charset=..." and normalise case.
  const base = contentType.split(';')[0].trim().toLowerCase();
  return FILE_RULES[fileType].mimeTypes.includes(base);
}

export function maxBytesFor(fileType: UploadFileType): number {
  return FILE_RULES[fileType].maxBytes;
}

/** Reject empty files and anything above the per-type limit. */
export function assertValidSize(fileType: UploadFileType, byteLength: number): void {
  if (!Number.isFinite(byteLength) || byteLength <= 0) {
    throw new UploadValidationError(400, 'Uploaded file is empty.');
  }
  const max = maxBytesFor(fileType);
  if (byteLength > max) {
    throw new UploadValidationError(
      413,
      `File is too large. Maximum size for ${fileType} is ${Math.floor(max / (1024 * 1024))}MB.`
    );
  }
}

/**
 * Produces a storage key from trusted values only. File names are reduced to a
 * safe character set so path traversal or bucket-prefix tricks are impossible.
 */
export function buildObjectKey(userId: string, fileType: UploadFileType, fileName: string): string {
  if (!userId || !/^[A-Za-z0-9._-]+$/.test(userId)) {
    throw new UploadValidationError(400, 'Invalid user id for storage key.');
  }

  const baseName = (fileName || 'file')
    .replace(/^.*[\\/]/, '')
    .replace(/[^a-zA-Z0-9.-]/g, '_')
    .replace(/^\.+/, '')
    .slice(-100);

  const safeName = baseName || 'file';
  return `user_${userId}/${fileType}_${Date.now()}_${safeName}`;
}

export interface ParsedObjectKey {
  ownerUserId: string;
  fileType: UploadFileType;
  /** `private/` is the sensitive legacy S3 prefix; `uploads/` is legacy shared media. */
  legacyPrefix: 'uploads' | 'private' | null;
  /** True for ID proofs and for anything under the legacy `private/` prefix. */
  restricted: boolean;
}

/**
 * Parses a storage key produced by this app:
 *   user_<id>/<fileType>_<timestamp>_<name>            (new Supabase keys)
 *   uploads/user_<id>/<fileType>_<timestamp>_<name>    (legacy S3 shared media)
 *   private/user_<id>/<fileType>_<timestamp>_<name>    (legacy S3 ID documents)
 *
 * The legacy shapes are accepted so a key-preserving copy of the S3 bucket can
 * be served after cutover. Anything else is rejected: reads are never signed for
 * keys the server did not generate.
 */
export function parseObjectKey(objectKey: string): ParsedObjectKey | null {
  if (typeof objectKey !== 'string') return null;

  const match =
    /^(?:(uploads|private)\/)?user_([A-Za-z0-9._-]+)\/(profilePhoto|idProof|checkInPhoto|checkOutPhoto|paymentProof)_\d+_[^/]+$/.exec(
      objectKey
    );
  if (!match) return null;

  const legacyPrefix = (match[1] as 'uploads' | 'private' | undefined) ?? null;
  const fileType = match[3] as UploadFileType;

  return {
    ownerUserId: match[2],
    fileType,
    legacyPrefix,
    restricted: legacyPrefix === 'private' || isRestrictedFileType(fileType),
  };
}

export function isRestrictedObjectKey(objectKey: string): boolean {
  return parseObjectKey(objectKey)?.restricted ?? false;
}

export type RequesterRole = 'WORKER' | 'AGENT' | 'ADMIN';

/**
 * File types whose read access is defined by a database application record
 * rather than by the storage key. A worker's check-in/check-out photo and an
 * agent's payment proof must only be visible to the people involved in that
 * specific application.
 */
export const APPLICATION_SCOPED_FILE_TYPES = ['checkInPhoto', 'checkOutPhoto', 'paymentProof'] as const;

export function requiresApplicationOwnership(fileType: UploadFileType): boolean {
  return (APPLICATION_SCOPED_FILE_TYPES as readonly string[]).includes(fileType);
}

/**
 * The exact application column a scoped key must be found in. Using the column
 * that matches the file type prevents an upload key of one type from being
 * authorized through an unrelated column.
 */
export function applicationMediaKeyFilter(
  fileType: UploadFileType,
  objectKey: string
): { checkInPhoto: string } | { checkOutPhoto: string } | { paymentProofKey: string } | null {
  if (!objectKey) return null;
  switch (fileType) {
    case 'checkInPhoto':
      return { checkInPhoto: objectKey };
    case 'checkOutPhoto':
      return { checkOutPhoto: objectKey };
    case 'paymentProof':
      return { paymentProofKey: objectKey };
    default:
      return null;
  }
}

export interface ApplicationOwnershipShape {
  workerId?: string | null;
  event?: { agentId?: string | null } | null;
}

export type ReadAuthorization = {
  objectKey: string;
  requesterId: string;
  requesterRole: RequesterRole;
  /**
   * The application row resolved from the database for application-scoped file
   * types. Omitted or null means the object is not attached to any application,
   * so only an Admin may read it.
   */
  application?: ApplicationOwnershipShape | null;
};

/** Only the application's worker, the owning event's Agent, or an Admin. */
export function canReadApplicationMedia({
  requesterId,
  requesterRole,
  application,
}: {
  requesterId: string;
  requesterRole: RequesterRole;
  application?: ApplicationOwnershipShape | null;
}): boolean {
  if (!requesterId) return false;
  if (requesterRole === 'ADMIN') return true;
  if (!application) return false;
  if (application.workerId === requesterId) return true;
  return !!application.event?.agentId && application.event.agentId === requesterId;
}

/**
 * Server-side authorization for reading one stored object.
 * Fails closed for malformed keys, unknown requesters, and everything the
 * requester does not own unless they are an Admin.
 */
export function canReadObject({
  objectKey,
  requesterId,
  requesterRole,
  application,
}: ReadAuthorization): boolean {
  if (!requesterId) return false;

  const parsed = parseObjectKey(objectKey);
  if (!parsed) return false;

  // A legacy private/ object is an ID document regardless of its file type.
  if (parsed.legacyPrefix === 'private' || parsed.fileType === 'idProof') {
    return requesterRole === 'ADMIN' || parsed.ownerUserId === requesterId;
  }

  // Attendance and payment photos are authorized from the application record
  // only. The key's owner prefix is not sufficient: an Agent uploads the
  // payment proof, but the Worker on that application must also read it.
  if (requiresApplicationOwnership(parsed.fileType)) {
    return canReadApplicationMedia({ requesterId, requesterRole, application });
  }

  if (requesterRole === 'ADMIN') return true;
  if (parsed.ownerUserId === requesterId) return true;

  // Profile photos are shared with signed-in users for marketplace browsing.
  return !parsed.restricted;
}
