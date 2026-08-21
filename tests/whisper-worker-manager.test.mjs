import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { WhisperWorkerManager } from '../src/whisper-worker-manager.js';

function frameResponse(payload) {
  const json = Buffer.from(JSON.stringify(payload), 'utf8');
  const frame = Buffer.allocUnsafe(4 + json.length);
  frame.writeUInt32BE(json.length, 0);
  json.copy(frame, 4);
  return frame;
}

function decodeRequests(input) {
  const requests = [];
  let offset = 0;
  while (offset < input.length) {
    const metadataLength = input.readUInt32BE(offset);
    offset += 4;
    const metadata = JSON.parse(
      input.subarray(offset, offset + metadataLength).toString('utf8'),
    );
    offset += metadataLength;
    const pcmLength = input.readUInt32BE(offset);
    offset += 4;
    const pcm = input.subarray(offset, offset + pcmLength);
    offset += pcmLength;
    requests.push({ metadata, pcm });
  }
  return requests;
}

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killCount = 0;
  child.kill = () => {
    child.killCount += 1;
    child.emit('exit', null, 'SIGTERM');
    return true;
  };
  return child;
}

function createManager(children, overrides = {}) {
  const spawnCalls = [];
  const manager = new WhisperWorkerManager({
    pythonExe: 'python.exe',
    workerPath: 'faster_whisper_worker.py',
    modelPath: 'whisper-model',
    timeoutMs: 100,
    spawnImpl: (executable, args, options) => {
      spawnCalls.push({ executable, args, options });
      return children[spawnCalls.length - 1];
    },
    ...overrides,
  });
  return { manager, spawnCalls };
}

