import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';

import * as core from '../src/client-core.js';

const clientSource = await readFile(
  new URL('../src/client.js', import.meta.url),
  'utf8',
);

const stylesSource = await readFile(
  new URL('../src/styles.css', import.meta.url),
  'utf8',
);

function waitForDomWork(window) {
  return new Promise((resolve) => window.setTimeout(resolve, 10));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

async function createMicrophoneHarness({
  value = '',
  selectionStart = value.length,
  selectionEnd = selectionStart,
  sampleRate = 16000,
  partialText = 'provisional text',
  finalText = 'final text',
  fakePartialTimeouts = false,
  onGetUserMedia,
  onFetch,
  trackInt16Allocations = false,
} = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>
    <section data-composer-card>
      <textarea></textarea>
      <div><button aria-label="发送">发送</button></div>
    </section>
  </body></html>`, {
    runScripts: 'outside-only',
    url: 'http://127.0.0.1:3080/',
  });
  const { window } = dom;
  const nativeSetTimeout = window.setTimeout.bind(window);
  const nativeClearTimeout = window.clearTimeout.bind(window);
  const partialTimeouts = new Map();
  let nextPartialTimeoutId = 1;
  if (fakePartialTimeouts) {
    window.setTimeout = (callback, delay, ...args) => {
      if (delay < 1000) return nativeSetTimeout(callback, delay, ...args);
      const id = nextPartialTimeoutId;
      nextPartialTimeoutId += 1;
      partialTimeouts.set(id, () => callback(...args));
      return id;
    };
    window.clearTimeout = (id) => {
      if (!partialTimeouts.delete(id)) nativeClearTimeout(id);
    };
  }
  const NativeInt16Array = window.Int16Array;
  let maxInt16Length = 0;
  if (trackInt16Allocations) {
    window.Int16Array = class TrackingInt16Array extends NativeInt16Array {
      constructor(...args) {
        super(...args);
        maxInt16Length = Math.max(maxInt16Length, this.length);
      }
    };
  }
  const requests = [];
  const order = [];
  const released = {
    contextClosed: 0,
    disconnects: 0,
    tracksStopped: 0,
  };
  const copied = [];
  let processor;
  let mediaCalls = 0;

  window.__DSH_EDGE_VOICE_CORE__ = core;
  Object.defineProperty(window.crypto, 'randomUUID', {
    configurable: true,
    value: () => 'session-test-1',
  });
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text) => { copied.push(text); } },
  });
  window.fetch = async (url, options = {}) => {
    const request = { url, options };
    requests.push(request);
    order.push(`fetch:${url}`);
    if (onFetch) {
      const response = await onFetch(request, requests);
      if (response) return response;
    }
    if (url === '/plugins/dsh-web-voice/whisper-prepare') {
      return jsonResponse({ ok: true, status: 'ready' });
    }
    if (url === '/plugins/dsh-web-voice/whisper-realtime') {
      const mode = options.headers['x-dsh-voice-mode'];
      return jsonResponse({
        sessionId: options.headers['x-dsh-voice-session'],
        sequence: Number(options.headers['x-dsh-voice-sequence']),
        mode,
        text: mode === 'partial' ? partialText : finalText,
      });
    }
    if (url === '/plugins/dsh-web-voice/whisper-stt') {
      return jsonResponse({ text: finalText });
    }
    return jsonResponse({ ok: true });
  };
  Object.defineProperty(window.navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: async () => {
        mediaCalls += 1;
        order.push('getUserMedia');
        const stream = {
          getTracks: () => [{
            stop() { released.tracksStopped += 1; },
          }],
        };
        return onGetUserMedia ? onGetUserMedia(stream) : stream;
      },
    },
  });

  function audioNode() {
    return {
      connect() {},
      disconnect() { released.disconnects += 1; },
      onaudioprocess: null,
    };
  }
  window.AudioContext = class FakeAudioContext {
    constructor() {
      this.sampleRate = sampleRate;
      this.destination = audioNode();
    }
    createScriptProcessor() { processor = audioNode(); return processor; }
    createMediaStreamSource() { return audioNode(); }
    createGain() { return { ...audioNode(), gain: { value: 1 } }; }
    close() { released.contextClosed += 1; }
  };

  window.eval(clientSource);
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  await waitForDomWork(window);
  const textarea = window.document.querySelector('textarea');
  textarea.value = value;
  textarea.setSelectionRange(selectionStart, selectionEnd);
  const microphone = window.document.querySelector('[data-dsh-edge-mic]');

  return {
    copied,
    dom,
    get mediaCalls() { return mediaCalls; },
    get maxInt16Length() { return maxInt16Length; },
    microphone,
    order,
    released,
    requests,
    textarea,
    window,
    async start() {
      microphone.click();
      await waitForDomWork(window);
    },
    emitOutputSamples(length, amplitude = 0.1) {
      assert.ok(processor && processor.onaudioprocess, 'audio capture must be ready');
      const inputLength = Math.round(length * sampleRate / 16000);
      const samples = Float32Array.from({ length: inputLength }, (_, index) => (
        index % 2 === 0 ? amplitude : -amplitude
      ));
      processor.onaudioprocess({
        inputBuffer: { getChannelData: () => samples },
      });
    },
    async flush() {
      await waitForDomWork(window);
    },
    async advancePartialTimeouts() {
      const callbacks = [...partialTimeouts.values()];
      partialTimeouts.clear();
      callbacks.forEach((callback) => callback());
      await waitForDomWork(window);
    },
    async stop() {
      microphone.click();
      await waitForDomWork(window);
    },
  };
}

test('adds one composer microphone and one read button per assistant response', async () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <section data-chat-flow-key="assistant-step" data-dsh-message-key="turn-1">
      <div class="answer">这是一条回答。<pre>const secret = 1;</pre></div>
      <div class="actions">
        <button type="button" aria-label="复制">复制</button>
        <button type="button" aria-label="好的回答">好</button>
        <button type="button" aria-label="有问题的回答">差</button>
      </div>
    </section>
    <section data-composer-card>
      <textarea></textarea>
      <div class="composer-actions"><button aria-label="发送">发送</button></div>
    </section>
  </body></html>`, {
    runScripts: 'outside-only',
    url: 'http://127.0.0.1:3080/',
  });

  const { window } = dom;
  window.__DSH_EDGE_VOICE_CORE__ = core;
  const requests = [];
  const played = [];
  window.fetch = async (url, options) => {
    requests.push({ url, options });
    return {
      ok: true,
      blob: async () => new window.Blob(['ID3audio'], { type: 'audio/mpeg' }),
    };
  };
  window.URL.createObjectURL = () => 'blob:test-audio';
  window.URL.revokeObjectURL = () => {};
  window.Audio = class FakeAudio {
    constructor(src) {
      this.src = src;
      this.paused = true;
    }
    async play() {
      this.paused = false;
      played.push(this);
    }
    pause() {
      this.paused = true;
    }
    load() {
      this.loaded = true;
    }
  };

  window.eval(clientSource);
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  await waitForDomWork(window);

  assert.equal(window.document.querySelectorAll('[data-dsh-edge-mic]').length, 1);
  assert.equal(window.document.querySelectorAll('[data-dsh-edge-read]').length, 1);

  window.document.body.append(window.document.createElement('span'));
  await waitForDomWork(window);
  assert.equal(window.document.querySelectorAll('[data-dsh-edge-mic]').length, 1);
  assert.equal(window.document.querySelectorAll('[data-dsh-edge-read]').length, 1);

  window.document.querySelector('[data-dsh-edge-read]').click();
  await waitForDomWork(window);

  assert.equal(requests.length, 0);
  const audioUrl = new URL(played[0].src, 'http://127.0.0.1:3080');
  assert.equal(audioUrl.pathname, '/plugins/dsh-web-voice/tts');
  assert.equal(audioUrl.searchParams.get('text'), '这是一条回答。');
  assert.equal(played[0].playbackRate, 1.25);
});

