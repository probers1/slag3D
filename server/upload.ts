import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { exec } from 'child_process';
import { promisify } from 'util';
import { v4 as uuidv4 } from 'uuid';
import { db } from './db.ts';
import { MODELS_DIR, TMP_UPLOADS_DIR, UPLOADS_DIR, resolveUploadsPath } from './paths.ts';
import { enqueueThumbnailRender } from '../lib/queue.ts';
import {
  UploadValidationError,
  extractZipArchive,
  mimeTypeForExtension,
  modelExtensionOf,
  documentExtensionOf,
  uploadableExtensionOf,
  isArchiveExtension,
  ARCHIVE_EXTENSIONS,
  MODEL_EXTENSIONS,
  DOCUMENT_EXTENSIONS,
  safeStoredFilename,
  type ExtractedFileInfo,
} from './lib/uploadSecurity.ts';

// Re-export the upload security primitives so existing import sites keep working.
export {
  DOCUMENT_EXTENSIONS,
  MODEL_EXTENSIONS,
  ARCHIVE_EXTENSIONS,
  UploadValidationError,
  extractZipArchive,
  mimeTypeForExtension,
  modelExtensionOf,
  documentExtensionOf,
  uploadableExtensionOf,
  isArchiveExtension,
  safeStoredFilename,
  type ExtractedFileInfo,
} from './lib/uploadSecurity.ts';

const execAsync = promisify(exec);

// Disk quota for uploads (item #14). Uploads are rejected with 507 when the
// filesystem hosting UPLOADS_DIR has less free space than this, so a full
// disk cannot corrupt the vault mid-write.
const MIN_FREE_UPLOAD_BYTES = 512 * 1024 * 1024; // 512 MB

/** Free bytes on the filesystem containing UPLOADS_DIR, or -1 if unknown. */
function freeUploadSpaceBytes(): number {
  try {
    const stat = fs.statfsSync(UPLOADS_DIR);
    return stat.bsize * stat.bfree;
  } catch {
    return -1;
  }
}

/** Storage-quota rejection: carries 507 so the error handler answers correctly. */
export class UploadQuotaError extends Error {
  readonly status = 507;
  constructor(message: string) {
    super(message);
    this.name = 'UploadQuotaError';
  }
}

// Allowed upload extensions come from the single source of truth in
// lib/uploadSecurity.ts: 3D models, PDF documents, and archive containers.
const ALLOWED_EXTENSIONS = [...MODEL_EXTENSIONS, ...DOCUMENT_EXTENSIONS, ...ARCHIVE_EXTENSIONS];

// 2D image extensions (for rejection)
const IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp'];

/**
 * Validate an uploaded file with security checks and descriptive errors
 */
function validateFile(file: Express.Multer.File): { valid: boolean; error?: Error } {
  const originalName = file.originalname;
  const ext = path.extname(originalName).toLowerCase().replace(/^\.+/, '');

  // Handle files without extension
  if (ext === '') {
    console.error(`[UPLOAD SECURITY] Rejected file without extension: ${originalName}`);
    return {
      valid: false,
      error: new UploadValidationError(
        `File ${originalName.split('.')[0] || originalName}: File has no extension. Use only .stl, .3mf, .obj, .scad, .gcode, .gco, .g, .step, .stp (models), .pdf (documents) or .zip, .7z (archives).`,
      ),
    };
  }

  // Reject image files
  if (IMAGE_EXTENSIONS.includes(ext)) {
    console.error(`[UPLOAD SECURITY] Image file rejected: ${originalName}`);
    return {
      valid: false,
      error: new UploadValidationError(
        `Image file (.${ext}) is not allowed. Supported formats: .stl, .3mf, .obj, .scad, .gcode, .gco, .g, .step, .stp (models), .pdf (documents) or .zip, .7z (archives).`,
      ),
    };
  }

  // Check extension against allowlist
  if (!ALLOWED_EXTENSIONS.includes('.' + ext)) {
    console.error(`[UPLOAD SECURITY] Unsupported extension: ${ext} in ${originalName}`);
    return {
      valid: false,
      error: new UploadValidationError(
        `Unsupported format (.${ext}). Only .stl, .3mf, .obj, .scad, .gcode, .gco, .g, .step, .stp (3D models), .pdf (documents) or .zip, .7z (archives) are allowed.`,
      ),
    };
  }

  // NOTE: the archive *file name* is deliberately not inspected. The archive
  // itself is never served (it is deleted right after extraction and its
  // content type is `application/zip`, which is never rendered inline). The
  // real security control is the strict entry allowlist applied during
  // extraction (see lib/uploadSecurity.ts), which inspects every file inside
  // the archive. Name based heuristics only produced false rejections
  // (e.g. an archive named "combining.zip" contains "bin").

  return { valid: true };
}

