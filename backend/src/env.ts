/**
 * Environment loading for the backend.
 *
 * Local development loads `.env`. The staging profile loads `.env.staging`
 * explicitly instead of silently reusing the development file, so local staging
 * runs can never pick up a production/development database by accident.
 *
 * Staging is selected by `GIGCATER_ENV_FILE`, `NODE_ENV=staging`, or the
 * `--staging` CLI flag (used by `npm run dev:staging`).
 *
 * Secret values are never logged. Only the file name and the fact that
 * DATABASE_URL is present are reported.
 */
import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_ENV_FILE = '.env';
export const STAGING_ENV_FILE = '.env.staging';

export function resolveEnvFile(argv: string[] = process.argv, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.GIGCATER_ENV_FILE?.trim();
  if (explicit) return explicit;
  if (env.NODE_ENV === 'staging' || argv.includes('--staging')) return STAGING_ENV_FILE;
  return DEFAULT_ENV_FILE;
}

export interface LoadedEnvironment {
  file: string;
  path: string;
  isStaging: boolean;
}

export interface LoadEnvironmentOptions {
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  log?: (message: string) => void;
}

/**
 * Loads the selected env file into `process.env` (existing variables win, as
 * dotenv never overrides them). In staging it refuses to start when
 * DATABASE_URL is missing or identical to the one in the local `.env`.
 */
export function loadEnvironment({
  argv = process.argv,
  env = process.env,
  cwd = process.cwd(),
  log = console.log,
}: LoadEnvironmentOptions = {}): LoadedEnvironment {
  const file = resolveEnvFile(argv, env);
  const resolved = path.resolve(cwd, file);
  const isStaging = file === STAGING_ENV_FILE || env.NODE_ENV === 'staging' || argv.includes('--staging');
  const exists = fs.existsSync(resolved);

  if (exists) {
    const fileEnv = dotenv.parse(fs.readFileSync(resolved));
    for (const [name, value] of Object.entries(fileEnv)) {
      env[name] ??= value;
    }
  }

  log(`[ENV] Loaded ${file}${exists ? '' : ' (file not found; using the process environment only)'}`);

  if (isStaging) {
    const databaseUrl = env.DATABASE_URL?.trim();
    if (!databaseUrl) {
      throw new Error(
        `FATAL: DATABASE_URL is missing. Set a staging DATABASE_URL in ${file} (copy ${STAGING_ENV_FILE}.example).`
      );
    }

    // Refuse to run staging against the development database. The values are
    // compared, never printed.
    const localFile = path.resolve(cwd, DEFAULT_ENV_FILE);
    if (localFile !== resolved && fs.existsSync(localFile)) {
      const local = dotenv.parse(fs.readFileSync(localFile));
      if (local.DATABASE_URL?.trim() === databaseUrl) {
        throw new Error(
          `FATAL: ${file} uses the same DATABASE_URL as ${DEFAULT_ENV_FILE}. Refusing to start; configure a separate staging database.`
        );
      }
    }

    log('[ENV] Staging mode: DATABASE_URL is set and is not the local .env database.');
  }

  return { file, path: resolved, isStaging };
}
