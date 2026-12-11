import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';
import path from 'path';
import fs from 'fs';
import rateLimit from 'express-rate-limit';
import { db } from '../db.ts';
import { requireAdmin } from '../middleware.ts';
import { validatePasswordStrength } from '../lib/passwordValidation.ts';
import { resolveUploadsPath } from '../paths.ts';
import { enqueueThumbnailRender } from '../../lib/queue.ts';
import { uploadMiddleware } from '../upload.ts';
import { syncModelTags } from '../lib/tags.ts';
import {
  mimeTypeForExtension,
  modelExtensionOf,
  documentExtensionOf,
  isArchiveExtension,
} from '../lib/uploadSecurity';

const router = Router();
router.use(requireAdmin);

// GET /api/admin/users
router.get('/users', (req, res) => {
  const users = db
    .prepare(
      'SELECT id, username, role, created_at, is_deleted FROM users WHERE is_deleted = 0 ORDER BY created_at ASC',
    )
    .all();
  res.json({ users });
});

// POST /api/admin/users
router.post('/users', (req, res) => {
  const { username, password, role } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required' });
  }

  const cleanUsername = String(username).trim();
  if (cleanUsername.length < 3) {
    return res.status(400).json({ error: 'Username must be at least 3 characters long' });
  }

  if (!validatePasswordStrength(password)) {
    return res
      .status(400)
      .json({
        error:
          'Password must be at least 12 characters, include one uppercase letter and one number',
      });
  }

  const userRole = role === 'admin' ? 'admin' : 'user';

  // Check unique username
  const existing = db
    .prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE')
    .get(cleanUsername);
  if (existing) {
    return res.status(409).json({ error: 'Username is already taken' });
  }

  const id = uuidv4();
  const passwordHash = bcrypt.hashSync(password, 10);

  db.prepare(
    `
    INSERT INTO users (id, username, password_hash, role)
    VALUES (?, ?, ?, ?)
  `,
  ).run(id, cleanUsername, passwordHash, userRole);

  const newUser = db
    .prepare('SELECT id, username, role, created_at FROM users WHERE id = ?')
    .get(id);
  res.status(201).json({ user: newUser });
});

// PUT /api/admin/users/:id/reset-password
router.put('/users/:id/reset-password', (req, res) => {
  const { id } = req.params;
  const { newPassword } = req.body;

  if (!validatePasswordStrength(newPassword)) {
    return res
      .status(400)
      .json({
        error:
          'New password must be at least 12 characters, include one uppercase letter and one number',
      });
  }

  const user = db.prepare('SELECT id FROM users WHERE id = ?').get(id);
  if (!user) {
    return res.status(404).json({ error: 'User not found' });
  }

  const hash = bcrypt.hashSync(newPassword, 10);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, id);

  // Invalidate all refresh tokens issued to this user after a password reset
  db.prepare('DELETE FROM auth_tokens WHERE user_id = ?').run(id);

  res.json({ message: 'User password reset successfully' });
});

