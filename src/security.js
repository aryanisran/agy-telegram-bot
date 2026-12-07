import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Enforce private-chat-only, non-bot, allowlisted Telegram user authorization.
 * @param {any} message
 * @param {{ allowedUserIds: Set<string> }} config
 * @returns {{ allowed: boolean, reason?: string, userId: string | null, chatId: string | null }}
 */
export function authorizeMessage(message, config) {
  const userId = message?.from?.id !== undefined ? String(message.from.id) : null;
  const chatId = message?.chat?.id !== undefined ? String(message.chat.id) : null;

  if (!message || !message.chat || !message.from) {
    return { allowed: false, reason: 'missing_sender_or_chat', userId, chatId };
  }
  if (message.from.is_bot) {
    return { allowed: false, reason: 'sender_is_bot', userId, chatId };
  }
  if (message.chat.type !== 'private') {
    return { allowed: false, reason: 'non_private_chat', userId, chatId };
  }
  if (!userId || !config.allowedUserIds.has(userId)) {
    return { allowed: false, reason: 'user_not_allowlisted', userId, chatId };
  }
  return { allowed: true, userId, chatId };
}

/**
 * Sliding-window per-user rate limiter.
 */
export class RateLimiter {
  /**
   * @param {{ maxRequests: number, windowMs: number }} options
   */
  constructor({ maxRequests, windowMs }) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
    this.hits = new Map();
  }

  /**
   * @param {string} userId
   * @param {number} [now]
   * @returns {{ allowed: boolean, retryAfterSeconds: number }}
   */
  check(userId, now = Date.now()) {
    const cutoff = now - this.windowMs;
    const prev = this.hits.get(userId) ?? [];
    const recent = prev.filter((ts) => ts > cutoff);

    if (recent.length >= this.maxRequests) {
      const oldest = recent[0];
      const retryAfterMs = Math.max(1000, oldest + this.windowMs - now);
      this.hits.set(userId, recent);
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000)
      };
    }

    recent.push(now);
    this.hits.set(userId, recent);
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

/**
 * Hash a PIN with scrypt and a random 16-byte salt.
 * @param {string} pin
 * @returns {string}
 */
export function hashPin(pin) {
  if (!pin || typeof pin !== 'string') {
    throw new Error('PIN must be a non-empty string.');
  }
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(pin, salt, 32);
  return `scrypt:${salt.toString('hex')}:${derived.toString('hex')}`;
}

/**
 * Constant-time PIN verification supporting `scrypt:<saltHex>:<hashHex>` or plaintext.
 * Plaintext strings are compared via SHA-256 digests so timing never leaks PIN length.
 * @param {string} candidate
 * @param {string} configuredPin
 * @returns {boolean}
 */
export function verifyPin(candidate, configuredPin) {
  if (!candidate || !configuredPin) {
    return false;
  }

  if (configuredPin.startsWith('scrypt:')) {
    const parts = configuredPin.split(':');
    if (parts.length !== 3) {
      return false;
    }
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    if (salt.length === 0 || expected.length === 0) {
      return false;
    }
    const actual = crypto.scryptSync(candidate, salt, expected.length);
    return crypto.timingSafeEqual(actual, expected);
  }

  const candidateDigest = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(configuredPin, 'utf8').digest();
  return crypto.timingSafeEqual(candidateDigest, expectedDigest);
}

/**
 * Optional PIN-based session lock with idle timeout and failed-attempt lockout.
 */
export class SessionLock {
  /**
   * @param {{ pin: string | null, idleLockMs: number, maxAttempts: number, lockoutMs: number }} options
   */
  constructor({ pin, idleLockMs, maxAttempts, lockoutMs }) {
    this.pin = pin || null;
    this.idleLockMs = idleLockMs;
    this.maxAttempts = maxAttempts;
    this.lockoutMs = lockoutMs;
    this.sessions = new Map();
  }

  isEnabled() {
    return Boolean(this.pin);
  }

  /**
   * @param {string} userId
   * @param {number} [now]
   * @returns {boolean}
   */
  isLocked(userId, now = Date.now()) {
    if (!this.pin) {
      return false;
    }
    const state = this.sessions.get(userId);
    if (!state || !state.unlockedAt) {
      return true;
    }
    if (now - state.lastActivityAt > this.idleLockMs) {
      state.unlockedAt = null;
      return true;
    }
    return false;
  }

  /**
   * @param {string} userId
   * @param {number} [now]
   */
  touch(userId, now = Date.now()) {
    if (!this.pin) return;
    const state = this.sessions.get(userId);
    if (state && state.unlockedAt) {
      state.lastActivityAt = now;
    }
  }

