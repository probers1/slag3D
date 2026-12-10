import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';
import path from 'path';
import fs from 'fs';
import { db } from '../db.ts';
import { requireAdmin } from '../middleware.ts';
import { validatePasswordStrength } from '../lib/passwordValidation.ts';
import { THUMBNAILS_DIR, resolveUploadsPath } from '../paths.ts';
import { enqueueThumbnailRender } from '../../lib/queue.ts';
import { uploadMiddleware } from '../upload.ts';
import {
  uploadableExtensionOf,
  mimeTypeForExtension,
  modelExtensionOf,
  documentExtensionOf,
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

// File types that can be imported
const IMPORTABLE_EXTENSIONS = [
  '.stl',
  '.3mf',
  '.obj',
  '.scad',
  '.gcode',
  '.gco',
  '.g',
  '.step',
  '.stp',
  '.pdf',
];

// POST /api/admin/import/folder — Bulk import files from folder structure
// Admin creates models based on folder hierarchy:
// - Files in root folder → each becomes a separate model
// - Files in subfolders → all files in a subfolder become one model
router.post('/import/folder', async (req, res) => {
  const { folderPath, collectionId, tags, userId } = req.body;
  const currentUserId = req.userId || req.session?.userId;

  if (!folderPath || typeof folderPath !== 'string') {
    return res.status(400).json({ error: 'folderPath is required' });
  }
});

router.post('/import/local-folder', uploadMiddleware.array('files', 1000), async (req, res) => {
  const files = (req.files as Express.Multer.File[]) || [];
  const relativePaths = JSON.parse(req.body.relativePaths || '[]');
  const collectionId = req.body.collectionId || null;
  const tags = req.body.tags || null;
  const currentUserId = req.session.userId || (req as any).userId;

  if (files.length === 0) {
    return res.status(400).json({ error: 'No files provided' });
  }

  // Map files to their relative paths and structure them
  const uploadsDir = resolveUploadsPath('/uploads');
  const modelBaseDir = path.join(uploadsDir, 'models');
  if (!fs.existsSync(modelBaseDir)) fs.mkdirSync(modelBaseDir, { recursive: true });

  const results: { modelId: string; title: string; fileCount: number; error?: string }[] = [];

  // Group files by top-level directory (if relative path is "Folder/file.stl", group is "Folder")
  // Or if "file.stl", group is null (separate model)
  const grouped: Record<string, Express.Multer.File[]> = {};
  const ungrouped: Express.Multer.File[] = [];

  files.forEach((file, index) => {
    const relPath = relativePaths[index] || file.originalname;
    // webkitRelativePath always starts with the selected base folder name,
    // e.g. "MyFolder/file.stl" or "MyFolder/Sub/file.stl". Drop that first
    // segment so root-level files are ungrouped and subfolders are relative.
    const parts = relPath.split(path.sep).slice(1);
    // Group by immediate parent directory (all parts except filename)
    const parentDir = parts.slice(0, -1).join(path.sep);
    if (parentDir) {
      if (!grouped[parentDir]) grouped[parentDir] = [];
      grouped[parentDir].push(file);
    } else {
      ungrouped.push(file);
    }
  });

  // Process grouped (folders -> model)
  for (const [folderName, filesInFolder] of Object.entries(grouped)) {
    const modelId = uuidv4();
    const modelDir = path.join(modelBaseDir, modelId);
    fs.mkdirSync(modelDir, { recursive: true });

    const processedFiles: Array<{
      id: string;
      originalName: string;
      mimeType: string;
      size: number;
      filePath: string;
      ext: string;
    }> = [];

    for (const file of filesInFolder) {
      const fileExt = path.extname(file.originalname).toLowerCase();
      const destPath = path.join(modelDir, `${uuidv4()}${fileExt}`);
      fs.renameSync(file.path, destPath);
      processedFiles.push({
        id: uuidv4(),
        originalName: file.originalname,
        mimeType: mimeTypeForExtension(fileExt),
        size: file.size,
        filePath: destPath,
        ext: fileExt,
      });
    }

    // Determine primary 3D file
    let primaryFile =
      processedFiles.find((f) => modelExtensionOf(f.originalName)) ||
      processedFiles.sort((a, b) => b.size - a.size)[0];
    const itemType = modelExtensionOf(primaryFile.originalName) ? 'model' : 'document';

    db.prepare(
      `INSERT INTO models (id, user_id, title, item_type, thumbnail_status) VALUES (?, ?, ?, ?, 'pending')`,
    ).run(modelId, currentUserId, folderName, itemType);

    processedFiles.forEach((f) => {
      const isPrimary = f.originalName === primaryFile.originalName ? 1 : 0;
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
        isPrimary,
      );
    });

    if (collectionId)
      db.prepare(
        'INSERT OR IGNORE INTO collection_models (collection_id, model_id) VALUES (?, ?)',
      ).run(collectionId, modelId);

    // Tag sync
    if (tags) {
      const tagNames = tags
        .split(',')
        .map((t: string) => t.trim())
        .filter((t: string) => t);
      for (const t of tagNames) {
        const existing = db.prepare('SELECT id FROM tags WHERE name = ? COLLATE NOCASE').get(t) as
          { id: string } | undefined;
        const tagId = existing ? existing.id : uuidv4();
        if (!existing) db.prepare('INSERT INTO tags (id, name) VALUES (?, ?)').run(tagId, t);
        db.prepare('INSERT INTO model_tags (tag_id, model_id) VALUES (?, ?)').run(tagId, modelId);
      }
    }

    results.push({ modelId, title: folderName, fileCount: processedFiles.length });
  }

  // Process ungrouped (files -> separate models)
  for (const file of ungrouped) {
    const modelId = uuidv4();
    const modelDir = path.join(modelBaseDir, modelId);
    fs.mkdirSync(modelDir, { recursive: true });

    const fileExt = path.extname(file.originalname).toLowerCase();
    const destPath = path.join(modelDir, `${modelId}${fileExt}`);
    fs.renameSync(file.path, destPath);

    db.prepare(
      `INSERT INTO models (id, user_id, title, item_type, thumbnail_status) VALUES (?, ?, ?, ?, 'pending')`,
    ).run(
      modelId,
      currentUserId,
      path.parse(file.originalname).name,
      documentExtensionOf(file.originalname) ? 'document' : 'model',
    );
    db.prepare(
      `INSERT INTO files (id, model_id, filename, original_name, mime_type, file_size, file_path, is_primary_3d) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      uuidv4(),
      modelId,
      path.basename(destPath),
      file.originalname,
      mimeTypeForExtension(fileExt),
      file.size,
      `/uploads/models/${modelId}/${path.basename(destPath)}`,
      1,
    );

    results.push({ modelId, title: file.originalname, fileCount: 1 });
  }

  res.json({ message: 'Import complete', results });
});
export default router;
