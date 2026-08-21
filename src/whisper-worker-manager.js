import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

const MAX_METADATA_BYTES = 64 * 1024;
const MAX_PCM_BYTES = 8 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;

export class WhisperWorkerManager {
  constructor({
    pythonExe,
    workerPath,
    modelPath,
    timeoutMs = 120000,
    spawnImpl = spawn,
  }) {
    this.pythonExe = pythonExe;
    this.workerPath = workerPath;
    this.modelPath = modelPath;
    this.timeoutMs = timeoutMs;
    this.spawnImpl = spawnImpl;

    this.status = 'idle';
    this.restartCount = 0;
    this.pending = new Map();
    this.stdoutBuffer = Buffer.alloc(0);
    this.closedByOwner = false;

    this.lastError = null;
    this.child = null;
    this.hasSpawned = false;
    this.readyPromise = null;
    this.readyResolve = null;
    this.readyReject = null;
  }

  ensureReady() {
    if (this.closedByOwner) {
      return Promise.reject(new Error('Whisper worker manager is closed'));
    }
    if (this.status === 'ready') {
      return Promise.resolve();
    }
    if (this.status === 'loading') {
      return this.readyPromise;
    }
    if (this.status === 'error') {
      return Promise.reject(new Error(this.lastError || 'Whisper worker is unavailable'));
    }

    if (this.hasSpawned) {
      if (this.restartCount >= 1) {
        this.status = 'error';
        return Promise.reject(new Error(this.lastError || 'Whisper worker restart exhausted'));
      }
      this.restartCount += 1;
    }

    this.status = 'loading';
    this.stdoutBuffer = Buffer.alloc(0);
    this.readyPromise = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });

    try {
      this.#spawnWorker();
    } catch (error) {
      this.#handleTerminalFailure(error);
    }
    return this.readyPromise;
  }

  async transcribe({ sessionId, sequence, mode, pcm, sampleRate = 16000 }) {
    let audio;
    try {
      audio = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
    } catch {
      throw new TypeError('PCM must be a Buffer or byte array');
    }
    if (audio.length > MAX_PCM_BYTES) {
      throw new RangeError('PCM exceeds the 8 MiB limit');
    }

    await this.ensureReady();
    const requestId = randomUUID();
    const metadata = Buffer.from(JSON.stringify({
      requestId,
      sessionId,
      sequence,
      mode,
      sampleRate,
    }), 'utf8');
    if (metadata.length > MAX_METADATA_BYTES) {
      throw new RangeError('Request metadata exceeds the 64 KiB limit');
    }

    const frame = Buffer.allocUnsafe(8 + metadata.length + audio.length);
    frame.writeUInt32BE(metadata.length, 0);
    metadata.copy(frame, 4);
    frame.writeUInt32BE(audio.length, 4 + metadata.length);
    audio.copy(frame, 8 + metadata.length);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(requestId)) return;
        reject(new Error(`Whisper worker request timeout after ${this.timeoutMs} ms`));
      }, this.timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });

      try {
        this.child.stdin.write(frame);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(error);
      }
    });
  }

  health() {
    return {
      status: this.status,
      restartCount: this.restartCount,
      pending: this.pending.size,
      lastError: this.lastError,
    };
  }

  close() {
    if (this.closedByOwner) return;
    this.closedByOwner = true;
    this.status = 'idle';

    const error = new Error('Whisper worker manager closed');
    this.#rejectReady(error);
    this.#rejectPending(error);

    const child = this.child;
    this.child = null;
    if (child) {
      try {
        child.kill();
      } catch {
        // Owner shutdown is best-effort and must never crash the host process.
      }
    }
  }

  #spawnWorker() {
    const child = this.spawnImpl(
      this.pythonExe,
      [this.workerPath, this.modelPath],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    this.child = child;
    this.hasSpawned = true;

    let terminalHandled = false;
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_RESPONSE_BYTES) {
        stderr += chunk.toString('utf8');
      }
    });
    child.stdout.on('data', (chunk) => this.#receiveStdout(child, chunk));
    child.stdin.once('error', (error) => {
      if (terminalHandled || this.closedByOwner) return;
      terminalHandled = true;
      this.#handleTerminalFailure(error, child);
      try {
        child.kill();
      } catch {
        // The stream failure is already recorded and propagated to callers.
      }
    });
    child.once('error', (error) => {
      if (terminalHandled) return;
      terminalHandled = true;
      this.#handleTerminalFailure(error, child);
    });
    child.once('exit', (code, signal) => {
      if (terminalHandled) return;
      terminalHandled = true;
      const detail = stderr.trim();
      const suffix = detail ? `: ${detail}` : '';
      this.#handleTerminalFailure(
        new Error(`Whisper worker exited unexpectedly (code ${code}, signal ${signal})${suffix}`),
        child,
      );
    });
  }

  #receiveStdout(child, chunk) {
    if (child !== this.child || this.closedByOwner) return;
    this.stdoutBuffer = Buffer.concat([this.stdoutBuffer, Buffer.from(chunk)]);

    while (this.stdoutBuffer.length >= 4) {
      const length = this.stdoutBuffer.readUInt32BE(0);
      if (length > MAX_RESPONSE_BYTES) {
        this.#terminateForProtocolError(
          child,
          new Error('Whisper worker response exceeds the 64 KiB limit'),
        );
        return;
      }
      if (this.stdoutBuffer.length < 4 + length) return;

      const encoded = this.stdoutBuffer.subarray(4, 4 + length);
      this.stdoutBuffer = this.stdoutBuffer.subarray(4 + length);
      let message;
      try {
        message = JSON.parse(encoded.toString('utf8'));
      } catch {
        this.#terminateForProtocolError(
          child,
          new Error('Whisper worker returned invalid JSON'),
        );
        return;
      }
      this.#handleMessage(message);
    }
  }

  #handleMessage(message) {
    if (message?.type === 'ready') {
      if (this.status !== 'loading') return;
      this.status = 'ready';
      this.lastError = null;
      const resolve = this.readyResolve;
      this.#clearReady();
      resolve?.();
      return;
    }

    const entry = this.pending.get(message?.requestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(message.requestId);
    if (message.type === 'error') {
      entry.reject(new Error(message.error || 'Whisper worker request failed'));
    } else {
      entry.resolve(message);
    }
  }

  #terminateForProtocolError(child, error) {
    this.#handleTerminalFailure(error, child);
    try {
      child.kill();
    } catch {
      // The failure is already recorded and propagated to callers.
    }
  }

  #handleTerminalFailure(error, child = this.child) {
    if (child && child !== this.child) return;
    if (child === this.child) this.child = null;
    this.stdoutBuffer = Buffer.alloc(0);
    if (this.closedByOwner) {
      this.status = 'idle';
      return;
    }

    const failure = error instanceof Error ? error : new Error(String(error));
    this.lastError = failure.message;
    this.#rejectReady(failure);
    this.#rejectPending(failure);
    this.status = this.restartCount >= 1 ? 'error' : 'idle';
  }

  #rejectPending(error) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
  }

  #rejectReady(error) {
    const reject = this.readyReject;
    this.#clearReady();
    reject?.(error);
  }

  #clearReady() {
    this.readyPromise = null;
    this.readyResolve = null;
    this.readyReject = null;
  }
}
