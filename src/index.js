import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAgyBinary } from './agy.js';
import { AgyTelegramBot } from './bot.js';
import { loadConfig, loadDotEnvFile } from './env.js';
import { AuditLogger, createRedactor, hashPin } from './security.js';
import { StateStore } from './state.js';
import { TelegramClient } from './telegram.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function runWhoami(config) {
  const telegram = new TelegramClient({
    token: config.telegramBotToken,
    apiBase: config.telegramApiBase
  });
  const me = await telegram.getMe();
  const code = crypto.randomBytes(3).toString('hex');

  console.log(`Connected as @${me.username || me.id}.`);
  console.log(`In Telegram, open a private chat with @${me.username || 'your_bot'} and send:`);
  console.log(`  /start ${code}`);
  console.log('Waiting for matching private message...');

  let offset;
  const stale = await telegram.getUpdates({ offset: -1, timeout: 0 });
  if (Array.isArray(stale) && stale.length > 0) {
    offset = stale[stale.length - 1].update_id + 1;
  }

  while (true) {
    const updates = await telegram.getUpdates({
      offset,
      timeout: 30,
      allowedUpdates: ['message']
    });
    for (const update of updates) {
      offset = update.update_id + 1;
      const msg = update.message;
      if (!msg || msg.chat?.type !== 'private' || msg.from?.is_bot) {
        continue;
      }
      const text = (msg.text ?? '').trim();
      if (text === `/start ${code}`) {
        const userId = String(msg.from.id);
        await telegram.sendMessage(
          msg.chat.id,
          `Your Telegram User ID is: ${userId}\nAdd this to .env:\nALLOWED_TELEGRAM_USER_IDS=${userId}`
        );
        console.log(`\nVerified private message from user ID: ${userId}`);
        console.log(`Add this line to your .env file:\nALLOWED_TELEGRAM_USER_IDS=${userId}`);
        return;
      }
    }
  }
}

async function main() {
  const args = process.argv.slice(2);

  if (args.includes('--hash-pin')) {
    const idx = args.indexOf('--hash-pin');
    const pin = args[idx + 1];
    if (!pin || pin.startsWith('--')) {
      console.error('Usage: node src/index.js --hash-pin <pin>');
      process.exitCode = 1;
      return;
    }
    console.log(`BOT_UNLOCK_PIN=${hashPin(pin)}`);
    return;
  }

  loadDotEnvFile(path.join(ROOT_DIR, '.env'));

  if (args.includes('--whoami')) {
    const config = loadConfig(process.env, { requireAllowlist: false, verifyPaths: false });
    await runWhoami(config);
    return;
  }

  const config = loadConfig(process.env, { requireAllowlist: true, verifyPaths: true });
  const binary = resolveAgyBinary(config);

  if (args.includes('--check')) {
    console.log('Configuration valid.');
    console.log(`Allowed user IDs: ${[...config.allowedUserIds].join(', ')}`);
    console.log(`Workdir: ${config.workdir}`);
    console.log(`Workspaces: ${[...config.workspaces.keys()].join(', ')}`);
    console.log(`Allowed modes: ${config.allowedModes.join(', ')} (default: ${config.defaultMode})`);
    console.log(`Unattended writes: ${config.allowUnattendedWrites}`);
    console.log(`PIN lock: ${config.unlockPin ? 'enabled' : 'disabled'}`);
    console.log(`agy binary: ${binary}`);
    return;
  }

  const telegram = new TelegramClient({
    token: config.telegramBotToken,
    apiBase: config.telegramApiBase
  });
  const stateStore = new StateStore(path.join(config.dataDir, 'state.json'));
  const redactor = createRedactor([config.telegramBotToken, config.unlockPin].filter(Boolean));
  const auditLogger = new AuditLogger(config.dataDir, redactor);

  const bot = new AgyTelegramBot({
    config,
    telegram,
    stateStore,
    auditLogger,
    binary
  });

  const shutdown = async (signalName) => {
    console.log(`Received ${signalName}, shutting down...`);
    await bot.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  await bot.start();
}

main().catch((err) => {
  console.error(err?.message ?? err);
  process.exit(1);
});
