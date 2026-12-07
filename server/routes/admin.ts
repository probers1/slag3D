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
import { uploadableExtensionOf, mimeTypeForExtension, modelExtensionOf, documentExtensionOf } from '../lib/uploadSecurity';

const router = Router();
router.use(requireAdmin);

// GET /api/admin/users
router.get('/users', (req, res) => {
  const users = db.prepare('SELECT id, username, role, created_at, is_deleted FROM users WHERE is_deleted = 0 ORDER BY created_at ASC').all();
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
    return res.status(400).json({ error: 'Password must be at least 12 characters, include one uppercase letter and one number' });
  }

  const userRole = role === 'admin' ? 'admin' : 'user';

  // Check unique username
  const existing = db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(cleanUsername);
  if (existing) {
    return res.status(409).json({ error: 'Username is already taken' });
  }

  const id = uuidv4();
  const passwordHash = bcrypt.hashSync(password, 10);

  db.prepare(`
    INSERT INTO users (id, username, password_hash, role)
    VALUES (?, ?, ?, ?)
  `).run(id, cleanUsername, passwordHash, userRole);

  const newUser = db.prepare('SELECT id, username, role, created_at FROM users WHERE id = ?').get(id);
  res.status(201).json({ user: newUser });
});

// PUT /api/admin/users/:id/reset-password
router.put('/users/:id/reset-password', (req, res) => {
  const { id } = req.params;
  const { newPassword } = req.body;

  if (!validatePasswordStrength(newPassword)) {
    return res.status(400).json({ error: 'New password must be at least 12 characters, include one uppercase letter and one number' });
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

  const targetUser = db.prepare('SELECT id, role FROM users WHERE id = ?').get(id) as { id: string; role: string } | undefined;
  if (!targetUser) {
    return res.status(404).json({ error: 'User not found' });
  }

  // Prevent deleting the last remaining active administrator
  if (targetUser.role === 'admin') {
    const adminCountRow = db.prepare(`SELECT COUNT(*) as count FROM users WHERE role = 'admin' AND (is_deleted = 0 OR is_deleted IS NULL)`).get() as { count: number };
    if (adminCountRow.count <= 1) {
      return res.status(400).json({ error: 'Cannot delete the last remaining administrator account' });
    }
  }
  
  // Update soft-delete flag and timestamp if available
  const userColumns = (db.prepare(`PRAGMA table_info(users)`).all() as Array<{ name: string }>).map((c) => c.name);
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
    const modelsToArchive = db.prepare(`
      SELECT id, title FROM models WHERE user_id = ?
    `).all(id);

    if (modelsToArchive.length > 0) {
      console.log(`[DATA CLEANUP] ${modelsToArchive.length} models belong to deleted user ${id}. Data retained for recovery.`);
    }
  } catch (err: any) {
    console.warn('[ADMIN] Cleanup warning:', err?.message);
  }

  res.json({ message: `User soft-deleted successfully` });
});

