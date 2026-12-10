import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import path from 'path';
import fs from 'fs';
import { db } from '../db.ts';
import { MODELS_DIR, THUMBNAILS_DIR, resolveUploadsPath } from '../paths.ts';
import { requireAuth } from '../middleware.ts';
import { uploadMiddleware, processModelFiles } from '../upload.ts';
import { enqueueThumbnailRender } from '../../lib/queue.ts';
import rateLimit from 'express-rate-limit';
import { getTagsWithCounts, syncModelTags } from '../lib/tags.ts';

const router = Router();
router.use(requireAuth);

/**
 * Rate limiter for model uploads (prevents DDoS via rapid large file uploads)
 */
const uploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 30, // Maximum 30 uploads per hour per IP
  message: { error: 'Too many model uploads. Please slow down. Try again in an hour.' },
  standardHeaders: true,
});

// Tag synchronization lives in server/lib/tags.ts so uploads, metadata edits
// and tests share the same normalization and transaction.
export { syncModelTags };

// GET /api/tags — Returns active tag list with usage counts
router.get('/tags', (req, res) => {
  const tags = getTagsWithCounts();
  res.json({ tags });
});

// GET /api/models — Paginated search & filter
router.get('/', (req, res) => {
  const userId = req.session.userId || (req as any).userId || '';
  const page = Math.max(1, parseInt(req.query.page as string) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 12));
  const offset = (page - 1) * limit;

  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  // Comma-separated tag names; multiple tags combine with OR semantics.
  const tagNames =
    typeof req.query.tag === 'string'
      ? req.query.tag
          .split(',')
          .map((name) => name.trim())
          .filter(Boolean)
      : [];
  const filter = (req.query.filter as string) || 'all'; // 'all', 'mine', 'favorites'
  const collectionId =
    typeof req.query.collection_id === 'string' ? req.query.collection_id.trim() : '';

  const whereClauses: string[] = [];
  const params: any[] = [];
  const joins: string[] = [];

  // User filter
  if (filter === 'mine') {
    whereClauses.push('m.user_id = ?');
    params.push(userId);
  } else if (filter === 'favorites') {
    joins.push('JOIN favorites f ON f.model_id = m.id AND f.user_id = ?');
    params.push(userId);
  }

  // Collection filter
  if (collectionId) {
    joins.push('JOIN collection_models cm ON cm.model_id = m.id AND cm.collection_id = ?');
    params.push(collectionId);
  }

  // Tag filter (OR across selected tags)
  if (tagNames.length > 0) {
    const placeholders = tagNames.map(() => '?').join(', ');
    joins.push(
      `JOIN model_tags mt ON mt.model_id = m.id JOIN tags t ON t.id = mt.tag_id AND t.name IN (${placeholders}) COLLATE NOCASE`,
    );
    params.push(...tagNames);
  }

  // Text search in title, description or any attached file name (including PDFs)
  if (search) {
    whereClauses.push(`(
      m.title LIKE ? OR m.description LIKE ? OR EXISTS (
        SELECT 1 FROM files f WHERE f.model_id = m.id AND f.original_name LIKE ?
      )
    )`);
    params.push(`%${search}%`, `%${search}%`, `%${search}%`);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  const joinsSql = joins.join(' ');

  // Count total matching items
  const countSql = `
    SELECT COUNT(DISTINCT m.id) as total
    FROM models m
    ${joinsSql}
    ${whereSql}
  `;
  const countRow = db.prepare(countSql).get(...params) as { total: number };
  const total = countRow ? countRow.total : 0;
  const totalPages = Math.ceil(total / limit) || 1;

  // Retrieve paginated model records
  const querySql = `
    SELECT 
      m.id, 
      m.user_id, 
      m.title, 
      m.description,
      m.item_type,
      m.thumbnail_path, 
      m.thumbnail_status, 
      m.created_at, 
      m.updated_at,
      u.username as owner_username,
      (SELECT COUNT(*) FROM favorites WHERE model_id = m.id AND user_id = ?) as is_favorited,
      (SELECT COUNT(*) FROM files WHERE model_id = m.id) as files_count
    FROM models m
    JOIN users u ON m.user_id = u.id
    ${joinsSql}
    ${whereSql}
    GROUP BY m.id
    ORDER BY m.created_at DESC
    LIMIT ? OFFSET ?
  `;

  const rows = db.prepare(querySql).all(userId, ...params, limit, offset) as any[];

  // Attach tags and primary file path to each model card
  const tagStmt = db.prepare(`
    SELECT t.name FROM tags t
    JOIN model_tags mt ON t.id = mt.tag_id
    WHERE mt.model_id = ?
    ORDER BY t.name ASC
  `);

  // Primary 3D file for models; largest file (usually the document) for PDF-only items.
  const primaryFileStmt = db.prepare(`
    SELECT id, filename, original_name, mime_type, file_size, file_path, is_primary_3d
    FROM files
    WHERE model_id = ?
    ORDER BY is_primary_3d DESC, file_size DESC
    LIMIT 1
  `);

  const models = rows.map((m) => {
    const tags = tagStmt.all(m.id).map((t: any) => t.name);
    const primaryFile = primaryFileStmt.get(m.id);
    return {
      ...m,
      is_favorited: Boolean(m.is_favorited),
      tags,
      primary_file: primaryFile || null,
    };
  });

  res.json({
    models,
    pagination: {
      total,
      page,
      limit,
      totalPages,
    },
  });
});

