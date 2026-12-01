import { initializeApp, getApps, cert, App, AppOptions } from 'firebase-admin/app';
import { getAuth, DecodedIdToken } from 'firebase-admin/auth';

export function getFirebaseAdminApp(): App {
  const existing = getApps().find((app) => app.name === 'gigcater-legacy-auth');
  if (existing) return existing;

  const rawCredential = process.env.FIREBASE_SERVICE_ACCOUNT?.trim();
  const options: AppOptions = {
    projectId: process.env.FIREBASE_PROJECT_ID?.trim() || 'gigcater-72cc4',
  };

  if (rawCredential) {
    try {
      options.credential = cert(rawCredential.startsWith('{') ? JSON.parse(rawCredential) : rawCredential);
    } catch {
      throw new Error('Legacy Firebase credentials could not be loaded.');
    }
  }

  return initializeApp(options, 'gigcater-legacy-auth');
}

export async function verifyFirebaseIdToken(idToken: string): Promise<DecodedIdToken> {
  return getAuth(getFirebaseAdminApp()).verifyIdToken(idToken);
}
