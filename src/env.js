import fs from 'node:fs';
import path from 'node:path';

export const VALID_MODES = Object.freeze(['default', 'plan', 'accept-edits', 'auto']);

const TOKEN_RE = /^\d+:[A-Za-z0-9_-]{20,}$/;
const PLACEHOLDER_RE = /replace_with|your_bot_token|example/i;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const WORKSPACE_NAME_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const MODEL_NAME_RE = /^[a-zA-Z0-9._:/-]{1,64}$/;
const SCRYPT_PIN_RE = /^scrypt:[0-9a-f]{16,128}:[0-9a-f]{32,256}$/i;

/**
 * Parse .env file content into key-value pairs without executing shell syntax.
 * @param {string} content
 * @returns {Record<string, string>}
 */
export function parseDotEnv(content) {
  const result = {};
  const lines = String(content).split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const withoutExport = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = withoutExport.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }

    const key = withoutExport.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }

    let value = withoutExport.slice(eqIdx + 1).trim();
    if (value.startsWith('"')) {
      const match = value.match(/^"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/);
      if (match) {
        value = match[1]
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\t/g, '\t')
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, '\\');
      }
    } else if (value.startsWith("'")) {
      const match = value.match(/^'([^']*)'\s*(?:#.*)?$/);
      if (match) {
        value = match[1];
      }
    } else {
      const commentIdx = value.search(/\s+#/);
      if (commentIdx !== -1) {
        value = value.slice(0, commentIdx).trim();
      }
    }

    result[key] = value;
  }

  return result;
}

/**
 * Load key-value pairs from a .env file into process.env without overwriting existing vars.
 * @param {string} filePath
 * @param {Record<string, string | undefined>} [targetEnv]
 * @returns {boolean}
 */
export function loadDotEnvFile(filePath, targetEnv = process.env) {
  if (!fs.existsSync(filePath)) {
    return false;
  }
  const content = fs.readFileSync(filePath, 'utf8');
  const parsed = parseDotEnv(content);
  for (const [key, value] of Object.entries(parsed)) {
    if (targetEnv[key] === undefined) {
      targetEnv[key] = value;
    }
  }
  return true;
}

/**
 * Parse semicolon-separated `name=path` workspace entries.
 * Uses `;` because Windows paths contain `:`.
 * @param {string | undefined} raw
 * @param {string} defaultWorkdir
 * @returns {Map<string, string>}
 */
export function parseAllowedWorkspaces(raw, defaultWorkdir) {
  const resolvedDefault = path.resolve(defaultWorkdir);
  const workspaces = new Map();

  if (raw && raw.trim()) {
    const entries = raw.split(';').map((s) => s.trim()).filter(Boolean);
    for (const entry of entries) {
      const eqIdx = entry.indexOf('=');
      if (eqIdx <= 0) {
        throw new Error(`Invalid ALLOWED_WORKSPACES entry "${entry}". Expected "name=path".`);
      }
      const name = entry.slice(0, eqIdx).trim();
      const targetPath = entry.slice(eqIdx + 1).trim();
      if (!WORKSPACE_NAME_RE.test(name)) {
        throw new Error(`Invalid workspace name "${name}". Use 1-32 alphanumeric, "_", or "-" characters.`);
      }
      if (!targetPath) {
        throw new Error(`Workspace "${name}" has an empty path.`);
      }
      workspaces.set(name, path.resolve(targetPath));
    }
  }

  if (!workspaces.has('default')) {
    workspaces.set('default', resolvedDefault);
  }

  return workspaces;
}

function parseBoolean(value, defaultValue, name) {
  if (value === undefined || value.trim() === '') {
    return defaultValue;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false;
  }
  throw new Error(`${name} must be "true" or "false", got "${value}".`);
}

function parseIntInRange(value, defaultValue, min, max, name) {
  if (value === undefined || value.trim() === '') {
    return defaultValue;
  }
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`${name} must be an integer, got "${value}".`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (parsed < min || parsed > max) {
    throw new Error(`${name} must be between ${min} and ${max}, got ${parsed}.`);
  }
  return parsed;
}

