import argparse
import ctypes
import json
import os
import sys
import time
import urllib.request
import numpy as np
import sounddevice as sd
from faster_whisper import WhisperModel


def emit(event: str, **data) -> None:
    print(json.dumps({"event": event, **data}), flush=True)


def list_devices() -> None:
    devices = []
    seen = set()
    for idx, dev in enumerate(sd.query_devices()):
        if dev.get("max_input_channels", 0) > 0:
            name = " ".join(str(dev.get("name", "")).split()).strip()
            if not name or name.endswith("()"):
                continue
            key = name.lower()
            if key in seen:
                continue
            seen.add(key)
            devices.append({"id": idx, "name": name, "channels": dev["max_input_channels"]})
    print(json.dumps({"devices": devices}), flush=True)


def post_speech(hub_url: str, text: str) -> None:
    payload = json.dumps({"text": text}).encode("utf-8")
    req = urllib.request.Request(
        f"{hub_url.rstrip('/')}/api/ai/speech",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=5) as resp:
        resp.read()


def main() -> None:
    parser = argparse.ArgumentParser(description="CPU-only Whisper mic listener for LiveGoblin")
    parser.add_argument("--hub-url", default="http://127.0.0.1:8787")
    parser.add_argument("--model", default="base.en")
    parser.add_argument("--device", type=int, default=None)
    parser.add_argument("--threshold", type=float, default=0.015)
    parser.add_argument("--list-devices", action="store_true")
    args = parser.parse_args()

    if args.list_devices:
        list_devices()
        return

    if os.name == "nt":
        try:
            # Keep mic transcription below game & OBS priority.
            ctypes.windll.kernel32.SetPriorityClass(ctypes.windll.kernel32.GetCurrentProcess(), 0x00004000)
        except Exception:
            pass

    emit("loading_model", model=args.model)
    model = WhisperModel(args.model, device="cpu", compute_type="int8", cpu_threads=2)
    emit("listening", model=args.model)

    sample_rate = 16000
    chunk_sec = 0.25
    chunk_samples = int(sample_rate * chunk_sec)
    speech_buf: list[np.ndarray] = []
    silence_chunks = 0
    max_chunks = int(8.0 / chunk_sec)
    min_chunks = int(0.6 / chunk_sec)
    silence_limit = int(1.0 / chunk_sec)

    def flush_buffer() -> None:
        nonlocal speech_buf, silence_chunks
        if len(speech_buf) >= min_chunks:
            audio = np.concatenate(speech_buf).astype(np.float32)
            segments, _ = model.transcribe(audio, beam_size=1, language="en", vad_filter=True)
            text = " ".join(seg.text.strip() for seg in segments).strip()
            if text:
                emit("heard", text=text)
                try:
                    post_speech(args.hub_url, text)
                except Exception as exc:
                    emit("error", message=f"Post failed: {exc}")
        speech_buf = []
        silence_chunks = 0

    with sd.InputStream(
        samplerate=sample_rate,
        channels=1,
        dtype="float32",
        blocksize=chunk_samples,
        device=args.device,
    ) as stream:
        while True:
            data, _ = stream.read(chunk_samples)
            mono = data[:, 0].copy()
            rms = float(np.sqrt(np.mean(mono * mono)))
            if rms >= args.threshold:
                speech_buf.append(mono)
                silence_chunks = 0
                if len(speech_buf) >= max_chunks:
                    flush_buffer()
            elif speech_buf:
                speech_buf.append(mono)
                silence_chunks += 1
                if silence_chunks >= silence_limit:
                    flush_buffer()
            else:
                time.sleep(0.01)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(0)
    except Exception as exc:
        emit("error", message=str(exc))
        sys.exit(1)