function nextTurn() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('WhisperWorkerManager ensureReady waits for a fragmented ready frame', async () => {
  const child = fakeChild();
  const { manager, spawnCalls } = createManager([child]);
  let settled = false;

  const ready = manager.ensureReady().then(() => {
    settled = true;
  });
  await nextTurn();
  assert.equal(settled, false);
  assert.deepEqual(spawnCalls, [{
    executable: 'python.exe',
    args: ['faster_whisper_worker.py', 'whisper-model'],
    options: { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
  }]);

  const response = frameResponse({ type: 'ready' });
  child.stdout.write(response.subarray(0, 2));
  await nextTurn();
  assert.equal(settled, false);
  child.stdout.write(response.subarray(2));
  await ready;
  assert.equal(manager.health().status, 'ready');
  manager.close();
});

test('WhisperWorkerManager writes one framed request and resolves its result', async () => {
  const child = fakeChild();
  const { manager } = createManager([child]);
  const written = [];
  child.stdin.on('data', (chunk) => written.push(Buffer.from(chunk)));
  const ready = manager.ensureReady();
  child.stdout.write(frameResponse({ type: 'ready' }));
  await ready;

  const transcription = manager.transcribe({
    sessionId: 'session-1',
    sequence: 7,
    mode: 'partial',
    pcm: Buffer.from([1, 0, 2, 0]),
  });
  await nextTurn();
  const [request] = decodeRequests(Buffer.concat(written));
  assert.deepEqual(
    { ...request.metadata, requestId: '<uuid>' },
    {
      requestId: '<uuid>',
      sessionId: 'session-1',
      sequence: 7,
      mode: 'partial',
      sampleRate: 16000,
    },
  );
  assert.match(
    request.metadata.requestId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.deepEqual(request.pcm, Buffer.from([1, 0, 2, 0]));

  const result = {
    type: 'result',
    requestId: request.metadata.requestId,
    text: '你好',
    language: 'zh',
  };
  child.stdout.write(frameResponse(result));
  assert.deepEqual(await transcription, result);
  assert.equal(manager.health().pending, 0);
  manager.close();
});

test('WhisperWorkerManager matches combined out-of-order responses by requestId', async () => {
  const child = fakeChild();
  const { manager } = createManager([child]);
  const written = [];
  child.stdin.on('data', (chunk) => written.push(Buffer.from(chunk)));
  const ready = manager.ensureReady();
  child.stdout.write(frameResponse({ type: 'ready' }));
  await ready;

  const first = manager.transcribe({
    sessionId: 'session-1', sequence: 1, mode: 'partial', pcm: Buffer.from([0, 0]),
  });
  const second = manager.transcribe({
    sessionId: 'session-1', sequence: 2, mode: 'final', pcm: Buffer.from([1, 0]),
  });
  await nextTurn();
  const requests = decodeRequests(Buffer.concat(written));

  child.stdout.write(Buffer.concat([
    frameResponse({
      type: 'result', requestId: requests[1].metadata.requestId, text: 'second',
    }),
    frameResponse({
      type: 'result', requestId: requests[0].metadata.requestId, text: 'first',
    }),
  ]));

  assert.equal((await first).text, 'first');
  assert.equal((await second).text, 'second');
  manager.close();
});

test('WhisperWorkerManager rejects pending requests when the worker exits', async () => {
  const child = fakeChild();
  const { manager } = createManager([child]);
  const ready = manager.ensureReady();
  child.stdout.write(frameResponse({ type: 'ready' }));
  await ready;

  const transcription = manager.transcribe({
    sessionId: 'session-1', sequence: 1, mode: 'final', pcm: Buffer.from([0, 0]),
  });
  await nextTurn();
  child.emit('exit', 2, null);

  await assert.rejects(transcription, /worker.*exit/i);
  assert.equal(manager.health().pending, 0);
  manager.close();
});

test('WhisperWorkerManager rejects pending requests when worker stdin errors', async () => {
  const child = fakeChild();
  const { manager } = createManager([child]);
  const ready = manager.ensureReady();
  child.stdout.write(frameResponse({ type: 'ready' }));
  await ready;

  const transcription = manager.transcribe({
    sessionId: 'session-1', sequence: 1, mode: 'final', pcm: Buffer.from([0, 0]),
  });
  await nextTurn();
  child.stdin.emit('error', new Error('stdin pipe closed'));

  await assert.rejects(transcription, /stdin pipe closed/);
  assert.deepEqual(manager.health(), {
    status: 'idle', restartCount: 0, pending: 0, lastError: 'stdin pipe closed',
  });
  manager.close();
});

test('WhisperWorkerManager restarts once and stays in error after the restart exits', async () => {
  const firstChild = fakeChild();
  const secondChild = fakeChild();
  const { manager, spawnCalls } = createManager([firstChild, secondChild]);
  const firstReady = manager.ensureReady();
  firstChild.stdout.write(frameResponse({ type: 'ready' }));
  await firstReady;
  firstChild.emit('exit', 1, null);

  const restarted = manager.ensureReady();
  assert.equal(spawnCalls.length, 2);
  assert.equal(manager.health().restartCount, 1);
  secondChild.stdout.write(frameResponse({ type: 'ready' }));
  await restarted;
  secondChild.emit('exit', 1, null);

  assert.equal(manager.health().status, 'error');
  await assert.rejects(manager.ensureReady(), /worker.*exit/i);
  assert.equal(spawnCalls.length, 2);
  manager.close();
});

test('WhisperWorkerManager close is idempotent, clears pending timers, and prevents restart', async () => {
  const child = fakeChild();
  const { manager, spawnCalls } = createManager([child], { timeoutMs: 20 });
  const ready = manager.ensureReady();
  child.stdout.write(frameResponse({ type: 'ready' }));
  await ready;
  const transcription = manager.transcribe({
    sessionId: 'session-1', sequence: 1, mode: 'partial', pcm: Buffer.from([0, 0]),
  });
  await nextTurn();

  manager.close();
  manager.close();
  await assert.rejects(transcription, /closed/i);
  await new Promise((resolve) => setTimeout(resolve, 30));
  await assert.rejects(manager.ensureReady(), /closed/i);
  assert.equal(child.killCount, 1);
  assert.equal(spawnCalls.length, 1);
  assert.equal(manager.health().pending, 0);
});

test('WhisperWorkerManager times out a request and enforces metadata and PCM caps', async () => {
  const child = fakeChild();
  const { manager } = createManager([child], { timeoutMs: 10 });
  const ready = manager.ensureReady();
  child.stdout.write(frameResponse({ type: 'ready' }));
  await ready;

  await assert.rejects(
    manager.transcribe({
      sessionId: 'session-1', sequence: 1, mode: 'partial', pcm: Buffer.from([0, 0]),
    }),
    /timeout/i,
  );
  assert.equal(manager.health().pending, 0);
  await assert.rejects(
    manager.transcribe({
      sessionId: 'x'.repeat(65536), sequence: 2, mode: 'partial', pcm: Buffer.from([0, 0]),
    }),
    /metadata.*64 KiB/i,
  );
  await assert.rejects(
    manager.transcribe({
      sessionId: 'session-1', sequence: 3, mode: 'final', pcm: Buffer.alloc(8 * 1024 * 1024 + 1),
    }),
    /PCM.*8 MiB/i,
  );
  manager.close();
});

test('WhisperWorkerManager accepts requests exactly at metadata and PCM caps', async () => {
  const child = fakeChild();
  const { manager } = createManager([child], { timeoutMs: 2000 });
  const written = [];
  child.stdin.on('data', (chunk) => written.push(Buffer.from(chunk)));
  const ready = manager.ensureReady();
  child.stdout.write(frameResponse({ type: 'ready' }));
  await ready;

  const metadataBoundary = manager.transcribe({
    sessionId: 'x'.repeat(65420),
    sequence: 2,
    mode: 'partial',
    pcm: Buffer.from([0, 0]),
  });
  await nextTurn();
  const metadataFrame = Buffer.concat(written);
  assert.equal(metadataFrame.readUInt32BE(0), 64 * 1024);
  const [metadataRequest] = decodeRequests(metadataFrame);
  child.stdout.write(frameResponse({
    type: 'result', requestId: metadataRequest.metadata.requestId, text: '',
  }));
  await metadataBoundary;

  written.length = 0;
  const pcmBoundary = manager.transcribe({
    sessionId: 'session-1',
    sequence: 3,
    mode: 'final',
    pcm: Buffer.alloc(8 * 1024 * 1024),
  });
  await nextTurn();
  const [pcmRequest] = decodeRequests(Buffer.concat(written));
  assert.equal(pcmRequest.pcm.length, 8 * 1024 * 1024);
  child.stdout.write(frameResponse({
    type: 'result', requestId: pcmRequest.metadata.requestId, text: '',
  }));
  await pcmBoundary;
  manager.close();
});
