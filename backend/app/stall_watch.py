"""Stall watch: notices when the audio falls behind and logs who held it up.

The sound-card callback runs on PortAudio's thread but needs the interpreter
lock for every 20 ms block. When something else in the process holds the lock
(or the event loop) for too long, blocks are lost as "input overflow" and the
listener hears drop-outs. That state has appeared once (12.12., from 18:33 until
a restart) without any clue in the log, so this watch records it as it happens:

- event loop blocked: a heartbeat coroutine ticks every 50 ms; if it is more
  than STALL_S late, the loop thread's stack is captured while it is still stuck
  and logged with the total length of the stall once it ends;
- overflow burst: if the sound card loses OVF_BURST blocks within 10 s, the
  process is profiled for PROFILE_S: per-thread CPU from /proc and, sampled at
  100 Hz, where each Python thread is spending its time.

Nothing is logged while everything runs cleanly. Reports are rate-limited.
"""
from __future__ import annotations

import asyncio
import collections
import logging
import os
import sys
import threading
import time
import traceback

log = logging.getLogger("tmv71.stall")

HEARTBEAT_S = 0.05
STALL_S = 0.3              # event loop this late -> blocked
STALL_GAP_S = 30.0         # at most one stall report per 30 s (the rest are counted)
OVF_WINDOW_S = 10.0
OVF_BURST = 5              # lost blocks within the window that start a profile
PROFILE_S = 3.0
PROFILE_GAP_S = 300.0      # at most one profile per 5 min
SAMPLE_S = 0.01

# leaf frames that mean "this thread is waiting", not working
_IDLE = {"wait", "select", "poll", "_worker", "get", "sleep", "accept",
         "recv", "recv_into", "read", "readinto", "_wait_for_tstate_lock",
         "run_forever", "_run_once", "epoll", "acquire"}


def _short(fs: traceback.FrameSummary) -> str:
    return f"{os.path.basename(fs.filename)}:{fs.lineno} {fs.name}"


def _stack(frame, depth: int = 8) -> str:
    st = traceback.extract_stack(frame)[-depth:]
    return " <- ".join(_short(f) for f in reversed(st))


def _thread_cpu() -> dict:
    """native thread id -> CPU ticks (utime + stime) of this process."""
    out = {}
    try:
        for tid in os.listdir("/proc/self/task"):
            with open(f"/proc/self/task/{tid}/stat") as fh:
                parts = fh.read().rsplit(")", 1)[1].split()
            out[int(tid)] = int(parts[11]) + int(parts[12])
    except OSError:
        pass
    return out


def _thread_comm(tid: int) -> str:
    try:
        with open(f"/proc/self/task/{tid}/comm") as fh:
            return fh.read().strip()
    except OSError:
        return "?"


