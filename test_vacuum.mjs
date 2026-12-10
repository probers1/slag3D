import Database from 'better-sqlite3';
const db = new Database('./data/vault.db');
try {
  db.prepare("VACUUM INTO './data/test_vacuum.db'").run();
  console.log('VACUUM succeeded!');
} catch (e) {
  console.log('VACUUM failed:', e.message);
}