// DELETE /api/admin/users/:id — Soft delete users to prevent data loss
router.delete('/users/:id', (req, res) => {
  const { id } = req.params;
  const currentAdminId = req.userId || req.session?.userId;

  if (id === currentAdminId) {
    return res.status(400).json({ error: 'You cannot delete your own account' });
  }

  const targetUser = db.prepare('SELECT id, role FROM users WHERE id = ?').get(id) as
    { id: string; role: string } | undefined;
  if (!targetUser) {
    return res.status(404).json({ error: 'User not found' });
  }

  // Prevent deleting the last remaining active administrator
  if (targetUser.role === 'admin') {
    const adminCountRow = db
      .prepare(
        `SELECT COUNT(*) as count FROM users WHERE role = 'admin' AND (is_deleted = 0 OR is_deleted IS NULL)`,
      )
      .get() as { count: number };
    if (adminCountRow.count <= 1) {
      return res
        .status(400)
        .json({ error: 'Cannot delete the last remaining administrator account' });
    }
  }

  // Update soft-delete flag and timestamp if available
  const userColumns = (db.prepare(`PRAGMA table_info(users)`).all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
  const updateSql = userColumns.includes('deleted_at')
    ? `UPDATE users SET is_deleted = 1, deleted_at = CURRENT_TIMESTAMP WHERE id = ? AND is_deleted = 0`
    : `UPDATE users SET is_deleted = 1 WHERE id = ? AND is_deleted = 0`;

  const deletedRows = db.prepare(updateSql).run(id);

  if (deletedRows.changes === 0) {
    return res.status(404).json({ error: 'User already deleted or not found' });
  }

  // Invalidate any active refresh tokens for the soft-deleted user
  try {
    db.prepare('DELETE FROM auth_tokens WHERE user_id = ?').run(id);
  } catch (tokenErr: any) {
    console.warn('[ADMIN] Failed to clear auth tokens for soft-deleted user:', tokenErr?.message);
  }

  // Check orphaned models belonging to deleted user
  try {
    const modelsToArchive = db
      .prepare(
        `
      SELECT id, title FROM models WHERE user_id = ?
    `,
      )
      .all(id);

    if (modelsToArchive.length > 0) {
      console.log(
        `[DATA CLEANUP] ${modelsToArchive.length} models belong to deleted user ${id}. Data retained for recovery.`,
      );
    }
  } catch (err: any) {
    console.warn('[ADMIN] Cleanup warning:', err?.message);
  }

  res.json({ message: `User soft-deleted successfully` });
});

// POST /api/admin/import/local-folder — Bulk import a local folder (admin only).
// Root-level files each become a separate model; files inside a subfolder are
// combined into one model titled after the folder.
const folderImportLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10, // Maximum 10 folder imports per hour per IP
  message: { error: 'Too many folder imports. Please slow down. Try again in an hour.' },
  standardHeaders: true,
});