// POST /api/models — Multi-file upload (.stl, .3mf, .obj, .pdf, .zip, .7z) with rate limiting
router.post('/', uploadLimiter, uploadMiddleware.array('files', 20), async (req, res) => {
  // Make sure userId exists even if session doesn't match request object
  const userId = req.session.userId || (req as any).userId;
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized: Missing user session or token' });
  }

  let createdModelId: string | null = null;

  try {
    const { title, description = '', tags = '', collection_id } = req.body;

    const files = (req.files as Express.Multer.File[]) || [];
    if (!files || files.length === 0) {
      return res
        .status(400)
        .json({ error: 'At least one file (.stl, .3mf, .obj, .pdf, .zip, .7z) is required' });
    }

    const modelTitle =
      title && String(title).trim() ? String(title).trim() : path.parse(files[0].originalname).name;
    const modelId = uuidv4();
    createdModelId = modelId;

    db.prepare(
      `
      INSERT INTO models (id, user_id, title, description, thumbnail_status)
      VALUES (?, ?, ?, ?, 'pending')
    `,
    ).run(modelId, userId, modelTitle, String(description).trim());

    // Extract and process files
    const processedFiles = await processModelFiles(modelId, files);

    // An upload with no 3D payload is a standalone document (PDF) item.
    const has3dFile = processedFiles.some((f) =>
      ['.stl', '.3mf', '.obj', '.scad', '.gcode', '.gco', '.g', '.step', '.stp'].includes(
        path.extname(f.original_name).toLowerCase(),
      ),
    );
    db.prepare(`UPDATE models SET item_type = ? WHERE id = ?`).run(
      has3dFile ? 'model' : 'document',
      modelId,
    );

    // Sync tags
    if (tags) {
      syncModelTags(modelId, tags);
    }

    // Link to collection if specified
    if (collection_id) {
      const coll = db
        .prepare('SELECT id FROM collections WHERE id = ? AND user_id = ?')
        .get(collection_id, userId);
      if (coll) {
        db.prepare(
          'INSERT OR IGNORE INTO collection_models (collection_id, model_id) VALUES (?, ?)',
        ).run(collection_id, modelId);
      }
    }

    // Retrieve complete created model info
    const createdModel = db
      .prepare(
        `
      SELECT m.*, u.username as owner_username,
        (SELECT COUNT(*) FROM favorites WHERE model_id = m.id AND user_id = ?) as is_favorited
      FROM models m
      JOIN users u ON m.user_id = u.id
      WHERE m.id = ?
    `,
      )
      .get(userId, modelId);

    res.status(201).json({
      model: createdModel,
      files: processedFiles,
    });
  } catch (err: any) {
    console.error('[SLAG3D] Model upload failed:', err?.message || err);
    // Clean up ONLY the specific model record and files if processing failed midway
    if (createdModelId) {
      try {
        const dir = path.join(MODELS_DIR, createdModelId);
        if (fs.existsSync(dir)) {
          fs.rmSync(dir, { recursive: true, force: true });
        }
        db.prepare('DELETE FROM models WHERE id = ?').run(createdModelId);
      } catch (cleanupErr) {
        console.warn('[SLAG3D] Orphan cleanup failed:', cleanupErr);
      }
    }
    // Clean up temporary upload files from multer
    const files = (req.files as Express.Multer.File[]) || [];
    for (const f of files) {
      try {
        if (f.path && fs.existsSync(f.path)) {
          fs.unlinkSync(f.path);
        }
      } catch {}
    }
    // Client-side problems (e.g. an archive without any 3D model files) are
    // reported as 400; anything else stays a generic 500.
    const isClientError = err?.status === 400;
    res.status(isClientError ? 400 : 500).json({
      error: isClientError ? err.message : 'Failed to process model upload',
    });
  }
});

