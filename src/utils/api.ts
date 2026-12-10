const USER_KEY = 'slag3d_user';
const CSRF_TOKEN_KEY = 'slag3d_csrf_token';

// The access token is kept in memory only (item #4): it is never written to
// localStorage, so an XSS payload cannot exfiltrate a persisted credential.
// It survives SPA navigation within the tab but is gone on reload — reloads
// authenticate via the httpOnly session cookie, which is the primary path.
let inMemoryToken: string | null = null;

export function getStoredToken(): string | null {
  return inMemoryToken;
}

export function setStoredToken(token: string | null) {
  inMemoryToken = token;
}

export function setStoredUser<T>(user: T | null) {
  try {
    if (user) {
      localStorage.setItem(USER_KEY, JSON.stringify(user));
    } else {
      localStorage.removeItem(USER_KEY);
    }
  } catch {}
}

export function getStoredCsrfToken(): string | null {
  try {
    return localStorage.getItem(CSRF_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setStoredCsrfToken(token: string | null) {
  try {
    if (token) {
      localStorage.setItem(CSRF_TOKEN_KEY, token);
    } else {
      localStorage.removeItem(CSRF_TOKEN_KEY);
    }
  } catch {}
}

export async function apiFetch(url: string, options: RequestInit = {}): Promise<Response> {
  const headers = new Headers(options.headers || {});

  // Attach the in-memory auth token if available (fallback when the session
  // cookie is absent or expired)
  const storedToken = getStoredToken();
  if (storedToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${storedToken}`);
  }

  // Attach double-submit CSRF token from localStorage if available
  let storedCsrfToken = getStoredCsrfToken();
  if (storedCsrfToken && !headers.has('X-CSRF-Token')) {
    headers.set('X-CSRF-Token', storedCsrfToken);
  }

  // Set credentials to include so session cookies are also transmitted when supported
  // Backend prefers cookies for same-origin, uses token for frames
  const config: RequestInit = {
    ...options,
    headers,
    credentials: 'include',
  };

  let response = await fetch(url, config);

  // If request failed with 403 CSRF error, attempt to refresh token and retry once
  if (response.status === 403 && !url.includes('/api/auth/csrf-token')) {
    try {
      const csrfRes = await fetch('/api/auth/csrf-token', { credentials: 'include' });
      if (csrfRes.ok) {
        const csrfData = await csrfRes.json();
        if (csrfData.csrfToken) {
          setStoredCsrfToken(csrfData.csrfToken);
          headers.set('X-CSRF-Token', csrfData.csrfToken);
          response = await fetch(url, { ...options, headers, credentials: 'include' });
        }
      }
    } catch {}
  }

  // If unauthorized (except /api/auth/me which returns no data on error), log warning
  if (response.status === 401 && !url.includes('/api/auth/me')) {
    console.warn(`[SLAG3D API] 401 Unauthorized for ${url}`);
  }

  return response;
}
