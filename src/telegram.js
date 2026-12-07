import { createRedactor } from './security.js';

const TELEGRAM_SAFE_MAX_LEN = 4000;

/**
 * Find a safe slice boundary inside `text` up to `limit` without splitting UTF-16 surrogate pairs.
 * @param {string} text
 * @param {number} limit
 * @returns {number}
 */
function clampSurrogateBoundary(text, limit) {
  if (limit >= text.length) return text.length;
  let end = limit;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return Math.max(1, end);
}

/**
 * Split long responses into Telegram-safe chunks (<= maxLen) along natural boundaries,
 * keeping fenced code blocks balanced across chunks.
 * @param {string} text
 * @param {number} [maxLen]
 * @returns {string[]}
 */
export function splitTelegramMessage(text, maxLen = TELEGRAM_SAFE_MAX_LEN) {
  const input = String(text ?? '').trim();
  if (!input) {
    return ['(empty response)'];
  }
  if (input.length <= maxLen) {
    return [input];
  }

  const chunks = [];
  let remaining = input;
  let openFenceHeader = null;

  while (remaining.length > 0) {
    const prefix = openFenceHeader ? `${openFenceHeader}\n` : '';
    const effectiveLimit = Math.max(1, maxLen - prefix.length - 4); // reserve room for closing ```

    if (prefix.length + remaining.length <= maxLen) {
      chunks.push(`${prefix}${remaining}`);
      break;
    }

    const hardEnd = clampSurrogateBoundary(remaining, effectiveLimit);
    const slice = remaining.slice(0, hardEnd);

    let splitAt = -1;
    const minBreak = Math.floor(effectiveLimit * 0.4);
    for (const delimiter of ['\n\n', '\n', ' ']) {
      const idx = slice.lastIndexOf(delimiter);
      if (idx >= minBreak) {
        splitAt = idx + delimiter.length;
        break;
      }
    }
    if (splitAt <= 0) {
      splitAt = hardEnd;
    }

    let part = remaining.slice(0, splitAt).trimEnd();
    if (!part) {
      part = remaining.slice(0, hardEnd);
      splitAt = hardEnd;
    }

    const fullChunkBody = `${prefix}${part}`;
    const fenceMatches = [...fullChunkBody.matchAll(/^```([^\n`]*)/gm)];
    let insideFence = false;
    let lastHeader = null;
    for (const match of fenceMatches) {
      if (!insideFence) {
        insideFence = true;
        lastHeader = `\`\`\`${match[1].trim()}`;
      } else {
        insideFence = false;
        lastHeader = null;
      }
    }

    if (insideFence) {
      chunks.push(`${fullChunkBody}\n\`\`\``);
      openFenceHeader = lastHeader || '```';
    } else {
      chunks.push(fullChunkBody);
      openFenceHeader = null;
    }

    remaining = remaining.slice(splitAt).replace(/^\n+/, '');
  }

  return chunks;
}

/**
 * Minimal zero-dependency Telegram Bot API client over built-in fetch.
 * Guarantees bot token redaction in all thrown errors.
 */
export class TelegramClient {
  /**
   * @param {{ token: string, apiBase?: string, fetchFn?: typeof fetch }} options
   */
  constructor({ token, apiBase = 'https://api.telegram.org', fetchFn = globalThis.fetch }) {
    if (!token) {
      throw new Error('TelegramClient requires a bot token.');
    }
    this.token = token;
    this.apiBase = apiBase.replace(/\/+$/, '');
    this.fetchFn = fetchFn;
    this.redact = createRedactor([token]);
  }

  /**
   * @param {string} method
   * @param {Record<string, any>} [params]
   * @param {{ signal?: AbortSignal }} [options]
   */
  async call(method, params = {}, options = {}) {
    const url = `${this.apiBase}/bot${this.token}/${method}`;
    let response;
    try {
      response = await this.fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
        signal: options.signal
      });
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw err;
      }
      const safeError = new Error(this.redact(`Telegram API request failed (${method}): ${err?.message ?? err}`));
      safeError.name = err?.name ?? 'TelegramRequestError';
      throw safeError;
    }

    let payload;
    try {
      payload = await response.json();
    } catch (err) {
      throw new Error(this.redact(`Telegram API returned non-JSON response (${method}, HTTP ${response.status}).`));
    }

    if (!response.ok || !payload?.ok) {
      const description = this.redact(payload?.description ?? `HTTP ${response.status}`);
      const error = new Error(`Telegram API error (${method}): ${description}`);
      error.statusCode = payload?.error_code ?? response.status;
      throw error;
    }

    return payload.result;
  }

  async getMe() {
    return this.call('getMe');
  }

  async getUpdates({ offset, timeout = 30, allowedUpdates = ['message'], signal } = {}) {
    const params = { timeout, allowed_updates: allowedUpdates };
    if (offset !== undefined) {
      params.offset = offset;
    }
    return this.call('getUpdates', params, { signal });
  }

  async sendMessage(chatId, text, { replyToMessageId } = {}) {
    const chunks = splitTelegramMessage(text);
    const results = [];
    for (let i = 0; i < chunks.length; i += 1) {
      const params = {
        chat_id: chatId,
        text: chunks[i],
        disable_web_page_preview: true
      };
      if (i === 0 && replyToMessageId !== undefined) {
        params.reply_to_message_id = replyToMessageId;
      }
      results.push(await this.call('sendMessage', params));
    }
    return results;
  }

  async sendChatAction(chatId, action = 'typing') {
    return this.call('sendChatAction', { chat_id: chatId, action });
  }

  async deleteMessage(chatId, messageId) {
    return this.call('deleteMessage', { chat_id: chatId, message_id: messageId });
  }
}

/**
 * Send periodic typing indicators while a prompt is executing.
 * @param {TelegramClient} client
 * @param {string | number} chatId
 * @param {number} [intervalMs]
 * @returns {() => void}
 */
export function startTypingHeartbeat(client, chatId, intervalMs = 4000) {
  let stopped = false;

  const pulse = () => {
    if (stopped) return;
    Promise.resolve(client.sendChatAction(chatId, 'typing')).catch(() => {
      // Typing indicator failure should not interrupt prompt execution
    });
  };

  pulse();
  const timer = setInterval(pulse, intervalMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
