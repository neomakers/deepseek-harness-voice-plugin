(function () {
  'use strict';

  if (window.__dshEdgeVoiceLoaded) return;
  window.__dshEdgeVoiceLoaded = true;

  var core = window.__DSH_EDGE_VOICE_CORE__;
  if (!core) return;

  var TTS_URL = '/plugins/dsh-web-voice/tts';
  var DIAGNOSTICS_URL = '/plugins/dsh-web-voice/diagnostics';
  var WHISPER_PREPARE_URL = '/plugins/dsh-web-voice/whisper-prepare';
  var WHISPER_REALTIME_URL = '/plugins/dsh-web-voice/whisper-realtime';
  var WHISPER_STT_URL = '/plugins/dsh-web-voice/whisper-stt';
  var PARTIAL_INTERVAL_SAMPLES = 16000;
  var PARTIAL_WINDOW_SAMPLES = 30 * 16000;
  var PARTIAL_OVERLAP_SAMPLES = 10 * 16000;
  var PARTIAL_TIMEOUT_MS = 15000;
  var PARTIAL_SPEECH_PEAK = 0.02;
  var MAX_FINAL_SAMPLES = 8 * 1024 * 1024 / 2;
  var VOICE = 'zh-CN-XiaoxiaoNeural';
  var recording = null;
  var playing = null;
  var messageCounter = 0;
  var reconcileQueued = false;

  function composerCard() {
    var cards = document.querySelectorAll('[data-composer-card]');
    if (cards.length) return cards[cards.length - 1];
    var textarea = document.querySelector('textarea');
    return textarea ? textarea.parentElement : null;
  }

  function composerTextarea(card) {
    return card ? card.querySelector('textarea') : null;
  }

  function statusElement() {
    var card = composerCard();
    if (!card) return null;
    var status = card.querySelector('[data-dsh-edge-status]');
    if (!status) {
      status = document.createElement('span');
      status.setAttribute('data-dsh-edge-status', '');
      card.appendChild(status);
    }
    return status;
  }

  function setStatus(text, isError) {
    var status = statusElement();
    if (!status) return;
    status.textContent = text || '';
    status.setAttribute('data-error', isError ? 'true' : 'false');
  }

  function setTranscriptStatus(label, text, isError) {
    var status = statusElement();
    if (!status) return;
    status.textContent = label + text;
    status.setAttribute('data-error', isError ? 'true' : 'false');
    var copy = document.createElement('button');
    copy.type = 'button';
    copy.textContent = '复制文字';
    copy.setAttribute('data-dsh-edge-copy-transcript', '');
    copy.addEventListener('click', function () {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') return;
      navigator.clipboard.writeText(text).then(function () {
        copy.textContent = '已复制';
      }).catch(function () {
        copy.textContent = '复制失败';
      });
    });
    status.appendChild(document.createTextNode(' '));
    status.appendChild(copy);
  }

  function nativeSetText(textarea, text) {
    var descriptor = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value'
    );
    if (descriptor && descriptor.set) descriptor.set.call(textarea, text);
    else textarea.value = text;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    textarea.dispatchEvent(new Event('change', { bubbles: true }));
    textarea.focus();
  }

  function stopRecordingCapture(state) {
    if (!state) return;
    if (state.processor) {
      try { state.processor.disconnect(); } catch (_error) {}
      state.processor.onaudioprocess = null;
      state.processor = null;
    }
    if (state.source) {
      try { state.source.disconnect(); } catch (_error) {}
      state.source = null;
    }
    if (state.gain) {
      try { state.gain.disconnect(); } catch (_error) {}
      state.gain = null;
    }
    if (state.stream) {
      state.stream.getTracks().forEach(function (track) { track.stop(); });
      state.stream = null;
    }
    if (state.audioContext) {
      try { state.audioContext.close(); } catch (_error) {}
      state.audioContext = null;
    }
  }

  function downsampleTo16k(input, inputRate) {
    if (inputRate === 16000) return new Float32Array(input);
    var ratio = inputRate / 16000;
    var outputLength = Math.max(1, Math.floor(input.length / ratio));
    var output = new Float32Array(outputLength);
    for (var outputIndex = 0; outputIndex < outputLength; outputIndex += 1) {
      var start = Math.floor(outputIndex * ratio);
      var end = Math.min(input.length, Math.floor((outputIndex + 1) * ratio));
      var sum = 0;
      for (var inputIndex = start; inputIndex < end; inputIndex += 1) sum += input[inputIndex];
      output[outputIndex] = end > start ? sum / (end - start) : input[start] || 0;
    }
    return output;
  }

  function floatToPcm16(samples) {
    var pcm = new Int16Array(samples.length);
    for (var index = 0; index < samples.length; index += 1) {
      var sample = Math.max(-1, Math.min(1, samples[index]));
      pcm[index] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
    }
    return pcm;
  }

  function concatPcm(chunks) {
    var sampleCount = chunks.reduce(function (total, chunk) { return total + chunk.length; }, 0);
    var pcm = new Int16Array(sampleCount);
    var offset = 0;
    chunks.forEach(function (chunk) {
      pcm.set(chunk, offset);
      offset += chunk.length;
    });
    return pcm;
  }

  function exactPcmBuffer(pcm) {
    return pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength);
  }

  function recognitionDiagnostics(state, text, error) {
    var sampleCount = state.audioSamples || 0;
    var rms = sampleCount ? Math.sqrt(state.audioSumSquares / sampleCount) : 0;
    var reason = error ? 'capture_error'
      : text ? 'recognized'
      : !state.audioCallbacks ? 'no_audio_callbacks'
      : rms < 0.003 && state.audioPeak < 0.02 ? 'silent_audio'
      : 'no_recognition';
    return {
      reason: reason,
      audioCallbacks: state.audioCallbacks || 0,
      audioSamples: sampleCount,
      rms: Number(rms.toFixed(6)),
      peak: Number((state.audioPeak || 0).toFixed(6)),
      sampleRate: state.audioContext && state.audioContext.sampleRate || 0,
      partialEvents: state.partialEvents || 0,
      resultEvents: text ? 1 : 0,
      finalTextLength: text.length,
      partialTextLength: state.partialTextLength || 0,
      elapsedMs: Math.max(0, Date.now() - state.startedAt)
    };
  }

  function publishDiagnostics(details) {
    if (typeof fetch !== 'function') return;
    try {
      fetch(DIAGNOSTICS_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(details)
      }).catch(function () {});
    } catch (_error) {}
  }

  function emptyRecognitionMessage(details) {
    if (details.reason === 'no_audio_callbacks') {
      return '诊断：麦克风已授权，但浏览器没有产生音频回调';
    }
    if (details.reason === 'silent_audio') {
      return '诊断：收到了录音数据，但音量接近静音；请检查输入设备和系统音量';
    }
    return '诊断：已录到声音（RMS ' + details.rms + '），但本地中英混合模型没有返回文字';
  }

  async function responseJson(response) {
    try {
      return await response.json();
    } catch (_error) {
      return {};
    }
  }

  function normalizeRealtimeResult(result, metadata) {
    var value = result && typeof result === 'object' ? result : {};
    return {
      sessionId: Object.prototype.hasOwnProperty.call(value, 'sessionId')
        ? value.sessionId : metadata.sessionId,
      sequence: Object.prototype.hasOwnProperty.call(value, 'sequence')
        ? value.sequence : metadata.sequence,
      mode: Object.prototype.hasOwnProperty.call(value, 'mode')
        ? value.mode : metadata.mode,
      text: typeof value.text === 'string' ? value.text.trim() : ''
    };
  }

  function writeDictationValue(state) {
    if (!state.textarea || state.textarea.disabled || state.textarea.readOnly) {
      state.manualEdited = true;
      setStatus('当前输入框不可编辑；识别文字不会覆盖输入框', true);
      return;
    }
    state.applyingText = true;
    try {
      nativeSetText(state.textarea, core.renderDictationValue(state.dictationRange));
    } finally {
      state.applyingText = false;
    }
  }

  function applyRecognitionResult(state, rawResult, metadata, confirmedPrefix) {
    if (state.finalizing && metadata.mode === 'partial') return '';
    var result = normalizeRealtimeResult(rawResult, metadata);
    if (!result.text) return '';
    if (metadata.mode === 'partial' && confirmedPrefix) {
      result.text = core.mergeTranscriptPrefix(confirmedPrefix, result.text);
    }
    if (!core.shouldApplyTranscript(state.dictationRange, result)) return '';

    state.dictationRange = core.applyTranscriptToRange(state.dictationRange, result);
    state.appliedSequence = state.dictationRange.appliedSequence;
    if (metadata.mode === 'partial') {
      state.partialEvents += 1;
      state.partialTextLength = result.text.length;
    }
    if (state.manualEdited) {
      setTranscriptStatus(
        metadata.mode === 'final'
          ? '最终识别（未覆盖输入框）：'
          : '识别草稿（未覆盖输入框）：',
        result.text,
        false
      );
      return result.text;
    }
    writeDictationValue(state);
    if (metadata.mode === 'partial') setStatus('正在聆听：' + result.text.slice(-40));
    else setStatus('已输入：' + result.text.slice(0, 40));
    return result.text;
  }

  async function postRealtime(state, mode, pcm, signal) {
    state.sequence += 1;
    var metadata = {
      sessionId: state.sessionId,
      sequence: state.sequence,
      mode: mode
    };
    var options = {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-dsh-voice-session': metadata.sessionId,
        'x-dsh-voice-sequence': String(metadata.sequence),
        'x-dsh-voice-mode': metadata.mode
      },
      body: exactPcmBuffer(pcm)
    };
    if (signal) options.signal = signal;
    var response = await fetch(WHISPER_REALTIME_URL, options);
    return {
      response: response,
      result: await responseJson(response),
      metadata: metadata
    };
  }

  function retainedPcmSlice(state, startSamples, endSamples) {
    if (endSamples <= startSamples
        || endSamples - startSamples > PARTIAL_WINDOW_SAMPLES) return null;
    if (startSamples >= state.hotStartSamples && endSamples <= state.totalSamples) {
      return state.rollingPcm.slice(
        startSamples - state.hotStartSamples,
        endSamples - state.hotStartSamples
      );
    }
    if (endSamples > state.finalSampleCount) return null;
    var pcm = new Int16Array(endSamples - startSamples);
    var chunkStart = 0;
    state.allPcmChunks.some(function (chunk) {
      var chunkEnd = chunkStart + chunk.length;
      var copyStart = Math.max(startSamples, chunkStart);
      var copyEnd = Math.min(endSamples, chunkEnd);
      if (copyEnd > copyStart) {
        pcm.set(
          chunk.subarray(copyStart - chunkStart, copyEnd - chunkStart),
          copyStart - startSamples
        );
      }
      chunkStart = chunkEnd;
      return chunkStart >= endSamples;
    });
    return pcm;
  }

  function buildPartialSnapshot(state, intentEndSamples, avoidedSnapshot) {
    var endSamples = Math.min(intentEndSamples, state.totalSamples);
    var startSamples = state.partialWindowStartSamples;
    if (avoidedSnapshot) {
      startSamples = Math.max(startSamples, endSamples - PARTIAL_WINDOW_SAMPLES);
    } else {
      endSamples = Math.min(endSamples, startSamples + PARTIAL_WINDOW_SAMPLES);
    }
    if (endSamples <= startSamples) return null;
    if (avoidedSnapshot
        && startSamples === avoidedSnapshot.startSamples
        && endSamples === avoidedSnapshot.endSamples) return null;
    var pcm = retainedPcmSlice(state, startSamples, endSamples);
    if (!pcm) return null;
    return {
      pcm: pcm,
      startSamples: startSamples,
      endSamples: endSamples,
      confirmedPrefix: state.confirmedPrefix
    };
  }

  function dispatchPendingPartial(state, avoidedSnapshot) {
    if (state.partialInFlight
        || state.pendingPartialEndSamples === null
        || state.finalizing
        || state.realtimeUnavailable
        || recording !== state) return;
    var intentEndSamples = state.pendingPartialEndSamples;
    state.pendingPartialEndSamples = null;
    var snapshot = buildPartialSnapshot(state, intentEndSamples, avoidedSnapshot);
    if (!snapshot) {
      if (avoidedSnapshot) state.pendingPartialEndSamples = intentEndSamples;
      return;
    }
    state.partialInFlight = true;
    if (intentEndSamples > snapshot.endSamples) {
      state.pendingPartialEndSamples = intentEndSamples;
    }
    sendPartial(state, snapshot);
  }

  function schedulePartial(state) {
    state.pendingPartialEndSamples = Math.max(
      state.pendingPartialEndSamples === null ? 0 : state.pendingPartialEndSamples,
      state.totalSamples
    );
    dispatchPendingPartial(state);
  }

  async function sendPartial(state, snapshot) {
    var timedOut = false;
    var retryTimedOutEndpoint = false;
    var partialApplied = false;
    var controller = typeof window.AbortController === 'function'
      ? new window.AbortController()
      : null;
    state.partialAbortController = controller;
    var timeoutId = controller ? window.setTimeout(function () {
      timedOut = true;
      controller.abort();
    }, PARTIAL_TIMEOUT_MS) : null;
    try {
      var request = await postRealtime(
        state,
        'partial',
        snapshot.pcm,
        controller && controller.signal
      );
      if (state.finalizing || recording !== state) return;
      if (request.response.status === 404 || request.response.status === 405) {
        state.realtimeUnavailable = true;
        state.pendingPartialEndSamples = null;
        setStatus('实时语音接口不可用；停止后使用兼容转写');
        return;
      }
      if (!request.response.ok) {
        setStatus('实时转写暂时不可用；录音仍在继续', true);
        return;
      }
      var appliedText = applyRecognitionResult(
        state,
        request.result,
        request.metadata,
        snapshot.confirmedPrefix
      );
      if (appliedText) {
        partialApplied = true;
        state.confirmedThroughSamples = Math.max(
          state.confirmedThroughSamples,
          snapshot.endSamples
        );
        if (snapshot.endSamples - snapshot.startSamples >= PARTIAL_WINDOW_SAMPLES) {
          state.confirmedPrefix = state.dictationRange.transcript;
          state.partialWindowStartSamples = Math.max(
            state.partialWindowStartSamples,
            snapshot.endSamples - PARTIAL_OVERLAP_SAMPLES
          );
        }
      }
    } catch (_error) {
      if (timedOut && !state.finalizing && recording === state) {
        state.pendingPartialEndSamples = Math.max(
          state.pendingPartialEndSamples === null ? 0 : state.pendingPartialEndSamples,
          state.totalSamples
        );
        retryTimedOutEndpoint = true;
        setStatus('实时转写超时；正在追赶最新录音', true);
      }
      if (!state.finalizing && recording === state) {
        if (!timedOut) setStatus('实时转写暂时不可用；录音仍在继续', true);
      }
    } finally {
      if (timeoutId !== null) window.clearTimeout(timeoutId);
      if (state.partialAbortController === controller) state.partialAbortController = null;
      state.partialInFlight = false;
      var hasNewerQueuedIntent = state.pendingPartialEndSamples !== null
        && state.pendingPartialEndSamples > snapshot.endSamples;
      if ((retryTimedOutEndpoint || hasNewerQueuedIntent)
          && state.pendingPartialEndSamples !== null
          && !state.finalizing
          && !state.realtimeUnavailable
          && recording === state) {
        dispatchPendingPartial(
          state,
          !timedOut && !partialApplied ? snapshot : null
        );
      }
    }
  }

  function retainFinalPcm(state, pcm) {
    var remaining = MAX_FINAL_SAMPLES - state.finalSampleCount;
    if (remaining <= 0) return;
    var retained = pcm.length <= remaining ? pcm : pcm.slice(0, remaining);
    state.allPcmChunks.push(retained);
    state.finalSampleCount += retained.length;
  }

  function retainRollingPcm(state, pcm) {
    state.totalSamples += pcm.length;
    if (pcm.length >= PARTIAL_WINDOW_SAMPLES) {
      state.rollingPcm = pcm.slice(-PARTIAL_WINDOW_SAMPLES);
    } else {
      var retainedLeft = Math.min(
        state.rollingPcm.length,
        PARTIAL_WINDOW_SAMPLES - pcm.length
      );
      var bounded = new Int16Array(retainedLeft + pcm.length);
      bounded.set(state.rollingPcm.subarray(state.rollingPcm.length - retainedLeft), 0);
      bounded.set(pcm, retainedLeft);
      state.rollingPcm = bounded;
    }
    state.hotStartSamples = state.totalSamples - state.rollingPcm.length;
  }

  function acceptCapturedSamples(state, samples) {
    state.audioCallbacks += 1;
    state.audioSamples += samples.length;
    for (var index = 0; index < samples.length; index += 1) {
      var sample = samples[index];
      state.audioSumSquares += sample * sample;
      state.audioPeak = Math.max(state.audioPeak, Math.abs(sample));
    }

    var downsampled = downsampleTo16k(samples, state.audioContext.sampleRate);
    for (var outputIndex = 0; outputIndex < downsampled.length; outputIndex += 1) {
      if (Math.abs(downsampled[outputIndex]) >= PARTIAL_SPEECH_PEAK) {
        state.partialHasSpeech = true;
        break;
      }
    }
    var pcm = floatToPcm16(downsampled);
    retainFinalPcm(state, pcm);
    retainRollingPcm(state, pcm);
    state.partialSampleCounter += pcm.length;

    if (!state.realtimeUnavailable && state.partialSampleCounter >= PARTIAL_INTERVAL_SAMPLES) {
      state.partialSampleCounter %= PARTIAL_INTERVAL_SAMPLES;
      if (state.partialHasSpeech) schedulePartial(state);
      state.partialHasSpeech = false;
    }
  }

  async function stopRecording(error) {
    var state = recording;
    if (!state) return;
    state.finalizing = true;
    state.pendingPartialEndSamples = null;
    if (state.partialAbortController) {
      state.partialAbortController.abort();
      state.partialAbortController = null;
    }
    recording = null;
    state.button.setAttribute('data-state', 'idle');
    state.button.textContent = '🎤';
    state.button.title = '语音输入';

    try {
      if (error) throw error;
      var pcm = concatPcm(state.allPcmChunks);
      if (pcm.byteLength < 3200) {
        var shortDetails = recognitionDiagnostics(state, '', null);
        publishDiagnostics(shortDetails);
        setStatus('录音太短，请至少说话一秒', true);
        return;
      }
      setStatus('本机中英混合模型正在完成最终转写…');
      var request;
      var result;
      if (!state.realtimeUnavailable) {
        request = await postRealtime(state, 'final', pcm);
        if (request.response.status !== 404 && request.response.status !== 405) {
          if (!request.response.ok) {
            throw new Error(request.result.error || '本地转写失败');
          }
          result = request.result;
        }
      }
      if (state.realtimeUnavailable
          || request.response.status === 404
          || request.response.status === 405) {
        state.realtimeUnavailable = true;
        state.sequence += 1;
        request = {
          metadata: {
            sessionId: state.sessionId,
            sequence: state.sequence,
            mode: 'final'
          }
        };
        var legacyResponse = await fetch(WHISPER_STT_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          body: exactPcmBuffer(pcm)
        });
        var legacyResult = await responseJson(legacyResponse);
        if (!legacyResponse.ok) throw new Error(legacyResult.error || '本地转写失败');
        result = legacyResult;
      }
      var normalized = normalizeRealtimeResult(result, request.metadata);
      var text = normalized.text;
      var details = recognitionDiagnostics(state, text, null);
      publishDiagnostics(details);
      if (!text) {
        setStatus(emptyRecognitionMessage(details), true);
        return;
      }
      applyRecognitionResult(state, result, request.metadata, '');
    } catch (failure) {
      publishDiagnostics(recognitionDiagnostics(state, '', failure));
      setStatus('转写失败：' + (failure && failure.message ? failure.message : failure), true);
    } finally {
      stopRecordingCapture(state);
      if (state.textarea && state.onTextareaInput) {
        state.textarea.removeEventListener('input', state.onTextareaInput);
      }
    }
  }

  async function startRecording(button) {
    button.setAttribute('data-state', 'loading');
    button.textContent = '…';
    setStatus('正在加载本地语音模型…');
    var textarea = composerTextarea(composerCard());
    if (!textarea || textarea.disabled || textarea.readOnly) {
      button.setAttribute('data-state', 'idle');
      button.textContent = '🎤';
      setStatus('当前输入框不可编辑', true);
      return;
    }
    var sessionId = window.crypto && typeof window.crypto.randomUUID === 'function'
      ? window.crypto.randomUUID()
      : 'voice-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    var state = {
      sessionId: sessionId,
      sequence: 0,
      appliedSequence: 0,
      dictationRange: core.createDictationRange(
        textarea.value,
        textarea.selectionStart,
        textarea.selectionEnd,
        sessionId
      ),
      partialInFlight: false,
      pendingPartialEndSamples: null,
      partialAbortController: null,
      finalizing: false,
      manualEdited: false,
      applyingText: false,
      allPcmChunks: [],
      rollingPcm: new Int16Array(0),
      hotStartSamples: 0,
      totalSamples: 0,
      partialWindowStartSamples: 0,
      confirmedThroughSamples: 0,
      confirmedPrefix: '',
      button: button,
      textarea: textarea,
      stream: null,
      audioContext: null,
      startedAt: Date.now(),
      audioCallbacks: 0,
      audioSamples: 0,
      audioSumSquares: 0,
      audioPeak: 0,
      partialEvents: 0,
      partialTextLength: 0,
      partialSampleCounter: 0,
      partialHasSpeech: false,
      finalSampleCount: 0,
      realtimeUnavailable: false,
      processor: null,
      source: null,
      gain: null,
      onTextareaInput: null
    };
    state.onTextareaInput = function () {
      if (state.applyingText) return;
      var reconciled = core.reconcileDictationRange(
        state.dictationRange,
        state.textarea.value
      );
      if (reconciled) {
        state.dictationRange = reconciled;
        return;
      }
      state.manualEdited = true;
      setStatus('检测到手动编辑；识别文字不会覆盖输入框');
    };
    textarea.addEventListener('input', state.onTextareaInput);
    recording = state;
    try {
      var prepareResponse = await fetch(WHISPER_PREPARE_URL, { method: 'POST' });
      var prepareResult = await responseJson(prepareResponse);
      if (prepareResponse.status === 404 || prepareResponse.status === 405) {
        state.realtimeUnavailable = true;
      } else if (!prepareResponse.ok) {
        throw new Error(prepareResult.error || '本地语音模型加载失败');
      }
      if (recording !== state || state.finalizing) return;
      state.stream = await navigator.mediaDevices.getUserMedia({
        video: false,
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          channelCount: 1
        }
      });
      if (recording !== state || state.finalizing) {
        stopRecordingCapture(state);
        return;
      }
      var AudioContextImpl = window.AudioContext || window.webkitAudioContext;
      state.audioContext = new AudioContextImpl();
      if (state.audioContext.state === 'suspended'
          && typeof state.audioContext.resume === 'function') {
        await state.audioContext.resume();
      }
      if (recording !== state || state.finalizing) return;
      state.processor = state.audioContext.createScriptProcessor(4096, 1, 1);
      state.processor.onaudioprocess = function (event) {
        if (recording !== state || state.finalizing) return;
        try {
          var samples = event.inputBuffer.getChannelData(0);
          acceptCapturedSamples(state, samples);
        } catch (error) {
          queueMicrotask(function () { stopRecording(error); });
        }
      };
      state.source = state.audioContext.createMediaStreamSource(state.stream);
      state.gain = state.audioContext.createGain();
      state.gain.gain.value = 0;
      state.source.connect(state.processor);
      state.processor.connect(state.gain);
      state.gain.connect(state.audioContext.destination);
      button.setAttribute('data-state', 'recording');
      button.textContent = '⏹';
      button.title = '停止中英混合语音输入';
      setStatus('正在聆听；说完后再次点击麦克风');
    } catch (error) {
      if (recording === state) recording = null;
      state.finalizing = true;
      stopRecordingCapture(state);
      textarea.removeEventListener('input', state.onTextareaInput);
      button.setAttribute('data-state', 'idle');
      button.textContent = '🎤';
      var message = error && error.name === 'NotAllowedError'
        ? '请允许 127.0.0.1:3080 使用麦克风'
        : '语音输入失败：' + (error && error.message ? error.message : error);
      setStatus(message, true);
    }
  }

  function toggleRecording(button) {
    if (recording) {
      stopRecording();
      return;
    }
    startRecording(button);
  }

  function ensureMicrophone() {
    var card = composerCard();
    if (!card || card.querySelector('[data-dsh-edge-mic]')) return;
    var button = document.createElement('button');
    button.type = 'button';
    button.textContent = '🎤';
    button.title = '语音输入';
    button.setAttribute('aria-label', '语音输入');
    button.setAttribute('data-dsh-edge-mic', '');
    button.setAttribute('data-state', 'idle');
    button.addEventListener('click', function () { toggleRecording(button); });

    var sendButton = card.querySelector('button[aria-label*="发送"], button[aria-label*="Send"]');
    var actions = sendButton ? sendButton.parentElement : card;
    if (sendButton && actions) actions.insertBefore(button, sendButton);
    else actions.appendChild(button);
  }

  function stopPlayback() {
    if (!playing) return;
    var current = playing;
    playing = null;
    (current.audios || []).forEach(function (audio) {
      if (!audio) return;
      try { audio.pause(); } catch (_error) {}
    });
    current.button.textContent = '🔊';
    current.button.title = '朗读这条回答';
    current.button.setAttribute('data-state', 'idle');
  }

  function readableChunks(text, firstMaxLength, nextMaxLength) {
    var remaining = core.normalizeReadableText(text);
    var chunks = [];
    while (remaining) {
      var maxLength = chunks.length ? nextMaxLength : firstMaxLength;
      if (remaining.length <= maxLength) {
        chunks.push(remaining);
        break;
      }
      var boundary = -1;
      var searchStart = Math.max(0, maxLength - 400);
      for (var index = maxLength - 1; index >= searchStart; index -= 1) {
        if (/[。！？!?；;，,\s]/.test(remaining.charAt(index))) {
          boundary = index + 1;
          break;
        }
      }
      if (boundary < 1) boundary = maxLength;
      chunks.push(remaining.slice(0, boundary).trim());
      remaining = remaining.slice(boundary).trim();
    }
    return chunks;
  }

  function prepareSpeechChunk(state, index) {
    if (index >= state.chunks.length) return null;
    if (!state.audios[index]) {
      var query = '?text=' + encodeURIComponent(state.chunks[index])
        + '&voice=' + encodeURIComponent(VOICE);
      var audio = new Audio(TTS_URL + query);
      audio.preload = 'auto';
      audio.playbackRate = 1.25;
      state.audios[index] = audio;
    }
    return state.audios[index];
  }

  async function playNextChunk(state) {
    if (playing !== state) return;
    if (state.index >= state.chunks.length) {
      stopPlayback();
      setStatus('朗读完成');
      return;
    }
    var part = state.index + 1;
    state.button.textContent = '…';
    state.button.title = '正在生成第 ' + part + ' 段语音';
    state.button.setAttribute('data-state', 'loading');
    setStatus('Edge TTS 正在生成第 ' + part + '/' + state.chunks.length + ' 段语音…');
    try {
      var audio = prepareSpeechChunk(state, state.index);
      if (playing !== state) return;
      state.audio = audio;
      audio.onended = function () {
        if (playing !== state) return;
        state.audio = null;
        state.index += 1;
        playNextChunk(state);
      };
      audio.onerror = function () {
        if (playing !== state) return;
        stopPlayback();
        setStatus('第 ' + part + ' 段音频播放失败', true);
      };
      await audio.play();
      if (playing !== state) return;
      state.button.textContent = '⏹';
      state.button.title = '停止朗读';
      state.button.setAttribute('data-state', 'playing');
      setStatus('正在朗读第 ' + part + '/' + state.chunks.length + ' 段');
      var nextAudio = prepareSpeechChunk(state, state.index + 1);
      if (nextAudio) nextAudio.load();
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      if (playing === state) stopPlayback();
      setStatus('第 ' + part + ' 段朗读失败：' + (error && error.message ? error.message : error), true);
    }
  }

  function assistantText(node) {
    var clone = node.cloneNode(true);
    var ignored = clone.querySelectorAll(
      'button, pre, [data-dsh-edge-read], [data-variant], [data-json-expander], [data-json-copy-button]'
    );
    ignored.forEach(function (element) { element.remove(); });
    return core.normalizeReadableText(clone.textContent || '');
  }

  async function togglePlayback(node, button) {
    if (playing && playing.button === button) {
      stopPlayback();
      setStatus('已停止朗读');
      return;
    }
    stopPlayback();
    var text = assistantText(node);
    if (!text) {
      setStatus('这条回答没有可朗读文字', true);
      return;
    }

    playing = {
      button: button,
      audio: null,
      chunks: readableChunks(text, 200, 800),
      audios: [],
      index: 0
    };
    playNextChunk(playing);
  }

  function actionRow(node) {
    var actionContainers = node.querySelectorAll('[class*="actions"]');
    for (var containerIndex = actionContainers.length - 1; containerIndex >= 0; containerIndex -= 1) {
      if (actionContainers[containerIndex].querySelectorAll('button').length >= 2) {
        return actionContainers[containerIndex];
      }
    }
    var buttons = node.querySelectorAll('button[aria-label]');
    for (var index = 0; index < buttons.length; index += 1) {
      var label = buttons[index].getAttribute('aria-label') || '';
      if (/复制|Copy|好的回答|有问题的回答|Good response|Bad response/i.test(label)) {
        return buttons[index].parentElement;
      }
    }
    return null;
  }

  function precedingAssistantNode(tail) {
    var current = tail.previousElementSibling;
    while (current) {
      var kind = current.getAttribute && current.getAttribute('data-chat-flow-kind');
      if (kind === 'assistant-step') return current;
      if (kind === 'turn-tail') return null;
      current = current.previousElementSibling;
    }
    return null;
  }

  function insertReadButton(row, button) {
    var buttons = row.querySelectorAll('button');
    for (var index = 0; index < buttons.length; index += 1) {
      var label = [
        buttons[index].getAttribute('aria-label') || '',
        buttons[index].getAttribute('title') || '',
        buttons[index].textContent || ''
      ].join(' ');
      if (/在新对话中分支|Branch in new (?:chat|conversation)/i.test(label)) {
        buttons[index].insertAdjacentElement('afterend', button);
        return;
      }
    }
    row.appendChild(button);
  }

  function appendReadButton(node, row, keyOwner) {
      if (!node || !row || row.querySelector('[data-dsh-edge-read]')) return;
      var key = keyOwner.getAttribute('data-dsh-message-key');
      if (!key) {
        messageCounter += 1;
        key = 'message-' + messageCounter;
        keyOwner.setAttribute('data-dsh-message-key', key);
      }
      var button = document.createElement('button');
      button.type = 'button';
      button.id = core.voiceButtonId(key);
      button.textContent = '🔊';
      button.title = '朗读这条回答';
      button.setAttribute('aria-label', '朗读这条回答');
      button.setAttribute('data-dsh-edge-read', '');
      button.setAttribute('data-state', 'idle');
      button.addEventListener('click', function () { togglePlayback(node, button); });
      insertReadButton(row, button);
  }

  function ensureReadButtons() {
    var tails = document.querySelectorAll('[data-chat-flow-kind="turn-tail"]');
    tails.forEach(function (tail) {
      appendReadButton(precedingAssistantNode(tail), actionRow(tail), tail);
    });

    var legacyNodes = document.querySelectorAll('[data-chat-flow-key="assistant-step"]');
    legacyNodes.forEach(function (node) {
      appendReadButton(node, actionRow(node), node);
    });
  }

  function reconcile() {
    reconcileQueued = false;
    ensureMicrophone();
    ensureReadButtons();
  }

  function queueReconcile() {
    if (reconcileQueued) return;
    reconcileQueued = true;
    setTimeout(reconcile, 0);
  }

  function boot() {
    reconcile();
    new MutationObserver(queueReconcile).observe(document.body, {
      childList: true,
      subtree: true
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
