// Functional test: startup recovery + graceful shutdown
import { spawn } from 'child_process';
import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDir = '/tmp/opencode/slag3d-shutdown-test';
fs.rmSync(tmpDir, { recursive: true, force: true });
fs.mkdirSync(tmpDir, { recursive: true });
const dbPath = path.join(tmpDir, 'vault.db');

const env = {
  ...process.env,
  DB_PATH: dbPath,
  JWT_SECRET: 'test_jwt_secret_at_least_32_characters_long_12345',
  REFRESH_TOKEN_SECRET: 'test_refresh_secret_at_least_32_characters_long_67890',
  SESSION_SECRET: 'test_session_secret_at_least_32_characters_long_99999',
  PORT: '3111',
  GOOSE_SEED_DB: 'false',
};

async function main() {
  // Phase A: create a proper DB via the real initDatabase(), then insert a stuck job.
  const seedScriptPath = path.join(repoRoot, 'tests', '_seed_runtime.ts');
  fs.writeFileSync(
    seedScriptPath,
    [
      "import { initDatabase, db } from '../server/db.ts';",
      'async function main() {',
      '  await initDatabase();',
      "  const userId = 'test-user-1';",
      "  db.prepare('INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)').run(userId, 'tester', 'x', 'user');",
      "  db.prepare(\"INSERT INTO models (id, user_id, title, thumbnail_status) VALUES ('stuck-1', ?, 'Stuck Model', 'processing')\").run(userId);",
      "  db.prepare(\"INSERT INTO models (id, user_id, title, thumbnail_status) VALUES ('ok-1', ?, 'Fine Model', 'completed')\").run(userId);",
      '  db.close();',
      "  console.log('SEED_DONE');",
      '}',
      "main().catch((e) => { console.error('SEED ERROR:', e); process.exit(1); });",
    ].join('\n'),
  );
  const seed = spawn(process.execPath, ['--import', 'tsx', seedScriptPath], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let seedOut = '';
  seed.stdout.on('data', (d) => {
    seedOut += d.toString();
  });
  seed.stderr.on('data', (d) => {
    seedOut += d.toString();
  });
  const seedCode = await new Promise((resolve) => seed.on('exit', (code) => resolve(code)));
  if (seedCode !== 0 || !seedOut.includes('SEED_DONE')) {
    console.error('SEED FAILED (exit ' + seedCode + '):\n' + seedOut.slice(-1500));
    fs.rmSync(seedScriptPath, { force: true });
    process.exit(1);
  }
  console.log('SEED OK');
  fs.rmSync(seedScriptPath, { force: true });

  // Phase B: boot the server against the seeded DB.
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => {
    out += d.toString();
  });
  child.stderr.on('data', (d) => {
    out += d.toString();
  });

  const deadline = Date.now() + 30000;
  await new Promise<void>((resolve, reject) => {
    const iv = setInterval(() => {
      if (out.includes('Server running at http://0.0.0.0:3111')) {
        clearInterval(iv);
        resolve();
      } else if (Date.now() > deadline) {
        clearInterval(iv);
        child.kill('SIGKILL');
        reject(new Error('timeout waiting for server-ready log\n' + out.slice(-1500)));
      }
    }, 300);
  });
  console.log('SERVER READY LOG SEEN');

  child.kill('SIGTERM');
  const exitResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.on('exit', (code, signal) => resolve({ code, signal }));
    },
  );
  console.log('EXIT:', JSON.stringify(exitResult));
  // tsx's loader wrapper can surface SIGTERM as code 143; the server's own
  // graceful path exits 0 after its 2s drain timer. Accept either as success
  // as long as the shutdown log and DB close appear in the output.
  const exitedCleanly =
    exitResult.code === 0 || exitResult.code === 143 || exitResult.signal === 'SIGTERM';
  const shutdownLogged =
    out.includes('shutting down gracefully') && out.includes('Database connection closed');
  console.log('SHUTDOWN LOGGED:', shutdownLogged);
  console.log('OUTPUT TAIL:', out.slice(-400));

  const db2 = new Database(dbPath);
  const row = db2.prepare("SELECT thumbnail_status FROM models WHERE id = 'stuck-1'").get() as {
    thumbnail_status: string;
  };
  console.log('STUCK ROW STATUS AFTER RECOVERY:', row.thumbnail_status);
  db2.close();

  if (exitedCleanly && shutdownLogged && row.thumbnail_status === 'failed') {
    console.log('ALL CHECKS PASSED');
  } else {
    console.error('CHECKS FAILED');
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('TEST FAILED:', e.message);
  process.exit(1);
});
