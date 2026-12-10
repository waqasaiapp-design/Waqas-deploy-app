import crypto from 'crypto';

// Fallback keys if crypto helpers are invoked before DB initialization.
// Once initPersistentFallbackSecrets() runs during initDatabase(), stable 256-bit
// secrets are persisted in the database when env vars are unset so sessions and
// encrypted records survive server restarts in Local Development Mode.
const EPHEMERAL_ENCRYPTION_KEY = crypto.randomBytes(32);
const EPHEMERAL_SESSION_KEY = crypto.randomBytes(32).toString('hex');

let persistedSessionSecret: string | null = null;
let persistedEncryptionKey: Buffer | null = null;

export async function initPersistentFallbackSecrets(
  loadOrCreateSetting: (key: string, generator: () => string) => Promise<string>
): Promise<void> {
  const envSession = process.env.SESSION_SECRET?.trim();
  if (!envSession || envSession.length < 16) {
    persistedSessionSecret = await loadOrCreateSetting('_internal_session_secret', () =>
      crypto.randomBytes(32).toString('hex')
    );
  }

  const envEncryption = process.env.ENCRYPTION_SECRET?.trim();
  if (!envEncryption || envEncryption.length < 16) {
    const rawEnc = await loadOrCreateSetting('_internal_encryption_secret', () =>
      crypto.randomBytes(32).toString('hex')
    );
    persistedEncryptionKey = crypto.createHash('sha256').update(rawEnc).digest();
  }
}

function getEncryptionKey(): Buffer {
  const configured = process.env.ENCRYPTION_SECRET?.trim();
  if (configured && configured.length >= 16) {
    return crypto.createHash('sha256').update(configured).digest();
  }
  return persistedEncryptionKey || EPHEMERAL_ENCRYPTION_KEY;
}

export function getSessionSecret(): string {
  const configured = process.env.SESSION_SECRET?.trim();
  if (configured && configured.length >= 16) {
    return configured;
  }
  return persistedSessionSecret || EPHEMERAL_SESSION_KEY;
}

export function getSecretsStatus(): {
  sessionSecretSource: 'env' | 'persisted_local' | 'auto_generated';
  encryptionSecretSource: 'env' | 'persisted_local' | 'auto_generated';
} {
  const hasSession = Boolean(
    process.env.SESSION_SECRET?.trim() && process.env.SESSION_SECRET!.trim().length >= 16
  );
  const hasEnc = Boolean(
    process.env.ENCRYPTION_SECRET?.trim() && process.env.ENCRYPTION_SECRET!.trim().length >= 16
  );
  return {
    sessionSecretSource: hasSession ? 'env' : persistedSessionSecret ? 'persisted_local' : 'auto_generated',
    encryptionSecretSource: hasEnc ? 'env' : persistedEncryptionKey ? 'persisted_local' : 'auto_generated',
  };
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function generateOpaqueToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export function hashToken(token: string): string {
  return crypto
    .createHmac('sha256', getSessionSecret())
    .update(token)
    .digest('hex');
}

export function encryptSecret(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const key = getEncryptionKey();
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptSecret(payload: string): string {
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted secret format');
  }
  const [ivB64, tagB64, dataB64] = parts;
  const iv = Buffer.from(ivB64, 'base64');
  const authTag = Buffer.from(tagB64, 'base64');
  const data = Buffer.from(dataB64, 'base64');
  const key = getEncryptionKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return decrypted.toString('utf8');
}

export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}