/**
 * Create multer storage configuration with validation
 */
const uploadStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    // Reject uploads when the uploads filesystem is nearly full (507).
    const free = freeUploadSpaceBytes();
    if (free >= 0 && free < MIN_FREE_UPLOAD_BYTES) {
      return cb(
        new UploadQuotaError(
          `Server storage is nearly full (${Math.round(free / (1024 * 1024))} MB free). Free space is required before uploading.`,
        ),
        null as any,
      );
    }
    if (!fs.existsSync(TMP_UPLOADS_DIR)) {
      fs.mkdirSync(TMP_UPLOADS_DIR, { recursive: true });
    }
    cb(null, TMP_UPLOADS_DIR);
  },

  filename: (req, file, cb) => {
    // Validate before accepting
    const validation = validateFile(file);

    if (!validation.valid) {
      // Return error via callback for proper HTTP response handling.
      // `UploadValidationError` carries a status of 400 so the global error
      // handler answers with 400 instead of 500.
      return cb(
        new UploadValidationError(
          validation.error?.message || `Invalid file type for upload: ${file.originalname}`,
        ),
        null as any,
      );
    }

    // Generate unique filename with extension
    const finalExt = path.extname(file.originalname).toLowerCase();
    cb(null, `${uuidv4()}${finalExt}`);
  },
});

/**
 * Multer middleware for file uploads
 */
export const uploadMiddleware = multer({
  storage: uploadStorage,
  limits: { fileSize: 300 * 1024 * 1024 }, // 300MB

  // File filter is optional - we handle validation in filename callback
});

/**
 * Extract a 7z archive into the model directory using the system 7z binary.
 * Mirrors the .zip flow and applies the same strict extension allowlist.
 */
export async function extract7zArchive(
  archivePath: string,
  modelId: string,
  modelDir: string,
): Promise<ExtractedFileInfo[]> {
  const extracted: ExtractedFileInfo[] = [];
  const tempDir = fs.mkdtempSync(path.join(TMP_UPLOADS_DIR, '7z-XXXXXX'));
  const archiveCopy = path.join(tempDir, 'archive.7z');
  fs.copyFileSync(archivePath, archiveCopy);

  try {
    await execAsync(`7z x -y "${archiveCopy}" -o"${tempDir}"`);

    const extractedEntries = (fs.readdirSync(tempDir, { recursive: true }) as string[])
      .map((f) => path.join(tempDir, f))
      .filter((p: string) => {
        try {
          return fs.statSync(p).isFile() && uploadableExtensionOf(p) !== null;
        } catch {
          return false;
        }
      });

    for (const p of extractedEntries) {
      const entryExt = uploadableExtensionOf(p)!;
      const destName = safeStoredFilename(path.basename(p), entryExt);
      const destPath = path.join(modelDir, destName);
      fs.copyFileSync(p, destPath);
      const stat = fs.statSync(destPath);

      extracted.push({
        id: uuidv4(),
        filename: destName,
        original_name: path.basename(p),
        mime_type: mimeTypeForExtension(entryExt),
        file_size: stat.size,
        file_path: `/uploads/models/${modelId}/${destName}`,
        is_primary_3d: 0,
      });
    }
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
    try {
      fs.unlinkSync(archivePath);
    } catch {}
  }

  return extracted;
}

