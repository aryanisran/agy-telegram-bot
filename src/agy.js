import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeChildEnv } from './security.js';

const MODEL_NAME_RE = /^[a-zA-Z0-9._:/-]{1,64}$/;

/**
 * Validate a model identifier before passing it to CLI flags.
 * @param {string} name
 * @returns {boolean}
 */
export function isValidModelName(name) {
  return typeof name === 'string' && MODEL_NAME_RE.test(name);
}

/**
 * Resolve the path to the `agy` binary.
 * @param {{ agyBin?: string | null }} config
 * @param {Record<string, string | undefined>} [env]
 * @param {(p: string) => boolean} [existsFn]
 * @returns {string}
 */
export function resolveAgyBinary(config, env = process.env, existsFn = fs.existsSync) {
  if (config?.agyBin) {
    return config.agyBin;
  }
  if (process.platform === 'win32' && env.LOCALAPPDATA) {
    const candidate = path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe');
    if (existsFn(candidate)) {
      return candidate;
    }
  }
  return 'agy';
}

/**
 * Construct safe argv array for `agy` headless print mode.
 * Never passes `--dangerously-skip-permissions` unless `allowUnattendedWrites === true`.
 * @param {{
 *   prompt: string,
 *   conversationId?: string | null,
 *   model?: string | null,
 *   mode?: string | null,
 *   timeoutSeconds?: number,
 *   disableSlashCommands?: boolean,
 *   allowUnattendedWrites?: boolean
 * }} options
 * @returns {string[]}
 */
export function buildAgyArgs({
  prompt,
  conversationId = null,
  model = null,
  mode = null,
  timeoutSeconds = 300,
  disableSlashCommands = false,
  allowUnattendedWrites = false
}) {
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('Prompt must be a non-empty string.');
  }

  const args = ['-p', prompt, '--output-format', 'json'];

  if (conversationId) {
    args.push('--conversation', String(conversationId));
  }
  if (model) {
    if (!isValidModelName(model)) {
      throw new Error(`Invalid model name: "${model}"`);
    }
    args.push('--model', model);
  }
  if (mode) {
    args.push('--mode', String(mode));
  }
  if (timeoutSeconds && Number.isFinite(timeoutSeconds)) {
    args.push('--print-timeout', `${Math.trunc(timeoutSeconds)}s`);
  }
  if (disableSlashCommands) {
    args.push('--disable-slash-commands');
  }
  if (allowUnattendedWrites === true) {
    args.push('--dangerously-skip-permissions');
  }

  return args;
}

function normalizeParsedResult(obj) {
  return {
    status: typeof obj.status === 'string' ? obj.status : 'SUCCESS',
    conversationId: typeof obj.conversation_id === 'string' ? obj.conversation_id : null,
    response: typeof obj.response === 'string'
      ? obj.response
      : obj.structured_output !== undefined
        ? JSON.stringify(obj.structured_output, null, 2)
        : '',
    durationSeconds: typeof obj.duration_seconds === 'number' ? obj.duration_seconds : null,
    numTurns: typeof obj.num_turns === 'number' ? obj.num_turns : null,
    usage: obj.usage && typeof obj.usage === 'object' ? obj.usage : null
  };
}

/**
 * Parse `agy --output-format json` stdout, tolerating surrounding log lines and falling back to raw text.
 * @param {string} stdout
 */
export function parseAgyJsonOutput(stdout) {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) {
    return {
      status: 'EMPTY',
      conversationId: null,
      response: '',
      durationSeconds: null,
      numTurns: null,
      usage: null
    };
  }

  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return normalizeParsedResult(parsed);
    }
  } catch {
    // Fall through to scan noisy output lines or multi-line trailing JSON
  }

  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    const candidate = lines.slice(i).join('\n');
    for (const text of [line, candidate]) {
      try {
        const parsed = JSON.parse(text);
        if (
          parsed &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed) &&
          ('response' in parsed || 'conversation_id' in parsed || 'status' in parsed)
        ) {
          return normalizeParsedResult(parsed);
        }
      } catch {
        // Continue searching earlier lines
      }
    }
  }

  return {
    status: 'RAW',
    conversationId: null,
    response: trimmed,
    durationSeconds: null,
    numTurns: null,
    usage: null
  };
}