class StallWatch:
    def __init__(self, audio) -> None:
        self.audio = audio
        self._beat = time.monotonic()
        self._loop_ident: int | None = None
        self._hb: asyncio.Task | None = None
        self._stop = threading.Event()
        self._th: threading.Thread | None = None
        self._stall_t0 = 0.0          # start of the stall being watched
        self._stall_stack = ""
        self._stall_last = 0.0
        self._stall_quiet = 0         # stalls not reported (rate limit)
        self._ovf_hist: collections.deque = collections.deque()
        self._prof_last = 0.0

    # -- lifecycle --------------------------------------------------------------
    def start(self) -> None:
        self._loop_ident = threading.get_ident()   # called on the loop thread
        self._hb = asyncio.get_running_loop().create_task(self._heartbeat())
        self._th = threading.Thread(target=self._run, name="stall-watch", daemon=True)
        self._th.start()

    def stop(self) -> None:
        self._stop.set()
        if self._hb:
            self._hb.cancel()

    async def _heartbeat(self) -> None:
        while True:
            self._beat = time.monotonic()
            await asyncio.sleep(HEARTBEAT_S)

    # -- watcher thread ---------------------------------------------------------
    def _run(self) -> None:
        next_ovf = 0.0
        while not self._stop.wait(HEARTBEAT_S):
            try:
                now = time.monotonic()
                self._check_loop(now)
                if now >= next_ovf:
                    next_ovf = now + 1.0
                    self._check_overflow(now)
            except Exception as exc:  # noqa: BLE001 - the watch must never die
                log.debug("stall watch: %s", exc)

    def _check_loop(self, now: float) -> None:
        late = now - self._beat
        if late > STALL_S:
            if not self._stall_t0:
                self._stall_t0 = self._beat
                fr = sys._current_frames().get(self._loop_ident)
                self._stall_stack = _stack(fr) if fr else "?"
            return
        if not self._stall_t0:
            return
        dur = self._beat - self._stall_t0          # beat resumed: stall is over
        self._stall_t0 = 0.0
        if now - self._stall_last < STALL_GAP_S:
            self._stall_quiet += 1
            return
        self._stall_last = now
        more = f" (+{self._stall_quiet} more since the last report)" if self._stall_quiet else ""
        self._stall_quiet = 0
        log.warning("event loop blocked %.0f ms%s, in: %s", dur * 1000, more, self._stall_stack)

    def _check_overflow(self, now: float) -> None:
        n = int(getattr(self.audio, "rx_overflows", 0) or 0)
        h = self._ovf_hist
        h.append((now, n))
        while h and now - h[0][0] > OVF_WINDOW_S:
            h.popleft()
        lost = n - h[0][1]
        if lost < OVF_BURST or now - self._prof_last < PROFILE_GAP_S:
            return
        self._prof_last = now
        self._profile(lost)

    def _profile(self, lost: int) -> None:
        slow0 = int(getattr(self.audio, "cb_slow", 0) or 0)
        ovf0 = int(getattr(self.audio, "rx_overflows", 0) or 0)
        cpu0 = _thread_cpu()
        t0 = time.monotonic()
        hits: dict = collections.defaultdict(collections.Counter)
        samples = 0
        me = threading.get_ident()
        while time.monotonic() - t0 < PROFILE_S and not self._stop.is_set():
            for ident, fr in sys._current_frames().items():
                if ident == me or fr is None:
                    continue
                if fr.f_code.co_name in _IDLE:
                    continue
                hits[ident][_stack(fr, 4)] += 1
            samples += 1
            time.sleep(SAMPLE_S)
        dt = time.monotonic() - t0
        cpu1 = _thread_cpu()
        hz = os.sysconf("SC_CLK_TCK")
        names = {t.ident: t.name for t in threading.enumerate()}
        native = {t.native_id: t.name for t in threading.enumerate()}
        if self._loop_ident in names:
            names[self._loop_ident] = "event-loop"
        busy = sorted(((cpu1.get(t, 0) - c) / hz / dt * 100, t) for t, c in cpu0.items())
        busy = [f"{native.get(t) or _thread_comm(t)}[{t}] {p:.0f}%"
                for p, t in reversed(busy) if p >= 2][:8]
        ovf = int(getattr(self.audio, "rx_overflows", 0) or 0) - ovf0
        slow = int(getattr(self.audio, "cb_slow", 0) or 0) - slow0
        log.warning("audio drop-outs: %d lost blocks in %.0f s; profile over %.1f s: "
                    "%d more lost, %d slow callbacks; thread CPU: %s",
                    lost, OVF_WINDOW_S, dt, ovf, slow, ", ".join(busy) or "-")
        for ident, cnt in hits.items():
            total = sum(cnt.values())
            if total < samples * 0.05:              # under 5 % of the time: noise
                continue
            top = "; ".join(f"{100 * k / samples:.0f}% {s}" for s, k in cnt.most_common(3))
            log.warning("  %s busy %.0f%%: %s", names.get(ident, ident),
                        100 * total / samples, top)