router.post(
  '/import/local-folder',
  folderImportLimiter,
  uploadMiddleware.array('files', 100),
  async (req, res) => {
    const files = (req.files as Express.Multer.File[]) || [];

    let relativePaths: string[] = [];
    try {
      const parsed = JSON.parse(req.body.relativePaths || '[]');
      if (Array.isArray(parsed)) relativePaths = parsed.map((p) => String(p));
    } catch {
      return res.status(400).json({ error: 'Malformed relativePaths payload' });
    }

    const collectionId = req.body.collectionId || null;
    const tags = req.body.tags || null;
    const currentUserId = req.session.userId || (req as any).userId;

    if (files.length === 0) {
      return res.status(400).json({ error: 'No files provided' });
    }

    // Archives are not extracted by folder import — they belong in the regular
    // upload flow (POST /api/models), which extracts zip/7z into one model.
    for (const file of files) {
      if (isArchiveExtension(file.originalname)) {
        return res.status(400).json({
          error: `Archives (.zip/.7z) cannot be imported via folder import: ${file.originalname}. Use the regular Upload Model flow instead.`,
        });
      }
    }

    const uploadsDir = resolveUploadsPath('/uploads');
    const modelBaseDir = path.join(uploadsDir, 'models');
    if (!fs.existsSync(modelBaseDir)) fs.mkdirSync(modelBaseDir, { recursive: true });

    const results: { modelId: string; title: string; fileCount: number; error?: string }[] = [];

    // Group by immediate parent directory. webkitRelativePath always uses '/'
    // and always starts with the selected base folder name — drop that segment
    // so root-level files are ungrouped and subfolders are relative.
    const grouped: Record<string, Express.Multer.File[]> = {};
    const ungrouped: Express.Multer.File[] = [];

    files.forEach((file, index) => {
      const relPath = relativePaths[index] || file.originalname;
      const parts = relPath.split('/').slice(1);
      const parentDir = parts.slice(0, -1).join('/');
      if (parentDir) {
        if (!grouped[parentDir]) grouped[parentDir] = [];
        grouped[parentDir].push(file);
      } else {
        ungrouped.push(file);
      }
    });

    // Transactional model + file inserts so a failure never leaves a
    // half-inserted model behind.
    const insertModel = db.transaction(
      (
        modelId: string,
        title: string,
        itemType: string,
        processedFiles: Array<{ id: string; originalName: string; mimeType: string; size: number; filePath: string }>,
        primaryIndex: number,
      ) => {
        db.prepare(
          `INSERT INTO models (id, user_id, title, item_type, thumbnail_status) VALUES (?, ?, ?, ?, 'pending')`,
        ).run(modelId, currentUserId, title, itemType);

        processedFiles.forEach((f, i) => {
          db.prepare(
            `INSERT INTO files (id, model_id, filename, original_name, mime_type, file_size, file_path, is_primary_3d) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            f.id,
            modelId,
            path.basename(f.filePath),
            f.originalName,
            f.mimeType,
            f.size,
            `/uploads/models/${modelId}/${path.basename(f.filePath)}`,
            i === primaryIndex ? 1 : 0,
          );
        });

        if (collectionId) {
          db.prepare(
            'INSERT OR IGNORE INTO collection_models (collection_id, model_id) VALUES (?, ?)',
          ).run(collectionId, modelId);
        }
      },
    );

    // Queue the headless thumbnail render like the regular upload flow does,
    // otherwise imported models stay 'pending' forever server-side.
    const queueThumbnail = (
      modelId: string,
      primaryPublicPath: string,
      originalName: string,
    ) => {
      const primaryExt = path.extname(originalName).toLowerCase().replace('.', '');
      enqueueThumbnailRender({
        modelId,
        // Public path form, like the regular upload flow: resolveUploadsPath
        // expects /uploads/... and must never receive an absolute path.
        filePath: resolveUploadsPath(primaryPublicPath),
        fileType:
          primaryExt === 'pdf'
            ? 'pdf'
            : ['stl', 'obj', '3mf'].includes(primaryExt)
              ? (primaryExt as 'stl' | 'obj' | '3mf')
              : 'stl',
      });
    };

    // Grouped: subfolder -> one combined model titled after the folder.
    for (const [folderName, filesInFolder] of Object.entries(grouped)) {
      const modelId = uuidv4();
      const modelDir = path.join(modelBaseDir, modelId);
      try {
        fs.mkdirSync(modelDir, { recursive: true });

        const processedFiles = filesInFolder.map((file) => {
          const fileExt = path.extname(file.originalname).toLowerCase();
          const destPath = path.join(modelDir, `${uuidv4()}${fileExt}`);
          fs.renameSync(file.path, destPath);
          return {
            id: uuidv4(),
            originalName: file.originalname,
            mimeType: mimeTypeForExtension(fileExt),
            size: file.size,
            filePath: destPath,
          };
        });

        let primaryIndex = processedFiles.findIndex((f) => modelExtensionOf(f.originalName));
        if (primaryIndex < 0) {
          primaryIndex = processedFiles.reduce(
            (best, f, i) => (f.size > processedFiles[best].size ? i : best),
            0,
          );
        }
        const primaryFile = processedFiles[primaryIndex];
        const itemType = modelExtensionOf(primaryFile.originalName) ? 'model' : 'document';

        insertModel(modelId, folderName, itemType, processedFiles, primaryIndex);
        if (tags) syncModelTags(modelId, tags);
        queueThumbnail(
          modelId,
          '/uploads/models/' + modelId + '/' + path.basename(primaryFile.filePath),
          primaryFile.originalName,
        );

        results.push({ modelId, title: folderName, fileCount: processedFiles.length });
      } catch (err: any) {
        fs.rmSync(modelDir, { recursive: true, force: true });
        results.push({
          modelId,
          title: folderName,
          fileCount: filesInFolder.length,
          error: err?.message || 'Import failed',
        });
      }
    }

    // Ungrouped: root-level file -> separate model.
    for (const file of ungrouped) {
      const modelId = uuidv4();
      const modelDir = path.join(modelBaseDir, modelId);
      try {
        fs.mkdirSync(modelDir, { recursive: true });

        const fileExt = path.extname(file.originalname).toLowerCase();
        const destPath = path.join(modelDir, `${modelId}${fileExt}`);
        fs.renameSync(file.path, destPath);

        const processedFiles = [
          {
            id: uuidv4(),
            originalName: file.originalname,
            mimeType: mimeTypeForExtension(fileExt),
            size: file.size,
            filePath: destPath,
          },
        ];

        const itemType = documentExtensionOf(file.originalname) ? 'document' : 'model';
        insertModel(modelId, path.parse(file.originalname).name, itemType, processedFiles, 0);
        if (tags) syncModelTags(modelId, tags);
        queueThumbnail(
          modelId,
          '/uploads/models/' + modelId + '/' + path.basename(processedFiles[0].filePath),
          processedFiles[0].originalName,
        );

        results.push({ modelId, title: file.originalname, fileCount: 1 });
      } catch (err: any) {
        fs.rmSync(modelDir, { recursive: true, force: true });
        results.push({
          modelId,
          title: file.originalname,
          fileCount: 1,
          error: err?.message || 'Import failed',
        });
      }
    }

    res.json({ message: 'Import complete', results });
  },
);

export default router;