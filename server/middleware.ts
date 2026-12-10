import { Request, Response, NextFunction } from 'express';
import { db } from './db.ts';
import jwt, { JwtPayload } from 'jsonwebtoken';
import { validateAllSecrets } from './lib/secrets.ts';

// Validate JWT_SECRET, REFRESH_TOKEN_SECRET and SESSION_SECRET at module load.
// The checks live in lib/secrets.ts (single source of truth); server.ts no
// longer duplicates them.
validateAllSecrets();

declare global {
  namespace Express {
    interface Request {
      userId?: string;
      username?: string;
      role?: 'admin' | 'user';
      tokenType?: 'session' | 'access' | undefined;
    }
  }
}

declare module 'express-session' {
  interface SessionData {
    userId?: string;
    username?: string;
    userRole?: 'admin' | 'user';
  }
}

/**
 * Global middleware to resolve user from JWT token header or session cookie.
 */
export function authResolverMiddleware(req: Request, res: Response, next: NextFunction) {
  // Priority 1: Check Authorization header or x-auth-token header.
  // Query-param tokens (?token=, ?auth=) are ONLY accepted for /uploads/*
  // media requests (download anchors, <img> tags, PDF viewer links) — tokens
  // in URLs leak via access logs, browser history, and Referer headers, so
  // they are never honored on JSON API routes.
  const authHeader = req.headers.authorization;
  const xAuthToken = req.headers['x-auth-token'];
  const isUploadsPath = req.path.startsWith('/uploads');
  const queryToken = isUploadsPath
    ? typeof req.query?.token === 'string'
      ? req.query.token
      : typeof req.query?.auth === 'string'
        ? req.query.auth
        : undefined
    : undefined;

  let token: string | undefined;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.substring(7).trim();
  } else if (typeof xAuthToken === 'string') {
    token = xAuthToken.trim();
  } else if (queryToken) {
    token = queryToken.trim();
  }

  let tokenResolved = false;

  if (token) {
    // 1. Try to verify as access token first (standard JWT secret)
    try {
      const decoded = jwt.verify(token, JWT_SECRET) as AccessTokenPayload;

      if (decoded && decoded.userId) {
        // Verify user exists and is not soft-deleted
        const userRow = db
          .prepare(
            'SELECT username, role FROM users WHERE id = ? AND (is_deleted = 0 OR is_deleted IS NULL)',
          )
          .get(decoded.userId) as { username: string; role: 'admin' | 'user' } | undefined;

        if (userRow) {
          req.userId = decoded.userId as string;
          req.username = userRow.username;
          req.role = userRow.role;
          req.tokenType = 'access';
          tokenResolved = true;
        }
      }
    } catch (_accessErr: any) {
      // Refresh tokens are NOT accepted here: they only authenticate at
      // POST /api/auth/refresh (see server/routes/auth.ts). Any other request
      // presenting a refresh token is rejected.
    }
  }

  // Priority 2: Fallback to session cookie if token not resolved.
  // This also applies to /api/auth/* routes so session-only clients can use
  // endpoints such as /api/auth/change-password and /api/auth/logout.
  if (!tokenResolved) {
    const sessionUserId = req.session?.userId;
    if (sessionUserId) {
      try {
        const user = db
          .prepare(
            'SELECT username, role FROM users WHERE id = ? AND (is_deleted = 0 OR is_deleted IS NULL)',
          )
          .get(sessionUserId) as { username: string; role: 'admin' | 'user' } | undefined;

        if (user) {
          req.userId = sessionUserId;
          req.username = user.username;
          req.role = user.role;
          req.tokenType = 'session';
        } else {
          // User was deleted or does not exist: revoke session
          console.warn(
            `[AUTH] Session user ${sessionUserId} not found or deleted — revoking session`,
          );
          req.userId = undefined;
          if (req.session && req.session.destroy) {
            req.session.destroy(() => {});
          }
        }
      } catch (err) {
        console.warn('[AUTH] Failed to load user from DB for session:', err);
        req.userId = undefined;
      }
    }
  }

  // Always call next() — auth resolution is complete
  next();
}

// Export secrets for use in other modules with type safety. These are safe
// because validateAllSecrets() above guarantees they are set.
export const JWT_SECRET = process.env.JWT_SECRET!;
export const REFRESH_TOKEN_SECRET = process.env.REFRESH_TOKEN_SECRET!;
export const SESSION_SECRET = process.env.SESSION_SECRET!;

// =============================================================================
// PROPER JWT PAYLOAD TYPES FOR TYPE INFERENTIAL FIXES
// =============================================================================

// Declare proper payload types for JWT verification (replaces casting to {})
export type AccessTokenPayload = {
  userId?: string;
  username?: string;
  role?: string;
} & jwt.JwtPayload;

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (!req.userId) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  next();
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.userId) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  if (req.role !== 'admin') {
    return res.status(403).json({ error: 'Administrator privilege required' });
  }
  next();
}

// Paths that bypass CSRF validation (token issued/used via Bearer header or public endpoints)
// `/api/tags` is intentionally NOT exempt: GET is safe and passes the isSafe
// check below, while tag mutations must still satisfy double-submit CSRF.
const CSRF_EXEMPT_PREFIXES = [
  '/api/auth/login',
  '/api/auth/refresh',
  '/api/auth/csrf-token',
  '/api/auth/logout',
  '/api/health',
];

/**
 * CSRF double-submit protection for unsafe /api methods.
 * Requires the `x-csrf-token` header to match the `slag3d_csrf_token` cookie.
 */
export function csrfProtection(req: Request, res: Response, next: NextFunction) {
  const method = (req.method || 'GET').toUpperCase();
  const isSafe = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
  const isExempt = CSRF_EXEMPT_PREFIXES.some((p) => req.path === p || req.path.startsWith(`${p}/`));

  if (isSafe) return next();
  if (!req.path.startsWith('/api')) return next();
  if (isExempt) return next();

  // Read double-submit token from cookie
  let cookieToken: string | undefined;
  const cookieHeader = req.headers.cookie;
  if (cookieHeader) {
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx > -1) {
        const key = part.slice(0, idx).trim();
        const val = part.slice(idx + 1).trim();
        if (key === 'slag3d_csrf_token') cookieToken = val;
      }
    }
  }

  // Read double-submit token from header (sent by client via apiFetch)
  const headerToken = req.headers['x-csrf-token'];
  const headerTokenStr = Array.isArray(headerToken) ? headerToken[0] : headerToken;

  if (!cookieToken || !headerTokenStr || headerTokenStr !== cookieToken) {
    return res.status(403).json({ error: 'CSRF token validation failed' });
  }

  next();
}
