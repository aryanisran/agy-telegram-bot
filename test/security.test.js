import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig, parseDotEnv } from '../src/env.js';
import {
  authorizeMessage,
  createRedactor,
  hashPin,
  RateLimiter,
  sanitizeChildEnv,
  SessionLock,
  verifyPin
} from '../src/security.js';

const VALID_TOKEN = '123456789:AABBCCDDEEFFGGHHIIJJKKLLMMNNOOPPQQR';

test('parseDotEnv parses quotes, comments, and CRLF', () => {
  const parsed = parseDotEnv([
    '# comment',
    'TELEGRAM_BOT_TOKEN="123:abc_def" # inline',
    "BOT_UNLOCK_PIN='my#pin'",
    'ALLOWED_TELEGRAM_USER_IDS=111,222\r',
    'EMPTY='
  ].join('\n'));

  assert.equal(parsed.TELEGRAM_BOT_TOKEN, '123:abc_def');
  assert.equal(parsed.BOT_UNLOCK_PIN, 'my#pin');
  assert.equal(parsed.ALLOWED_TELEGRAM_USER_IDS, '111,222');
  assert.equal(parsed.EMPTY, '');
});

test('loadConfig fails closed when allowlist is missing or token is invalid', () => {
  assert.throws(() => {
    loadConfig({
      TELEGRAM_BOT_TOKEN: VALID_TOKEN,
      ALLOWED_TELEGRAM_USER_IDS: ''
    }, { verifyPaths: false });
  }, /ALLOWED_TELEGRAM_USER_IDS/);

  assert.throws(() => {
    loadConfig({
      TELEGRAM_BOT_TOKEN: '123456789:REPLACE_WITH_YOUR_BOT_TOKEN',
      ALLOWED_TELEGRAM_USER_IDS: '42'
    }, { verifyPaths: false });
  }, /TELEGRAM_BOT_TOKEN/);

  assert.throws(() => {
    loadConfig({
      TELEGRAM_BOT_TOKEN: VALID_TOKEN,
      ALLOWED_TELEGRAM_USER_IDS: '42',
      AGY_ALLOWED_MODES: 'default,plan',
      AGY_DEFAULT_MODE: 'auto'
    }, { verifyPaths: false });
  }, /AGY_DEFAULT_MODE/);
});

test('loadConfig validates existing workspace directories on disk', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-bot-env-'));
  try {
    const cfg = loadConfig({
      TELEGRAM_BOT_TOKEN: VALID_TOKEN,
      ALLOWED_TELEGRAM_USER_IDS: '1001,1002',
      AGY_WORKDIR: tmpDir,
      ALLOWED_WORKSPACES: `main=${tmpDir}`
    });
    assert.equal(cfg.workdir, tmpDir);
    assert.equal(cfg.workspaces.get('main'), tmpDir);
    assert.equal(cfg.workspaces.get('default'), tmpDir);
    assert.ok(cfg.allowedUserIds.has('1001'));
    assert.ok(cfg.allowedUserIds.has('1002'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('authorizeMessage accepts only private non-bot messages from allowlisted users', () => {
  const config = { allowedUserIds: new Set(['42']) };

  assert.deepEqual(
    authorizeMessage({ chat: { id: 42, type: 'private' }, from: { id: 42, is_bot: false } }, config),
    { allowed: true, userId: '42', chatId: '42' }
  );

  const deniedUser = authorizeMessage({ chat: { id: 99, type: 'private' }, from: { id: 99, is_bot: false } }, config);
  assert.equal(deniedUser.allowed, false);
  assert.equal(deniedUser.reason, 'user_not_allowlisted');

  const deniedGroup = authorizeMessage({ chat: { id: -100, type: 'group' }, from: { id: 42, is_bot: false } }, config);
  assert.equal(deniedGroup.allowed, false);
  assert.equal(deniedGroup.reason, 'non_private_chat');

  const deniedBot = authorizeMessage({ chat: { id: 42, type: 'private' }, from: { id: 42, is_bot: true } }, config);
  assert.equal(deniedBot.allowed, false);
  assert.equal(deniedBot.reason, 'sender_is_bot');
});

test('RateLimiter enforces sliding window and resets after window passes', () => {
  const limiter = new RateLimiter({ maxRequests: 2, windowMs: 10_000 });
  assert.equal(limiter.check('42', 1000).allowed, true);
  assert.equal(limiter.check('42', 2000).allowed, true);

  const blocked = limiter.check('42', 3000);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, 8);

  assert.equal(limiter.check('42', 11001).allowed, true);
});

test('SessionLock supports scrypt and plaintext PINs, lockout, and idle auto-lock', () => {
  const hashed = hashPin('987654');
  assert.equal(verifyPin('987654', hashed), true);
  assert.equal(verifyPin('000000', hashed), false);
  assert.equal(verifyPin('secret', 'secret'), true);
  assert.equal(verifyPin('wrong', 'secret'), false);

  const lock = new SessionLock({
    pin: hashed,
    idleLockMs: 60_000,
    maxAttempts: 2,
    lockoutMs: 120_000
  });

  assert.equal(lock.isLocked('42', 1000), true);
  const bad1 = lock.unlock('42', '111111', 1000);
  assert.equal(bad1.ok, false);
  assert.equal(bad1.attemptsRemaining, 1);

  const bad2 = lock.unlock('42', '222222', 2000);
  assert.equal(bad2.ok, false);
  assert.equal(bad2.reason, 'locked_out');
  assert.equal(bad2.retryAfterSeconds, 120);

  // Even the right PIN is blocked during lockout
  const duringLockout = lock.unlock('42', '987654', 10_000);
  assert.equal(duringLockout.ok, false);
  assert.equal(duringLockout.reason, 'locked_out');

  // After lockout expires, right PIN succeeds
  const unlocked = lock.unlock('42', '987654', 123_000);
  assert.equal(unlocked.ok, true);
  assert.equal(lock.isLocked('42', 123_000), false);

  // Idle auto-lock after 60s
  assert.equal(lock.isLocked('42', 184_000), true);
});

test('createRedactor and sanitizeChildEnv protect secrets', () => {
  const redact = createRedactor([VALID_TOKEN, 'supersecretpin']);
  const leaked = `https://api.telegram.org/bot${VALID_TOKEN}/getMe token=${encodeURIComponent(VALID_TOKEN)} pin=supersecretpin Authorization: Bearer abc.def.ghi`;
  const cleaned = redact(leaked);

  assert.equal(cleaned.includes(VALID_TOKEN), false);
  assert.equal(cleaned.includes(encodeURIComponent(VALID_TOKEN)), false);
  assert.equal(cleaned.includes('supersecretpin'), false);
  assert.equal(cleaned.includes('abc.def.ghi'), false);
  assert.ok(cleaned.includes('[REDACTED]'));

  const childEnv = sanitizeChildEnv({
    PATH: 'C:\\Windows\\System32',
    TELEGRAM_BOT_TOKEN: VALID_TOKEN,
    TELEGRAM_API_BASE: 'https://api.telegram.org',
    BOT_UNLOCK_PIN: '1234',
    ALLOWED_TELEGRAM_USER_IDS: '42',
    AGY_CUSTOM: 'keep'
  });
  assert.equal(childEnv.TELEGRAM_BOT_TOKEN, undefined);
  assert.equal(childEnv.TELEGRAM_API_BASE, undefined);
  assert.equal(childEnv.BOT_UNLOCK_PIN, undefined);
  assert.equal(childEnv.ALLOWED_TELEGRAM_USER_IDS, undefined);
  assert.equal(childEnv.AGY_CUSTOM, 'keep');
});