// GET /api/models/:id — Full details, file paths, tags, collections
router.get('/:id', (req, res) => {
  const { id } = req.params;
  const userId = req.session.userId || (req as any).userId;
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized: Missing user session or token' });
  }

  const model = db
    .prepare(
      `
    SELECT 
      m.*, 
      u.username as owner_username,
      (SELECT COUNT(*) FROM favorites WHERE model_id = m.id AND user_id = ?) as is_favorited
    FROM models m
    JOIN users u ON m.user_id = u.id
    WHERE m.id = ?
  `,
    )
    .get(userId, id) as any;

  if (!model) {
    return res.status(404).json({ error: 'Model not found' });
  }

  // Fetch files
  const files = db
    .prepare(
      `
    SELECT id, filename, original_name, mime_type, file_size, file_path, is_primary_3d
    FROM files
    WHERE model_id = ?
    ORDER BY is_primary_3d DESC, file_size DESC
  `,
    )
    .all(id);

  // Fetch tags
  const tags = db
    .prepare(
      `
    SELECT t.name FROM tags t
    JOIN model_tags mt ON t.id = mt.tag_id
    WHERE mt.model_id = ?
    ORDER BY t.name ASC
  `,
    )
    .all(id)
    .map((t: any) => t.name);

  // Fetch collections
  const collections = db
    .prepare(
      `
    SELECT c.id, c.name FROM collections c
    JOIN collection_models cm ON c.id = cm.collection_id
    WHERE cm.model_id = ? AND c.user_id = ?
  `,
    )
    .all(id, userId);

  res.json({
    model: {
      ...model,
      is_favorited: Boolean(model.is_favorited),
      tags,
      files,
      collections,
    },
  });
});

// PUT /api/models/:id — Updates title, description, tags, primary 3D file
router.put('/:id', (req, res) => {
  const { id } = req.params;
  const userId = req.session.userId || (req as any).userId;
  const userRole = req.session.userRole || (req as any).role;
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized: Missing user session or token' });
  }
  const { title, description, tags, primary_file_id } = req.body;

  const model = db.prepare('SELECT id, user_id FROM models WHERE id = ?').get(id) as
    { id: string; user_id: string } | undefined;
  if (!model) {
    return res.status(404).json({ error: 'Model not found' });
  }

  if (model.user_id !== userId && userRole !== 'admin') {
    return res.status(403).json({ error: 'Permission denied' });
  }

  const updatedTitle = title !== undefined ? String(title).trim() : null;
  const updatedDesc = description !== undefined ? String(description).trim() : null;

  db.prepare(
    `
    UPDATE models 
    SET 
      title = COALESCE(?, title),
      description = COALESCE(?, description),
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `,
  ).run(updatedTitle, updatedDesc, id);

  if (tags !== undefined) {
    syncModelTags(id, tags);
  }

  // Override primary 3D file if requested (PDFs are documents, never primary meshes)
  if (primary_file_id) {
    const candidate = db
      .prepare(
        `
      SELECT original_name FROM files WHERE id = ? AND model_id = ?
    `,
      )
      .get(primary_file_id, id) as { original_name: string } | undefined;
    if (!candidate || path.extname(candidate.original_name).toLowerCase() === '.pdf') {
      return res.status(400).json({ error: 'Only a 3D model file can be set as primary' });
    }
    db.prepare('UPDATE files SET is_primary_3d = 0 WHERE model_id = ?').run(id);
    db.prepare('UPDATE files SET is_primary_3d = 1 WHERE model_id = ? AND id = ?').run(
      id,
      primary_file_id,
    );
  }

  res.json({ message: 'Model updated successfully' });
});