export async function processModelFiles(
  modelId: string,
  uploadedFiles: Express.Multer.File[],
  options: { isSupplementary?: boolean } = {},
): Promise<ExtractedFileInfo[]> {
  const modelDir = path.join(MODELS_DIR, modelId);
  if (!fs.existsSync(modelDir)) {
    fs.mkdirSync(modelDir, { recursive: true });
  }

  const processedFiles: ExtractedFileInfo[] = [];

  for (const file of uploadedFiles) {
    const ext = path.extname(file.originalname).toLowerCase();

    if (isArchiveExtension(file.originalname)) {
      if (ext === '.zip') {
        // Extract ZIP archive using node-stream-zip
        const extracted = await extractZipArchive(file.path, modelId, modelDir);
        processedFiles.push(...extracted);
      } else {
        // Extract 7z archive using system 7z binary (p7zip) — mirrors the .zip extraction flow
        const extracted = await extract7zArchive(file.path, modelId, modelDir);
        processedFiles.push(...extracted);
      }
    } else {
      // Direct 3D model / PDF file. The extension is re-validated here: the
      // payload is written into the browser-served uploads directory, so only
      // allowlisted model and document formats may be stored.
      const fileExt = uploadableExtensionOf(file.originalname);
      if (!fileExt) {
        console.warn(`[UPLOAD SECURITY] Rejected file with unsupported type: ${file.originalname}`);
        try {
          fs.unlinkSync(file.path);
        } catch {}
        continue;
      }

      const destFilename = safeStoredFilename(file.originalname, fileExt);
      const destPath = path.join(modelDir, destFilename);
      fs.renameSync(file.path, destPath);

      processedFiles.push({
        id: uuidv4(),
        filename: destFilename,
        original_name: file.originalname,
        mime_type: mimeTypeForExtension(fileExt),
        file_size: file.size,
        file_path: `/uploads/models/${modelId}/${destFilename}`,
        is_primary_3d: 0,
      });
    }
  }

  if (processedFiles.length === 0) {
    throw new UploadValidationError(
      'No valid 3D model (.stl, .3mf, .obj, .scad, .gcode, .gco, .g, .step, .stp) or PDF document files were found in the upload.',
    );
  }

  // Identify 3D files (.stl, .3mf, .obj) and designate largest as primary (initial upload only)
  if (!options.isSupplementary) {
    const model3dFiles = processedFiles.filter((f) => modelExtensionOf(f.original_name) !== null);

    if (model3dFiles.length > 0) {
      // Sort descending by file_size
      model3dFiles.sort((a, b) => b.file_size - a.file_size);
      model3dFiles[0].is_primary_3d = 1;
    }
  }

  // Insert all file records into database
  const insertStmt = db.prepare(`
    INSERT INTO files (id, model_id, filename, original_name, mime_type, file_size, file_path, is_primary_3d)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const pf of processedFiles) {
    insertStmt.run(
      pf.id,
      modelId,
      pf.filename,
      pf.original_name,
      pf.mime_type,
      pf.file_size,
      pf.file_path,
      pf.is_primary_3d,
    );
  }

  // Queue thumbnail render for the primary 3D file, or page 1 of the largest
  // PDF when the upload is document-only (initial upload only).
  if (!options.isSupplementary) {
    const primary = processedFiles.find((f) => f.is_primary_3d === 1);
    const largestPdf = processedFiles
      .filter((f) => documentExtensionOf(f.original_name) !== null)
      .sort((a, b) => b.file_size - a.file_size)[0];
    const renderFile = primary || largestPdf;
    if (renderFile) {
      const ext = path.extname(renderFile.original_name).toLowerCase().replace('.', '');
      const fileType =
        ext === 'pdf'
          ? 'pdf'
          : ['stl', 'obj', '3mf', 'scad', 'gcode', 'gco', 'g', 'step', 'stp'].includes(ext)
            ? ((ext === 'gco' || ext === 'g' ? 'gcode' : ext === 'stp' ? 'step' : ext) as
                'stl' | 'obj' | '3mf' | 'scad' | 'gcode' | 'step')
            : 'stl';
      enqueueThumbnailRender({
        modelId,
        filePath: resolveUploadsPath(renderFile.file_path),
        fileType,
      });
    }
  }

  return processedFiles;
}
