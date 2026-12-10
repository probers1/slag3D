import { Router } from 'express';
import multer from 'multer';
import { ZipArchive } from 'archiver';
import StreamZip from 'node-stream-zip';
import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import Database from 'better-sqlite3';
import { db, dbPath, getCurrentVersion } from '../db.ts';
import { UPLOADS_DIR, TMP_UPLOADS_DIR, ensureUploadsDirs } from '../paths.ts';
import { requireAdmin } from '../middleware.ts';

const router = Router();
router.use(requireAdmin);

// Module-level lock to prevent concurrent backup/restore operations
let restoring = false;

/**
 * GET /api/admin/backup
 * Streams a ZIP archive containing:
 *   - vault.db (via VACUUM INTO for consistent snapshot)
 *   - manifest.json (metadata: app, createdAt, schemaVersion, counts)
 *   - uploads/ directory (all model files and thumbnails)
 */
router.get('/', async (req, res) => {
  if (restoring) {
    return res
      .status(409)
      .json({ error: 'A restore operation is in progress. Please wait and try again.' });
  }

  const snapshotName = `vacuum-${uuidv4()}.db`;
  const snapshotPath = path.join(path.dirname(dbPath), snapshotName);

  try {
    // Create a consistent snapshot of the database using VACUUM INTO
    // This is safe to run on a live WAL-mode database
    db.prepare(`VACUUM INTO '${snapshotPath.replace(/'/g, "''")}'`).run();
  } catch (err: any) {
    console.error('[BACKUP] Snapshot failed:', err);
    return res.status(500).json({ error: 'Failed to create database snapshot' });
  }

  // Cleanup function for the snapshot file
  const cleanupSnapshot = () => {
    try {
      if (fs.existsSync(snapshotPath)) fs.unlinkSync(snapshotPath);
    } catch {}
  };

  // Ensure cleanup on response close (client disconnect) or error
  res.on('close', cleanupSnapshot);
  res.on('finish', cleanupSnapshot);

  try {
    // Gather metadata for manifest
    const modelCount = (db.prepare('SELECT COUNT(*) as c FROM models').get() as { c: number }).c;
    const fileCount = (db.prepare('SELECT COUNT(*) as c FROM files').get() as { c: number }).c;
    const userCount = (
      db.prepare('SELECT COUNT(*) as c FROM users WHERE is_deleted = 0').get() as { c: number }
    ).c;
    const tagCount = (db.prepare('SELECT COUNT(*) as c FROM tags').get() as { c: number }).c;
    const schemaVersion = getCurrentVersion();

    const manifest = {
      app: 'slag3d',
      createdAt: new Date().toISOString(),
      schemaVersion,
      counts: {
        models: modelCount,
        files: fileCount,
        users: userCount,
        tags: tagCount,
      },
    };

    // Create the archive and stream it
    const archive = new ZipArchive({ zlib: { level: 6 } });
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filename = `slag3d-backup-${timestamp}.zip`;

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    // Pipe archive to response
    // Stream errors (unreadable files, etc.) must not crash the process or hang the response
    archive.on('error', (streamErr: any) => {
      console.error('[SLAG3D] Backup archive error:', streamErr?.message || streamErr);
      cleanupSnapshot();
      if (!res.writableEnded) {
        res.destroy();
      }
    });
    archive.pipe(res);

    // Add manifest.json
    archive.append(JSON.stringify(manifest, null, 2), { name: 'manifest.json' });

    // Add database snapshot as vault.db
    archive.file(snapshotPath, { name: 'vault.db' });

    // Add uploads directory
    if (fs.existsSync(UPLOADS_DIR)) {
      archive.directory(UPLOADS_DIR, 'uploads');
    }

    // Finalize the archive (ends the response)
    await archive.finalize();
  } catch (err: any) {
    cleanupSnapshot();
    console.error('[BACKUP] Backup creation failed:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to create backup' });
    }
  }
});

// Multer config for restore upload (single zip file, large size limit)
const restoreUpload = multer({
  storage: multer.diskStorage({
    destination: TMP_UPLOADS_DIR,
    filename: (_req, file, cb) => {
      cb(null, `restore-${uuidv4()}${path.extname(file.originalname)}`);
    },
  }),
  limits: { fileSize: 1024 * 1024 * 1024 }, // 1GB cap for restore
  fileFilter: (_req, file, cb) => {
    if (!file.originalname.toLowerCase().endsWith('.zip')) {
      return cb(new Error('Only .zip files are allowed for restore'));
    }
    cb(null, true);
  },
});

/**
 * POST /api/admin/backup/restore
 * Restores database and uploads from a backup ZIP.
 * Process:
 *   1. Validate ZIP structure (manifest.json + vault.db required)
 *   2. Extract to staging areas
 *   3. Validate extracted database integrity
 *   4. Atomically swap uploads directory contents
 *   5. Restore database in-place on live connection
 *   6. Run any pending migrations/repairs
 */
