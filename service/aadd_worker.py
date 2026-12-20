"""CPU-only AADD 3.1 worker. Private stdin: JSON header, then exactly frames*4 PCM bytes."""

import hashlib
import json
import os
import sys
from collections import OrderedDict
from pathlib import Path

os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", CUDA_VISIBLE_DEVICES="")

import numpy as np
import soxr
import torch
from aadd.v3.model import WhisperFrameModel
from scipy.ndimage import uniform_filter1d

RATE = 44100
SR, FRAME, WINDOW, STEP = 16000, 320, 128000, 112000
# Class, cue type, score floor, smoothing, minimum active frames, max step between active frames.
RULES = (
    ("noise", "noise", 0.88, 50, 60, 76),
    ("reverb", "reverb", 0.86, 50, 60, 76),
    ("lowpass", "bandwidth", 0.86, 50, 60, 76),
    ("clipping", "possible_clipping", 0.80, 25, 30, 26),
)
WEIGHTS = "2c16784eed10b47f6b071373d0420245470b017bbc2b3e59b2c27ae73568348b"
CONFIG = "e6a2b489da1b5aed65a8eb8d1e7466fa867ad5643a8bc138ba708bd56b2875c4"


def verify(path, expected):
    with path.open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != expected:
            raise ValueError("Unexpected AADD model digest")


INV_65536 = np.float32(1.0 / 65536.0)


def _read_exact(stream, mv, nbytes):
    got = 0
    while got < nbytes:
        chunk = stream.readinto(mv[got:nbytes])
        if not chunk:
            raise EOFError("Short PCM input")
        got += chunk


def windows(stream, frames):
    """Stream 8s windows at 7s strides plus the end-aligned tail used by FrameModel.

    Yielded arrays are views into an internal buffer; callers must copy before advancing.
    """
    resampler = soxr.ResampleStream(RATE, SR, 1)
    raw = bytearray(RATE * 4)
    raw_mv = memoryview(raw)
    mono_buf = np.empty(RATE, np.float32)
    buf = np.empty(WINDOW + 2 * STEP, np.float32)
    fill = seen = start = 0
    while frames:
        n = min(frames, RATE)
        nbytes = n * 4
        _read_exact(stream, raw_mv, nbytes)
        frames -= n
        stereo = np.frombuffer(raw_mv[:nbytes], "<i2").reshape(-1, 2)
        mono = mono_buf[:n]
        np.copyto(mono, stereo[:, 0])
        mono += stereo[:, 1]
        mono *= INV_65536
        block = resampler.resample_chunk(mono, last=not frames)
        blen = len(block)
        if fill + blen > len(buf):
            keep = min(fill, WINDOW)
            if keep:
                buf[:keep] = buf[fill - keep:fill]
            fill = keep
            if fill + blen > len(buf):
                grown = np.empty(fill + blen, np.float32)
                if fill:
                    grown[:fill] = buf[:fill]
                buf = grown
        buf[fill:fill + blen] = block
        fill += blen
        seen += blen
        if start + WINDOW <= seen:
            pos = fill - (seen - start)
            yield start, buf[pos:pos + WINDOW]
            start += STEP
    if seen < WINDOW:
        tail = np.zeros(WINDOW, np.float32)
        if fill:
            tail[:fill] = buf[:fill]
        yield 0, tail
    elif start - STEP + WINDOW < seen:
        yield seen - WINDOW, buf[fill - WINDOW:fill]


def detect(scores, duration):
    events = []
    for col, (_, kind, floor, smooth, minimum, gap) in enumerate(RULES):
        p = uniform_filter1d(scores[:, col], smooth)
        active = np.flatnonzero(p >= floor)
        for group in np.split(active, np.where(np.diff(active) > gap)[0] + 1):
            if len(group) < minimum:
                continue
            lo, hi = int(group[0]), int(group[-1]) + 1
            events.append({"kind": kind, "start": lo / 50, "end": min(duration, hi / 50),
                           "score": round(float(p[lo:hi].max()), 4)})
    return sorted(events, key=lambda event: event["start"])


class Detector:
    def __init__(self, root, threads):
        torch.set_num_threads(threads)
        torch.set_num_interop_threads(1)
        verify(root / "aadd.pt", WEIGHTS)
        verify(root / "whisper-small/config.json", CONFIG)
        ckpt = torch.load(root / "aadd.pt", map_location="cpu", weights_only=True)
        self.columns = [ckpt["classes"].index(rule[0]) for rule in RULES]
        self.model = WhisperFrameModel(str(root / "whisper-small"), pretrained=False)
        self.model.load_state_dict(ckpt["state_dict"])
        self.model.eval()
        self.cache = OrderedDict()

    @torch.inference_mode()
    def analyze(self, stream, episode, frames):
        if not 0 < frames <= RATE * 7200:
            raise ValueError("Invalid frame count")
        length = (frames + 881) // 882
        sums = np.zeros((length, len(RULES)), np.float64)
        counts = np.zeros(length, np.int32)
        hits = misses = 0
        source = windows(stream, frames)
        x_buf = np.empty((8, WINDOW), np.float32)
        while True:
            starts = []
            for k in range(8):
                window = next(source, None)
                if window is None:
                    break
                start, w = window
                starts.append(start)
                x_buf[k] = w
            if not starts:
                break
            x = x_buf[:len(starts)]
            key = (episode, hashlib.sha256(x).digest())
            probs = self.cache.pop(key, None)
            if probs is None:
                misses += 1
                logits = self.model(torch.from_numpy(x))
                probs = torch.sigmoid(logits.float())[:, :, self.columns].numpy()
                if len(self.cache) >= 160:
                    self.cache.popitem(last=False)
            else:
                hits += 1
            self.cache[key] = probs
            # Match AADD's half-second left-edge exclusion and overlap averaging.
            for start, p in zip(starts, probs):
                i = start // FRAME
                lo, hi = (25 if start else 0), min(len(p), length - i)
                sums[i + lo:i + hi] += p[lo:hi]
                counts[i + lo:i + hi] += 1
        scores = (sums / np.maximum(counts[:, None], 1)).astype(np.float32)
        if not np.isfinite(scores).all():
            raise ValueError("Invalid AADD scores")
        return {"hits": hits, "misses": misses, "events": detect(scores, frames / RATE),
                "scoresSha256": hashlib.sha256(scores).hexdigest()}


if __name__ == "__main__":
    detector = Detector(Path(sys.argv[1]), int(sys.argv[2]))
    stream = sys.stdin.buffer
    while header := stream.readline():
        request = json.loads(header)
        result = detector.analyze(stream, request["episode"], request["frames"])
        print(json.dumps(result, allow_nan=False), flush=True)
