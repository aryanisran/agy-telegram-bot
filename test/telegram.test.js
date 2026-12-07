import assert from 'node:assert/strict';
import test from 'node:test';
import { splitTelegramMessage, TelegramClient } from '../src/telegram.js';

test('splitTelegramMessage splits long text cleanly and preserves code fences', () => {
  assert.deepEqual(splitTelegramMessage('hello'), ['hello']);

  const codeBlock = '```js\n' + 'const x = 1;\n'.repeat(400) + '```';
  const chunks = splitTelegramMessage(codeBlock, 500);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 500);
    const fenceCount = (chunk.match(/```/g) || []).length;
    assert.equal(fenceCount % 2, 0, 'each chunk must have balanced code fences');
  }

  // Surrogate pair boundary safety (emoji)
  const emojis = '😀'.repeat(100);
  const emojiChunks = splitTelegramMessage(emojis, 15);
  for (const chunk of emojiChunks) {
    assert.ok(chunk.length <= 15);
    assert.equal(Buffer.from(chunk, 'utf8').toString('utf8'), chunk);
  }
});

test('TelegramClient redacts bot token from network and API errors', async () => {
  const token = '987654321:AABBCCDDEEFFGGHHIIJJKKLLMMNNOOPPQQR';

  const failingFetch = async (url) => {
    throw new Error(`connect ECONNREFUSED ${url}`);
  };
  const client1 = new TelegramClient({ token, fetchFn: failingFetch });
  await assert.rejects(() => client1.getMe(), (err) => {
    assert.equal(err.message.includes(token), false);
    assert.ok(err.message.includes('[REDACTED]'));
    return true;
  });

  const apiErrorFetch = async () => ({
    ok: false,
    status: 401,
    json: async () => ({ ok: false, error_code: 401, description: `Unauthorized for /bot${token}` })
  });
  const client2 = new TelegramClient({ token, fetchFn: apiErrorFetch });
  await assert.rejects(() => client2.getMe(), (err) => {
    assert.equal(err.message.includes(token), false);
    assert.ok(err.message.includes('[REDACTED]'));
    return true;
  });
});