// DELETE /api/models/:id — Purges model record, files, and thumbnail from disk
router.delete('/:id', (req, res) => {
  const { id } = req.params;
  const userId = req.session.userId || (req as any).userId;
  const userRole = req.session.userRole || (req as any).role;
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized: Missing user session or token' });
  }

  const model = db.prepare('SELECT id, user_id, title FROM models WHERE id = ?').get(id) as
    { id: string; user_id: string; title: string } | undefined;
  if (!model) {
    return res.status(404).json({ error: 'Model not found' });
  }

  if (model.user_id !== userId && userRole !== 'admin') {
    return res.status(403).json({ error: 'Permission denied' });
  }

  // 1. Purge model files directory
  const modelDir = path.join(MODELS_DIR, id);
  try {
    if (fs.existsSync(modelDir)) {
      fs.rmSync(modelDir, { recursive: true, force: true });
    }
  } catch (err) {
    console.warn(`Failed to delete model directory ${modelDir}:`, err);
  }

  // 2. Purge cached thumbnail
  const thumbPath = path.join(THUMBNAILS_DIR, `${id}.png`);
  try {
    if (fs.existsSync(thumbPath)) {
      fs.unlinkSync(thumbPath);
    }
  } catch (err) {
    console.warn(`Failed to delete thumbnail ${thumbPath}:`, err);
  }

  // 3. Delete database record (cascading deletes files, model_tags, favorites, collection_models)
  db.prepare('DELETE FROM models WHERE id = ?').run(id);

  res.json({ message: `Model "${model.title}" and all associated files purged successfully` });
});

// POST /api/models/:id/favorite — Toggles favorite status
router.post('/:id/favorite', (req, res) => {
  const { id } = req.params;
  const userId = req.session.userId || (req as any).userId;
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized: Missing user session or token' });
  }

  const model = db.prepare('SELECT id FROM models WHERE id = ?').get(id);
  if (!model) {
    return res.status(404).json({ error: 'Model not found' });
  }

  const existing = db
    .prepare('SELECT created_at FROM favorites WHERE user_id = ? AND model_id = ?')
    .get(userId, id);

  if (existing) {
    db.prepare('DELETE FROM favorites WHERE user_id = ? AND model_id = ?').run(userId, id);
    res.json({ is_favorited: false });
  } else {
    db.prepare('INSERT INTO favorites (user_id, model_id) VALUES (?, ?)').run(userId, id);
    res.json({ is_favorited: true });
  }
});

// POST /api/models/:id/regenerate-thumbnail — Manually re-queues render job
router.post('/:id/regenerate-thumbnail', (req, res) => {
  const { id } = req.params;
  const userId = req.session.userId || (req as any).userId;
  const userRole = req.session.userRole || (req as any).role;
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized: Missing user session or token' });
  }

  const model = db.prepare('SELECT id, user_id FROM models WHERE id = ?').get(id) as
    { id: string; user_id: string } | undefined;
  if (!model) {
    return res.status(404).json({ error: 'Model not found' });
  }

  if (model.user_id !== userId && userRole !== 'admin') {
    return res.status(403).json({ error: 'Permission denied' });
  }

  // Find primary 3D file, or the largest PDF for document-only items.
  const primary = db
    .prepare(
      `
    SELECT * FROM files WHERE model_id = ? ORDER BY is_primary_3d DESC, file_size DESC LIMIT 1
  `,
    )
    .get(id) as { file_path: string; original_name: string } | undefined;

  if (!primary) {
    return res.status(400).json({ error: 'No file found for thumbnail generation' });
  }

  const primaryExt = path.extname(primary.original_name).toLowerCase().replace('.', '');
  const relativeOrAbs = resolveUploadsPath(primary.file_path);

  enqueueThumbnailRender({
    modelId: id,
    filePath: relativeOrAbs,
    fileType:
      primaryExt === 'pdf'
        ? 'pdf'
        : ['stl', 'obj', '3mf'].includes(primaryExt)
          ? (primaryExt as 'stl' | 'obj' | '3mf')
          : 'stl',
  });

  res.json({ message: 'Thumbnail regeneration queued', thumbnail_status: 'pending' });
});

