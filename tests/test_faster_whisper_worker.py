import io
import json
import struct
import unittest
from types import SimpleNamespace

from src.faster_whisper_worker import (
    read_exact,
    read_request,
    run_worker,
    transcribe_request,
    write_message,
)


def encode_request(metadata, pcm):
    encoded = json.dumps(metadata, ensure_ascii=False).encode("utf-8")
    return encode_raw_request(encoded, pcm)


def encode_raw_request(metadata, pcm):
    return (
        struct.pack(">I", len(metadata))
        + metadata
        + struct.pack(">I", len(pcm))
        + pcm
    )


def read_messages(stream):
    messages = []
    while True:
        prefix = stream.read(4)
        if not prefix:
            return messages
        size = struct.unpack(">I", prefix)[0]
        messages.append(json.loads(stream.read(size)))


class ShortReadingStream(io.BytesIO):
    def read(self, size=-1):
        if size > 1:
            size = 1
        return super().read(size)


class FlushTrackingStream(io.BytesIO):
    def __init__(self):
        super().__init__()
        self.flush_count = 0

    def flush(self):
        self.flush_count += 1
        super().flush()


class FakeModel:
    def __init__(self):
        self.calls = []

    def transcribe(self, audio, **kwargs):
        self.calls.append((audio, kwargs))
        return (
            iter([
                SimpleNamespace(text="  first "),
                SimpleNamespace(text="second  "),
            ]),
            SimpleNamespace(language="zh", language_probability=0.91),
        )


class ProtocolTests(unittest.TestCase):
    def test_read_exact_accumulates_short_reads(self):
        self.assertEqual(read_exact(ShortReadingStream(b"abcd"), 4), b"abcd")

    def test_reads_metadata_and_pcm(self):
        metadata = {"requestId": "r1", "sessionId": "s1", "sequence": 1,
                    "mode": "partial", "sampleRate": 16000}
        encoded = json.dumps(metadata, ensure_ascii=False).encode("utf-8")
        pcm = b"\x01\x00\x02\x00"
        stream = io.BytesIO(struct.pack(">I", len(encoded)) + encoded
                            + struct.pack(">I", len(pcm)) + pcm)
        self.assertEqual(read_request(stream), (metadata, pcm))

    def test_clean_eof_returns_none(self):
        self.assertIsNone(read_request(io.BytesIO()))

    def test_truncated_frame_raises_eof_error(self):
        with self.assertRaises(EOFError):
            read_request(io.BytesIO(struct.pack(">I", 12) + b"{}"))

    def test_writes_length_prefixed_json(self):
        stream = io.BytesIO()
        write_message(stream, {"type": "ready", "文字": "正常"})
        stream.seek(0)
        size = struct.unpack(">I", stream.read(4))[0]
        self.assertEqual(json.loads(stream.read(size)), {"type": "ready", "文字": "正常"})

    def test_writes_and_flushes_each_message(self):
        stream = FlushTrackingStream()

        write_message(stream, {"type": "ready"})

        self.assertEqual(stream.flush_count, 1)


