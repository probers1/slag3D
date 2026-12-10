// Load environment variables from .env file
import 'dotenv/config';

import express from 'express';
import session from 'express-session';
import rateLimit from 'express-rate-limit';
import SqliteStoreInit from 'express-session-better-sqlite3';
import path from 'path';
import { fileURLToPath } from 'url';

// Import database and types after other code (to avoid circular deps)
import { initDatabase, db } from './server/db.ts';
import { UPLOADS_DIR, ensureUploadsDirs, migrateLegacyUploads } from './server/paths.ts';

// Import Middleware & Routers
import { authResolverMiddleware, csrfProtection, SESSION_SECRET } from './server/middleware.ts';
import { recoverStuckThumbnailJobs, requestQueueShutdown, renderQueue } from './lib/queue.ts';
import { closeThumbnailBrowser } from './lib/thumbnail.ts';
import authRouter from './server/routes/auth.ts';
import backupRouter from './server/routes/backup.ts';
import adminRouter from './server/routes/admin.ts';
import collectionsRouter from './server/routes/collections.ts';
import modelsRouter from './server/routes/models.ts';
import tagsRouter from './server/routes/tags.ts';

// =============================================================================
// GLOBAL RATE LIMITING MIDDLEWARE
// =============================================================================

// 2. General API Endpoints (Models, Collections, etc.) - Moderate limiting
const apiLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 200, // Limit to 200 requests per minute per IP
  message: {
    error: 'Too many requests to this API endpoint from a single IP, please wait a minute.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Secret validation (JWT_SECRET, REFRESH_TOKEN_SECRET, SESSION_SECRET) runs at
// module load via server/middleware.ts -> lib/secrets.ts (single source of
// truth). No duplicate checks here.

// Initialize DB schema & run pending migrations before accepting connections
try {
  await initDatabase();
} catch (err) {
  console.error('[SLAG3D] Database initialization failed:', err);
  process.exit(1);
}

// Recover thumbnail jobs left in 'processing' by a previous process that died
// mid-render; the in-memory queue does not survive restarts.
recoverStuckThumbnailJobs();

const app = express();
const PORT = Number.parseInt(process.env.PORT || '3000', 10);

// =============================================================================
// SECURITY HEADERS (item #4): Content-Security-Policy, frame and referrer
// hardening. Applied to every response (dev and prod) so the SPA, the API and
// /uploads all carry the same policy.
//
// Policy notes:
// - script-src 'self' only in production: the build emits external module
//   scripts (verified: dist/index.html has no inline <script>). Dev mode
//   additionally needs 'unsafe-inline' because @vitejs/plugin-react injects
//   the React Refresh preamble as an inline module script, and 'unsafe-eval'
//   for Vite's transform pipeline.
// - style-src allows 'unsafe-inline' because Tailwind/React emit inline style
//   attributes; this is a lower-risk allowance than inline scripts.
// - connect-src 'self' blob: data: covers apiFetch, Three.js XHR loads and
//   URL.createObjectURL blob downloads.
// - frame-ancestors 'none' + X-Frame-Options DENY stop clickjacking; the app
//   is never embedded in an iframe.
// =============================================================================
const cspDirectives = [
  "default-src 'self'",
  process.env.NODE_ENV === 'production'
    ? "script-src 'self'"
    : "script-src 'self' 'unsafe-eval' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' blob: data:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', cspDirectives);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

// Set realistic limits to protect memory footprint (use multer on upload routes for large 3D files)
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// Ensure upload directories exist (uploads/models, uploads/thumbnails, uploads/tmp)
ensureUploadsDirs();
// Pick up files written to the legacy location before switching UPLOADS_DIR
migrateLegacyUploads();

app.set('trust proxy', 1);

// Persistent SQLite-backed session store.
// This reuses the existing better-sqlite3 connection and implements the full
// express-session Store contract (get(sid), set(sid, sess, cb), destroy(sid, cb)).
const SqliteSessionStore = SqliteStoreInit(session, db);
const sessionStore = new SqliteSessionStore();

app.use(
  session({
    store: sessionStore,
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      maxAge: parseInt(process.env.SESSION_EXPIRY_MINUTES || '1440', 10) * 60 * 1000,
      httpOnly: true,
      // 'auto' sets the Secure flag only for HTTPS requests. Hard-coding this
      // to NODE_ENV breaks session auth when production runs over plain HTTP
      // (for example on a local network or a TLS-terminating proxy).
      secure: 'auto',
      sameSite: 'strict',
      path: '/',
    },
  }),
);

app.use(authResolverMiddleware);
app.use(csrfProtection);

// Content types for the 3D payloads we store. `send` resolves `.stl` to the
// unrelated `application/vnd.ms-pki.stl`, so the type is set explicitly to
// match the mime_type recorded in the database.
const MODEL_CONTENT_TYPES: Record<string, string> = {
  '.stl': 'model/stl',
  '.3mf': 'model/3mf',
  '.obj': 'model/obj',
  '.scad': 'text/plain',
  '.gcode': 'text/x-gcode',
  '.gco': 'text/x-gcode',
  '.g': 'text/x-gcode',
  '.step': 'model/step',
  '.stp': 'model/step',
  '.pdf': 'application/pdf',
};

// Serve uploaded files statically
// - /uploads/thumbnails are rendered previews accessible for img tags
// - /uploads/models (user 3D assets) require authentication via session, Bearer token, or ?token= query param
//
// Hardening: the uploads directory is served from the application's own
// origin. `nosniff` stops the browser from guessing a content type, and model
// payloads are always delivered as downloads (`Content-Disposition:
// attachment`) so a stray .html/.svg can never be rendered inline - which
// would be a stored XSS vector.
app.use(
  '/uploads',
  (req, res, next) => {
    if (req.userId || req.path.startsWith('/thumbnails/')) {
      return next();
    }
    return res.status(401).json({ error: 'Authentication required' });
  },
  express.static(UPLOADS_DIR, {
    setHeaders(res, filePath) {
      res.setHeader('X-Content-Type-Options', 'nosniff');

      // Thumbnails stay inline so <img> tags keep working; model files are
      // downloads only (Three.js loads them via XHR, which is unaffected).
      if (filePath.includes(`${path.sep}models${path.sep}`)) {
        res.setHeader('Content-Disposition', 'attachment');

        const ext = path.extname(filePath).toLowerCase();
        const contentType = MODEL_CONTENT_TYPES[ext];
        if (contentType) {
          // `send` only sets a content type when none is present yet, so this
          // explicit value wins.
          res.setHeader('Content-Type', contentType);
        }
      }
    },
  }),
);

// A missing upload must never fall through to the SPA fallback: the client
// would receive index.html instead of the binary model file and fail with
// confusing parser errors (e.g. "Invalid typed array length" for STL).
app.use('/uploads', (req, res) => {
  res.status(404).json({ error: 'File not found' });
});

// =============================================================================
// API ROUTES & RATE LIMITING
// =============================================================================

app.use('/api/auth', authRouter);
app.use('/api/admin/backup', apiLimiter, backupRouter);
app.use('/api/admin', apiLimiter, adminRouter);
app.use('/api/collections', apiLimiter, collectionsRouter);
app.use('/api/models', apiLimiter, modelsRouter);
app.use('/api/tags', apiLimiter, tagsRouter);

// Healthcheck endpoint (Unthrottled public endpoint)
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'SLAG3D Vault Server' });
});