function assertDirectoryExists(dirPath, label) {
  let stat;
  try {
    stat = fs.statSync(dirPath);
  } catch {
    throw new Error(`${label} directory does not exist: ${dirPath}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`${label} path is not a directory: ${dirPath}`);
  }
}

/**
 * Validate and load bot configuration from environment variables.
 * Fails closed if required credentials or allowlists are missing or invalid.
 * @param {Record<string, string | undefined>} [env]
 * @param {{ requireAllowlist?: boolean, verifyPaths?: boolean }} [options]
 */
export function loadConfig(env = process.env, { requireAllowlist = true, verifyPaths = true } = {}) {
  const token = (env.TELEGRAM_BOT_TOKEN ?? '').trim();
  if (!token || !TOKEN_RE.test(token) || PLACEHOLDER_RE.test(token)) {
    throw new Error('TELEGRAM_BOT_TOKEN is missing or invalid. Provide a valid @BotFather token.');
  }

  const rawAllowedIds = (env.ALLOWED_TELEGRAM_USER_IDS ?? '').trim();
  const allowedUserIds = new Set();
  if (rawAllowedIds) {
    for (const part of rawAllowedIds.split(',')) {
      const id = part.trim();
      if (!id) continue;
      if (!POSITIVE_INT_RE.test(id)) {
        throw new Error(`ALLOWED_TELEGRAM_USER_IDS contains invalid user ID "${id}". Expected positive integer.`);
      }
      allowedUserIds.add(id);
    }
  }
  if (requireAllowlist && allowedUserIds.size === 0) {
    throw new Error('ALLOWED_TELEGRAM_USER_IDS is required (fail-closed). Run `npm run whoami` to find your numeric Telegram user ID.');
  }

  const workdir = path.resolve((env.AGY_WORKDIR ?? '').trim() || process.cwd());
  const workspaces = parseAllowedWorkspaces(env.ALLOWED_WORKSPACES, workdir);

  if (verifyPaths) {
    assertDirectoryExists(workdir, 'AGY_WORKDIR');
    for (const [name, wsPath] of workspaces.entries()) {
      assertDirectoryExists(wsPath, `Workspace "${name}"`);
    }
  }

  const rawAllowedModes = (env.AGY_ALLOWED_MODES ?? 'default,plan').trim();
  const allowedModes = rawAllowedModes
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  if (allowedModes.length === 0) {
    throw new Error('AGY_ALLOWED_MODES must contain at least one valid mode.');
  }
  for (const mode of allowedModes) {
    if (!VALID_MODES.includes(mode)) {
      throw new Error(`AGY_ALLOWED_MODES contains unsupported mode "${mode}". Valid modes: ${VALID_MODES.join(', ')}`);
    }
  }

  const defaultMode = (env.AGY_DEFAULT_MODE ?? 'default').trim() || 'default';
  if (!VALID_MODES.includes(defaultMode)) {
    throw new Error(`AGY_DEFAULT_MODE "${defaultMode}" is invalid. Valid modes: ${VALID_MODES.join(', ')}`);
  }
  if (!allowedModes.includes(defaultMode)) {
    throw new Error(`AGY_DEFAULT_MODE "${defaultMode}" must be listed in AGY_ALLOWED_MODES (${allowedModes.join(', ')}).`);
  }

  const defaultModel = (env.AGY_DEFAULT_MODEL ?? '').trim() || null;
  if (defaultModel && !MODEL_NAME_RE.test(defaultModel)) {
    throw new Error(`AGY_DEFAULT_MODEL "${defaultModel}" contains invalid characters.`);
  }

  const pin = (env.BOT_UNLOCK_PIN ?? '').trim() || null;
  if (pin && pin.startsWith('scrypt:') && !SCRYPT_PIN_RE.test(pin)) {
    throw new Error('BOT_UNLOCK_PIN has malformed scrypt hash. Generate one with `node src/index.js --hash-pin <pin>`.');
  }

  const apiBaseRaw = (env.TELEGRAM_API_BASE ?? 'https://api.telegram.org').trim().replace(/\/+$/, '');
  let parsedUrl;
  try {
    parsedUrl = new URL(apiBaseRaw);
  } catch {
    throw new Error(`TELEGRAM_API_BASE is not a valid URL: "${apiBaseRaw}".`);
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    throw new Error(`TELEGRAM_API_BASE must use http or https protocol.`);
  }

  const agyBin = (env.AGY_BIN ?? '').trim() || null;
  const dataDir = path.resolve((env.DATA_DIR ?? './data').trim() || './data');

  return Object.freeze({
    telegramBotToken: token,
    telegramApiBase: apiBaseRaw,
    allowedUserIds,
    workdir,
    workspaces,
    agyBin,
    defaultModel,
    defaultMode,
    allowedModes: Object.freeze([...new Set(allowedModes)]),
    allowUnattendedWrites: parseBoolean(env.ALLOW_UNATTENDED_WRITES, false, 'ALLOW_UNATTENDED_WRITES'),
    disableSlashCommands: parseBoolean(env.AGY_DISABLE_SLASH_COMMANDS, false, 'AGY_DISABLE_SLASH_COMMANDS'),
    timeoutSeconds: parseIntInRange(env.AGY_TIMEOUT_SECONDS, 300, 10, 1800, 'AGY_TIMEOUT_SECONDS'),
    maxOutputBytes: parseIntInRange(env.MAX_OUTPUT_BYTES, 1048576, 4096, 52428800, 'MAX_OUTPUT_BYTES'),
    rateLimitMaxRequests: parseIntInRange(env.RATE_LIMIT_MAX_REQUESTS, 10, 1, 1000, 'RATE_LIMIT_MAX_REQUESTS'),
    rateLimitWindowSeconds: parseIntInRange(env.RATE_LIMIT_WINDOW_SECONDS, 60, 1, 86400, 'RATE_LIMIT_WINDOW_SECONDS'),
    unlockPin: pin,
    idleLockMinutes: parseIntInRange(env.IDLE_LOCK_MINUTES, 30, 1, 10080, 'IDLE_LOCK_MINUTES'),
    pinMaxAttempts: parseIntInRange(env.PIN_MAX_ATTEMPTS, 5, 1, 100, 'PIN_MAX_ATTEMPTS'),
    pinLockoutSeconds: parseIntInRange(env.PIN_LOCKOUT_SECONDS, 300, 1, 86400, 'PIN_LOCKOUT_SECONDS'),
    dataDir
  });
}
