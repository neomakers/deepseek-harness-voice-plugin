"""Persistent framed-protocol worker for faster-whisper."""

import json
import struct
import sys
import time
from typing import BinaryIO

import numpy


class RequestReadError(EOFError):
    """A malformed request whose recovery status is known to the worker."""

    def __init__(
        self,
        message: str,
        metadata: dict | None = None,
        recoverable: bool = False,
    ):
        super().__init__(message)
        self.metadata = metadata
        self.recoverable = recoverable


def read_exact(stream: BinaryIO, size: int) -> bytes:
    """Read exactly *size* bytes, raising on an incomplete frame."""
    if size < 0:
        raise ValueError("size must be non-negative")

    chunks = bytearray()
    while len(chunks) < size:
        chunk = stream.read(size - len(chunks))
        if not chunk:
            if not chunks:
                return b""
            raise EOFError("truncated framed message")
        chunks.extend(chunk)
    return bytes(chunks)


def read_required(stream: BinaryIO, size: int) -> bytes:
    """Read a required frame part, distinguishing it from clean initial EOF."""
    data = read_exact(stream, size)
    if len(data) != size:
        raise EOFError("truncated framed message")
    return data


def read_request(stream: BinaryIO) -> tuple[dict, bytes] | None:
    """Read one metadata-and-PCM request, or return None at clean EOF."""
    try:
        prefix = read_exact(stream, 4)
    except EOFError as error:
        raise RequestReadError("truncated framed request") from error
    if not prefix:
        return None

    metadata_size = struct.unpack(">I", prefix)[0]
    metadata = None
    metadata_error = None
    try:
        raw_metadata = read_required(stream, metadata_size)
    except EOFError as error:
        raise RequestReadError("truncated framed request") from error

    try:
        parsed_metadata = json.loads(raw_metadata.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        metadata_error = error
    else:
        if isinstance(parsed_metadata, dict):
            metadata = parsed_metadata
        else:
            metadata_error = ValueError("metadata 必须是 JSON 对象")

    try:
        pcm_size = struct.unpack(">I", read_required(stream, 4))[0]
        pcm = read_required(stream, pcm_size)
    except EOFError as error:
        raise RequestReadError("truncated framed request", metadata) from error

    if metadata_error is not None:
        raise RequestReadError(str(metadata_error), metadata, recoverable=True)
    return metadata, pcm


def write_message(stream: BinaryIO, payload: dict) -> None:
    """Write one length-prefixed UTF-8 JSON response and flush it."""
    encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    stream.write(struct.pack(">I", len(encoded)))
    stream.write(encoded)
    stream.flush()


def create_model(model_path: str):
    """Create the one faster-whisper model owned by this worker process."""
    from faster_whisper import WhisperModel

    return WhisperModel(
        model_path,
        device="cpu",
        compute_type="int8",
        cpu_threads=6,
    )


def transcribe_request(model, metadata: dict, pcm: bytes) -> dict:
    """Transcribe one 16 kHz PCM request using its requested latency mode."""
    mode = metadata.get("mode")
    if mode not in {"partial", "final"}:
        raise ValueError("mode 必须是 partial 或 final")
    if metadata.get("sampleRate") != 16000:
        raise ValueError("只接受 16000 Hz PCM")
    if not pcm or len(pcm) % 2:
        raise ValueError("PCM 必须是非空的 16-bit 音频")

    audio = numpy.frombuffer(pcm, dtype=numpy.int16).astype(numpy.float32) / 32768.0
    started = time.perf_counter()
    segments, info = model.transcribe(
        audio,
        beam_size=1 if mode == "partial" else 5,
        vad_filter=False,
        condition_on_previous_text=False,
    )
    text = "".join(segment.text for segment in segments).strip()
    return {
        "type": "result",
        "requestId": metadata["requestId"],
        "sessionId": metadata["sessionId"],
        "sequence": metadata["sequence"],
        "mode": mode,
        "text": text,
        "language": getattr(info, "language", ""),
        "languageProbability": getattr(info, "language_probability", 0.0),
        "elapsedMs": round((time.perf_counter() - started) * 1000),
    }


def error_response(metadata: dict | None, error: Exception) -> dict:
    """Return a framed error payload without ending the resident worker."""
    safe_metadata = metadata if isinstance(metadata, dict) else {}
    return {
        "type": "error",
        "requestId": safe_metadata.get("requestId"),
        "sessionId": safe_metadata.get("sessionId"),
        "sequence": safe_metadata.get("sequence"),
        "mode": safe_metadata.get("mode"),
        "error": str(error),
    }


def run_worker(
    stdin: BinaryIO,
    stdout: BinaryIO,
    model_factory=create_model,
    model_path: str = "",
) -> None:
    """Load a model once, then serve framed requests until clean EOF."""
    model = model_factory(model_path)
    write_message(stdout, {"type": "ready"})

    while True:
        try:
            request = read_request(stdin)
        except RequestReadError as error:
            write_message(stdout, error_response(error.metadata, error))
            if error.recoverable:
                continue
            break

        if request is None:
            break
        metadata, pcm = request
        try:
            response = transcribe_request(model, metadata, pcm)
        except Exception as error:
            response = error_response(metadata, error)
        write_message(stdout, response)


def main() -> int:
    """Run the worker with binary standard streams and one model-path argument."""
    if len(sys.argv) != 2:
        print("usage: faster_whisper_worker.py MODEL_PATH", file=sys.stderr)
        return 2

    try:
        run_worker(
            sys.stdin.buffer,
            sys.stdout.buffer,
            create_model,
            sys.argv[1],
        )
        return 0
    except Exception as error:
        print(str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
