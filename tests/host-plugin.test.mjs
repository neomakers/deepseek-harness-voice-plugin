import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

import { apply, createApply } from '../src/index.js';

function createResponse() {
  let resolveFinished;
  const finished = new Promise((resolve) => {
    resolveFinished = resolve;
  });
  return {
    status: null,
    headers: null,
    body: Buffer.alloc(0),
    finished,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(chunk = Buffer.alloc(0)) {
      this.body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      resolveFinished();
    },
  };
}

function createRequest({ method = 'POST', headers = {}, body = Buffer.alloc(0) } = {}) {
  const request = Readable.from([body]);
  request.method = method;
  request.headers = headers;
  return request;
}

function parseJson(res) {
  return JSON.parse(res.body.toString('utf8'));
}

function createHarness({ manager, runWhisperBridgeImpl } = {}) {
  const routes = [];
  const disposers = [];
  let indexTap;
  const ctx = {
    effect(execute) {
      const dispose = execute();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    webServer: {
      register(route) {
        routes.push(route);
      },
      tapIndex(callback) {
        indexTap = callback;
      },
    },
  };
  const applyPlugin = manager
    ? createApply({ whisperManager: manager, runWhisperBridgeImpl })
    : apply;
  applyPlugin(ctx);
  return {
    disposers,
    indexTap: () => indexTap,
    route(path) {
      return routes.find((route) => route.path === path)?.handler;
    },
    routes,
  };
}

function validRealtimeHeaders(overrides = {}) {
  return {
    'content-type': 'application/octet-stream',
    'x-dsh-voice-session': 'session-opaque-1',
    'x-dsh-voice-sequence': '7',
    'x-dsh-voice-mode': 'partial',
    ...overrides,
  };
}

test('registers only faster-whisper and Edge TTS routes', () => {
  const harness = createHarness();

  assert.deepEqual(
    harness.routes.map((route) => route.path).sort(),
    [
      '/plugins/dsh-web-voice/diagnostics',
      '/plugins/dsh-web-voice/health',
      '/plugins/dsh-web-voice/tts',
      '/plugins/dsh-web-voice/whisper-prepare',
      '/plugins/dsh-web-voice/whisper-realtime',
      '/plugins/dsh-web-voice/whisper-stt',
      '/plugins/dsh-web-voice/whisper-test',
    ],
  );

  const indexTap = harness.indexTap();
  const once = indexTap('<html><body><main>Harness</main></body></html>');
  const twice = indexTap(once);
  assert.match(once, /id="dsh-edge-voice"/);
  assert.doesNotMatch(once, /dsh-voice-bar/);
  assert.equal((twice.match(/id="dsh-edge-voice"/g) ?? []).length, 1);
  assert.equal(indexTap('<html><main>partial</main></html>'), '<html><main>partial</main></html>');
});

test('prepare waits for the resident worker to become ready', async () => {
  let ready = false;
  const manager = {
    async ensureReady() {
      await Promise.resolve();
      ready = true;
    },
    health: () => ({ status: ready ? 'ready' : 'loading', restartCount: 0, pending: 0, lastError: null }),
    close() {},
  };
  const handler = createHarness({ manager }).route('/plugins/dsh-web-voice/whisper-prepare');
  const res = createResponse();

  await handler(createRequest(), res);
  await res.finished;

  assert.equal(ready, true);
  assert.equal(res.status, 200);
  assert.deepEqual(parseJson(res), { ok: true, status: 'ready' });
});

test('prepare worker failure returns a fixed safe 503 response', async () => {
  const manager = {
    async ensureReady() {
      throw new Error('secret text D:\\private\\worker.py');
    },
    health: () => ({ status: 'error', restartCount: 1, pending: 0, lastError: 'private path' }),
    close() {},
  };
  const handler = createHarness({ manager }).route('/plugins/dsh-web-voice/whisper-prepare');
  const res = createResponse();

  await handler(createRequest(), res);
  await res.finished;

  assert.equal(res.status, 503);
  assert.deepEqual(parseJson(res), { error: '本地语音模型暂时不可用' });
  assert.doesNotMatch(res.body.toString('utf8'), /secret|private|worker\.py/i);
});

test('realtime forwards validated headers and the original PCM to the worker', async () => {
  const pcm = Buffer.from([1, 0, 2, 0]);
  let received;
  const manager = {
    async transcribe(request) {
      received = request;
      return { type: 'result', text: '测试' };
    },
    health: () => ({ status: 'ready', restartCount: 0, pending: 0, lastError: null }),
    close() {},
  };
  const handler = createHarness({ manager }).route('/plugins/dsh-web-voice/whisper-realtime');
  const res = createResponse();

  await handler(createRequest({ headers: validRealtimeHeaders(), body: pcm }), res);
  await res.finished;

  assert.equal(res.status, 200);
  assert.deepEqual(parseJson(res), { type: 'result', text: '测试' });
  assert.deepEqual(received, {
    sessionId: 'session-opaque-1',
    sequence: 7,
    mode: 'partial',
    pcm,
    sampleRate: 16000,
  });
});

test('realtime rejects invalid request metadata before invoking the worker', async () => {
  const missingSession = validRealtimeHeaders();
  const missingSequence = validRealtimeHeaders();
  const missingMode = validRealtimeHeaders();
  delete missingSession['x-dsh-voice-session'];
  delete missingSequence['x-dsh-voice-sequence'];
  delete missingMode['x-dsh-voice-mode'];
  const invalidHeaders = [
    missingSession,
    missingSequence,
    missingMode,
    validRealtimeHeaders({ 'content-type': 'application/json' }),
    validRealtimeHeaders({ 'content-type': 'application/octet-stream-malformed' }),
    validRealtimeHeaders({ 'x-dsh-voice-session': '' }),
    validRealtimeHeaders({ 'x-dsh-voice-sequence': '0' }),
    validRealtimeHeaders({ 'x-dsh-voice-sequence': '1.5' }),
    validRealtimeHeaders({ 'x-dsh-voice-sequence': '9007199254740992' }),
    validRealtimeHeaders({ 'x-dsh-voice-mode': 'draft' }),
  ];
  let transcribeCalls = 0;
  const manager = {
    async transcribe() {
      transcribeCalls += 1;
    },
    health: () => ({ status: 'ready', restartCount: 0, pending: 0, lastError: null }),
    close() {},
  };
  const handler = createHarness({ manager }).route('/plugins/dsh-web-voice/whisper-realtime');

  for (const headers of invalidHeaders) {
    const res = createResponse();
    await handler(createRequest({ headers }), res);
    await res.finished;
    assert.equal(res.status, 400);
  }
  assert.equal(transcribeCalls, 0);
});

test('realtime rejects PCM larger than 8 MiB before invoking the worker', async () => {
  let transcribeCalls = 0;
  const manager = {
    async transcribe() {
      transcribeCalls += 1;
    },
    health: () => ({ status: 'ready', restartCount: 0, pending: 0, lastError: null }),
    close() {},
  };
  const handler = createHarness({ manager }).route('/plugins/dsh-web-voice/whisper-realtime');
  const res = createResponse();

  await handler(createRequest({
    headers: validRealtimeHeaders(),
    body: Buffer.alloc(8 * 1024 * 1024 + 1),
  }), res);
  await res.finished;

  assert.equal(res.status, 400);
  assert.equal(transcribeCalls, 0);
});

test('partial worker failures return a safe 503 without cold fallback', async () => {
  let fallbackCalls = 0;
  const manager = {
    async transcribe() {
      throw new Error('secret user text D:\\private\\model.bin');
    },
    health: () => ({ status: 'error', restartCount: 1, pending: 0, lastError: 'private path' }),
    close() {},
  };
  const handler = createHarness({
    manager,
    async runWhisperBridgeImpl() {
      fallbackCalls += 1;
    },
  }).route('/plugins/dsh-web-voice/whisper-realtime');
  const res = createResponse();

  await handler(createRequest({ headers: validRealtimeHeaders() }), res);
  await res.finished;

  assert.equal(res.status, 503);
  assert.deepEqual(parseJson(res), { error: '实时语音识别暂时不可用，请继续录音' });
  assert.equal(fallbackCalls, 0);
  assert.doesNotMatch(res.body.toString('utf8'), /secret|private|model\.bin/i);
});

test('final worker failure invokes the cold bridge exactly once with the same PCM', async () => {
  const pcm = Buffer.from([9, 0, 8, 0]);
  const fallbackPcm = [];
  const manager = {
    async transcribe() {
      throw new Error('worker failed');
    },
    health: () => ({ status: 'error', restartCount: 1, pending: 0, lastError: 'worker failed' }),
    close() {},
  };
  const handler = createHarness({
    manager,
    async runWhisperBridgeImpl(options) {
      fallbackPcm.push(options.pcm);
      return { text: '冷启动结果', language: 'zh' };
    },
  }).route('/plugins/dsh-web-voice/whisper-realtime');
  const res = createResponse();

  await handler(createRequest({
    headers: validRealtimeHeaders({ 'x-dsh-voice-mode': 'final' }),
    body: pcm,
  }), res);
  await res.finished;

  assert.equal(res.status, 200);
  assert.deepEqual(parseJson(res), { text: '冷启动结果', language: 'zh' });
  assert.equal(fallbackPcm.length, 1);
  assert.deepEqual(fallbackPcm[0], pcm);
});

test('final worker and cold bridge failures return a fixed safe 503 response', async () => {
  let fallbackCalls = 0;
  const manager = {
    async transcribe() {
      throw new Error('secret resident detail D:\\private\\resident.bin');
    },
    health: () => ({ status: 'error', restartCount: 1, pending: 0, lastError: 'private path' }),
    close() {},
  };
  const handler = createHarness({
    manager,
    async runWhisperBridgeImpl() {
      fallbackCalls += 1;
      throw new Error('secret cold detail D:\\private\\cold.bin');
    },
  }).route('/plugins/dsh-web-voice/whisper-realtime');
  const res = createResponse();

  await handler(createRequest({
    headers: validRealtimeHeaders({ 'x-dsh-voice-mode': 'final' }),
    body: Buffer.from([3, 0, 4, 0]),
  }), res);
  await res.finished;

  assert.equal(res.status, 503);
  assert.equal(fallbackCalls, 1);
  assert.deepEqual(parseJson(res), { error: '最终语音识别暂时不可用，请稍后重试' });
  assert.doesNotMatch(res.body.toString('utf8'), /secret|private|resident|cold|\.bin/i);
});

test('health preserves bridge fields and reports sanitized worker health', async () => {
  const manager = {
    health: () => ({
      status: 'error',
      restartCount: 1,
      pending: 2,
      lastError: 'D:\\private\\model\\secret.bin',
    }),
    close() {},
  };
  const handler = createHarness({ manager }).route('/plugins/dsh-web-voice/health');
  const res = createResponse();

  handler(createRequest({ method: 'GET' }), res);
  await res.finished;
  const health = parseJson(res);

  for (const field of [
    'ok',
    'edgeTtsBridge',
    'python',
    'fasterWhisperBridge',
    'fasterWhisperPython',
    'fasterWhisperModel',
  ]) {
    assert.equal(Object.hasOwn(health, field), true);
  }
  assert.deepEqual(health.fasterWhisperWorker, {
    status: 'error',
    restartCount: 1,
    pending: 2,
    lastError: '本地语音工作进程不可用',
  });
});

test('plugin disposal closes the resident worker manager', () => {
  let closeCalls = 0;
  const manager = {
    health: () => ({ status: 'idle', restartCount: 0, pending: 0, lastError: null }),
    close() {
      closeCalls += 1;
    },
  };
  const harness = createHarness({ manager });

  assert.equal(closeCalls, 0);
  assert.equal(harness.disposers.length, 1);
  harness.disposers[0]();
  assert.equal(closeCalls, 1);
});