  /**
   * @param {string} userId
   */
  lock(userId) {
    if (!this.pin) return;
    const state = this.sessions.get(userId) ?? { failedAttempts: 0, lockedUntil: 0 };
    state.unlockedAt = null;
    state.lastActivityAt = 0;
    this.sessions.set(userId, state);
  }

  /**
   * @param {string} userId
   * @param {string} candidate
   * @param {number} [now]
   * @returns {{ ok: boolean, reason?: string, retryAfterSeconds?: number, attemptsRemaining?: number }}
   */
  unlock(userId, candidate, now = Date.now()) {
    if (!this.pin) {
      return { ok: true };
    }
    const state = this.sessions.get(userId) ?? {
      unlockedAt: null,
      lastActivityAt: 0,
      failedAttempts: 0,
      lockedUntil: 0
    };

    if (state.lockedUntil && now < state.lockedUntil) {
      const retryAfterSeconds = Math.ceil((state.lockedUntil - now) / 1000);
      return { ok: false, reason: 'locked_out', retryAfterSeconds };
    }

    if (state.lockedUntil && now >= state.lockedUntil) {
      state.lockedUntil = 0;
      state.failedAttempts = 0;
    }

    if (verifyPin(candidate, this.pin)) {
      state.unlockedAt = now;
      state.lastActivityAt = now;
      state.failedAttempts = 0;
      state.lockedUntil = 0;
      this.sessions.set(userId, state);
      return { ok: true };
    }

    state.failedAttempts += 1;
    if (state.failedAttempts >= this.maxAttempts) {
      state.lockedUntil = now + this.lockoutMs;
      state.failedAttempts = 0;
      this.sessions.set(userId, state);
      return {
        ok: false,
        reason: 'locked_out',
        retryAfterSeconds: Math.ceil(this.lockoutMs / 1000)
      };
    }

    this.sessions.set(userId, state);
    return {
      ok: false,
      reason: 'invalid_pin',
      attemptsRemaining: this.maxAttempts - state.failedAttempts
    };
  }
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build a text redactor that strips configured secrets, Telegram bot URLs, and bearer/key leaks.
 * @param {string[]} [secrets]
 * @returns {(text: string) => string}
 */
export function createRedactor(secrets = []) {
  const exactTargets = new Set();
  for (const raw of secrets) {
    if (!raw || typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed.length < 4) continue;
    exactTargets.add(trimmed);
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed) {
      exactTargets.add(encoded);
    }
  }

  const secretPatterns = [...exactTargets]
    .sort((a, b) => b.length - a.length)
    .map((s) => new RegExp(escapeRegExp(s), 'g'));

  return function redact(input) {
    if (input === null || input === undefined) {
      return '';
    }
    let output = String(input);
    for (const pattern of secretPatterns) {
      output = output.replace(pattern, '[REDACTED]');
    }
    output = output.replace(/\/bot\d+:[A-Za-z0-9_-]{10,}/g, '/bot[REDACTED]');
    output = output.replace(/(Authorization:\s*Bearer\s+)[^\s"']+/gi, '$1[REDACTED]');
    return output;
  };
}

/**
 * Strip Telegram bot credentials and lock secrets from child process environment.
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, string>}
 */
export function sanitizeChildEnv(env = process.env) {
  const clean = {};
  const blockedKeys = new Set([
    'TELEGRAM_BOT_TOKEN',
    'BOT_UNLOCK_PIN',
    'ALLOWED_TELEGRAM_USER_IDS',
    'TELEGRAM_API_BASE'
  ]);

  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (blockedKeys.has(key) || key.startsWith('TELEGRAM_')) {
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

/**
 * Append-only JSONL audit logger with automatic secret redaction.
 */
export class AuditLogger {
  /**
   * @param {string} dataDir
   * @param {(text: string) => string} redactor
   */
  constructor(dataDir, redactor = createRedactor()) {
    this.filePath = path.join(dataDir, 'audit.jsonl');
    this.dataDir = dataDir;
    this.redactor = redactor;
    this.writeQueue = Promise.resolve();
  }

  /**
   * @param {Record<string, any>} event
   */
  log(event) {
    const entry = {
      ts: new Date().toISOString(),
      ...event
    };
    const serialized = this.redactor(JSON.stringify(entry)) + '\n';
    this.writeQueue = this.writeQueue
      .then(async () => {
        await fs.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
        await fs.appendFile(this.filePath, serialized, { encoding: 'utf8', mode: 0o600 });
      })
      .catch(() => {
        // Avoid crashing the bot on audit write errors
      });
    return this.writeQueue;
  }
}