class WorkerTests(unittest.TestCase):
    def test_worker_recovers_from_malformed_metadata_json(self):
        valid = {
            "requestId": "good", "sessionId": "s1", "sequence": 2,
            "mode": "final", "sampleRate": 16000,
        }
        stdin = io.BytesIO(
            encode_raw_request(b"{not-json}", b"\x00\x00")
            + encode_request(valid, b"\x00\x00")
        )
        stdout = io.BytesIO()

        run_worker(stdin, stdout, lambda _model_path: FakeModel(), "model-dir")

        messages = read_messages(io.BytesIO(stdout.getvalue()))
        self.assertEqual([message["type"] for message in messages], ["ready", "error", "result"])
        self.assertIsNone(messages[1]["requestId"])
        self.assertEqual(messages[2]["requestId"], "good")

    def test_worker_recovers_from_non_object_metadata(self):
        valid = {
            "requestId": "good", "sessionId": "s1", "sequence": 2,
            "mode": "partial", "sampleRate": 16000,
        }
        stdin = io.BytesIO(
            encode_raw_request(b"[\"not\", \"metadata\"]", b"\x00\x00")
            + encode_request(valid, b"\x00\x00")
        )
        stdout = io.BytesIO()

        run_worker(stdin, stdout, lambda _model_path: FakeModel(), "model-dir")

        messages = read_messages(io.BytesIO(stdout.getvalue()))
        self.assertEqual([message["type"] for message in messages], ["ready", "error", "result"])
        self.assertIsNone(messages[1]["requestId"])
        self.assertEqual(messages[2]["requestId"], "good")

    def test_worker_frames_truncated_input_then_finishes_cleanly(self):
        stdin = io.BytesIO(struct.pack(">I", 12) + b"{}")
        stdout = io.BytesIO()

        run_worker(stdin, stdout, lambda _model_path: FakeModel(), "model-dir")

        messages = read_messages(io.BytesIO(stdout.getvalue()))
        self.assertEqual([message["type"] for message in messages], ["ready", "error"])
        self.assertIsNone(messages[1]["requestId"])

    def test_worker_loads_once_and_handles_partial_and_final_requests(self):
        partial = {
            "requestId": "r1", "sessionId": "s1", "sequence": 1,
            "mode": "partial", "sampleRate": 16000,
        }
        final = {
            "requestId": "r2", "sessionId": "s1", "sequence": 2,
            "mode": "final", "sampleRate": 16000,
        }
        stdin = io.BytesIO(
            encode_request(partial, b"\x00\x00\x01\x00")
            + encode_request(final, b"\x02\x00\x03\x00")
        )
        stdout = io.BytesIO()
        model = FakeModel()
        factory_calls = []

        def factory(model_path):
            factory_calls.append(model_path)
            return model

        run_worker(stdin, stdout, factory, "model-dir")

        messages = read_messages(io.BytesIO(stdout.getvalue()))
        self.assertEqual(factory_calls, ["model-dir"])
        self.assertEqual(messages[0], {"type": "ready"})
        self.assertEqual([message["requestId"] for message in messages[1:]], ["r1", "r2"])
        self.assertEqual([message["text"] for message in messages[1:]], ["first second", "first second"])
        self.assertEqual([call[1]["beam_size"] for call in model.calls], [1, 5])
        self.assertTrue(all(call[1]["vad_filter"] is False for call in model.calls))
        self.assertTrue(all(
            call[1]["condition_on_previous_text"] is False for call in model.calls
        ))

    def test_worker_returns_request_errors_and_continues(self):
        invalid_mode = {
            "requestId": "bad-mode", "sessionId": "s1", "sequence": 1,
            "mode": "preview", "sampleRate": 16000,
        }
        odd_pcm = {
            "requestId": "odd-pcm", "sessionId": "s1", "sequence": 2,
            "mode": "partial", "sampleRate": 16000,
        }
        valid = {
            "requestId": "good", "sessionId": "s1", "sequence": 3,
            "mode": "final", "sampleRate": 16000,
        }
        stdin = io.BytesIO(
            encode_request(invalid_mode, b"\x00\x00")
            + encode_request(odd_pcm, b"\x00")
            + encode_request(valid, b"\x00\x00")
        )
        stdout = io.BytesIO()

        run_worker(stdin, stdout, lambda _model_path: FakeModel(), "model-dir")

        messages = read_messages(io.BytesIO(stdout.getvalue()))
        self.assertEqual([message["type"] for message in messages], ["ready", "error", "error", "result"])
        self.assertEqual([message.get("requestId") for message in messages[1:]], ["bad-mode", "odd-pcm", "good"])
        self.assertEqual(messages[1]["mode"], "preview")
        self.assertEqual(messages[2]["mode"], "partial")

    def test_transcribe_request_rejects_non_16khz_pcm(self):
        metadata = {
            "requestId": "r1", "sessionId": "s1", "sequence": 1,
            "mode": "partial", "sampleRate": 8000,
        }

        with self.assertRaisesRegex(ValueError, "16000"):
            transcribe_request(FakeModel(), metadata, b"\x00\x00")


if __name__ == "__main__":
    unittest.main()