// POST /api/models/:id/thumbnail-client — Client Three.js snapshot capture fallback
router.post('/:id/thumbnail-client', (req, res) => {
  const { id } = req.params;
  const userId = req.session.userId || (req as any).userId;
  const userRole = req.session.userRole || (req as any).role;
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized: Missing user session or token' });
  }
  const { imageBase64 } = req.body;

  if (!imageBase64 || !imageBase64.includes('base64,')) {
    return res.status(400).json({ error: 'Valid base64 image data is required' });
  }

  const model = db.prepare('SELECT id, user_id FROM models WHERE id = ?').get(id) as
    { id: string; user_id: string } | undefined;
  if (!model) {
    return res.status(404).json({ error: 'Model not found' });
  }

  if (model.user_id !== userId && userRole !== 'admin') {
    return res.status(403).json({ error: 'Permission denied' });
  }

  try {
    const base64Data = imageBase64.split(';base64,').pop();
    const buffer = Buffer.from(base64Data, 'base64');

    const thumbDir = THUMBNAILS_DIR;
    if (!fs.existsSync(thumbDir)) {
      fs.mkdirSync(thumbDir, { recursive: true });
    }

    const outputPath = path.resolve(thumbDir, `${id}.png`);
    fs.writeFileSync(outputPath, buffer);

    const publicThumbPath = `/uploads/thumbnails/${id}.png`;
    db.prepare(
      `
      UPDATE models 
      SET thumbnail_path = ?, thumbnail_status = 'completed', updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `,
    ).run(publicThumbPath, id);

    res.json({
      message: 'Thumbnail updated from client capture',
      thumbnail_path: publicThumbPath,
      thumbnail_status: 'completed',
    });
  } catch (err: any) {
    console.error('Failed to save client thumbnail:', err);
    res.status(500).json({ error: 'Failed to process client thumbnail image' });
  }
});

// POST /api/models/:id/files — Add additional 3D files to an existing model
router.post('/:id/files', uploadLimiter, uploadMiddleware.array('files', 10), async (req, res) => {
  const { id } = req.params;
  const userId = req.session.userId || (req as any).userId;
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized: Missing user session or token' });
  }

  try {
    const model = db.prepare('SELECT id, user_id FROM models WHERE id = ?').get(id) as
      { id: string; user_id: string } | undefined;
    if (!model) {
      return res.status(404).json({ error: 'Model not found' });
    }
    if (model.user_id !== userId) {
      return res.status(403).json({ error: 'Permission denied' });
    }

    const files = (req.files as Express.Multer.File[]) || [];
    if (!files.length) return res.status(400).json({ error: 'No files provided' });

    const processedFiles = await processModelFiles(id, files, { isSupplementary: true });

    // Recalculate primary 3D file for the entire model
    const new3dFiles = processedFiles.filter((f) =>
      ['.stl', '.3mf', '.obj'].includes(path.extname(f.original_name).toLowerCase()),
    );
    if (new3dFiles.length > 0) {
      new3dFiles.sort((a, b) => b.file_size - a.file_size);
      const largestNew = new3dFiles[0];

      const currentPrimary = db
        .prepare('SELECT id, file_size FROM files WHERE model_id = ? AND is_primary_3d = 1')
        .get(id) as { id: string; file_size: number } | undefined;

      if (!currentPrimary || largestNew.file_size > currentPrimary.file_size) {
        db.prepare('UPDATE files SET is_primary_3d = 0 WHERE model_id = ?').run(id);
        db.prepare('UPDATE files SET is_primary_3d = 1 WHERE model_id = ? AND id = ?').run(
          id,
          largestNew.id,
        );
        largestNew.is_primary_3d = 1;

        // Re-queue thumbnail render for the newly designated primary 3D file
        const primaryExt = path.extname(largestNew.original_name).toLowerCase().replace('.', '') as
          'stl' | 'obj' | '3mf';
        const relativeOrAbs = resolveUploadsPath(largestNew.file_path);
        enqueueThumbnailRender({
          modelId: id,
          filePath: relativeOrAbs,
          fileType: ['stl', 'obj', '3mf'].includes(primaryExt) ? primaryExt : 'stl',
        });
      }
    }

    res.json({ files: processedFiles });
  } catch (err: any) {
    console.error('[SLAG3D] Supplementary file upload failed:', err?.message || err);
    const isClientError = err?.status === 400;
    res.status(isClientError ? 400 : 500).json({
      error: isClientError ? err.message : 'Failed to process file upload',
    });
  }
});