function killProcessTree(child) {
  if (!child || child.killed || child.pid === undefined) {
    return;
  }
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore'
      });
      killer.on('error', () => {});
    } catch {
      // Ignore taskkill errors and fall back to child.kill()
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    try {
      child.kill();
    } catch {
      // Process already exited
    }
  }
}

/**
 * Execute `agy` as a child process with stripped secrets, output cap, timeout, and cancellation support.
 * @param {{
 *   binary: string,
 *   args: string[],
 *   cwd: string,
 *   env?: Record<string, string | undefined>,
 *   timeoutMs?: number,
 *   maxOutputBytes?: number,
 *   signal?: AbortSignal
 * }} options
 */
export function runAgyPrompt({
  binary,
  args,
  cwd,
  env = process.env,
  timeoutMs = 300000,
  maxOutputBytes = 1048576,
  signal
}) {
  if (signal?.aborted) {
    return Promise.resolve({
      ok: false,
      status: 'CANCELLED',
      conversationId: null,
      response: '',
      durationSeconds: null,
      usage: null,
      exitCode: null,
      stderr: '',
      timedOut: false,
      cancelled: true,
      outputExceeded: false
    });
  }

  return new Promise((resolve) => {
    const child = spawn(binary, args, {
      cwd,
      env: sanitizeChildEnv(env),
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let totalBytes = 0;
    let timedOut = false;
    let cancelled = false;
    let outputExceeded = false;
    let settled = false;

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finish = (exitCode, spawnErr = null) => {
      if (settled) return;
      settled = true;
      cleanup();

      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();

      if (spawnErr) {
        resolve({
          ok: false,
          status: 'SPAWN_ERROR',
          conversationId: null,
          response: '',
          durationSeconds: null,
          usage: null,
          exitCode: null,
          stderr: spawnErr.message || String(spawnErr),
          timedOut: false,
          cancelled: false,
          outputExceeded: false
        });
        return;
      }

      const parsed = parseAgyJsonOutput(stdout);
      const ok = !timedOut && !cancelled && !outputExceeded && exitCode === 0;

      resolve({
        ok,
        status: cancelled
          ? 'CANCELLED'
          : timedOut
            ? 'TIMEOUT'
            : outputExceeded
              ? 'OUTPUT_LIMIT'
              : parsed.status,
        conversationId: parsed.conversationId,
        response: parsed.response,
        durationSeconds: parsed.durationSeconds,
        usage: parsed.usage,
        exitCode,
        stderr,
        timedOut,
        cancelled,
        outputExceeded
      });
    };

    const appendChunk = (target, chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (totalBytes + buf.length > maxOutputBytes) {
        const remaining = Math.max(0, maxOutputBytes - totalBytes);
        if (remaining > 0) {
          target.push(buf.subarray(0, remaining));
        }
        totalBytes = maxOutputBytes;
        if (!outputExceeded) {
          outputExceeded = true;
          killProcessTree(child);
        }
        return;
      }
      totalBytes += buf.length;
      target.push(buf);
    };

    child.stdout.on('data', (chunk) => appendChunk(stdoutChunks, chunk));
    child.stderr.on('data', (chunk) => appendChunk(stderrChunks, chunk));

    const onAbort = () => {
      cancelled = true;
      killProcessTree(child);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timeoutTimer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killProcessTree(child);
          }, timeoutMs)
        : null;
    if (timeoutTimer && typeof timeoutTimer.unref === 'function') {
      timeoutTimer.unref();
    }

    child.on('error', (err) => finish(null, err));
    child.on('close', (code) => finish(code, null));
  });
}
