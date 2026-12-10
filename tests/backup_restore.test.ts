#!/usr/bin/env tsx
/**
 * Backup/Restore Integration Test
 *
 * Builds and boots the production server in a temp directory with symlinked node_modules,
 * seeds database directly via better-sqlite3 (WAL allows concurrent access),
 * downloads backup via API, mutates data, restores, and verifies reversion.
 */

import { spawn, ChildProcess, execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 3199;
const BASE = `http://127.0.0.1:${PORT}`;

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    console.error(`\n❌ FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`  ✓ ${msg}`);
}

function assertEqual<T>(actual: T, expected: T, msg: string): void {
  if (actual !== expected) {
    console.error(`\n❌ FAIL: ${msg}`);
    console.error(`    Expected: ${JSON.stringify(expected)}`);
    console.error(`    Actual:   ${JSON.stringify(actual)}`);
    process.exit(1);
  }
  console.log(`  ✓ ${msg}`);
}

async function waitForHealth(timeoutMs = 30000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Health check timeout after ${timeoutMs}ms`);
}

async function login(
  username: string,
  password: string,
): Promise<{ accessToken: string; csrfToken: string }> {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
    credentials: 'include',
  });
  if (!res.ok) throw new Error(`Login returned ${res.status}`);
  const data = await res.json();
  if (!data.accessToken || !data.csrfToken) throw new Error('Login response missing tokens');
  return { accessToken: data.accessToken, csrfToken: data.csrfToken };
}

function authHeaders(token: string, csrf: string): HeadersInit {
  return {
    Authorization: `Bearer ${token}`,
    'x-csrf-token': csrf,
    Cookie: `slag3d_csrf_token=${csrf}`,
  };
}

