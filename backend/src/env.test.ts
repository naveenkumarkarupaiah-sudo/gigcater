import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_ENV_FILE, STAGING_ENV_FILE, loadEnvironment, resolveEnvFile } from './env';

test('development startup loads .env', () => {
  assert.equal(resolveEnvFile([], {}), DEFAULT_ENV_FILE);
  assert.equal(resolveEnvFile([], { NODE_ENV: 'development' }), DEFAULT_ENV_FILE);
  assert.equal(resolveEnvFile([], { NODE_ENV: 'production' }), DEFAULT_ENV_FILE);
});

test('the staging flag loads .env.staging explicitly', () => {
  assert.equal(resolveEnvFile(['node', 'index.js', '--staging'], {}), STAGING_ENV_FILE);
  assert.equal(resolveEnvFile([], { NODE_ENV: 'staging' }), STAGING_ENV_FILE);
});

test('an explicit GIGCATER_ENV_FILE wins over the staging defaults', () => {
  assert.equal(
    resolveEnvFile(['node', 'index.js', '--staging'], { GIGCATER_ENV_FILE: '.env.example-local' }),
    '.env.example-local'
  );
});

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gigcater-env-'));
}

test('staging startup refuses to run without a staging DATABASE_URL', () => {
  const cwd = tempDir();
  try {
    assert.throws(
      () => loadEnvironment({ argv: ['node', 'index.js', '--staging'], env: {}, cwd, log: () => {} }),
      /DATABASE_URL is missing/
    );
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('staging startup refuses to reuse the local .env database', () => {
  const cwd = tempDir();
  const shared = 'postgresql://staging.invalid/shared-db';
  try {
    fs.writeFileSync(path.join(cwd, DEFAULT_ENV_FILE), `DATABASE_URL=${shared}\n`);
    fs.writeFileSync(path.join(cwd, STAGING_ENV_FILE), `DATABASE_URL=${shared}\n`);

    assert.throws(
      () =>
        loadEnvironment({
          argv: ['node', 'index.js', '--staging'],
          env: { DATABASE_URL: shared },
          cwd,
          log: () => {},
        }),
      /same DATABASE_URL/
    );

    const separate = loadEnvironment({
      argv: ['node', 'index.js', '--staging'],
      env: { DATABASE_URL: 'postgresql://staging.invalid/separate-db' },
      cwd,
      log: () => {},
    });
    assert.equal(separate.file, STAGING_ENV_FILE);
    assert.equal(separate.isStaging, true);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