// Unmatched API routes must return JSON, not the SPA's index.html.
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API endpoint not found' });
});

// =============================================================================
// VITE / STATIC SERVING
// =============================================================================

const isProduction = process.env.NODE_ENV === 'production';
if (!isProduction) {
  const { createServer: createViteServer } = await import('vite');
  const vite = await createViteServer({
    server: { middlewareMode: true, hmr: process.env.DISABLE_HMR !== 'true' },
    appType: 'spa',
  });
  app.use(vite.middlewares);
} else {
  // If running from bundled dist/server.js, __dirname is already /opt/slag3D/dist
  const distDir = __dirname.endsWith('dist') ? __dirname : path.resolve(__dirname, 'dist');

  app.use(express.static(distDir));
  app.get('*', (req, res) => {
    res.sendFile(path.resolve(distDir, 'index.html'));
  });
}

// Global Express error handler - ensures JSON error responses instead of HTML stack traces.
// Only 4xx client errors expose their message; 5xx responses are generic so
// internal details (stack traces, SQL errors, file paths) are never leaked.
app.use((err: any, req: any, res: any, next: any) => {
  console.error('[SLAG3D] Unhandled error:', err?.message || err);
  if (res.headersSent) {
    return next(err);
  }

  // Multer validation errors (bad file type, oversized upload, too many files)
  // are client errors, not server errors.
  let status = err?.status || err?.statusCode || 500;
  if (err?.name === 'MulterError') {
    status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
  }
  // Multer fileFilter errors (invalid file type) - also client errors
  if (err?.message?.includes('Only .zip files are allowed')) {
    status = 400;
  }

  // 4xx errors expose their message (client errors); 5xx stay generic except
  // for explicit user-facing statuses like 507 (upload disk quota), where the
  // message explains why the upload was rejected.
  if (status >= 400 && status < 500) {
    res.status(status).json({ error: err?.message || 'Bad request' });
  } else if (status === 507) {
    res.status(507).json({ error: err?.message || 'Server storage is nearly full.' });
  } else {
    res.status(500).json({ error: 'Internal server error' });
  }
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`[SLAG3D] Server running at http://0.0.0.0:${PORT}`);
});

// Graceful shutdown: stop accepting connections, let in-flight requests finish,
// abort queue backoff sleeps, then close the SQLite connection.
let shuttingDown = false;
function gracefulShutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[SLAG3D] ${signal} received — shutting down gracefully...`);

  requestQueueShutdown();

  // Idle keep-alive connections (e.g. an open browser tab) would otherwise
  // keep server.close() pending until the hard deadline fires.
  server.closeIdleConnections();

  server.close((err) => {
    if (err) {
      console.error('[SLAG3D] Error closing HTTP server:', err);
    }
    // Let in-flight render tasks finish (they abort their retries on shutdown)
    // before closing the DB, so no job writes to a closed connection.
    renderQueue.onIdle().then(async () => {
      // Drain done — close the shared Chromium before the DB so no render
      // job can touch a closed connection. Awaited so the Chromium child is
      // gone before we exit (the 10s hard deadline still bounds this).
      await closeThumbnailBrowser().catch(() => {});
      try {
        db.close();
        console.log('[SLAG3D] Database connection closed');
      } catch (err) {
        console.error('[SLAG3D] Error closing database:', err);
      }
      // Queue work is already drained (onIdle resolved); exit promptly.
      setTimeout(() => process.exit(0), 2000).unref();
    });
  });

  // Hard deadline: if connections refuse to drain, force exit.
  setTimeout(() => {
    console.error('[SLAG3D] Graceful shutdown timed out — forcing exit');
    process.exit(1);
  }, 10000).unref();
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
