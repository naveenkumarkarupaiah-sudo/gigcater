import { useEffect, useState } from 'react';
import { api } from './api';

/**
 * Media URL resolution for the private Supabase Storage bucket.
 *
 * The bucket is private, so the browser cannot build a loadable URL itself. It
 * asks the backend for a short-lived signed URL, and the backend authorizes the
 * requester (ID proofs are owner/Admin only) before signing.
 *
 * - Full URLs already stored in the database (legacy S3 or an older public
 *   Supabase URL) are returned unchanged during the cutover.
 * - Relative keys written by the pre-migration local uploader keep resolving
 *   through the backend's read-only /media route.
 * - Signed URLs are cached in memory and refreshed shortly before they expire.
 */

const CACHE_SKEW_MS = 60_000;
const MEDIA_BASE = '/media';
// New keys plus the legacy S3 layouts (uploads/ and private/) that a
// key-preserving storage copy keeps intact.
const BUCKET_KEY_PATTERN =
  /^(?:(?:uploads|private)\/)?user_[^/]+\/(profilePhoto|idProof|checkInPhoto|checkOutPhoto|paymentProof)_\d+_[^/]+$/;

const cache = new Map<string, { url: string; expiresAt: number }>();

const isAbsoluteUrl = (key: string) => /^https?:\/\//i.test(key);

export function clearMediaUrlCache(): void {
  cache.clear();
}

export async function resolveMediaUrl(key?: string | null): Promise<string | null> {
  if (!key) return null;
  if (isAbsoluteUrl(key)) return key;

  // Keys this app did not create are pre-migration local files, not bucket keys.
  if (!BUCKET_KEY_PATTERN.test(key)) {
    return `${MEDIA_BASE}/${key.replace(/^\/+/, '')}`;
  }

  const cached = cache.get(key);
  if (cached && cached.expiresAt - CACHE_SKEW_MS > Date.now()) {
    return cached.url;
  }

  const signed = await api.getMediaUrl(key);
  const expiresAt = new Date(signed.expiresAt).getTime();
  cache.set(key, {
    url: signed.url,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + CACHE_SKEW_MS,
  });
  return signed.url;
}

/** React hook around resolveMediaUrl; returns null until the URL is available. */
export function useMediaUrl(key?: string | null): string | null {
  const [url, setUrl] = useState<string | null>(() =>
    key && isAbsoluteUrl(key) ? key : null
  );

  useEffect(() => {
    let cancelled = false;

    if (!key) {
      setUrl(null);
      return;
    }

    resolveMediaUrl(key)
      .then((resolved) => {
        if (!cancelled) setUrl(resolved);
      })
      .catch((error) => {
        // A missing/failed media file must never break the screen.
        console.error('[MEDIA] Could not resolve media URL:', error?.message || error);
        if (!cancelled) setUrl(null);
      });

    return () => {
      cancelled = true;
    };
  }, [key]);

  return url;
}