// DELETE /api/models/:id/files/:fileId — Delete a single file (or entire model if last file)
router.delete('/:id/files/:fileId', (req, res) => {
  const { id, fileId } = req.params;
  const userId = req.session.userId || (req as any).userId;
  const userRole = req.session.userRole || (req as any).role;
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized: Missing user session or token' });
  }

  const model = db
    .prepare('SELECT id, user_id, title, item_type FROM models WHERE id = ?')
    .get(id) as { id: string; user_id: string; title: string; item_type: string } | undefined;
  if (!model) {
    return res.status(404).json({ error: 'Model not found' });
  }
  if (model.user_id !== userId && userRole !== 'admin') {
    return res.status(403).json({ error: 'Permission denied' });
  }

  // Find the file
  const file = db.prepare('SELECT * FROM files WHERE id = ? AND model_id = ?').get(fileId, id) as
    | {
        id: string;
        file_path: string;
        original_name: string;
        is_primary_3d: number;
        mime_type: string;
      }
    | undefined;
  if (!file) {
    return res.status(404).json({ error: 'File not found' });
  }

  const isPrimary = file.is_primary_3d === 1;

  // Delete file from disk
  const fullPath = resolveUploadsPath(file.file_path);
  try {
    if (fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
    }
  } catch (err) {
    console.warn(`[SLAG3D] Failed to delete file ${fullPath}:`, err);
  }

  // Delete file record
  db.prepare('DELETE FROM files WHERE id = ?').run(fileId);

  // Check remaining files
  const remainingFiles = db.prepare('SELECT * FROM files WHERE model_id = ?').all(id) as Array<{
    id: string;
    original_name: string;
    file_path: string;
    is_primary_3d: number;
    mime_type: string;
    file_size: number;
  }>;

  if (remainingFiles.length === 0) {
    // Last file deleted → delete the entire model
    // Purge model directory and thumbnail (same as DELETE /:id)
    const modelDir = path.join(MODELS_DIR, id);
    try {
      if (fs.existsSync(modelDir)) {
        fs.rmSync(modelDir, { recursive: true, force: true });
      }
    } catch (err) {
      console.warn(`[SLAG3D] Failed to delete model directory ${modelDir}:`, err);
    }
    const thumbPath = path.join(THUMBNAILS_DIR, `${id}.png`);
    try {
      if (fs.existsSync(thumbPath)) {
        fs.unlinkSync(thumbPath);
      }
    } catch (err) {
      console.warn(`[SLAG3D] Failed to delete thumbnail ${thumbPath}:`, err);
    }
    db.prepare('DELETE FROM models WHERE id = ?').run(id);
    return res.json({ message: `Model "${model.title}" deleted successfully (was last file)` });
  }

  // Some files remain — update item_type and primary if needed
  // Helper: check if extension is a 3D model payload
  const is3DModel = (e: string) =>
    ['.stl', '.3mf', '.obj', '.scad', '.gcode', '.gco', '.g', '.step', '.stp'].includes(e);
  const has3DFile = remainingFiles.some((f) =>
    is3DModel(path.extname(f.original_name).toLowerCase()),
  );

  // Reassign primary 3D file if we deleted the old primary
  if (isPrimary && has3DFile) {
    const newPrimary = remainingFiles
      .filter((f) => is3DModel(path.extname(f.original_name).toLowerCase()))
      .sort((a, b) => (b.file_size || 0) - (a.file_size || 0))[0];
    if (newPrimary) {
      db.prepare('UPDATE files SET is_primary_3d = 0 WHERE model_id = ?').run(id);
      db.prepare('UPDATE files SET is_primary_3d = 1 WHERE id = ?').run(newPrimary.id);
      // Re-queue thumbnail render
      const primaryExt = path.extname(newPrimary.original_name).toLowerCase().replace('.', '') as
        'stl' | 'obj' | '3mf' | 'scad' | 'gcode' | 'step';
      const relativeOrAbs = resolveUploadsPath(newPrimary.file_path);
      enqueueThumbnailRender({
        modelId: id,
        filePath: relativeOrAbs,
        fileType: ['stl', 'obj', '3mf'].includes(primaryExt) ? primaryExt : 'stl',
      });
    }
  }

  // Update item_type if needed
  const newItemType = has3DFile ? 'model' : 'document';
  if (model.item_type !== newItemType) {
    db.prepare('UPDATE models SET item_type = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(
      newItemType,
      id,
    );
    // Clear thumbnail for document-only models
    if (newItemType === 'document') {
      const thumbPath = path.join(THUMBNAILS_DIR, `${id}.png`);
      try {
        if (fs.existsSync(thumbPath)) {
          fs.unlinkSync(thumbPath);
        }
      } catch {}
      db.prepare(
        "UPDATE models SET thumbnail_path = NULL, thumbnail_status = 'pending' WHERE id = ?",
      ).run(id);
    }
  }

  res.json({
    message: 'File deleted successfully',
    remaining_files: remainingFiles.length,
    item_type: newItemType,
  });
});
export default router;
