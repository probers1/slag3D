/**
 * Shared secret validation — the single source of truth for the startup
 * checks applied to JWT_SECRET, REFRESH_TOKEN_SECRET and SESSION_SECRET.
 *
 * Rules:
 * - Must be set and at least 32 characters.
 * - Must not contain placeholder markers ('<', '>', 'placeholder',
 *   'example', 'changeme') or the known weak default key.
 * - Low Shannon entropy (< 128 bits) logs a warning but does not block
 *   startup; missing/weak-format secrets exit the process.
 */

const MIN_SECRET_LENGTH = 32;
const MIN_ENTROPY_BITS = 128;

// Shannon entropy calculator — deterministic. Returns total entropy bits for
// the whole string so it can be compared directly against MIN_ENTROPY_BITS.
function calculateEntropy(s: string): number {
  const freq: Record<string, number> = {};
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    freq[c] = (freq[c] || 0) + 1;
  }

  let entropyPerSymbol = 0;
  const total = s.length;
  for (const char in freq) {
    const count = freq[char];
    if (count > 0) {
      const p = count / total;
      entropyPerSymbol -= p * Math.log2(p);
    }
  }

  return entropyPerSymbol * total;
}

/**
 * Validate that a secret environment variable is set and sufficiently strong.
 * Returns the validated secret or throws an Error.
 */
export function validateSecret(secretName: string, envValue: string | undefined): string {
  if (envValue === undefined || envValue === '') {
    throw new Error(`${secretName} environment variable is not set.`);
  }

  // Reject placeholder markers (angle-bracket templates from .env.example)
  if (envValue.includes('<') || envValue.includes('>')) {
    throw new Error(`${secretName} contains placeholder text (angle brackets).`);
  }

  // Reject predictable placeholder/example values
  const lower = envValue.toLowerCase();
  if (lower.includes('placeholder') || lower.includes('example') || lower.includes('changeme')) {
    throw new Error(`${secretName} contains placeholder text.`);
  }

  // Reject the known weak default key shipped in early docs
  if (envValue === 'slag3d-vault-super-secure-key-2026') {
    throw new Error(`${secretName} is a known weak default value.`);
  }

  // Enforce minimum length for entropy margin
  if (envValue.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `${secretName} must be at least ${MIN_SECRET_LENGTH} characters long to provide adequate entropy margin.`,
    );
  }

  // Check entropy (Shannon entropy >= 128 bits). Low entropy warns but does
  // not block startup; the secret is accepted and logged for audit.
  const entropyBits = calculateEntropy(envValue);
  if (entropyBits < MIN_ENTROPY_BITS) {
    console.warn(
      `[SLAG3D WARNING] ${secretName} has low estimated entropy (${entropyBits.toFixed(1)} bits). Consider using a longer secret.`,
    );
  } else {
    console.log(
      `[SLAG3D] ${secretName} entropy check passed: ${Math.round(entropyBits).toFixed(1)} bits`,
    );
  }

  return envValue;
}

/**
 * Validate all three secrets at startup, exiting the process on failure.
 * Called once from server/middleware.ts at module load.
 */
export function validateAllSecrets(): void {
  for (const name of ['JWT_SECRET', 'REFRESH_TOKEN_SECRET', 'SESSION_SECRET'] as const) {
    try {
      validateSecret(name, process.env[name]);
    } catch (err) {
      console.error(`[SLAG3D CRITICAL ERROR] Application cannot start without a valid ${name}.`);
      console.error(`Error: ${(err as Error).message}`);
      console.error('');
      console.error(
        'To fix, set an environment variable with a securely-generated random string (min 32 chars):',
      );
      console.error(`  ${name}=$(openssl rand -base64 52)`);
      process.exit(1);
    }
  }
}
