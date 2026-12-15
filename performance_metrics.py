"""Bounded, payload-free local diagnostics; never record account data or queries."""

from collections import deque
from contextlib import contextmanager
import threading
import time

_SAMPLES = deque(maxlen=200)
_LOCK = threading.Lock()


def _append(sample):
    with _LOCK:
        _SAMPLES.append(sample)


@contextmanager
def measure_operation(operation):
    started = time.perf_counter()
    counts = {}
    try:
        yield counts
    finally:
        _append({
            "operation": operation,
            "durationMs": round((time.perf_counter() - started) * 1000, 2),
            **counts,
        })


def record_request_duration(operation, duration_ms, status=None):
    """Record a slow request using only method, path and timing (no payload)."""
    sample = {"operation": operation, "durationMs": round(duration_ms, 2)}
    if status is not None:
        sample["status"] = status
    _append(sample)


def performance_snapshot():
    with _LOCK:
        return {"capacity": _SAMPLES.maxlen, "samples": [dict(sample) for sample in _SAMPLES]}
