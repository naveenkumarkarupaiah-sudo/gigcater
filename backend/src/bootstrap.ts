import { loadEnvironment } from './env';

const { isStaging } = loadEnvironment();

if (isStaging || process.env.NODE_ENV === 'production') {
  const required = ['DATABASE_URL', 'JWT_SECRET', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'CORS_ORIGIN'];
  const missing = required.filter((name) => !process.env[name]?.trim());
  if (missing.length) {
    throw new Error(`Missing backend configuration: ${missing.join(', ')}`);
  }
}
