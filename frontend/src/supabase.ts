import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

if (!supabaseUrl || !supabaseAnonKey) {
  // Fail loudly in development instead of producing an opaque OAuth error.
  console.error(
    'Supabase is not configured. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY for the frontend.'
  );
}

// The anon key is public by design. The service-role key must never appear here.
export const supabase = createClient(supabaseUrl || '', supabaseAnonKey || '', {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
  },
});

export const LEGACY_ID_TOKEN_KEY = 'gigcater_legacy_firebase_token';
export const PENDING_ROLE_KEY = 'gigcater_pending_role';

export async function startGoogleSignIn(role: 'WORKER' | 'AGENT'): Promise<void> {
  localStorage.setItem(PENDING_ROLE_KEY, role);
  const { error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo: `${window.location.origin}${window.location.pathname}` },
  });
  if (error) throw new Error(error.message);
}