// File types that can be imported
const IMPORTABLE_EXTENSIONS = ['.stl', '.3mf', '.obj', '.scad', '.gcode', '.gco', '.g', '.step', '.stp', '.pdf'];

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

  // Resolve and validate the folder path
  const resolvedPath = path.resolve(folderPath);
  const uploadsDir = resolveUploadsPath('/uploads');

  // Security: ensure the path is under uploads directory
  if (!resolvedPath.startsWith(uploadsDir)) {
    return res.status(403).json({ error: 'Folder must be inside the uploads directory' });
  }

  if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isDirectory()) {
    return res.status(404).json({ error: 'Folder not found' });
  }

  // Get target user
  let userRecord = db.prepare('SELECT id FROM users WHERE id = ?').get(currentUserId);
  if (!userRecord && userId) {
    userRecord = db.prepare('SELECT id FROM users WHERE id = ?').get(userId);
  }
  if (!userRecord) {
    return res.status(403).json({ error: 'User not found' });
  }

  try {
    const results: { modelId: string; title: string; fileCount: number; error?: string }[] = [];

    // Scan the folder for importable files
    const entries = fs.readdirSync(resolvedPath, { withFileTypes: true });

    // Separate folders from files at root level
    const folders: string[] = [];
    const rootFiles: string[] = [];

    for (const entry of entries) {
      if (entry.isDirectory()) {
        folders.push(entry.name);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (IMPORTABLE_EXTENSIONS.includes(ext)) {
          rootFiles.push(entry.name);
        }
      }
    }

    // Process root files - each becomes a separate model
    for (const file of rootFiles) {
      const filePath = path.join(resolvedPath, file);
      const fileExt = path.extname(file).toLowerCase();

      try {
        const stat = fs.statSync(filePath);
        const modelId = uuidv4();
        const modelDir = path.join(uploadsDir, 'models', modelId);
        fs.mkdirSync(modelDir, { recursive: true });

        // Move file to models directory
        const destPath = path.join(modelDir, `${modelId}${fileExt}`);
        fs.renameSync(filePath, destPath);

        // Create database record
        const title = path.parse(file).name;
        db.prepare(`
          INSERT INTO models (id, user_id, title, item_type, thumbnail_status)
          VALUES (?, ?, ?, ?, 'pending')
        `).run(modelId, currentUserId, title, documentExtensionOf(file) ? 'document' : 'model');

        // Insert file record
        db.prepare(`
          INSERT INTO files (id, model_id, filename, original_name, mime_type, file_size, file_path, is_primary_3d)
          VALUES (?, ?, ?, ?, ?, ?, ?, 1)
        `).run(uuidv4(), modelId, `${modelId}${fileExt}`, file, mimeTypeForExtension(fileExt), stat.size, `/uploads/models/${modelId}/${modelId}${fileExt}`, 1);

        // Link to collection if specified
        if (collectionId) {
          db.prepare('INSERT OR IGNORE INTO collection_models (collection_id, model_id) VALUES (?, ?)').run(collectionId, modelId);
        }

        // Sync tags
        if (tags) {
          const tagStmt = db.prepare('SELECT id FROM tags WHERE name = ? COLLATE NOCASE');
          const tagNames = tags.split(',').map((t: string) => t.trim()).filter((t: string) => t);
          const tagIds: string[] = [];
          for (const t of tagNames) {
            let tag = tagStmt.get(t) as { id: string } | undefined;
            if (!tag) {
              const newTagId = uuidv4();
              db.prepare('INSERT INTO tags (id, name) VALUES (?, ?)').run(newTagId, t);
              tag = { id: newTagId };
            }
            tagIds.push(tag.id);
          }
          db.prepare('DELETE FROM model_tags WHERE model_id = ?').run(modelId);
          for (const tagId of tagIds) {
            db.prepare('INSERT INTO model_tags (tag_id, model_id) VALUES (?, ?)').run(tagId, modelId);
          }
        }

        // Queue thumbnail
        const ext = fileExt.replace('.', '') as 'stl' | 'obj' | '3mf' | 'scad' | 'gcode' | 'step' | 'pdf';
        enqueueThumbnailRender({
          modelId,
          filePath: destPath,
          fileType: ext === 'pdf' ? 'pdf' : (['stl', 'obj', '3mf'].includes(ext) ? ext as 'stl' | 'obj' | '3mf' : 'stl'),
        });

        results.push({ modelId, title, fileCount: 1 });
      } catch (err: any) {
        results.push({ modelId: '', title: file, fileCount: 0, error: err.message });
      }
    }

    // Process each subfolder - all files become one model per folder
    for (const folder of folders) {
      const folderPath = path.join(resolvedPath, folder);
      const folderEntries = fs.readdirSync(folderPath, { withFileTypes: true });

      const folderFiles: string[] = [];
      for (const entry of folderEntries) {
        if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (IMPORTABLE_EXTENSIONS.includes(ext)) {
            folderFiles.push(entry.name);
          }
        }
      }

      if (folderFiles.length === 0) continue;

      const modelId = uuidv4();
      const modelDir = path.join(uploadsDir, 'models', modelId);
      fs.mkdirSync(modelDir, { recursive: true });

      const processedFiles: Array<{ id: string; originalName: string; mimeType: string; size: number; filePath: string; ext: string }> = [];

      for (const file of folderFiles) {
        const filePath = path.join(folderPath, file);
        try {
          const stat = fs.statSync(filePath);
          const fileExt = path.extname(file).toLowerCase();
          const destPath = path.join(modelDir, `${modelId}${fileExt}`);
          fs.renameSync(filePath, destPath);

          processedFiles.push({
            id: uuidv4(),
            originalName: file,
            mimeType: mimeTypeForExtension(fileExt),
            size: stat.size,
            filePath: destPath,
            ext: fileExt,
          });
        } catch (err: any) {
          // Continue with other files
        }
      }

      if (processedFiles.length === 0) continue;

      // Determine primary 3D file
      let primaryFile = processedFiles.find(f => modelExtensionOf(f.originalName)) || processedFiles.sort((a, b) => b.size - a.size)[0];
      if (!primaryFile) {
        results.push({ modelId: modelId, title: folder, fileCount: processedFiles.length });
        continue;
      }

      // Create database records
      const itemType = modelExtensionOf(primaryFile.originalName) ? 'model' : 'document';
      db.prepare(`
        INSERT INTO models (id, user_id, title, item_type, thumbnail_status)
        VALUES (?, ?, ?, ?, 'pending')
      `).run(modelId, currentUserId, folder, itemType);

      processedFiles.forEach(f => {
        const isPrimary = f.originalName === primaryFile.originalName ? 1 : 0;
        db.prepare(`
          INSERT INTO files (id, model_id, filename, original_name, mime_type, file_size, file_path, is_primary_3d)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(f.id, modelId, path.basename(f.filePath), f.originalName, f.mimeType, f.size, `/uploads/models/${modelId}/${path.basename(f.filePath)}`, isPrimary);
      });

      // Link to collection if specified
      if (collectionId) {
        db.prepare('INSERT OR IGNORE INTO collection_models (collection_id, model_id) VALUES (?, ?)').run(collectionId, modelId);
      }

      // Sync tags
      if (tags) {
        const tagStmt = db.prepare('SELECT id FROM tags WHERE name = ? COLLATE NOCASE');
        const tagNames = tags.split(',').map((t: string) => t.trim()).filter((t: string) => t);
        const tagIds: string[] = [];
        for (const t of tagNames) {
          let tag = tagStmt.get(t) as { id: string } | undefined;
          if (!tag) {
            const newTagId = uuidv4();
            db.prepare('INSERT INTO tags (id, name) VALUES (?, ?)').run(newTagId, t);
            tag = { id: newTagId };
          }
          tagIds.push(tag.id);
        }
        db.prepare('DELETE FROM model_tags WHERE model_id = ?').run(modelId);
        for (const tagId of tagIds) {
          db.prepare('INSERT INTO model_tags (tag_id, model_id) VALUES (?, ?)').run(tagId, modelId);
        }
      }

      // Queue thumbnail for primary 3D file
      const ext = primaryFile.ext.replace('.', '') as 'stl' | 'obj' | '3mf' | 'scad' | 'gcode' | 'step' | 'pdf';
      enqueueThumbnailRender({
        modelId,
        filePath: primaryFile.filePath,
        fileType: ext === 'pdf' ? 'pdf' : (['stl', 'obj', '3mf'].includes(ext) ? ext as 'stl' | 'obj' | '3mf' : 'stl'),
      });

      results.push({ modelId, title: folder, fileCount: processedFiles.length });
    }

    res.json({ message: `Imported ${results.length} model(s)`, results });
  } catch (err: any) {
    console.error('[ADMIN] Folder import failed:', err);
    res.status(500).json({ error: err.message || 'Folder import failed' });
  }
});

export default router;