router.post('/restore', restoreUpload.single('backup'), async (req, res) => {
  if (restoring) {
    return res.status(409).json({ error: 'A restore operation is already in progress' });
  }

  if (!req.file) {
    return res.status(400).json({ error: 'No backup file uploaded' });
  }

  const zipPath = req.file.path;
  restoring = true;

  // Staging directories (inside UPLOADS_DIR to stay on same filesystem for atomic rename)
  const dbStagingDir = path.join(path.dirname(dbPath), `restore-${uuidv4()}`);
  const uploadsStagingDir = path.join(UPLOADS_DIR, `restore-staging-${uuidv4()}`);

  let manifest: any = null;
  let warnings: string[] = [];

  const cleanup = () => {
    try {
      if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
    } catch {}
    try {
      if (fs.existsSync(dbStagingDir)) fs.rmSync(dbStagingDir, { recursive: true });
    } catch {}
    try {
      if (fs.existsSync(uploadsStagingDir)) fs.rmSync(uploadsStagingDir, { recursive: true });
    } catch {}
    restoring = false;
  };

  try {
    // Open the ZIP for reading
    const zip = new StreamZip.async({ file: zipPath });

    // Validate required entries exist
    const entries = await zip.entries();
    const entryNames = Object.keys(entries);

    if (!entryNames.includes('manifest.json')) {
      await zip.close();
      return res.status(400).json({ error: 'Invalid backup: missing manifest.json' });
    }
    if (!entryNames.includes('vault.db')) {
      await zip.close();
      return res.status(400).json({ error: 'Invalid backup: missing vault.db' });
    }

    // Extract and parse manifest
    const manifestData = await zip.entryData('manifest.json');
    manifest = JSON.parse(manifestData.toString('utf8'));

    if (manifest.app !== 'slag3d') {
      await zip.close();
      return res.status(400).json({ error: 'Invalid backup: not a slag3d backup (app mismatch)' });
    }

    // Validate entry paths (no absolute paths or traversal)
    for (const name of entryNames) {
      if (path.isAbsolute(name) || name.includes('..')) {
        await zip.close();
        return res.status(400).json({ error: `Invalid backup: unsafe path in archive: ${name}` });
      }
    }

    // Cap entry count and total uncompressed size (defense against zip bombs)
    const MAX_ENTRIES = 50000;
    const MAX_TOTAL_SIZE = 2 * 1024 * 1024 * 1024; // 2GB
    let totalSize = 0;
    for (const entry of Object.values(entries) as Array<{ size: number }>) {
      totalSize += entry.size;
    }
    if (entryNames.length > MAX_ENTRIES || totalSize > MAX_TOTAL_SIZE) {
      await zip.close();
      return res.status(400).json({ error: 'Backup archive exceeds size/entry limits' });
    }

    // Create staging directories
    fs.mkdirSync(dbStagingDir, { recursive: true });
    fs.mkdirSync(uploadsStagingDir, { recursive: true });

    // Extract vault.db to staging
    const dbStagingPath = path.join(dbStagingDir, 'vault.db');
    await zip.extract('vault.db', dbStagingPath);

    // Extract uploads/ entries to staging (flatten to uploadsStagingDir maintaining structure)
    const uploadEntries = entryNames.filter((name) => name.startsWith('uploads/'));
    for (const entryName of uploadEntries) {
      const entry = entries[entryName];
      // Skip directory entries (they end with / or have isDirectory=true)
      if (entry.isDirectory || entryName.endsWith('/')) continue;
      const relativePath = entryName.slice('uploads/'.length);
      if (!relativePath) continue;
      const destPath = path.join(uploadsStagingDir, relativePath);
      const destDir = path.dirname(destPath);
      if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
      await zip.extract(entryName, destPath);
    }

    await zip.close();

    // Validate staged database (readonly check)
    const stagedDb = new Database(dbStagingPath, { readonly: true });
    try {
      const integrity = stagedDb.pragma('integrity_check');
      // better-sqlite3 returns [{ integrity_check: 'ok' }] array
      const integrityResult = Array.isArray(integrity) ? integrity[0]?.integrity_check : integrity;
      if (integrityResult !== 'ok') {
        throw new Error(`Database integrity check failed: ${integrityResult}`);
      }
      // Verify critical tables exist
      const tables = stagedDb
        .prepare(`SELECT name FROM sqlite_master WHERE type='table'`)
        .all() as Array<{ name: string }>;
      const tableNames = new Set(tables.map((t) => t.name));
      for (const required of ['users', 'models', 'files']) {
        if (!tableNames.has(required)) {
          throw new Error(`Missing required table: ${required}`);
        }
      }
    } finally {
      stagedDb.close();
    }

    // --- SWAP UPLOADS ---
    // Delete current uploads contents (except our staging dir) and move staged in
    const currentUploadsEntries = fs.readdirSync(UPLOADS_DIR);
    for (const entry of currentUploadsEntries) {
      if (entry.startsWith('restore-staging-')) continue; // don't delete our own staging
      const fullPath = path.join(UPLOADS_DIR, entry);
      try {
        fs.rmSync(fullPath, { recursive: true, force: true });
      } catch (err: any) {
        warnings.push(`Failed to remove ${entry}: ${err?.message || err}`);
      }
    }

    // Move staged uploads into place
    const stagedUploadEntries = fs.readdirSync(uploadsStagingDir);
    for (const entry of stagedUploadEntries) {
      const src = path.join(uploadsStagingDir, entry);
      const dest = path.join(UPLOADS_DIR, entry);
      try {
        fs.renameSync(src, dest);
      } catch (err: any) {
        warnings.push(`Failed to move uploads/${entry}: ${err?.message || err}`);
      }
    }

    // Ensure required subdirectories exist
    ensureUploadsDirs();

    // --- RESTORE DATABASE IN-PLACE ---
    // Use ATTACH + DROP/CREATE/INSERT to replace all tables on the live connection
    db.prepare('PRAGMA foreign_keys = OFF').run();

    // Attach the staged database
    db.prepare(`ATTACH '${dbStagingPath.replace(/'/g, "''")}' AS restore_src`).run();

    // Begin transaction
    db.prepare('BEGIN IMMEDIATE TRANSACTION').run();

    try {
      // Get all tables from the backup (excluding sqlite_* system tables)
      const backupTables = db
        .prepare(
          `
        SELECT name, sql FROM restore_src.sqlite_master
        WHERE type='table' AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
      `,
        )
        .all() as Array<{ name: string; sql: string }>;

      for (const table of backupTables) {
        // Drop existing table in main
        db.prepare(`DROP TABLE IF EXISTS main.${table.name}`).run();
        // Create table from backup DDL (unqualified goes to main)
        db.exec(table.sql);
        // Copy data
        db.prepare(`INSERT INTO main.${table.name} SELECT * FROM restore_src.${table.name}`).run();
      }

      // Recreate indexes, triggers, views from backup
      const backupObjects = db
        .prepare(
          `
        SELECT name, type, sql FROM restore_src.sqlite_master
        WHERE type IN ('index', 'trigger', 'view') AND sql IS NOT NULL
      `,
        )
        .all() as Array<{ name: string; type: string; sql: string }>;

      for (const obj of backupObjects) {
        try {
          db.exec(obj.sql);
        } catch (err: any) {
          // Some indexes/triggers may conflict or be auto-created; log and continue
          warnings.push(`Failed to restore ${obj.type} ${obj.name}: ${err?.message || err}`);
        }
      }

      db.prepare('COMMIT').run();
    } catch (err: any) {
      db.prepare('ROLLBACK').run();
      throw err;
    } finally {
      // Detach and re-enable foreign keys
      db.prepare('DETACH restore_src').run();
      db.prepare('PRAGMA foreign_keys = ON').run();
      // Truncate WAL to prevent unbounded growth after massive rewrite
      db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').run();
    }

    // --- POST-RESTORE MIGRATIONS / REPAIRS ---
    // If the backup is from an older schema, run migrations and idempotent repairs
    const currentVersion = getCurrentVersion();
    if (currentVersion < 6) {
      try {
        const migrationsModule = await import('../migrations/index.ts');
        if (migrationsModule?.runMigrations) {
          const result = migrationsModule.runMigrations(db);
          if (Object.keys(result.errors).length > 0) {
            warnings.push(`Migration warnings: ${JSON.stringify(result.errors)}`);
          }
        }
      } catch (err: any) {
        warnings.push(`Migration step failed: ${err?.message || err}`);
      }
    }

    // Always run idempotent column repairs (safe even if already applied)
    try {
      const { ensureItemTypeColumn } = await import('../migrations/005_add_item_type.ts');
      const { ensureTagMetadata } = await import('../migrations/006_add_tag_metadata.ts');
      ensureItemTypeColumn(db);
      ensureTagMetadata(db);
    } catch (err: any) {
      warnings.push(`Schema repair failed: ${err?.message || err}`);
    }

    // Response summary
    res.json({
      message: 'Backup restored successfully',
      manifest: {
        createdAt: manifest.createdAt,
        schemaVersion: manifest.schemaVersion,
        counts: manifest.counts,
      },
      currentCounts: {
        models: (db.prepare('SELECT COUNT(*) as c FROM models').get() as { c: number }).c,
        files: (db.prepare('SELECT COUNT(*) as c FROM files').get() as { c: number }).c,
        users: (
          db.prepare('SELECT COUNT(*) as c FROM users WHERE is_deleted = 0').get() as { c: number }
        ).c,
        tags: (db.prepare('SELECT COUNT(*) as c FROM tags').get() as { c: number }).c,
      },
      warnings: warnings.length > 0 ? warnings : undefined,
    });
  } catch (err: any) {
    console.error('[BACKUP] Restore failed:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Restore failed' });
    }
  } finally {
    cleanup();
  }
});

export default router;
