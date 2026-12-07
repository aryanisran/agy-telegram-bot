import { buildAgyArgs, isValidModelName, resolveAgyBinary, runAgyPrompt } from './agy.js';
import { authorizeMessage, createRedactor, RateLimiter, SessionLock } from './security.js';
import { startTypingHeartbeat } from './telegram.js';

const COMMAND_RE = /^\/([a-zA-Z0-9_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/;

function formatMetaLine({ workspaceKey, mode, durationSeconds, usage }) {
  const parts = [`workspace: ${workspaceKey}`, `mode: ${mode}`];
  if (typeof durationSeconds === 'number') {
    parts.push(`${durationSeconds.toFixed(1)}s`);
  }
  if (usage && typeof usage.total_tokens === 'number') {
    parts.push(`${usage.total_tokens} tokens`);
  }
  return `[${parts.join(' | ')}]`;
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (signal) {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Secure Telegram bot orchestrator for single-prompt and resumed `agy` sessions.
 */
export class AgyTelegramBot {
  /**
   * @param {{
   *   config: any,
   *   telegram: any,
   *   stateStore: any,
   *   auditLogger: any,
   *   runPromptFn?: typeof runAgyPrompt,
   *   binary?: string,
   *   nowFn?: () => number
   * }} options
   */
  constructor({
    config,
    telegram,
    stateStore,
    auditLogger,
    runPromptFn = runAgyPrompt,
    binary = resolveAgyBinary(config),
    nowFn = () => Date.now()
  }) {
    this.config = config;
    this.telegram = telegram;
    this.stateStore = stateStore;
    this.auditLogger = auditLogger;
    this.runPromptFn = runPromptFn;
    this.binary = binary;
    this.nowFn = nowFn;

    this.rateLimiter = new RateLimiter({
      maxRequests: config.rateLimitMaxRequests,
      windowMs: config.rateLimitWindowSeconds * 1000
    });
    this.sessionLock = new SessionLock({
      pin: config.unlockPin,
      idleLockMs: config.idleLockMinutes * 60 * 1000,
      maxAttempts: config.pinMaxAttempts,
      lockoutMs: config.pinLockoutSeconds * 1000
    });
    this.redactor = createRedactor([
      config.telegramBotToken,
      config.unlockPin
    ].filter(Boolean));

    this.activeRuns = new Map();
    this.inFlightUpdates = new Set();
    this.running = false;
    this.pollController = null;
  }

  /**
   * Process a single Telegram Update safely.
   * @param {any} update
   */
  async handleUpdate(update) {
    const message = update?.message;
    if (!message) {
      return;
    }

    const auth = authorizeMessage(message, this.config);
    if (!auth.allowed) {
      await this.auditLogger.log({
        event: 'unauthorized',
        reason: auth.reason,
        userId: auth.userId,
        chatId: auth.chatId,
        chatType: message?.chat?.type ?? null
      });
      return;
    }

    const { userId, chatId } = auth;
    const rawText = typeof message.text === 'string'
      ? message.text
      : typeof message.caption === 'string'
        ? message.caption
        : '';

    if (!rawText.trim()) {
      await this.telegram.sendMessage(chatId, 'Please send a text prompt or command (/help).', {
        replyToMessageId: message.message_id
      });
      return;
    }

    const cmdMatch = rawText.trim().match(COMMAND_RE);
    if (cmdMatch) {
      const command = cmdMatch[1].toLowerCase();
      const arg = (cmdMatch[2] ?? '').trim();
      await this.handleCommand({ command, arg, message, userId, chatId });
      return;
    }

    const now = this.nowFn();
    if (this.sessionLock.isLocked(userId, now)) {
      await this.telegram.sendMessage(
        chatId,
        'Session is locked. Send /unlock <pin> to continue.',
        { replyToMessageId: message.message_id }
      );
      return;
    }
    this.sessionLock.touch(userId, now);

    await this.handlePrompt({ prompt: rawText.trim(), message, userId, chatId });
  }

  async handleCommand({ command, arg, message, userId, chatId }) {
    const now = this.nowFn();

    if (command === 'start' || command === 'help') {
      const lockLine = this.sessionLock.isEnabled()
        ? `PIN lock: enabled (${this.sessionLock.isLocked(userId, now) ? 'locked' : 'unlocked'})`
        : 'PIN lock: disabled';
      const lines = [
        'Antigravity Telegram Bridge',
        '',
        'Send any message to prompt Antigravity in one turn and continue the same conversation automatically.',
        '',
        'Commands:',
        '/new - Start a fresh conversation',
        '/status - Show workspace, mode, model, and session state',
        '/cancel - Cancel the active prompt',
        '/workspace [name] - List or switch allowlisted workspace',
        '/mode [name] - View or switch mode (' + this.config.allowedModes.join(', ') + ')',
        '/model [name|default] - View or set model',
        '/lock - Lock session (when PIN is configured)',
        '/unlock <pin> - Unlock session (deletes PIN message)',
        '',
        lockLine
      ];
      await this.telegram.sendMessage(chatId, lines.join('\n'), {
        replyToMessageId: message.message_id
      });
      return;
    }

    if (command === 'unlock') {
      // Best-effort deletion so the PIN does not stay in chat history
      await Promise.resolve(this.telegram.deleteMessage(chatId, message.message_id)).catch(() => {});

      if (!this.sessionLock.isEnabled()) {
        await this.telegram.sendMessage(chatId, 'PIN lock is not configured on this bot.');
        return;
      }
      if (!arg) {
        await this.telegram.sendMessage(chatId, 'Usage: /unlock <pin>');
        return;
      }

      const res = this.sessionLock.unlock(userId, arg, now);
      if (res.ok) {
        await this.auditLogger.log({ event: 'unlock_ok', userId, chatId });
        await this.telegram.sendMessage(chatId, 'Session unlocked.');
      } else if (res.reason === 'locked_out') {
        await this.auditLogger.log({ event: 'unlock_lockout', userId, chatId });
        await this.telegram.sendMessage(
          chatId,
          `Too many failed attempts. Try again in ${res.retryAfterSeconds}s.`
        );
      } else {
        await this.auditLogger.log({ event: 'unlock_failed', userId, chatId });
        await this.telegram.sendMessage(
          chatId,
          `Invalid PIN. ${res.attemptsRemaining} attempt(s) remaining.`
        );
      }
      return;
    }

    if (command === 'lock') {
      if (!this.sessionLock.isEnabled()) {
        await this.telegram.sendMessage(chatId, 'PIN lock is not configured on this bot.', {
          replyToMessageId: message.message_id
        });
        return;
      }
      this.sessionLock.lock(userId);
      await this.auditLogger.log({ event: 'lock', userId, chatId });
      await this.telegram.sendMessage(chatId, 'Session locked.', {
        replyToMessageId: message.message_id
      });
      return;
    }

    if (this.sessionLock.isLocked(userId, now)) {
      await this.telegram.sendMessage(
        chatId,
        'Session is locked. Send /unlock <pin> to continue.',
        { replyToMessageId: message.message_id }
      );
      return;
    }
    this.sessionLock.touch(userId, now);

    if (command === 'cancel') {
      const active = this.activeRuns.get(chatId);
      if (!active) {
        await this.telegram.sendMessage(chatId, 'No active run to cancel.', {
          replyToMessageId: message.message_id
        });
        return;
      }
      active.controller.abort();
      await this.auditLogger.log({ event: 'cancel', userId, chatId });
      await this.telegram.sendMessage(chatId, 'Cancelling the active run...', {
        replyToMessageId: message.message_id
      });
      return;
    }

    const chatState = this.stateStore.getChat(chatId);
    const workspaceKey = this.config.workspaces.has(chatState.workspaceKey)
      ? chatState.workspaceKey
      : 'default';
    const currentMode = chatState.mode && this.config.allowedModes.includes(chatState.mode)
      ? chatState.mode
      : this.config.defaultMode;
    const currentModel = chatState.model || this.config.defaultModel || 'default';

    if (command === 'status') {
      const active = this.activeRuns.get(chatId);
      const lines = [
        `Workspace: ${workspaceKey} (${this.config.workspaces.get(workspaceKey)})`,
        `Mode: ${currentMode} (allowed: ${this.config.allowedModes.join(', ')})`,
        `Model: ${currentModel}`,
        `Conversation: ${chatState.conversationId || 'none'}`,
        `Unattended writes: ${this.config.allowUnattendedWrites ? 'enabled' : 'disabled'}`,
        `Active run: ${active ? 'running' : 'idle'}`,
        `PIN lock: ${this.sessionLock.isEnabled() ? 'unlocked' : 'disabled'}`
      ];
      await this.telegram.sendMessage(chatId, lines.join('\n'), {
        replyToMessageId: message.message_id
      });
      return;
    }

    if (command === 'new') {
      if (this.activeRuns.has(chatId)) {
        await this.telegram.sendMessage(
          chatId,
          'A prompt is currently running. Send /cancel before starting a new conversation.',
          { replyToMessageId: message.message_id }
        );
        return;
      }
      await this.stateStore.updateChat(chatId, { conversationId: null });
      await this.auditLogger.log({ event: 'new_conversation', userId, chatId });
      await this.telegram.sendMessage(chatId, 'Started a fresh conversation.', {
        replyToMessageId: message.message_id
      });
      return;
    }

    if (command === 'model') {
      if (!arg) {
        await this.telegram.sendMessage(chatId, `Current model: ${currentModel}`, {
          replyToMessageId: message.message_id
        });
        return;
      }
      if (arg === 'default' || arg === 'reset') {
        await this.stateStore.updateChat(chatId, { model: null });
        await this.telegram.sendMessage(
          chatId,
          `Model reset to default (${this.config.defaultModel || 'cli default'}).`,
          { replyToMessageId: message.message_id }
        );
        return;
      }
      if (!isValidModelName(arg)) {
        await this.telegram.sendMessage(
          chatId,
          'Invalid model name. Use 1-64 alphanumeric, ".", "_", ":", "/", or "-" characters.',
          { replyToMessageId: message.message_id }
        );
        return;
      }
      await this.stateStore.updateChat(chatId, { model: arg });
      await this.auditLogger.log({ event: 'set_model', userId, chatId, model: arg });
      await this.telegram.sendMessage(chatId, `Model set to: ${arg}`, {
        replyToMessageId: message.message_id
      });
      return;
    }

    if (command === 'mode') {
      if (!arg) {
        await this.telegram.sendMessage(
          chatId,
          `Current mode: ${currentMode}\nAllowed modes: ${this.config.allowedModes.join(', ')}`,
          { replyToMessageId: message.message_id }
        );
        return;
      }
      if (!this.config.allowedModes.includes(arg)) {
        await this.telegram.sendMessage(
          chatId,
          `Mode "${arg}" is not allowed. Allowed modes: ${this.config.allowedModes.join(', ')}`,
          { replyToMessageId: message.message_id }
        );
        return;
      }
      await this.stateStore.updateChat(chatId, { mode: arg });
      await this.auditLogger.log({ event: 'set_mode', userId, chatId, mode: arg });
      await this.telegram.sendMessage(chatId, `Mode set to: ${arg}`, {
        replyToMessageId: message.message_id
      });
      return;
    }

    if (command === 'workspace') {
      if (!arg) {
        const list = [...this.config.workspaces.entries()]
          .map(([name, dir]) => `${name === workspaceKey ? '* ' : '  '}${name}: ${dir}`)
          .join('\n');
        await this.telegram.sendMessage(chatId, `Allowlisted workspaces:\n${list}`, {
          replyToMessageId: message.message_id
        });
        return;
      }
      if (!this.config.workspaces.has(arg)) {
        const names = [...this.config.workspaces.keys()].join(', ');
        await this.telegram.sendMessage(
          chatId,
          `Workspace "${arg}" is not allowlisted. Available: ${names}`,
          { replyToMessageId: message.message_id }
        );
        return;
      }
      if (this.activeRuns.has(chatId)) {
        await this.telegram.sendMessage(
          chatId,
          'A prompt is currently running. Send /cancel before switching workspaces.',
          { replyToMessageId: message.message_id }
        );
        return;
      }
      await this.stateStore.updateChat(chatId, { workspaceKey: arg, conversationId: null });
      await this.auditLogger.log({ event: 'set_workspace', userId, chatId, workspaceKey: arg });
      await this.telegram.sendMessage(
        chatId,
        `Switched workspace to "${arg}" (${this.config.workspaces.get(arg)}) and started a fresh conversation.`,
        { replyToMessageId: message.message_id }
      );
      return;
    }

    await this.telegram.sendMessage(chatId, 'Unknown command. Send /help for available commands.', {
      replyToMessageId: message.message_id
    });
  }

  async handlePrompt({ prompt, message, userId, chatId }) {
    if (this.activeRuns.has(chatId)) {
      await this.telegram.sendMessage(
        chatId,
        'A prompt is already running for this chat. Wait for it to finish or send /cancel.',
        { replyToMessageId: message.message_id }
      );
      return;
    }

    const rate = this.rateLimiter.check(userId, this.nowFn());
    if (!rate.allowed) {
      await this.auditLogger.log({ event: 'rate_limited', userId, chatId });
      await this.telegram.sendMessage(
        chatId,
        `Rate limit exceeded. Try again in ${rate.retryAfterSeconds}s.`,
        { replyToMessageId: message.message_id }
      );
      return;
    }

    const chatState = this.stateStore.getChat(chatId);
    const workspaceKey = this.config.workspaces.has(chatState.workspaceKey)
      ? chatState.workspaceKey
      : 'default';
    const cwd = this.config.workspaces.get(workspaceKey);
    const mode = chatState.mode && this.config.allowedModes.includes(chatState.mode)
      ? chatState.mode
      : this.config.defaultMode;
    const model = chatState.model || this.config.defaultModel || null;

    const controller = new AbortController();
    this.activeRuns.set(chatId, {
      controller,
      startedAt: this.nowFn(),
      workspaceKey,
      mode
    });

    const stopTyping = startTypingHeartbeat(this.telegram, chatId);

    try {
      const args = buildAgyArgs({
        prompt,
        conversationId: chatState.conversationId,
        model,
        mode,
        timeoutSeconds: this.config.timeoutSeconds,
        disableSlashCommands: this.config.disableSlashCommands,
        allowUnattendedWrites: this.config.allowUnattendedWrites
      });

      const result = await this.runPromptFn({
        binary: this.binary,
        args,
        cwd,
        env: process.env,
        timeoutMs: this.config.timeoutSeconds * 1000,
        maxOutputBytes: this.config.maxOutputBytes,
        signal: controller.signal
      });

      if (result.conversationId) {
        await this.stateStore.updateChat(chatId, { conversationId: result.conversationId });
      }

      const safeResponse = this.redactor(result.response || '');
      const safeStderr = this.redactor(result.stderr || '');

      let replyText;
      if (result.cancelled) {
        replyText = 'Prompt cancelled.';
      } else if (result.timedOut) {
        replyText = safeResponse
          ? `${safeResponse}\n\n[Timed out after ${this.config.timeoutSeconds}s]`
          : `Prompt timed out after ${this.config.timeoutSeconds}s.`;
      } else if (result.outputExceeded) {
        replyText = safeResponse
          ? `${safeResponse}\n\n[Output truncated at ${this.config.maxOutputBytes} bytes]`
          : `Output exceeded ${this.config.maxOutputBytes} bytes and was terminated.`;
      } else if (!result.ok && !safeResponse) {
        const detail = safeStderr ? `\n${safeStderr.slice(0, 1000)}` : '';
        replyText = `Antigravity failed (${result.status}${result.exitCode !== null ? `, exit ${result.exitCode}` : ''}).${detail}`;
      } else {
        const meta = formatMetaLine({
          workspaceKey,
          mode,
          durationSeconds: result.durationSeconds,
          usage: result.usage
        });
        replyText = `${safeResponse || '(empty response)'}\n\n${meta}`;
      }

      await this.telegram.sendMessage(chatId, replyText, {
        replyToMessageId: message.message_id
      });

      await this.auditLogger.log({
        event: 'prompt_completed',
        userId,
        chatId,
        workspaceKey,
        mode,
        model,
        ok: result.ok,
        status: result.status,
        durationSeconds: result.durationSeconds,
        conversationId: result.conversationId ?? chatState.conversationId
      });
    } catch (err) {
      const safeErr = this.redactor(err?.message ?? String(err));
      await this.auditLogger.log({
        event: 'prompt_error',
        userId,
        chatId,
        error: safeErr
      });
      await this.telegram.sendMessage(chatId, `Internal error: ${safeErr}`, {
        replyToMessageId: message.message_id
      }).catch(() => {});
    } finally {
      stopTyping();
      this.activeRuns.delete(chatId);
    }
  }

  /**
   * Start long-polling loop until `stop()` is called.
   */
  async start() {
    if (this.running) return;
    this.running = true;
    await this.stateStore.load();

    const me = await this.telegram.getMe();
    console.log(`Authenticated Telegram bot @${me.username || me.id}`);

    // Drain any stale queued updates so old commands don't execute on startup
    let offset;
    try {
      const stale = await this.telegram.getUpdates({ offset: -1, timeout: 0 });
      if (Array.isArray(stale) && stale.length > 0) {
        offset = stale[stale.length - 1].update_id + 1;
      }
    } catch {
      // Proceed without initial offset if drain fails
    }

    let backoffMs = 1000;
    while (this.running) {
      this.pollController = new AbortController();
      try {
        const updates = await this.telegram.getUpdates({
          offset,
          timeout: 30,
          allowedUpdates: ['message'],
          signal: this.pollController.signal
        });
        backoffMs = 1000;

        for (const update of updates) {
          offset = update.update_id + 1;
          const task = this.handleUpdate(update)
            .catch((err) => {
              console.error(this.redactor(`Update ${update.update_id} failed: ${err?.message ?? err}`));
            })
            .finally(() => {
              this.inFlightUpdates.delete(task);
            });
          this.inFlightUpdates.add(task);
        }
      } catch (err) {
        if (!this.running || err?.name === 'AbortError') {
          break;
        }
        console.error(this.redactor(`Polling error: ${err?.message ?? err}`));
        await sleep(backoffMs, this.pollController.signal);
        backoffMs = Math.min(backoffMs * 2, 30000);
      }
    }
  }

  async stop() {
    this.running = false;
    if (this.pollController) {
      this.pollController.abort();
    }
    for (const active of this.activeRuns.values()) {
      active.controller.abort();
    }
    await Promise.allSettled([...this.inFlightUpdates]);
  }
}
