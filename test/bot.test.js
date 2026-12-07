import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgyTelegramBot } from '../src/bot.js';
import { loadConfig } from '../src/env.js';
import { AuditLogger, hashPin } from '../src/security.js';
import { StateStore } from '../src/state.js';

const TOKEN = '123456789:AABBCCDDEEFFGGHHIIJJKKLLMMNNOOPPQQR';

function createFakeTelegram() {
  return {
    sent: [],
    deleted: [],
    actions: [],
    async sendMessage(chatId, text, opts = {}) {
      this.sent.push({ chatId: String(chatId), text, opts });
      return [{ message_id: this.sent.length }];
    },
    async deleteMessage(chatId, messageId) {
      this.deleted.push({ chatId: String(chatId), messageId });
      return true;
    },
    async sendChatAction(chatId, action) {
      this.actions.push({ chatId: String(chatId), action });
      return true;
    }
  };
}

function makeUpdate({ userId = 42, chatId = 42, chatType = 'private', text = '', messageId = 1, isBot = false } = {}) {
  return {
    update_id: messageId,
    message: {
      message_id: messageId,
      chat: { id: chatId, type: chatType },
      from: { id: userId, is_bot: isBot },
      text
    }
  };
}

async function createHarness({ pin = null, extraWorkspaces = {} } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-bot-e2e-'));
  const wsMain = path.join(root, 'main');
  const wsDocs = path.join(root, 'docs');
  const dataDir = path.join(root, 'data');
  await fs.mkdir(wsMain, { recursive: true });
  await fs.mkdir(wsDocs, { recursive: true });

  const workspaceEntries = [`main=${wsMain}`, `docs=${wsDocs}`];
  for (const [k, v] of Object.entries(extraWorkspaces)) {
    workspaceEntries.push(`${k}=${v}`);
  }

  const config = loadConfig({
    TELEGRAM_BOT_TOKEN: TOKEN,
    ALLOWED_TELEGRAM_USER_IDS: '42',
    AGY_WORKDIR: wsMain,
    ALLOWED_WORKSPACES: workspaceEntries.join(';'),
    AGY_ALLOWED_MODES: 'default,plan',
    AGY_DEFAULT_MODE: 'default',
    BOT_UNLOCK_PIN: pin ?? '',
    DATA_DIR: dataDir
  });

  const telegram = createFakeTelegram();
  const stateStore = new StateStore(path.join(dataDir, 'state.json'));
  await stateStore.load();
  const auditLogger = new AuditLogger(dataDir);

  return { root, wsMain, wsDocs, dataDir, config, telegram, stateStore, auditLogger };
}

test('bot ignores unauthorized users and group chats without replying', async () => {
  const h = await createHarness();
  try {
    let runnerCalled = false;
    const bot = new AgyTelegramBot({
      config: h.config,
      telegram: h.telegram,
      stateStore: h.stateStore,
      auditLogger: h.auditLogger,
      runPromptFn: async () => {
        runnerCalled = true;
        return { ok: true, status: 'SUCCESS', response: 'hi' };
      }
    });

    await bot.handleUpdate(makeUpdate({ userId: 999, chatId: 999, text: 'hello' }));
    await bot.handleUpdate(makeUpdate({ userId: 42, chatId: -100, chatType: 'group', text: 'hello' }));

    assert.equal(runnerCalled, false);
    assert.equal(h.telegram.sent.length, 0);

    await h.auditLogger.writeQueue;
    const auditText = await fs.readFile(path.join(h.dataDir, 'audit.jsonl'), 'utf8');
    assert.ok(auditText.includes('"reason":"user_not_allowlisted"'));
    assert.ok(auditText.includes('"reason":"non_private_chat"'));
  } finally {
    await fs.rm(h.root, { recursive: true, force: true });
  }
});