async function main() {
  console.log('\n=== SLAG3D Backup/Restore Integration Test ===\n');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slag3d-backup-'));
  console.log(`Test directory: ${tmp}`);

  // Create directories
  fs.mkdirSync(path.join(tmp, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'uploads', 'models'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'uploads', 'thumbnails'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'uploads', 'tmp'), { recursive: true });

  // Symlink node_modules
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(tmp, 'node_modules'), 'dir');

  // Build the production server bundle
  console.log('\n--- Building server bundle ---');
  try {
    execFileSync(
      'npx',
      [
        'esbuild',
        'server.ts',
        '--bundle',
        '--platform=node',
        '--target=node22',
        '--format=esm',
        '--packages=external',
        `--outfile=${path.join(tmp, 'dist', 'server.js')}`,
      ],
      { cwd: REPO_ROOT, stdio: 'ignore' },
    );
    console.log('  ✓ Server bundle built');
  } catch (err: any) {
    console.error('  ✗ Build failed:', err.message || err);
    process.exit(1);
  }

  // Copy index.html for dev mode fallback
  fs.copyFileSync(path.join(REPO_ROOT, 'dist', 'index.html'), path.join(tmp, 'dist', 'index.html'));

  // Write .env
  const env = {
    JWT_SECRET: 'b'.repeat(60),
    SESSION_SECRET: 'a'.repeat(60),
    REFRESH_TOKEN_SECRET: 'c'.repeat(60),
    ADMIN_USER: 'admin',
    ADMIN_PASSWORD: 'admin123',
    GOOSE_SEED_DB: 'true',
    DB_PATH: path.join(tmp, 'data', 'vault.db'),
    UPLOADS_DIR: path.join(tmp, 'uploads'),
    PORT: String(PORT),
    NODE_ENV: 'production',
  };

  fs.writeFileSync(
    path.join(tmp, '.env'),
    Object.entries(env)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n') + '\n',
  );

  const UPLOADS_DIR = env.UPLOADS_DIR;
  const DB_PATH = env.DB_PATH;

  // Spawn server
  console.log('\n--- Starting production server ---');
  const server: ChildProcess = spawn('node', ['dist/server.js'], {
    cwd: tmp,
    env: { ...process.env, ...env, NODE_ENV: 'production' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let serverLog = '';
  server.stdout?.on('data', (d) => {
    serverLog += d.toString();
  });
  server.stderr?.on('data', (d) => {
    serverLog += d.toString();
  });

  const cleanup = () => {
    try {
      server.kill('SIGKILL');
    } catch {}
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {}
  };
  process.on('exit', cleanup);

  // Wait for health
  await waitForHealth();
  console.log('  ✓ Server healthy');

  // Login as admin
  const { accessToken, csrfToken } = await login('admin', 'admin123');
  console.log('  ✓ Admin login successful');

  // Seed database DIRECTLY
  console.log('\n--- Seeding test data ---');
  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  const modelId1 = uuidv4();
  const fileId1 = uuidv4();
  const tagId1 = uuidv4();
  const tagId2 = uuidv4();
  const userId = (db.prepare('SELECT id FROM users WHERE username = ?').get('admin') as any).id;

  // Create model 1: "Alpha"
  db.prepare(
    `
    INSERT INTO models (id, user_id, title, description, item_type, thumbnail_status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'model', 'completed', datetime('now'), datetime('now'))
  `,
  ).run(modelId1, userId, 'Alpha', 'Original description');

  // File for model 1
  db.prepare(
    `
    INSERT INTO files (id, model_id, filename, original_name, mime_type, file_size, file_path, is_primary_3d, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
  `,
  ).run(
    fileId1,
    modelId1,
    'alpha.stl',
    'alpha.stl',
    'model/stl',
    1234,
    `/uploads/models/${modelId1}/alpha.stl`,
  );

  // Write actual file to disk
  const modelDir1 = path.join(UPLOADS_DIR, 'models', modelId1);
  fs.mkdirSync(modelDir1, { recursive: true });
  fs.writeFileSync(path.join(modelDir1, 'alpha.stl'), Buffer.from('solid alpha\nendsolid alpha\n'));

  // Thumbnail
  fs.writeFileSync(
    path.join(UPLOADS_DIR, 'thumbnails', `${modelId1}.png`),
    Buffer.from('fake-png'),
  );

  // Tags
  db.prepare(
    `INSERT INTO tags (id, name, color, description, created_at) VALUES (?, ?, '#ff0000', 'Test tag', datetime('now'))`,
  ).run(tagId1, 'test-tag');
  db.prepare(
    `INSERT INTO tags (id, name, color, description, created_at) VALUES (?, ?, '#00ff00', 'To be deleted', datetime('now'))`,
  ).run(tagId2, 'to-delete');
  db.prepare(
    `INSERT INTO model_tags (model_id, tag_id, created_at) VALUES (?, ?, datetime('now'))`,
  ).run(modelId1, tagId1);

  console.log('  ✓ Seeded: model "Alpha", file, thumbnail, tags "test-tag" and "to-delete"');

  // Download backup
  console.log('\n--- Downloading backup ---');
  const res = await fetch(`${BASE}/api/admin/backup`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  assert(res.ok, `Backup download returned ${res.status}`);
  const backupZip = Buffer.from(await res.arrayBuffer());
  console.log(`  ✓ Backup downloaded (${backupZip.length} bytes)`);

  // The backup contains the DB snapshot and uploads
  assertEqual(backupZip.length > 1000, true, 'Backup has reasonable size');

  // Mutate data
  console.log('\n--- Mutating data ---');
  db.prepare(
    `UPDATE models SET title = ?, description = ?, updated_at = datetime('now') WHERE id = ?`,
  ).run('Mutated', 'Mutated description', modelId1);
  db.prepare(`DELETE FROM tags WHERE id = ?`).run(tagId2);
  db.prepare(`DELETE FROM model_tags WHERE tag_id = ?`).run(tagId2);
  fs.unlinkSync(path.join(modelDir1, 'alpha.stl'));

  console.log('  ✓ Mutated: Alpha→Mutated, deleted tag "to-delete", deleted alpha.stl');

  // Restore backup
  console.log('\n--- Restoring backup ---');
  const form = new FormData();
  form.append('backup', new Blob([new Uint8Array(backupZip)]), 'backup.zip');

  const restoreRes = await fetch(`${BASE}/api/admin/backup/restore`, {
    method: 'POST',
    headers: authHeaders(accessToken, csrfToken),
    body: form,
  });

  const restoreData = await restoreRes.json();
  assert(restoreRes.ok, `Restore returned ${restoreRes.status}: ${restoreData.error || 'ok'}`);
  console.log('  ✓ Restore API succeeded');

  // Wait for DB to settle
  await new Promise((r) => setTimeout(r, 500));

  // Get manifest from restore response for verification
  const manifest = restoreData.manifest;

  // Verify reversion
  console.log('\n--- Verifying reversion ---');

  const model1 = db
    .prepare('SELECT title, description FROM models WHERE id = ?')
    .get(modelId1) as any;
  assertEqual(model1?.title, 'Alpha', 'Model title reverted to "Alpha"');
  assertEqual(model1?.description, 'Original description', 'Model description reverted');

  const tagDeleted = db.prepare('SELECT name FROM tags WHERE id = ?').get(tagId2) as
    { name: string } | undefined;
  assertEqual(tagDeleted?.name, 'to-delete', 'Deleted tag "to-delete" restored');

  const tag1 = db.prepare('SELECT name FROM tags WHERE id = ?').get(tagId1) as
    { name: string } | undefined;
  assertEqual(tag1?.name, 'test-tag', 'Tag "test-tag" still exists');

  assert(fs.existsSync(path.join(modelDir1, 'alpha.stl')), 'alpha.stl file restored on disk');
  const fileContent = fs.readFileSync(path.join(modelDir1, 'alpha.stl'), 'utf8');
  assert(fileContent.includes('solid alpha'), 'alpha.stl content correct');

  const admin = db.prepare('SELECT username FROM users WHERE username = ?').get('admin') as
    { username: string } | undefined;
  assert(admin !== undefined, 'Admin user still exists');

  const finalCount = (db.prepare('SELECT COUNT(*) as c FROM models').get() as any).c;
  assertEqual(
    finalCount,
    manifest.counts.models,
    `Model count matches manifest (${manifest.counts.models})`,
  );

  console.log('\n--- All positive assertions passed ---');

  // Negative tests
  console.log('\n--- Negative tests ---');

  // Non-zip file → 400
  const badForm = new FormData();
  badForm.append('backup', new Blob(['not a zip']), 'test.txt');
  const badRes = await fetch(`${BASE}/api/admin/backup/restore`, {
    method: 'POST',
    headers: authHeaders(accessToken, csrfToken),
    body: badForm,
  });
  assertEqual(badRes.status, 400, 'Non-zip file rejected with 400');
  console.log('  ✓ Non-zip rejected (400)');

  // Non-admin user → 403
  console.log('  Creating non-admin user...');
  const createRes = await fetch(`${BASE}/api/admin/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(accessToken, csrfToken) },
    body: JSON.stringify({ username: 'testuser', password: 'TestPass1234', role: 'user' }),
  });
  if (!createRes.ok) {
    const err = await createRes.json();
    console.error('Failed to create non-admin user:', err);
  }
  assert(createRes.ok, 'Created non-admin user');
  const { accessToken: userToken, csrfToken: userCsrf } = await login('testuser', 'TestPass1234');
  const nonAdminRes = await fetch(`${BASE}/api/admin/backup/restore`, {
    method: 'POST',
    headers: authHeaders(userToken, userCsrf),
    body: new FormData(),
  });
  assertEqual(nonAdminRes.status, 403, 'Non-admin restore rejected with 403');
  console.log('  ✓ Non-admin rejected (403)');

  // Unauthenticated → 401
  const unauthRes = await fetch(`${BASE}/api/admin/backup`);
  assertEqual(unauthRes.status, 401, 'Unauthenticated backup rejected with 401');
  console.log('  ✓ Unauthenticated rejected (401)');

  // Cleanup
  console.log('\n--- Cleanup ---');
  db.close();
  cleanup();
  console.log('\n=== ALL TESTS PASSED ===\n');
  process.exit(0);
}

main().catch((err) => {
  console.error('\n❌ TEST ERROR:', err);
  process.exit(1);
});