test('adds a read button to an icon-only Harness action row without aria labels', async () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <section data-chat-flow-key="assistant-step">
      <div class="answer">图标操作栏也要能朗读。</div>
      <div class="p-xYUq_actions osXY9a_actions">
        <button type="button">复制</button><button type="button">好</button><button type="button">差</button>
      </div>
    </section>
    <section data-composer-card><textarea></textarea><div><button aria-label="发送">发送</button></div></section>
  </body></html>`, { runScripts: 'outside-only', url: 'http://127.0.0.1:3080/' });
  const { window } = dom;
  window.__DSH_EDGE_VOICE_CORE__ = core;
  window.eval(clientSource);
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  await waitForDomWork(window);
  assert.equal(window.document.querySelectorAll('[data-dsh-edge-read]').length, 1);
});

test('adds a read button to the separate turn-tail used by current Harness', async () => {
  const dom = new JSDOM(`<!doctype html><html><head>
    <style>.osXY9a_actions > button:last-child { margin-left: auto; }</style>
    <style>${stylesSource}</style>
  </head><body>
    <div data-chat-flow>
      <div data-chat-flow-key="14:assistant-step4:3" data-chat-flow-kind="assistant-step">
        <div class="answer">这是当前 Harness 的回答。</div>
      </div>
      <div data-chat-flow-key="9:turn-tail4" data-chat-flow-kind="turn-tail">
        <div class="osXY9a_root">
          <div class="p-xYUq_actions osXY9a_actions">
            <button aria-label="复制"></button>
            <button aria-label="好的回答"></button>
            <button aria-label="有问题的回答"></button>
            <button aria-label="在新对话中分支"></button>
            <span data-action-row-trailing-item></span>
          </div>
          <div class="p-xYUq_actions osXY9a_actions">用时 20 秒</div>
        </div>
      </div>
    </div>
    <section data-composer-card><textarea></textarea><div><button aria-label="发送">发送</button></div></section>
  </body></html>`, { runScripts: 'outside-only', url: 'http://127.0.0.1:3080/' });
  const { window } = dom;
  window.__DSH_EDGE_VOICE_CORE__ = core;
  window.eval(clientSource);
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  await waitForDomWork(window);

  const tail = window.document.querySelector('[data-chat-flow-kind="turn-tail"]');
  const readButton = tail.querySelector('[data-dsh-edge-read]');
  const branchButton = tail.querySelector('button[aria-label="在新对话中分支"]');
  assert.equal(tail.querySelectorAll('[data-dsh-edge-read]').length, 1);
  assert.equal(branchButton.nextElementSibling, readButton);
  assert.equal(window.getComputedStyle(readButton).marginLeft, '0px');
});

test('starts a long answer with a short chunk and prefetches the next chunk', async () => {
  const longText = `${'第一句。'.repeat(900)}最后一句。`;
  const dom = new JSDOM(`<!doctype html><html><body>
    <section data-chat-flow-key="assistant-step">
      <div class="answer">${longText}</div>
      <div class="actions"><button type="button" aria-label="复制">复制</button></div>
    </section>
    <section data-composer-card><textarea></textarea><div><button aria-label="发送">发送</button></div></section>
  </body></html>`, { runScripts: 'outside-only', url: 'http://127.0.0.1:3080/' });

  const { window } = dom;
  window.__DSH_EDGE_VOICE_CORE__ = core;
  const requests = [];
  const audios = [];
  window.fetch = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, blob: async () => new window.Blob(['ID3audio'], { type: 'audio/mpeg' }) };
  };
  let urlNumber = 0;
  window.URL.createObjectURL = () => `blob:chunk-${++urlNumber}`;
  window.URL.revokeObjectURL = () => {};
  window.Audio = class FakeAudio {
    constructor(src) { this.src = src; this.paused = true; audios.push(this); }
    async play() { this.paused = false; }
    pause() { this.paused = true; }
    load() { this.loaded = true; }
  };

  window.eval(clientSource);
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  await waitForDomWork(window);
  const button = window.document.querySelector('[data-dsh-edge-read]');
  button.click();
  await waitForDomWork(window);

  assert.equal(requests.length, 0);
  assert.ok(audios.length >= 2);
  const firstAudioUrl = new URL(audios[0].src, 'http://127.0.0.1:3080');
  assert.ok(firstAudioUrl.searchParams.get('text').length <= 200);
  assert.equal(audios[1].loaded, true);
  assert.equal(button.getAttribute('data-state'), 'playing');

  audios[0].onended();
  await waitForDomWork(window);
  assert.equal(audios[1].paused, false);

  button.click();
  assert.equal(button.getAttribute('data-state'), 'idle');
  assert.equal(audios[1].paused, true);
});

test('prepares the local model before requesting the microphone or accepting audio', async () => {
  const prepare = deferred();
  const harness = await createMicrophoneHarness({
    onFetch(request) {
      if (request.url === '/plugins/dsh-web-voice/whisper-prepare') return prepare.promise;
      return undefined;
    },
  });

  await harness.start();
  assert.deepEqual(harness.order, [
    'fetch:/plugins/dsh-web-voice/whisper-prepare',
  ]);
  assert.equal(harness.mediaCalls, 0);
  assert.equal(
    harness.window.document.querySelector('[data-dsh-edge-status]').textContent,
    '正在加载本地语音模型…',
  );

  prepare.resolve(jsonResponse({ ok: true, status: 'ready' }));
  await harness.flush();
  assert.equal(harness.mediaCalls, 1);
  assert.deepEqual(harness.order.slice(0, 2), [
    'fetch:/plugins/dsh-web-voice/whisper-prepare',
    'getUserMedia',
  ]);
});

test('sends the first partial only after 16,000 downsampled samples', async () => {
  const harness = await createMicrophoneHarness({ sampleRate: 48000 });
  await harness.start();

  harness.emitOutputSamples(15999);
  await harness.flush();
  assert.equal(
    harness.requests.filter((request) => request.options.headers?.['x-dsh-voice-mode'] === 'partial').length,
    0,
  );

  harness.emitOutputSamples(1);
  await harness.flush();
  const partials = harness.requests.filter(
    (request) => request.options.headers?.['x-dsh-voice-mode'] === 'partial',
  );
  assert.equal(partials.length, 1);
  assert.equal(partials[0].options.body.byteLength, 32000);
  assert.equal(partials[0].options.headers['x-dsh-voice-session'], 'session-test-1');
  assert.equal(partials[0].options.headers['x-dsh-voice-sequence'], '1');
});

test('keeps one partial in flight and replaces its queued snapshot with the latest audio', async () => {
  const firstPartial = deferred();
  let partialCalls = 0;
  const harness = await createMicrophoneHarness({
    onFetch(request) {
      if (request.options.headers?.['x-dsh-voice-mode'] !== 'partial') return undefined;
      partialCalls += 1;
      return partialCalls === 1 ? firstPartial.promise : undefined;
    },
  });
  await harness.start();

  harness.emitOutputSamples(16000);
  harness.emitOutputSamples(16000);
  harness.emitOutputSamples(16000);
  await harness.flush();
  assert.equal(partialCalls, 1);

  firstPartial.resolve(jsonResponse({
    sessionId: 'session-test-1', sequence: 1, mode: 'partial', text: 'first',
  }));
  await harness.flush();
  const partials = harness.requests.filter(
    (request) => request.options.headers?.['x-dsh-voice-mode'] === 'partial',
  );
  assert.equal(partialCalls, 2);
  assert.equal(partials[1].options.body.byteLength, 3 * 16000 * 2);
});

test('dispatches newer queued audio immediately after an active partial returns HTTP 500', async () => {
  const activePartial = deferred();
  let partialCalls = 0;
  const harness = await createMicrophoneHarness({
    onFetch(request) {
      if (request.options.headers?.['x-dsh-voice-mode'] !== 'partial') return undefined;
      partialCalls += 1;
      return partialCalls === 1 ? activePartial.promise : undefined;
    },
  });
  await harness.start();

  harness.emitOutputSamples(16000);
  harness.emitOutputSamples(16000);
  await harness.flush();
  assert.equal(partialCalls, 1);

  activePartial.resolve(jsonResponse({ error: 'temporary failure' }, 500));
  await harness.flush();

  const partials = harness.requests.filter(
    (request) => request.options.headers?.['x-dsh-voice-mode'] === 'partial',
  );
  assert.equal(partialCalls, 2);
  assert.equal(partials[1].options.body.byteLength, 2 * 16000 * 2);
});

test('dispatches newer queued audio immediately after an empty successful partial', async () => {
  const activePartial = deferred();
  let partialCalls = 0;
  const harness = await createMicrophoneHarness({
    onFetch(request) {
      if (request.options.headers?.['x-dsh-voice-mode'] !== 'partial') return undefined;
      partialCalls += 1;
      return partialCalls === 1 ? activePartial.promise : undefined;
    },
  });
  await harness.start();

  harness.emitOutputSamples(16000);
  harness.emitOutputSamples(16000);
  await harness.flush();
  activePartial.resolve(jsonResponse({
    sessionId: 'session-test-1', sequence: 1, mode: 'partial', text: '',
  }));
  await harness.flush();

  assert.equal(partialCalls, 2);
});

test('dispatches newer queued audio after a network exception or stale partial response', async (t) => {
  for (const settlement of ['network exception', 'stale response']) {
    await t.test(settlement, async () => {
      const activePartial = deferred();
      let partialCalls = 0;
      const harness = await createMicrophoneHarness({
        onFetch(request) {
          if (request.options.headers?.['x-dsh-voice-mode'] !== 'partial') return undefined;
          partialCalls += 1;
          return partialCalls === 1 ? activePartial.promise : undefined;
        },
      });
      await harness.start();
      harness.emitOutputSamples(16000);
      harness.emitOutputSamples(16000);
      await harness.flush();

      if (settlement === 'network exception') {
        activePartial.reject(new Error('network unavailable'));
      } else {
        activePartial.resolve(jsonResponse({
          sessionId: 'session-test-1', sequence: 0, mode: 'partial', text: 'stale',
        }));
      }
      await harness.flush();
      assert.equal(partialCalls, 2);
    });
  }
});

test('uses one distinct capped catch-up after repeated ordinary failures without looping', async (t) => {
  for (const settlement of ['HTTP failure', 'empty response']) {
    await t.test(settlement, async () => {
      const activePartial = deferred();
      const catchUpPartial = deferred();
      const unexpectedThirdPartial = deferred();
      let partialCalls = 0;
      const harness = await createMicrophoneHarness({
        onFetch(request) {
          if (request.options.headers?.['x-dsh-voice-mode'] !== 'partial') return undefined;
          partialCalls += 1;
          if (partialCalls === 1) return activePartial.promise;
          if (partialCalls === 2) return catchUpPartial.promise;
          return unexpectedThirdPartial.promise;
        },
      });
      await harness.start();

      for (let second = 1; second < 30; second += 1) {
        harness.emitOutputSamples(16000, 0.001 + second * 0.0005);
      }
      harness.emitOutputSamples(16000, 0.3);
      await harness.flush();
      assert.equal(partialCalls, 1);

      for (let second = 31; second <= 42; second += 1) {
        harness.emitOutputSamples(16000, 0.1 + second / 100);
      }
      await harness.flush();
      assert.equal(partialCalls, 1);

      const settleOrdinaryFailure = (pending, sequence) => {
        if (settlement === 'HTTP failure') {
          pending.resolve(jsonResponse({ error: 'temporary failure' }, 500));
          return;
        }
        pending.resolve(jsonResponse({
          sessionId: 'session-test-1', sequence, mode: 'partial', text: '',
        }));
      };

      settleOrdinaryFailure(activePartial, 1);
      await harness.flush();
      assert.equal(partialCalls, 2);

      const partials = harness.requests.filter(
        (request) => request.options.headers?.['x-dsh-voice-mode'] === 'partial',
      );
      assert.ok(partials.every(
        (request) => request.options.body.byteLength <= 30 * 16000 * 2,
      ));
      const firstWindow = new Int16Array(partials[0].options.body);
      const catchUpWindow = new Int16Array(partials[1].options.body);
      assert.equal(firstWindow.length, 30 * 16000);
      assert.equal(catchUpWindow.length, 30 * 16000);
      assert.ok(
        Math.abs(catchUpWindow[0] / 32767 - 0.0075) < 0.001,
        'catch-up must start at second 13 for the maximum 18-second overlap',
      );
      assert.ok(
        Math.abs(catchUpWindow[29 * 16000] / 32767 - 0.52) < 0.001,
        'catch-up must include the newest queued second 42',
      );

      settleOrdinaryFailure(catchUpPartial, 2);
      await harness.flush();
      await harness.flush();
      assert.equal(partialCalls, 2);
    });
  }
});

test('does not retry a non-timeout partial failure when no newer audio is queued', async () => {
  let partialCalls = 0;
  const harness = await createMicrophoneHarness({
    onFetch(request) {
      if (request.options.headers?.['x-dsh-voice-mode'] !== 'partial') return undefined;
      partialCalls += 1;
      return jsonResponse({ error: 'temporary failure' }, 500);
    },
  });
  await harness.start();

  harness.emitOutputSamples(16000);
  await harness.flush();
  await harness.flush();

  assert.equal(partialCalls, 1);
});

test('renders provisional text inside the original selection and dispatches input and change', async () => {
  const harness = await createMicrophoneHarness({
    value: 'before OLD after',
    selectionStart: 7,
    selectionEnd: 10,
    partialText: 'spoken',
  });
  let inputEvents = 0;
  let changeEvents = 0;
  harness.textarea.addEventListener('input', () => { inputEvents += 1; });
  harness.textarea.addEventListener('change', () => { changeEvents += 1; });
  await harness.start();

  harness.emitOutputSamples(16000);
  await harness.flush();

  assert.equal(harness.textarea.value, 'before spoken after');
  assert.equal(inputEvents, 1);
  assert.equal(changeEvents, 1);
});

test('rejects a stale partial response instead of overwriting newer text', async () => {
  let partialCalls = 0;
  const harness = await createMicrophoneHarness({
    onFetch(request) {
      if (request.options.headers?.['x-dsh-voice-mode'] !== 'partial') return undefined;
      partialCalls += 1;
      return jsonResponse({
        sessionId: 'session-test-1',
        sequence: 1,
        mode: 'partial',
        text: partialCalls === 1 ? 'newer text' : 'stale text',
      });
    },
  });
  await harness.start();

  harness.emitOutputSamples(16000);
  await harness.flush();
  assert.equal(harness.textarea.value, 'newer text');
  harness.emitOutputSamples(16000);
  await harness.flush();

  assert.equal(partialCalls, 2);
  assert.equal(harness.textarea.value, 'newer text');
});

test('stopping sends one authoritative final request with every retained PCM sample', async () => {
  const latePartial = deferred();
  const harness = await createMicrophoneHarness({
    finalText: 'authoritative result',
    onFetch(request) {
      if (request.options.headers?.['x-dsh-voice-mode'] === 'partial') return latePartial.promise;
      return undefined;
    },
  });
  await harness.start();
  harness.emitOutputSamples(16000);
  harness.emitOutputSamples(8000);

  await harness.stop();
  const finals = harness.requests.filter(
    (request) => request.options.headers?.['x-dsh-voice-mode'] === 'final',
  );
  assert.equal(finals.length, 1);
  assert.equal(finals[0].options.body.byteLength, 24000 * 2);
  assert.equal(harness.textarea.value, 'authoritative result');
  assert.equal(harness.released.tracksStopped, 1);
  assert.equal(harness.released.contextClosed, 1);
  assert.ok(harness.released.disconnects >= 3);

  latePartial.resolve(jsonResponse({
    sessionId: 'session-test-1', sequence: 99, mode: 'partial', text: 'late overwrite',
  }));
  await harness.flush();
  assert.equal(harness.textarea.value, 'authoritative result');
});

test('stopping while microphone permission is pending releases the late media stream', async () => {
  const media = deferred();
  const harness = await createMicrophoneHarness({
    onGetUserMedia: () => media.promise,
  });
  await harness.start();
  assert.equal(harness.mediaCalls, 1);

  await harness.stop();
  media.resolve({
    getTracks: () => [{ stop() { harness.released.tracksStopped += 1; } }],
  });
  await harness.flush();

  assert.equal(harness.released.tracksStopped, 1);
  assert.equal(harness.released.contextClosed, 0);
});

test('falls back to legacy STT exactly once when the realtime final route is absent', async () => {
  const harness = await createMicrophoneHarness({
    finalText: 'legacy result',
    onFetch(request) {
      if (request.options.headers?.['x-dsh-voice-mode'] === 'final') {
        return jsonResponse({ error: 'not found' }, 404);
      }
      return undefined;
    },
  });
  await harness.start();
  harness.emitOutputSamples(4000);
  await harness.stop();

  const final = harness.requests.find(
    (request) => request.options.headers?.['x-dsh-voice-mode'] === 'final',
  );
  const legacy = harness.requests.filter(
    (request) => request.url === '/plugins/dsh-web-voice/whisper-stt',
  );
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0].options.body.byteLength, final.options.body.byteLength);
  assert.equal(harness.textarea.value, 'legacy result');
});

test('does not duplicate the server cold fallback after a realtime final 503', async () => {
  const harness = await createMicrophoneHarness({
    onFetch(request) {
      if (request.options.headers?.['x-dsh-voice-mode'] === 'final') {
        return jsonResponse({ error: 'server already attempted cold fallback' }, 503);
      }
      return undefined;
    },
  });
  await harness.start();
  harness.emitOutputSamples(4000);
  await harness.stop();

  assert.equal(
    harness.requests.filter((request) => request.url === '/plugins/dsh-web-voice/whisper-stt').length,
    0,
  );
  assert.match(
    harness.window.document.querySelector('[data-dsh-edge-status]').textContent,
    /server already attempted cold fallback/,
  );
});

test('freezes textbox writes after an active transcript edit and exposes final text with copy', async () => {
  const harness = await createMicrophoneHarness({
    partialText: 'draft result',
    finalText: 'final result',
  });
  let alertCalls = 0;
  harness.window.alert = () => { alertCalls += 1; };
  await harness.start();
  harness.emitOutputSamples(16000);
  await harness.flush();
  assert.equal(harness.textarea.value, 'draft result');

  harness.textarea.value = 'my manual replacement';
  harness.textarea.dispatchEvent(new harness.window.Event('input', { bubbles: true }));
  harness.emitOutputSamples(16000);
  await harness.flush();
  await harness.stop();

  assert.equal(harness.textarea.value, 'my manual replacement');
  const status = harness.window.document.querySelector('[data-dsh-edge-status]');
  assert.match(status.textContent, /final result/);
  const copy = status.querySelector('[data-dsh-edge-copy-transcript]');
  assert.ok(copy);
  copy.click();
  await harness.flush();
  assert.deepEqual(harness.copied, ['final result']);
  assert.equal(alertCalls, 0);
});

test('preserves a manual edit made while final transcription is pending', async () => {
  const finalResponse = deferred();
  const harness = await createMicrophoneHarness({
    onFetch(request) {
      if (request.options.headers?.['x-dsh-voice-mode'] === 'final') {
        return finalResponse.promise;
      }
      return undefined;
    },
  });
  await harness.start();
  harness.emitOutputSamples(4000);
  await harness.stop();

  harness.textarea.value = 'typed while final was pending';
  harness.textarea.dispatchEvent(new harness.window.Event('input', { bubbles: true }));
  finalResponse.resolve(jsonResponse({
    sessionId: 'session-test-1', sequence: 1, mode: 'final', text: 'delayed final',
  }));
  await harness.flush();

  assert.equal(harness.textarea.value, 'typed while final was pending');
  const status = harness.window.document.querySelector('[data-dsh-edge-status]');
  assert.match(status.textContent, /delayed final/);
  const copy = status.querySelector('[data-dsh-edge-copy-transcript]');
  assert.ok(copy);
  copy.click();
  await harness.flush();
  assert.deepEqual(harness.copied, ['delayed final']);
});

test('reconciles manual edits outside the transcript range and preserves them through final text', async () => {
  let partialCalls = 0;
  const harness = await createMicrophoneHarness({
    value: 'Start OLD End',
    selectionStart: 6,
    selectionEnd: 9,
    finalText: 'authoritative',
    onFetch(request) {
      if (request.options.headers?.['x-dsh-voice-mode'] !== 'partial') return undefined;
      partialCalls += 1;
      return jsonResponse({
        sessionId: 'session-test-1',
        sequence: Number(request.options.headers['x-dsh-voice-sequence']),
        mode: 'partial',
        text: partialCalls === 1 ? 'draft one' : 'draft two',
      });
    },
  });
  await harness.start();
  harness.emitOutputSamples(16000);
  await harness.flush();
  assert.equal(harness.textarea.value, 'Start draft one End');

  harness.textarea.value = 'USER Start draft one End tail';
  harness.textarea.dispatchEvent(new harness.window.Event('input', { bubbles: true }));
  harness.emitOutputSamples(16000);
  await harness.flush();
  assert.equal(harness.textarea.value, 'USER Start draft two End tail');

  await harness.stop();
  assert.equal(harness.textarea.value, 'USER Start authoritative End tail');
});

test('continues recognition after an anchored outside edit before the first partial', async () => {
  const harness = await createMicrophoneHarness({
    value: 'Start  End',
    selectionStart: 6,
    selectionEnd: 6,
    partialText: 'spoken',
  });
  await harness.start();

  harness.textarea.value = 'USER Start  End tail';
  harness.textarea.dispatchEvent(new harness.window.Event('input', { bubbles: true }));
  harness.emitOutputSamples(16000);
  await harness.flush();

  assert.equal(harness.textarea.value, 'USER Start spoken End tail');
});

test('rolls a 31-second partial window and merges the next result with confirmed text', async () => {
  let partialCalls = 0;
  const harness = await createMicrophoneHarness({
    onFetch(request) {
      if (request.options.headers?.['x-dsh-voice-mode'] !== 'partial') return undefined;
      partialCalls += 1;
      return jsonResponse({
        sessionId: 'session-test-1',
        sequence: Number(request.options.headers['x-dsh-voice-sequence']),
        mode: 'partial',
        text: partialCalls <= 30 ? 'confirmed segment' : 'segment continued',
      });
    },
  });
  await harness.start();

  for (let second = 0; second < 30; second += 1) {
    harness.emitOutputSamples(16000);
    await harness.flush();
  }
  assert.equal(partialCalls, 30);
  assert.equal(harness.textarea.value, 'confirmed segment');

  harness.emitOutputSamples(16000);
  await harness.flush();
  let partials = harness.requests.filter(
    (request) => request.options.headers?.['x-dsh-voice-mode'] === 'partial',
  );
  assert.equal(partialCalls, 31);
  assert.equal(partials.at(-1).options.body.byteLength, 11 * 16000 * 2);
  assert.equal(harness.textarea.value, 'confirmed segment continued');

  harness.emitOutputSamples(16000);
  await harness.flush();
  partials = harness.requests.filter(
    (request) => request.options.headers?.['x-dsh-voice-mode'] === 'partial',
  );
  assert.equal(partialCalls, 32);
  assert.equal(partials.at(-1).options.body.byteLength, 12 * 16000 * 2);
  assert.equal(harness.textarea.value, 'confirmed segment continued');
});

test('promotes a slow old-window partial before committing the rolling prefix', async () => {
  const oldWindow = deferred();
  let partialCalls = 0;
  const harness = await createMicrophoneHarness({
    onFetch(request) {
      if (request.options.headers?.['x-dsh-voice-mode'] !== 'partial') return undefined;
      partialCalls += 1;
      if (partialCalls === 29) return oldWindow.promise;
      const samples = request.options.body.byteLength / 2;
      return jsonResponse({
        sessionId: 'session-test-1',
        sequence: Number(request.options.headers['x-dsh-voice-sequence']),
        mode: 'partial',
        text: partialCalls < 29
          ? 'earlier'
          : samples === 30 * 16000 ? 'earlier critical' : 'continued',
      });
    },
  });
  await harness.start();

  for (let second = 0; second < 29; second += 1) {
    harness.emitOutputSamples(16000);
    await harness.flush();
  }
  assert.equal(partialCalls, 29);
  assert.equal(harness.textarea.value, 'earlier');

  harness.emitOutputSamples(16000);
  harness.emitOutputSamples(16000);
  harness.emitOutputSamples(16000);
  await harness.flush();
  assert.equal(partialCalls, 29);

  oldWindow.resolve(jsonResponse({
    sessionId: 'session-test-1', sequence: 29, mode: 'partial', text: 'earlier almost',
  }));
  await harness.flush();

  assert.equal(partialCalls, 31);
  const partials = harness.requests.filter(
    (request) => request.options.headers?.['x-dsh-voice-mode'] === 'partial',
  );
  assert.equal(partials.at(-2).options.body.byteLength, 30 * 16000 * 2);
  assert.equal(partials.at(-1).options.body.byteLength, 12 * 16000 * 2);
  assert.equal(harness.textarea.value, 'earlier critical continued');
});

test('recalculates catch-up audio after twelve seconds arrive behind a slow partial', async () => {
  const slowWindow = deferred();
  let partialCalls = 0;
  const harness = await createMicrophoneHarness({
    onFetch(request) {
      if (request.options.headers?.['x-dsh-voice-mode'] !== 'partial') return undefined;
      partialCalls += 1;
      if (partialCalls === 30) return slowWindow.promise;
      return jsonResponse({
        sessionId: 'session-test-1',
        sequence: Number(request.options.headers['x-dsh-voice-sequence']),
        mode: 'partial',
        text: `through request ${partialCalls}`,
      });
    },
  });
  await harness.start();

  for (let second = 1; second <= 30; second += 1) {
    harness.emitOutputSamples(16000, 0.1 + second / 100);
    await harness.flush();
  }
  assert.equal(partialCalls, 30);

  for (let second = 31; second <= 42; second += 1) {
    harness.emitOutputSamples(16000, 0.1 + second / 100);
  }
  await harness.flush();
  assert.equal(partialCalls, 30);

  slowWindow.resolve(jsonResponse({
    sessionId: 'session-test-1',
    sequence: 30,
    mode: 'partial',
    text: 'speech through second thirty',
  }));
  await harness.flush();

  const partials = harness.requests.filter(
    (request) => request.options.headers?.['x-dsh-voice-mode'] === 'partial',
  );
  assert.equal(partialCalls, 31);
  assert.ok(partials.every((request) => request.options.body.byteLength <= 30 * 16000 * 2));
  const catchUp = new Int16Array(partials.at(-1).options.body);
  assert.equal(catchUp.length, 22 * 16000);
  assert.ok(Math.abs(catchUp[0] / 32767 - 0.31) < 0.001, 'catch-up must begin at second 21');
  assert.ok(
    Math.abs(catchUp[21 * 16000] / 32767 - 0.52) < 0.001,
    'catch-up must include second 42',
  );
});

test('times out a hung partial and keeps hot and queued work bounded while catching up', async () => {
  let partialCalls = 0;
  const harness = await createMicrophoneHarness({
    fakePartialTimeouts: true,
    trackInt16Allocations: true,
    onFetch(request) {
      if (request.options.headers?.['x-dsh-voice-mode'] !== 'partial') return undefined;
      partialCalls += 1;
      if (partialCalls === 1) {
        return new Promise((_resolve, reject) => {
          request.options.signal?.addEventListener('abort', () => {
            const failure = new Error('partial timed out');
            failure.name = 'AbortError';
            reject(failure);
          }, { once: true });
        });
      }
      return jsonResponse({
        sessionId: 'session-test-1',
        sequence: Number(request.options.headers['x-dsh-voice-sequence']),
        mode: 'partial',
        text: `catch-up ${partialCalls}`,
      });
    },
  });
  await harness.start();

  for (let second = 1; second <= 45; second += 1) {
    harness.emitOutputSamples(16000);
  }
  await harness.flush();
  assert.equal(partialCalls, 1);

  await harness.advancePartialTimeouts();
  const partials = harness.requests.filter(
    (request) => request.options.headers?.['x-dsh-voice-mode'] === 'partial',
  );
  assert.deepEqual({
    hotAllocationBounded: harness.maxInt16Length <= 30 * 16000,
    schedulingResumed: partialCalls >= 3,
  }, {
    hotAllocationBounded: true,
    schedulingResumed: true,
  });
  assert.ok(partials.every((request) => request.options.body.byteLength <= 30 * 16000 * 2));
  assert.equal(partials.at(-2).options.body.byteLength, 30 * 16000 * 2);
  assert.equal(partials.at(-1).options.body.byteLength, 25 * 16000 * 2);
});

test('does not send partial inference requests for silent audio', async () => {
  const harness = await createMicrophoneHarness();
  await harness.start();
  harness.emitOutputSamples(16000, 0);
  await harness.flush();

  assert.equal(
    harness.requests.filter(
      (request) => request.options.headers?.['x-dsh-voice-mode'] === 'partial',
    ).length,
    0,
  );
});

test('sends 16 kHz PCM to realtime faster-whisper and inserts mixed-language final text', async () => {
  const harness = await createMicrophoneHarness({
    sampleRate: 48000,
    finalText: '今天 test 一下 DeepSeek Harness',
  });
  await harness.start();
  harness.emitOutputSamples(3200);
  await harness.stop();

  const finalRequest = harness.requests.find(
    (request) => request.options.headers?.['x-dsh-voice-mode'] === 'final',
  );
  assert.equal(harness.textarea.value, '今天 test 一下 DeepSeek Harness');
  assert.ok(finalRequest);
  assert.equal(finalRequest.options.headers['content-type'], 'application/octet-stream');
  assert.equal(finalRequest.options.body.byteLength, 6400);
});

test('reports recorded audio when realtime faster-whisper returns no text', async () => {
  const diagnostics = [];
  const harness = await createMicrophoneHarness({
    sampleRate: 48000,
    onFetch(request) {
      if (request.url === '/plugins/dsh-web-voice/diagnostics') {
        diagnostics.push(JSON.parse(request.options.body));
        return jsonResponse({ ok: true });
      }
      if (request.options.headers?.['x-dsh-voice-mode'] === 'final') {
        return jsonResponse({
          sessionId: 'session-test-1', sequence: 1, mode: 'final', text: '',
        });
      }
      return undefined;
    },
  });
  await harness.start();
  harness.emitOutputSamples(3200);
  await harness.stop();
  await harness.flush();

  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].reason, 'no_recognition');
  assert.equal(diagnostics[0].audioCallbacks, 1);
  assert.equal(diagnostics[0].audioSamples, 9600);
  assert.ok(diagnostics[0].rms > 0.05);
  assert.ok(diagnostics[0].peak >= 0.1);
  assert.equal(diagnostics[0].sampleRate, 48000);
});
