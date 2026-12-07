import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Atomic JSON-backed per-chat session store.
 */
export class StateStore {
  /**
   * @param {string} filePath
   */
  constructor(filePath) {
    this.filePath = filePath;
    this.chats = new Map();
    this.loaded = false;
    this.saveQueue = Promise.resolve();
  }

  async load() {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.chats && typeof parsed.chats === 'object') {
        for (const [chatId, value] of Object.entries(parsed.chats)) {
          if (value && typeof value === 'object') {
            this.chats.set(chatId, {
              conversationId: typeof value.conversationId === 'string' ? value.conversationId : null,
              model: typeof value.model === 'string' ? value.model : null,
              mode: typeof value.mode === 'string' ? value.mode : null,
              workspaceKey: typeof value.workspaceKey === 'string' ? value.workspaceKey : 'default'
            });
          }
        }
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        // Corrupt state starts clean rather than crashing startup
        this.chats.clear();
      }
    }
    this.loaded = true;
  }

  /**
   * @param {string} chatId
   * @returns {{ conversationId: string | null, model: string | null, mode: string | null, workspaceKey: string }}
   */
  getChat(chatId) {
    const existing = this.chats.get(String(chatId));
    if (existing) {
      return { ...existing };
    }
    return {
      conversationId: null,
      model: null,
      mode: null,
      workspaceKey: 'default'
    };
  }

  /**
   * @param {string} chatId
   * @param {Partial<{ conversationId: string | null, model: string | null, mode: string | null, workspaceKey: string }>} patch
   */
  async updateChat(chatId, patch) {
    const key = String(chatId);
    const next = {
      ...this.getChat(key),
      ...patch
    };
    this.chats.set(key, next);
    await this.save();
    return { ...next };
  }

  async save() {
    const payload = JSON.stringify(
      {
        version: 1,
        chats: Object.fromEntries(this.chats.entries())
      },
      null,
      2
    );

    this.saveQueue = this.saveQueue.then(async () => {
      const dir = path.dirname(this.filePath);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const tmpPath = `${this.filePath}.${process.pid}.tmp`;
      await fs.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmpPath, this.filePath);
    });

    return this.saveQueue;
  }
}
