import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAgyArgs, parseAgyJsonOutput, resolveAgyBinary, runAgyPrompt } from '../src/agy.js';

test('buildAgyArgs constructs safe flags and guards --dangerously-skip-permissions', () => {
  const safeArgs = buildAgyArgs({
    prompt: 'Summarize README',
    conversationId: 'conv-123',
    model: 'gemini-4',
    mode: 'plan',
    timeoutSeconds: 120,
    disableSlashCommands: true,
    allowUnattendedWrites: false
  });

  assert.deepEqual(safeArgs, [
    '-p',
    'Summarize README',
    '--output-format',
    'json',
    '--conversation',
    'conv-123',
    '--model',
    'gemini-4',
    '--mode',
    'plan',
    '--print-timeout',
    '120s',
    '--disable-slash-commands'
  ]);
  assert.equal(safeArgs.includes('--dangerously-skip-permissions'), false);

  const writeArgs = buildAgyArgs({
    prompt: 'Fix typo',
    allowUnattendedWrites: true
  });
  assert.equal(writeArgs.includes('--dangerously-skip-permissions'), true);

  assert.throws(() => buildAgyArgs({ prompt: 'hi', model: 'bad model;rm' }), /Invalid model name/);
});

test('parseAgyJsonOutput handles clean JSON, noisy stdout, and raw text fallback', () => {
  const clean = parseAgyJsonOutput(JSON.stringify({
    conversation_id: 'c-1',
    status: 'SUCCESS',
    response: 'Done!',
    duration_seconds: 1.25,
    num_turns: 1,
    usage: { total_tokens: 500 }
  }));
  assert.equal(clean.conversationId, 'c-1');
  assert.equal(clean.status, 'SUCCESS');
  assert.equal(clean.response, 'Done!');
  assert.equal(clean.durationSeconds, 1.25);
  assert.deepEqual(clean.usage, { total_tokens: 500 });

  const noisy = parseAgyJsonOutput(
    '[debug] starting runtime\n' +
    JSON.stringify({ conversation_id: 'c-2', status: 'SUCCESS', response: 'Recovered' })
  );
  assert.equal(noisy.conversationId, 'c-2');
  assert.equal(noisy.response, 'Recovered');

  const raw = parseAgyJsonOutput('Plain text output without JSON');
  assert.equal(raw.status, 'RAW');
  assert.equal(raw.response, 'Plain text output without JSON');
});

test('resolveAgyBinary prefers explicit agyBin then Windows LOCALAPPDATA fallback', () => {
  assert.equal(resolveAgyBinary({ agyBin: 'C:\\custom\\agy.exe' }), 'C:\\custom\\agy.exe');

  if (process.platform === 'win32') {
    const found = resolveAgyBinary({}, { LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local' }, (p) =>
      p.endsWith('agy\\bin\\agy.exe')
    );
    assert.equal(found, 'C:\\Users\\Test\\AppData\\Local\\agy\\bin\\agy.exe');
  }
});

test('runAgyPrompt parses JSON output and strips TELEGRAM_* env from child', async () => {
  const script = [
    'const leaked = process.env.TELEGRAM_BOT_TOKEN || "NONE";',
    'const pin = process.env.BOT_UNLOCK_PIN || "NONE";',
    'console.log(JSON.stringify({',
    '  conversation_id: "conv-xyz",',
    '  status: "SUCCESS",',
    '  response: `token=${leaked} pin=${pin}`,',
    '  duration_seconds: 0.2,',
    '  usage: { total_tokens: 12 }',
    '}));'
  ].join('\n');

  const res = await runAgyPrompt({
    binary: process.execPath,
    args: ['-e', script],
    cwd: process.cwd(),
    env: {
      ...process.env,
      TELEGRAM_BOT_TOKEN: '123456789:SECRET_SHOULD_NOT_LEAK',
      BOT_UNLOCK_PIN: '9999'
    },
    timeoutMs: 5000
  });

  assert.equal(res.ok, true);
  assert.equal(res.conversationId, 'conv-xyz');
  assert.equal(res.response, 'token=NONE pin=NONE');
});

test('runAgyPrompt enforces timeout, AbortSignal cancellation, and maxOutputBytes', async () => {
  const timedOut = await runAgyPrompt({
    binary: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 10000);'],
    cwd: process.cwd(),
    timeoutMs: 150
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.status, 'TIMEOUT');

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 120);
  const cancelled = await runAgyPrompt({
    binary: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 10000);'],
    cwd: process.cwd(),
    timeoutMs: 10000,
    signal: controller.signal
  });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.status, 'CANCELLED');

  const capped = await runAgyPrompt({
    binary: process.execPath,
    args: ['-e', 'console.log("x".repeat(20000));'],
    cwd: process.cwd(),
    timeoutMs: 5000,
    maxOutputBytes: 4096
  });
  assert.equal(capped.ok, false);
  assert.equal(capped.outputExceeded, true);
  assert.equal(capped.status, 'OUTPUT_LIMIT');
});