test('bot enforces PIN unlock, deletes PIN message, resumes conversation, and redacts token', async () => {
  const h = await createHarness({ pin: hashPin('246810') });
  try {
    const calls = [];
    const bot = new AgyTelegramBot({
      config: h.config,
      telegram: h.telegram,
      stateStore: h.stateStore,
      auditLogger: h.auditLogger,
      runPromptFn: async (opts) => {
        calls.push(opts);
        const idx = calls.length;
        return {
          ok: true,
          status: 'SUCCESS',
          conversationId: 'conv-abc',
          response: idx === 1 ? `Reply 1 with accidental ${TOKEN}` : 'Reply 2',
          durationSeconds: 0.4,
          usage: { total_tokens: 100 },
          exitCode: 0,
          stderr: '',
          timedOut: false,
          cancelled: false,
          outputExceeded: false
        };
      }
    });

    // Blocked while locked
    await bot.handleUpdate(makeUpdate({ text: 'first prompt', messageId: 10 }));
    assert.equal(calls.length, 0);
    assert.match(h.telegram.sent.at(-1).text, /locked/i);

    // Wrong PIN
    await bot.handleUpdate(makeUpdate({ text: '/unlock 000000', messageId: 11 }));
    assert.deepEqual(h.telegram.deleted.at(-1), { chatId: '42', messageId: 11 });
    assert.match(h.telegram.sent.at(-1).text, /Invalid PIN/i);

    // Correct PIN
    await bot.handleUpdate(makeUpdate({ text: '/unlock 246810', messageId: 12 }));
    assert.deepEqual(h.telegram.deleted.at(-1), { chatId: '42', messageId: 12 });
    assert.match(h.telegram.sent.at(-1).text, /unlocked/i);

    // First prompt (no conversationId yet, token redacted in output)
    await bot.handleUpdate(makeUpdate({ text: 'Explain repo', messageId: 13 }));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cwd, h.wsMain);
    assert.equal(calls[0].args.includes('--conversation'), false);
    assert.equal(h.telegram.sent.at(-1).text.includes(TOKEN), false);
    assert.ok(h.telegram.sent.at(-1).text.includes('[REDACTED]'));

    // Second prompt resumes conversationId
    await bot.handleUpdate(makeUpdate({ text: 'Follow up', messageId: 14 }));
    assert.equal(calls.length, 2);
    const convFlagIdx = calls[1].args.indexOf('--conversation');
    assert.notEqual(convFlagIdx, -1);
    assert.equal(calls[1].args[convFlagIdx + 1], 'conv-abc');

    // Mode guard
    await bot.handleUpdate(makeUpdate({ text: '/mode auto', messageId: 15 }));
    assert.match(h.telegram.sent.at(-1).text, /not allowed/i);

    await bot.handleUpdate(makeUpdate({ text: '/mode plan', messageId: 16 }));
    assert.match(h.telegram.sent.at(-1).text, /Mode set to: plan/);

    // Workspace allowlist guard & context reset
    await bot.handleUpdate(makeUpdate({ text: '/workspace secret', messageId: 17 }));
    assert.match(h.telegram.sent.at(-1).text, /not allowlisted/i);

    await bot.handleUpdate(makeUpdate({ text: '/workspace docs', messageId: 18 }));
    assert.match(h.telegram.sent.at(-1).text, /Switched workspace to "docs"/);
    assert.equal(h.stateStore.getChat('42').conversationId, null);

    // Lock again
    await bot.handleUpdate(makeUpdate({ text: '/lock', messageId: 19 }));
    assert.match(h.telegram.sent.at(-1).text, /Session locked/);
    await bot.handleUpdate(makeUpdate({ text: 'after lock', messageId: 20 }));
    assert.equal(calls.length, 2);
  } finally {
    await fs.rm(h.root, { recursive: true, force: true });
  }
});

test('bot rejects overlapping prompts and supports /cancel for in-flight run', async () => {
  const h = await createHarness();
  try {
    let resolveRun;
    const runStarted = new Promise((r) => {
      resolveRun = r;
    });

    const bot = new AgyTelegramBot({
      config: h.config,
      telegram: h.telegram,
      stateStore: h.stateStore,
      auditLogger: h.auditLogger,
      runPromptFn: ({ signal }) =>
        new Promise((resolve) => {
          resolveRun();
          signal.addEventListener(
            'abort',
            () => {
              resolve({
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
            },
            { once: true }
          );
        })
    });

    const p1 = bot.handleUpdate(makeUpdate({ text: 'long task', messageId: 1 }));
    await runStarted;

    // Concurrent second prompt should be rejected politely
    await bot.handleUpdate(makeUpdate({ text: 'second task', messageId: 2 }));
    assert.match(h.telegram.sent.at(-1).text, /already running/i);

    // /cancel aborts the in-flight prompt
    await bot.handleUpdate(makeUpdate({ text: '/cancel', messageId: 3 }));
    await p1;

    const allTexts = h.telegram.sent.map((m) => m.text).join('\n');
    assert.match(allTexts, /Cancelling the active run/);
    assert.match(allTexts, /Prompt cancelled/);
  } finally {
    await fs.rm(h.root, { recursive: true, force: true });
  }
});
