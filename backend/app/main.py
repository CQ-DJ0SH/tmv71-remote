"""FastAPI application: REST control endpoints + live-status WebSocket.

Serves the built SPA frontend from ``settings.frontend_dir`` at "/" when present.
"""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
import glob
import json
import gc
import logging
import math
import mimetypes
import os
import random
import re
import time
import urllib.request
from contextlib import asynccontextmanager


def _cap_malloc_arenas(n: int = 2) -> None:
    """Keep glibc from spreading the heap over a per-thread arena each.

    Measured on this Pi: 34 threads had grown 30 anonymous 64 MB arenas (3 GB
    of address space). Every arena fragments on its own and malloc_trim() can
    only hand back what sits at an arena's top, so RSS crept roughly 40 MB/h
    for each connected listener even with the reclaim loop running. Capping the
    arenas makes the audio path reuse the same few heaps instead.

    Called before numpy/sounddevice bring up their thread pools, since the cap
    only applies to arenas created after it. MALLOC_ARENA_MAX wins if set, so
    the trade (memory vs. allocator parallelism) stays overridable.
    """
    if os.environ.get("MALLOC_ARENA_MAX"):
        return
    import ctypes
    try:
        ctypes.CDLL("libc.so.6").mallopt(-8, n)        # -8 = M_ARENA_MAX
    except Exception:  # noqa: BLE001
        pass                                           # not glibc: nothing to cap


_cap_malloc_arenas()

import numpy as np                                     # noqa: E402

from fastapi import (FastAPI, HTTPException, Response, UploadFile, WebSocket,
                     WebSocketDisconnect)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from . import memory as memory_io
from .config import APP_VERSION, save_runtime, settings
from .models import (AsrManualRequest, AsrModsRequest, AudioDeviceRequest, AudioDualRequest, AudioGainRequest,
                     AutoPowerOffRequest, HamBirdRequest, KissConfigRequest,
                     BandDisplayRequest, BandLockRequest, BandModeRequest,
                     CallsignRequest,
                     ThemeRequest,
                     ControlBandRequest, DataBandRequest,
                     DtmfMemory, FrequencyRequest, GpioConfigRequest,
                     AudioBufferRequest,
                     MemoryChannel, MixerSetRequest, PowerRequest,
                     PowerSwitchRequest, TonesRequest, DigiConfig, DigiTxRequest,
                     SelcallConfig, SelcallTxRequest, AsrConfigRequest, AsrListUrlRequest,
                     AudioRecordRequest,
                     PttBandRequest, PttRequest, RadioInfo, RadioStatus,
                     Tone1750Request,
                     RecallRequest, ScanStartRequest, SerialConfig,
                     SquelchRequest, StepRequest, VfoUpdate, WebRTCOffer,
                     HackRFConfig,
                     LogConfigRequest, LogLookupRequest, LogQsoRequest,
                     LogDeleteRequest, AsrRenameRequest, AsrSpeakerRequest,
                     AsrJammerFlagRequest, AsrNameRequest)
from . import aprs
from . import kiss
from .stall_watch import StallWatch
from . import mixer
from . import opus_mono
from . import speaker_id
from . import sys_history
from . import tlscert
from . import system_info
from . import updater
from .power_switch import MIN_OFF_S, PowerSwitch
from .webrtc_audio import (RadioAudio, RadioRxTrack, consume_mic, SAMPLE_RATE,
                           ROGER_BEEP_S)
from . import digimodes
from . import selcall
from . import callsign_asr
from . import callsign_list
from .logbook import logbook, band_for_hz, _FM_MODE, LogError
from aiortc import RTCPeerConnection, RTCSessionDescription
from .radio_service import RadioService
from .tmv71 import TMV71Error, MR_MODE
from .hackrf_sdr import HackRFSpectrum
from .state import ConnectionManager

logging.basicConfig(level=logging.INFO)

manager = ConnectionManager()
service = RadioService(manager)


def _control_band_freq():
    """Current control-band RX frequency (Hz) for the HackRF follow mode."""
    try:
        st = service.status
        b = st.control_band or 0
        return st.bands[b].rx_freq if st.bands and b < len(st.bands) else None
    except Exception:  # noqa: BLE001
        return None


sdr = HackRFSpectrum(freq_getter=_control_band_freq)


power_switch = PowerSwitch(settings.gpio_power_pin, settings.gpio_active_high)
radio_audio = RadioAudio(device=settings.audio_device,
                         rx_gain=settings.rx_gain, tx_gain=settings.tx_gain,
                         tx_buffer_ms=settings.tx_buffer_ms,
                         ptt_tail_ms=settings.ptt_tail_ms,
                         tx_lowpass=settings.tx_lowpass_enabled,
                         rx_lowpass=settings.rx_lowpass_enabled,
                         tx_auto_gain=settings.tx_auto_gain,
                         rx_deemph=settings.rx_deemph_enabled,
                         rx_squelch=settings.rx_squelch_enabled,
                         rx_buffer_ms=settings.rx_buffer_ms,
                         tx_preemph=settings.tx_preemph_enabled,
                         tx_comp=settings.tx_comp_enabled,
                         rx_deemph_us=settings.rx_deemph_us,
                         dual=settings.audio_dual,
                         listen_device=settings.audio_listen_device,
                         data_gain=settings.data_gain,
                         rx_hp_hz=settings.rx_hp_hz)
pcs: set = set()      # active WebRTC peer connections


class DigiService:
    """CW/RTTY decode (off the radio RX audio) + encode/transmit (keys PTT).

    The decoder runs as a background loop pulling RX blocks from ``audio``;
    decoded text is pushed to WebSocket subscribers. Transmit encodes the text,
    keys PTT, plays the audio into the mic path, then un-keys."""

    def __init__(self, audio: RadioAudio):
        self.audio = audio
        self.mode = "cw"
        self.cw_wpm = 18.0
        self.cw_pitch = 700.0
        self.cw_auto = True
        self.rtty_baud = 45.45
        self.rtty_shift = 170.0
        self.rtty_mark = 2125.0
        self.pocsag_baud = 1200
        self.pocsag_addr = 1234567
        self.pocsag_func = 3
        self.pocsag_alpha = True       # DAPNET etc. are alphanumeric (7-bit ASCII)
        self.pocsag_listen_all = True
        self.rx = False
        self._dec = None
        self.aprs_debug = True         # per-frame decoder detail line
        self._aprs_last = None         # last APRS counters pushed to the panel
        self._subs: set = set()
        self._task = None
        self._tx_lock = asyncio.Lock()
        self.kiss = None               # kiss.KissServer, set below
        self._kiss_dec = None          # own APRS decoder while the panel decodes something else
        self._kiss_task = None

    def status(self) -> dict:
        st = {"mode": self.mode, "rx": self.rx, "tx": self.audio.digi_tx_busy(),
              "aprs_debug": self.aprs_debug,
              "cw_wpm": self.cw_wpm, "cw_pitch": self.cw_pitch, "cw_auto": self.cw_auto,
                "rtty_baud": self.rtty_baud, "rtty_shift": self.rtty_shift,
                "rtty_mark": self.rtty_mark,
                "pocsag_baud": self.pocsag_baud, "pocsag_addr": self.pocsag_addr,
                "pocsag_func": self.pocsag_func, "pocsag_alpha": self.pocsag_alpha,
                "pocsag_listen_all": self.pocsag_listen_all}
        if self.mode == "aprs" and self._dec is not None:
            try:
                st["aprs"] = self._dec.status()
            except Exception:  # noqa: BLE001
                pass
        return st

    def cw_wpm_live(self):
        """Current auto-detected CW speed (WPM), or None when not applicable."""
        if self.mode == "cw" and self.cw_auto and self.rx and self._dec is not None:
            try:
                return self._dec.current_wpm()
            except Exception:  # noqa: BLE001
                return None
        return None

    def cw_pitch_live(self):
        """Current auto-tracked CW tone (Hz), or None when not applicable."""
        if self.mode == "cw" and self.cw_auto and self.rx and self._dec is not None:
            try:
                return self._dec.current_pitch()
            except Exception:  # noqa: BLE001
                return None
        return None

    async def _beacon(self, comment: str, set_ptt) -> dict:
        """Transmit one position beacon for this station.

        Nothing is digipeated or gated — this announces this station and stops.
        The position is the centre of the configured Maidenhead square, which is
        why the locator should have six characters or more; four would put the
        beacon anywhere within about 100 km."""
        call = (settings.callsign or "").strip().upper()
        if not call:
            raise HTTPException(400, "No own callsign — Settings > General")
        if not settings.locator:
            raise HTTPException(400, "No locator — Settings > General")
        try:
            lat, lon = aprs.locator_to_latlon(settings.locator)
            pcm, line = aprs.beacon(call, lat, lon, comment=comment,
                                    path=["WIDE1-1"], fs=SAMPLE_RATE)
        except ValueError as e:
            raise HTTPException(400, str(e))
        async with self._tx_lock:
            await set_ptt(True)
            self.audio.play_digi(pcm)
            deadline = time.monotonic() + len(pcm) / SAMPLE_RATE + 3.0
            while self.audio.digi_tx_busy() and time.monotonic() < deadline:
                await asyncio.sleep(0.05)
            await set_ptt(False)
        self._broadcast(f"{time.strftime('%H:%M:%S')} ◀ beacon sent: {line}\n")
        return {"sent": line}

    def _announce(self) -> None:
        """Say what the decoder is, in the window where its output lands."""
        self._aprs_last = None         # a fresh decoder starts its counts at zero
        banner = getattr(self._dec, "BANNER", "")
        if banner:
            self._broadcast(banner)

    def _new_decoder(self):
        if self.mode == "rtty":
            return digimodes.RTTYDecoder(SAMPLE_RATE, self.rtty_baud,
                                         self.rtty_shift, self.rtty_mark)
        if self.mode == "pocsag":
            return digimodes.POCSAGDecoder(SAMPLE_RATE, self.pocsag_baud,
                                           self.pocsag_alpha, self.pocsag_addr,
                                           self.pocsag_listen_all)
        if self.mode == "aprs":
            return aprs.APRSDecoder(SAMPLE_RATE, self.aprs_debug)
        return digimodes.CWDecoder(SAMPLE_RATE, self.cw_pitch, self.cw_wpm, self.cw_auto)

    def configure(self, cfg: DigiConfig) -> dict:
        changed = False
        if cfg.cw_auto is not None and cfg.cw_auto != self.cw_auto:
            self.cw_auto = cfg.cw_auto
            changed = True
        if cfg.aprs_debug is not None and cfg.aprs_debug != self.aprs_debug:
            self.aprs_debug = cfg.aprs_debug
            changed = True
        for f in ("mode", "cw_wpm", "cw_pitch", "rtty_baud", "rtty_shift", "rtty_mark",
                  "pocsag_baud", "pocsag_addr", "pocsag_func", "pocsag_alpha",
                  "pocsag_listen_all"):
            v = getattr(cfg, f)
            if v is not None and getattr(self, f) != v:
                setattr(self, f, v)
                changed = True
        if cfg.rx is not None:
            self.set_rx(cfg.rx)
        elif changed and self.rx:
            self._dec = self._new_decoder()
            self._announce()       # restart decoder with new params
        return self.status()

    def set_rx(self, on: bool) -> None:
        self.rx = on
        self._sync_rx_audio()
        self._dec = self._new_decoder() if on else None
        if on:
            self._announce()

    def subscribe(self) -> "asyncio.Queue":
        q: asyncio.Queue = asyncio.Queue()
        self._subs.add(q)
        return q

    def unsubscribe(self, q) -> None:
        self._subs.discard(q)

    def _broadcast(self, text: str) -> None:
        for q in list(self._subs):
            try:
                q.put_nowait(text)
            except Exception:  # noqa: BLE001
                pass

    def _kiss_wants_rx(self) -> bool:
        return self.kiss is not None and self.kiss.active

    def _sync_rx_audio(self) -> None:
        """RX audio flows while the panel decodes or a KISS client listens."""
        want = self.rx or self._kiss_wants_rx()
        if want != self.audio.digi_rx:
            self.audio.set_digi_rx(want)

    async def start(self) -> None:
        self._task = asyncio.create_task(self._decode_loop())
        self._kiss_task = asyncio.create_task(self._kiss_tx_loop())

    async def stop(self) -> None:
        for t in (self._task, self._kiss_task):
            if t:
                t.cancel()

    async def _decode_loop(self) -> None:
        while True:
            await asyncio.sleep(0.12)
            # KISS: a client needs APRS frames even while the panel is off or
            # in another mode — then a second, quiet decoder runs on the same
            # audio; in APRS mode the panel's decoder serves both.
            kiss_rx = self._kiss_wants_rx()
            panel_aprs = self.rx and self._dec is not None and self.mode == "aprs"
            if kiss_rx and not panel_aprs:
                if self._kiss_dec is None:
                    self._kiss_dec = aprs.APRSDecoder(SAMPLE_RATE, verbose=False)
            else:
                self._kiss_dec = None
            self._sync_rx_audio()
            if not self.audio.digi_rx:
                continue
            pcm = self.audio.pop_digi_rx()
            if pcm is None or len(pcm) == 0:
                continue
            if self._kiss_dec is not None:
                try:
                    await asyncio.to_thread(self._kiss_dec.feed, pcm)
                except Exception:  # noqa: BLE001
                    pass
                for fr in self._kiss_dec.take_raw():
                    self.kiss.send(fr)
            if not self.rx or self._dec is None:
                continue
            try:
                text = await asyncio.to_thread(self._dec.feed, pcm)
            except Exception:  # noqa: BLE001
                continue
            if text:
                self._broadcast(text)
            if self.mode == "aprs":
                frames = self._dec.take_raw()
                if kiss_rx:
                    for fr in frames:
                        self.kiss.send(fr)
                # The panel reads its counters from "status", which is only sent
                # on connect and on a config change — so they stood still while
                # traffic ran. Push them whenever they move; a CRC failure
                # changes them without producing a single line of text.
                try:
                    st = self._dec.status()
                except Exception:  # noqa: BLE001
                    st = None
                if st is not None:
                    key = (st["frames"], st["damaged"], st["noise"], st["stations"])
                    if key != self._aprs_last:
                        self._aprs_last = key
                        self._broadcast({"t": "aprsstat", **st})

    # --- KISS transmit ---------------------------------------------------
    @staticmethod
    def _kiss_band() -> int:
        """The band KISS frames go out on: the setting, or the current PTT band."""
        b = settings.kiss_tx_band
        return b if b in (0, 1) else (service.status.ptt_band or 0)

    async def _channel_busy(self) -> bool:
        """Someone on the frequency, or this station already transmitting."""
        if service.transmitting or self.audio.digi_keyed:
            return True
        st = service.status
        if not st.connected or getattr(service, "_scanning", False):
            return False                   # cannot tell — set_ptt reports the real fault
        try:
            return bool(await asyncio.to_thread(
                service.radio.get_squelch_open, self._kiss_band()))
        except Exception:  # noqa: BLE001
            return False

    async def _wait_clear(self) -> bool:
        """p-persistence CSMA as a TNC does it: 100 ms slots, p = 63/256."""
        deadline = time.monotonic() + KISS_BUSY_MAX_S
        while time.monotonic() < deadline:
            if not await self._channel_busy() and random.random() < 63 / 256:
                return True
            await asyncio.sleep(0.1)
        return False

    async def _kiss_tx_loop(self) -> None:
        while True:
            try:
                if self.kiss is None:
                    await asyncio.sleep(1.0)
                    continue
                frames = [await self.kiss.queue.get()]
                if not await self._wait_clear():
                    n = len(frames) + self.kiss.queue.qsize()
                    while not self.kiss.queue.empty():
                        self.kiss.queue.get_nowait()
                    self.kiss.dropped += n
                    self._broadcast(f"{time.strftime('%H:%M:%S')} ✗ KISS: channel busy for "
                                    f"{KISS_BUSY_MAX_S:.0f} s — {n} frame(s) not sent\n")
                    continue
                # whatever queued meanwhile goes out in the same key-up, within limits
                total = sum(len(f) for f in frames)
                while not self.kiss.queue.empty() and total < KISS_MAX_KEY_BYTES:
                    f = self.kiss.queue.get_nowait()
                    frames.append(f)
                    total += len(f)
                await self._kiss_transmit(frames)
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001
                logging.getLogger("tmv71").warning("KISS transmit: %s", e)
                self._broadcast(f"{time.strftime('%H:%M:%S')} ✗ KISS transmit failed: {e}\n")
                await asyncio.sleep(1.0)

    async def _kiss_transmit(self, frames: list) -> None:
        parts = [aprs.modulate(aprs.with_fcs(f), SAMPLE_RATE,
                               self.kiss.txdelay_ms if i == 0 else 30)
                 for i, f in enumerate(frames)]
        pcm = np.concatenate(parts)
        async with self._tx_lock:
            touch_activity()
            # a fixed KISS TX band: move the PTT band there for this key-up only
            # and put it back afterwards, so voice keeps its band
            band, prev = self._kiss_band(), service.status.ptt_band
            moved = settings.kiss_tx_band in (0, 1) and prev is not None and prev != band
            if moved:
                await service.set_ptt_band(band)
            try:
                await service.set_ptt(True)
                try:
                    self.audio.play_digi(pcm)
                    deadline = time.monotonic() + len(pcm) / SAMPLE_RATE + 3.0
                    while self.audio.digi_tx_busy() and time.monotonic() < deadline:
                        await asyncio.sleep(0.05)
                    self.audio.stop_digi_tx()
                finally:
                    await service.set_ptt(False)
            finally:
                if moved:
                    await service.set_ptt_band(prev)
        self.kiss.tx += len(frames)
        ts = time.strftime("%H:%M:%S")
        for f in frames:
            self._broadcast(f"{ts} ◀ KISS: {aprs.frame_text(f)}\n")

    async def decode_recording(self) -> dict:
        """Run the current-mode decoder over the raw RX recorder buffer and push
        the result to the decode window — lets you decode a captured signal
        off-line (the live decoder only ever sees the radio's live RX)."""
        pcm = self.audio.rec_pcm()
        if pcm is None or len(pcm) == 0:
            return {"text": "", "empty": True}
        dec = self._new_decoder()               # fresh decoder, current mode + params
        step = SAMPLE_RATE // 4                  # 0.25 s chunks

        def run() -> str:
            out = [dec.feed(pcm[i:i + step]) for i in range(0, len(pcm), step)]
            return "".join(out).strip()

        text = await asyncio.to_thread(run)
        self._broadcast("\n[REC %.0fs] %s\n" % (len(pcm) / SAMPLE_RATE, text or "(nothing decoded)"))
        return {"text": text}

    async def transmit(self, text: str, set_ptt) -> dict:
        text = (text or "").strip()
        # APRS first: a beacon needs no text — the comment is optional, and the
        # position comes from the station's locator, not from what was typed.
        if self.mode == "aprs":
            return await self._beacon(text, set_ptt)
        if not text:
            return {"sent": ""}
        if self.mode == "rtty":
            pcm = digimodes.rtty_encode(text, self.rtty_baud, self.rtty_shift,
                                        self.rtty_mark, SAMPLE_RATE)
        elif self.mode == "pocsag":
            pcm = digimodes.pocsag_encode(text, self.pocsag_addr, self.pocsag_baud,
                                          self.pocsag_func, self.pocsag_alpha, SAMPLE_RATE)
        else:
            pcm = digimodes.cw_encode(text, self.cw_wpm, self.cw_pitch, SAMPLE_RATE)
        if len(pcm) == 0:
            return {"sent": ""}
        async with self._tx_lock:
            await set_ptt(True)
            self.audio.play_digi(pcm)
            deadline = time.monotonic() + len(pcm) / SAMPLE_RATE + 3.0
            while self.audio.digi_tx_busy() and time.monotonic() < deadline:
                await asyncio.sleep(0.05)
            self.audio.stop_digi_tx()
            await set_ptt(False)
        return {"sent": text}


KISS_BUSY_MAX_S = 20.0           # give up on a frame after this long on a busy channel
KISS_MAX_KEY_BYTES = 600          # about 4.5 s of AFSK per key-up at most

kiss_srv = kiss.KissServer()
digi = DigiService(radio_audio)
digi.kiss = kiss_srv


class SelcallService:
    """Classic 5-tone selective call: decode off RX, encode/transmit (keys PTT).

    When ``own`` is set, a decoded code equal to it is flagged as "our call"
    (the UI uses that to release its mute). Decoded codes + call events are
    pushed to WebSocket subscribers."""

    def __init__(self, audio: RadioAudio):
        self.audio = audio
        self.standard = "zvei1"
        self.tone_ms = 70.0
        self.own = "".join(c for c in (settings.selcall_own or "") if c.isdigit())[:5]
        self.code = "".join(c for c in (settings.selcall_code or "") if c.isdigit())[:5]
        self.rx = False
        self._dec = None
        self._subs: set = set()
        self._task = None
        self._tx_lock = asyncio.Lock()

    def status(self) -> dict:
        return {"standard": self.standard, "tone_ms": self.tone_ms,
                "own": self.own, "code": self.code,
                "rx": self.rx, "tx": self.audio.digi_tx_busy(),
                "standards": list(selcall.STANDARDS.keys())}

    def _new_decoder(self):
        return selcall.SelcallDecoder(self.standard, self.tone_ms, SAMPLE_RATE)

    def configure(self, cfg: SelcallConfig) -> dict:
        changed = False
        for f in ("standard", "tone_ms"):
            v = getattr(cfg, f)
            if v is not None and getattr(self, f) != v:
                setattr(self, f, v)
                changed = True
        if cfg.own is not None:
            own = "".join(c for c in cfg.own if c.isdigit())[:5]
            if own != self.own:
                self.own = own
                save_runtime(selcall_own=own)
        if cfg.code is not None:
            code = "".join(c for c in cfg.code if c.isdigit())[:5]
            if code != self.code:
                self.code = code
                save_runtime(selcall_code=code)
        if cfg.rx is not None:
            self.set_rx(cfg.rx)
        elif changed and self.rx:
            self._dec = self._new_decoder()
        return self.status()

    def set_rx(self, on: bool) -> None:
        self.rx = on
        self.audio.set_sel_rx(on)
        self._dec = self._new_decoder() if on else None

    def subscribe(self):
        q: asyncio.Queue = asyncio.Queue()
        self._subs.add(q)
        return q

    def unsubscribe(self, q) -> None:
        self._subs.discard(q)

    def _broadcast(self, msg: dict) -> None:
        for q in list(self._subs):
            try:
                q.put_nowait(msg)
            except Exception:  # noqa: BLE001
                pass

    async def start(self) -> None:
        self._task = asyncio.create_task(self._decode_loop())

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()

    async def _decode_loop(self) -> None:
        while True:
            await asyncio.sleep(0.12)
            if not self.rx or self._dec is None:
                continue
            pcm = self.audio.pop_sel_rx()
            if pcm is None or len(pcm) == 0:
                continue
            try:
                codes = await asyncio.to_thread(self._dec.feed, pcm)
            except Exception:  # noqa: BLE001
                continue
            for code in codes:
                mine = bool(self.own) and code == self.own
                self._broadcast({"t": "call", "code": code, "mine": mine})

    async def transmit(self, code: str, set_ptt) -> dict:
        code = "".join(c for c in (code or "") if c.isdigit())[:5]
        if not code:
            return {"sent": ""}
        pcm = selcall.encode(code, self.standard, self.tone_ms, SAMPLE_RATE)
        if len(pcm) == 0:
            return {"sent": ""}
        async with self._tx_lock:
            await set_ptt(True)
            self.audio.play_digi(pcm)
            deadline = time.monotonic() + len(pcm) / SAMPLE_RATE + 3.0
            while self.audio.digi_tx_busy() and time.monotonic() < deadline:
                await asyncio.sleep(0.05)
            self.audio.stop_digi_tx()
            await set_ptt(False)
        return {"sent": code}


sel = SelcallService(radio_audio)


VOTE_WINDOW_S = 12.0     # repetition-voting window (an over's repeats fall inside)
VOID_MIN_VOTES = 2       # an unlisted (VOID) hit must repeat this often to be shown


def _town_line(info: dict) -> str:
    """How the town is written where the register comes from: "12249 Berlin"
    in Germany, "Dayton, OH 45402" in the States."""
    city, zip_, st = (info.get("city", ""), info.get("zip", ""),
                      info.get("state", ""))
    if st:
        return " ".join(x for x in (", ".join(y for y in (city, st) if y),
                                    zip_) if x)
    return " ".join(x for x in (zip_, city) if x)


class CallsignService:
    """Off-air callsign recognition via grammar-constrained Vosk ASR.

    While enabled it pulls RX blocks (only while the squelch is open, i.e.
    ``rx_busy``), feeds Vosk restricted to the phonetic/spelling alphabets +
    German digits, extracts German callsigns (prefix D), dedupes, looks each up
    on QRZ and pushes the result to WebSocket subscribers (title bar + toast).
    The model is loaded lazily on first enable so the dependency is optional."""

    def __init__(self, audio: RadioAudio):
        self.audio = audio
        self.enabled = False
        self._rec = None                       # lazy callsign_asr.CallsignRecognizer
        self._subs: set = set()
        self._task = None
        self._seen: dict = {}                  # callsign -> last-emit monotonic ts
        self._repeat_s = 90.0                  # suppress a repeat of the same call
        self._recent: list = []                # (ts, call) for repetition voting
        self._log: list = self._log_load()     # ASR contact log (ring buffer of last N), kept on disk
        self._calls: dict = {}       # call -> {class,name,city,zip,street} (empty: unverified)
        self._list_job = {"busy": False, "error": ""}   # register download + rebuild, see load_list
        self._suspended = False                # off because the radio is powered down
        self._lock = asyncio.Lock()
        # --- speaker segmentation (see speaker_id.py) ---
        self._spk = speaker_id.SpeakerBook(self._model_dir)
        self._seg: list = []          # 48 kHz chunks of the over being collected
        self._seg_t0 = 0.0            # monotonic start of that over
        self._seg_speech = 0.0        # seconds of speech in it
        self._seg_quiet = 0.0         # seconds since speech last stopped
        self._seg_lev: list = []      # recent frame levels (noise floor)
        self._seg_thr = self.SPEECH_DB
        self._marks: list = []        # (ts, call, by_hand) labels for the over
        self._challenge: dict = {}    # call -> voiceprint contradicting a young profile
        # Why so few voices get learned is the first question the panel raises,
        # so the segmenter counts what it did with each over instead of leaving
        # it to guesswork.
        self.browsers = 0        # pages on /ws/callsign (the HamBird server is not one)
        self._seg_stat = {"overs": 0, "short": 0, "nocall": 0, "multi": 0,
                          "enrol": 0, "match": 0, "accept": 0, "manual": 0,
                          # why a labelled over was still not learned from
                          "brief": 0, "early": 0, "void": 0, "order": 0}
        self._spk_last = None         # (ts, vector) of the last unlabelled over
        # auto-DROP on a jammer: checks while the over is still running
        self._jam_i = 0               # next entry of JAM_CHECK_S to run
        self._jam_busy = False        # an embedding for the check is under way
        self._jam_hit = False         # this over already dropped
        # voice match while the over is still running
        self._live_i = 0              # next entry of LIVE_CHECK_S to run
        self._live_busy = False       # an embedding for the check is under way
        self._live_hit = False        # this over is already assigned
        self._live_vec = None         # (t0 of the over, its latest voiceprint)

    def _model_dir(self) -> str:
        if settings.asr_model_dir:
            return settings.asr_model_dir
        return os.path.normpath(os.path.join(
            os.path.dirname(__file__), "..", "..", "models",
            callsign_asr.region(settings.asr_region).model))

    @property
    def available(self) -> bool:
        try:
            import vosk  # noqa: F401
        except Exception:  # noqa: BLE001
            return False
        return os.path.isdir(self._model_dir())

    def status(self) -> dict:
        return {"enabled": self.enabled, "available": self.available,
                "ready": self._rec is not None, "suspended": self._suspended,
                "region": settings.asr_region, "calls": len(self._calls),
                "list": self.list_status(),
                "spk": self.spk_status()}

    def list_status(self) -> dict:
        """The register on disk: how many callsigns, from when, and the reload job."""
        cache = callsign_list.cache_path(settings.asr_region)
        try:
            date = os.path.getmtime(cache)
        except OSError:
            date = 0
        std = callsign_list.register_url(settings.asr_region)
        return {"count": len(self._calls), "date": date,
                "url": self.list_url(settings.asr_region), "url_default": std,
                **self._list_job}

    @staticmethod
    def list_url(region: str) -> str:
        """Where the register of a region is fetched: the operator's address if
        one is set in the settings, else the built-in one."""
        own = (settings.asr_list_urls or {}).get(region, "")
        return own or callsign_list.register_url(region)

    def set_list_url(self, url: str) -> dict:
        reg = settings.asr_region
        urls = dict(settings.asr_list_urls or {})
        url = (url or "").strip()
        if url and url != callsign_list.register_url(reg):
            urls[reg] = callsign_list.check_url(url)
        else:
            urls.pop(reg, None)                 # the built-in one needs no entry
        settings.asr_list_urls = urls
        save_runtime(asr_list_urls=urls)
        self._broadcast({"t": "status", **self.status()})
        return self.status()

    async def load_list(self) -> None:
        """Fetch the current Rufzeichenliste and rebuild the cache from it.

        The download goes next to the old PDF and replaces it only once the
        cache has been built from it, so a failed run leaves both as they were.
        The build is the converter of callsign_list (name, town, street, zip),
        run as a process of its own: it takes minutes and must not hold up the
        audio. The list in memory is swapped at the end.
        """
        import sys
        log = logging.getLogger("tmv71")
        reg = settings.asr_region if settings.asr_region in callsign_list.REGISTER_URLS else "de"
        pdf = settings.asr_calllist_pdf or callsign_list.default_pdf_path(reg)
        # the converter tells the FCC zip from the PDF by the file's ending,
        # so the download keeps it: l_amat.new.zip, not l_amat.zip.new
        root, ext = os.path.splitext(pdf)
        cache, new = callsign_list.cache_path(reg), root + ".new" + ext
        self._list_job.update(busy=True, error="")
        self._broadcast({"t": "status", **self.status()})
        try:
            await asyncio.to_thread(callsign_list.fetch_register, new, reg,
                                    self.list_url(reg))
            proc = await asyncio.create_subprocess_exec(
                sys.executable, "-m", "app.callsign_list", "--region", reg, new, cache,
                cwd=os.path.normpath(os.path.join(os.path.dirname(__file__), "..")),
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            out, err = await asyncio.wait_for(proc.communicate(), 1800)
            if proc.returncode:
                raise RuntimeError((err.decode(errors="replace").strip().splitlines() or ["failed"])[-1])
            os.replace(new, pdf)
            if settings.asr_region == reg:      # still the region it was started for
                self._calls = await asyncio.to_thread(callsign_list.load, pdf, cache)
            log.info("callsign list: reloaded from %s (%s)",
                     "the FCC" if reg == "us" else "the Bundesnetzagentur",
                     (out.decode(errors="replace").strip().splitlines() or [""])[0])
            self._add_log(f"register reloaded: {len(self._calls)} callsigns")
        except Exception as exc:  # noqa: BLE001 - shown in the settings
            self._list_job["error"] = str(exc)[:200]
            log.warning("callsign list: reload failed: %s", exc)
            try:
                os.remove(new)
            except OSError:
                pass
        self._list_job["busy"] = False
        self._broadcast({"t": "status", **self.status()})

    def spk_status(self) -> dict:
        return {"available": self._spk.available,
                "seg": dict(self._seg_stat),
                "enabled": bool(settings.spk_enabled),
                "act": bool(settings.spk_act),
                "threshold": settings.spk_threshold,
                "margin": settings.spk_margin,
                "jam_drop": bool(settings.jam_drop),
                "jam_threshold": settings.jam_threshold,
                **self._spk_stats()}

    def _spk_stats(self) -> dict:
        st = self._spk.stats()
        for v in st.get("voices", []):           # holder from the offline register
            info = self._calls.get(v["call"]) or {}
            if info.get("name"):
                v["name"] = info["name"]
                v["city"] = info.get("city", "")
        return st

    def mark_manual(self, call: str) -> dict:
        """A hand-picked card is a label — use it to learn the voice.

        Only recognised callsigns used to teach anything, and in a round most
        overs carry none, so the profiles grew at a crawl. Picking a card by
        hand says exactly what the recogniser could not: whose voice this is.

        Two cases, never both. While an over is running the pick labels THAT
        over, and the segmenter files it when the over closes. Between overs it
        labels the one that just ended — the correction usually arrives a moment
        too late, and holding the last unlabelled voiceprint for a few seconds
        is what makes that click count."""
        call = "".join(c for c in (call or "").upper() if c.isalnum())
        if len(call) < 3 or not settings.spk_enabled or not self._spk.available:
            return {"call": call, "learned": ""}
        if self._is_relay(call):
            # a repeater has no voice: the pick labels nothing, and it must not
            # use up the voiceprint a correct click may still claim
            return {"call": call, "learned": "", "relay": True}
        now = time.monotonic()
        if self._seg:                       # an over is in progress
            # flagged as picked by hand: the enrolment rule weighs a heard
            # callsign by where in the over it fell, which is a guess about
            # who was speaking. A human pick is not a guess, so it is exempt.
            self._marks.append((now, call, True))
            return {"call": call, "learned": "current"}
        last = self._spk_last
        if last and now - last[0] <= self.MANUAL_BACK_S:
            self._spk_last = None
            # A click between overs is a guess about WHICH over it means: most
            # often the station that was just called, clicked as it starts — so
            # the over it lands on is the net control's announcement. That
            # voice must not be filed under the station it called.
            if not self._is_mod(call) and self._mod_voice(call, last[1]):
                return {"call": call, "learned": "", "mod_voice": True}
            # ...nor any other known station's (or a voice unlike the profile)
            if self._label_doubt(call, last[1]):
                return {"call": call, "learned": "", "doubt": True}
            n = self._spk.enrol(call, last[1])
            self._seg_stat["manual"] += 1
            self._broadcast({"t": "asrvoice", "event": "enrol", "call": call,
                             "n": n, "dur": 0, "manual": True,
                             "profiles": self._spk.stats()["profiles"]})
            return {"call": call, "learned": "previous", "n": n}
        return {"call": call, "learned": ""}

    @staticmethod
    def _is_mod(call: str) -> bool:
        """Net control (MOD in the panel) is not learned from heard calls: it is
        named in nearly every over, so such a profile soaks up the voices it
        hands over to. Hand picks still teach it (see _speaker_job)."""
        return bool(call) and call in (settings.asr_mods or [])

    # A voice this close to the net control's profile is the net control.
    # Measured 14.12.: its own overs score 0.70-0.84 against DM5RS, other
    # stations' overs stay below 0.6 against it.
    MOD_GUARD = 0.65
    # profile-to-profile: DK1FAM / DB0TUD / DO2DLF, filled with net control's
    # announcements, sat at 0.70-0.91 against it; honest neighbours mostly < 0.65
    MOD_NEAR = 0.68

    def _mod_voice(self, call: str, vec) -> bool:
        """The over was labelled `call` from a HEARD callsign, but is the voice
        the net control's? It names the next station at the end of its own over
        ("DO2DLF, bitte"), and that last call would otherwise file the
        moderator's voice under the station it called."""
        for mod in settings.asr_mods or []:
            s_mod = self._spk.score(vec, mod)
            if s_mod is None or s_mod < self.MOD_GUARD:
                continue
            s_call = self._spk.score(vec, call)
            if s_call is None or s_mod > s_call:
                self._seg_stat["modvoice"] = self._seg_stat.get("modvoice", 0) + 1
                logging.getLogger("tmv71").info(
                    "voice: over labelled %s is net control %s (%.3f vs %s) - not learned",
                    call, mod, s_mod, "none" if s_call is None else f"{s_call:.3f}")
                return True
        return False

    # Guards for a label that came from a HEARD callsign, or from a click made
    # after the over (a hand pick DURING the over is exempt). Measured
    # 9.-22.12.: a station against its own profile scores 0.57-0.84, a foreign
    # voice mostly below 0.60.
    OWN_MIN = 0.50       # below this the over is not the profile's voice
    KNOWN_MIN = 0.70     # at/above this (and clear of the rest) it is someone known
    YOUNG_N = 2          # a profile this small may still be the wrong voice
    AGREE_MIN = 0.60     # two contradicting overs this alike are one voice

    def _label_doubt(self, call: str, vec) -> bool:
        """Does the voice contradict the callsign the over was labelled with?
        True means: do not learn it (the over is only matched).

        - The voice is confidently ANOTHER known station (>= KNOWN_MIN and
          clear of the labelled call's own score): that station named the call.
          Checked whether or not the call has a profile — two profiles that
          are somewhat alike would otherwise be learned into each other.
        - The call has a profile and the voice is nothing like it (< OWN_MIN).
          An established profile refuses it. A YOUNG one (<= YOUNG_N overs) may
          itself be the wrong voice — its first over was perhaps an announcer's
          — so the contradicting voiceprint is kept, and when a second one
          agrees with it the profile is started over from those two."""
        lg = logging.getLogger("tmv71")
        own = self._spk.score(vec, call)
        m = self._spk.match(vec, self.KNOWN_MIN, settings.spk_margin)
        best, other = m["call"], m["score"]
        if best == call:                       # best is the call itself: runner-up
            best, other = m["second"], m["second_score"]
        if best and other >= self.KNOWN_MIN and \
                other - (own or 0.0) >= settings.spk_margin:
            self._seg_stat["known"] = self._seg_stat.get("known", 0) + 1
            lg.info("voice: over labelled %s is the voice of %s (%.3f, own %s) - "
                    "not learned", call, best, other,
                    "none" if own is None else f"{own:.3f}")
            return True
        if own is None or own >= self.OWN_MIN:
            self._challenge.pop(call, None)    # the profile holds
            return False
        if self._spk.count(call) > self.YOUNG_N:
            self._seg_stat["foreign"] = self._seg_stat.get("foreign", 0) + 1
            lg.info("voice: over labelled %s does not sound like its profile "
                    "(%.3f) - not learned", call, own)
            return True
        prev = self._challenge.get(call)
        agree = float(np.dot(speaker_id.SpeakerBook._unit(prev),
                             speaker_id.SpeakerBook._unit(vec))) if prev else 0.0
        if prev and agree >= self.AGREE_MIN:
            self._challenge.pop(call, None)
            n = self._spk.replace(call, [prev, vec])
            self._seg_stat["restart"] = self._seg_stat.get("restart", 0) + 1
            lg.info("voice: profile %s started over - two overs agree (%.3f) and "
                    "contradict it (%.3f)", call, agree, own)
            self._broadcast({"t": "asrvoice", "event": "enrol", "call": call,
                             "n": n, "dur": 0,
                             "profiles": self._spk.stats()["profiles"]})
            return True                        # already filed by replace()
        self._challenge[call] = vec
        self._seg_stat["foreign"] = self._seg_stat.get("foreign", 0) + 1
        lg.info("voice: over labelled %s does not sound like its young profile "
                "(%.3f) - kept as a challenger", call, own)
        return True

    @staticmethod
    def _is_relay(call: str) -> bool:
        """German automatic stations (repeaters, beacons, gateways) sign DB0,
        DM0 or DO0. They have no voice of their own, so no profile is ever
        learned under such a call — not even from a hand pick."""
        return (call or "")[:3] in ("DB0", "DM0", "DO0")

    def set_mods(self, calls) -> dict:
        mods = sorted({"".join(ch for ch in (c or "").upper() if ch.isalnum())
                       for c in calls} - {""})
        if mods != sorted(settings.asr_mods or []):
            settings.asr_mods = mods
            save_runtime(asr_mods=mods)
        return {"mods": mods}

    # how long after an over a hand-picked card still counts as its label
    MANUAL_BACK_S = 12.0

    def mark_jammer(self) -> dict:
        """JAMMER pressed: the over in progress (or the one just ended) was a
        jammer. It is filed with the jammer profile it resembles, or becomes a
        new JAMMER-n — two jammers must never be averaged into one voice."""
        if not settings.spk_enabled or not self._spk.available:
            return {"learned": ""}
        now = time.monotonic()
        if self._seg:                       # an over is in progress
            self._marks.append((now, speaker_id.JAMMER, True))
            return {"learned": "current"}
        last = self._spk_last
        if last and now - last[0] <= self.MANUAL_BACK_S:
            self._spk_last = None
            return {"learned": "previous", **self._file_jammer(last[1])}
        return {"learned": ""}

    def _file_jammer(self, vec) -> dict:
        key, n, new = self._spk.learn_jammer(vec, settings.spk_threshold)
        name = self._spk._prof.get(key, {}).get("name", "")
        self._seg_stat["jamlearn"] = self._seg_stat.get("jamlearn", 0) + 1
        self._broadcast({"t": "asrvoice", "event": "enrol", "call": key, "n": n,
                         "dur": 0, "manual": True, "jammer": True, "new": new,
                         "name": name, "profiles": self._spk.stats()["profiles"]})
        return {"key": key, "n": n, "new": new, "name": name}

    def spk_set_name(self, call: str, name: str) -> dict:
        ok = self._spk.set_name(call, name)
        return {"changed": bool(ok), **self.spk_status()}

    def spk_set_jammer(self, call: str, on: bool) -> dict:
        ok = self._spk.set_jammer(call, on)
        self._broadcast({"t": "status", **self.status()})
        return {"changed": bool(ok), **self.spk_status()}

    # --- auto-DROP on a jammer ------------------------------------------------
    # An x-vector needs a few seconds of speech, so the over is checked twice
    # while it runs — at 3 s and at 6 s of speech, on the last ~4 s collected.
    # A check costs one embedding (~1 s on a Pi 4), so it is not run more often.
    JAM_CHECK_S = (3.0, 6.0)
    JAM_WINDOW_S = 4.0

    def _jam_tick(self) -> None:
        if (self._jam_hit or self._jam_busy or self._jam_i >= len(self.JAM_CHECK_S)
                or not settings.jam_drop or not settings.spk_enabled
                or self._seg_speech < self.JAM_CHECK_S[self._jam_i]
                or not self._spk.has_jammers()):
            return
        self._jam_i += 1
        n = int(self.JAM_WINDOW_S / self.FRAME_S)
        pcm = np.concatenate([b for b in self._seg[-n:] if len(b)])
        self._jam_busy = True
        asyncio.create_task(self._jam_job(pcm, self._seg_t0))

    # --- voice match during the over -------------------------------------
    # A match made after the over came too late: an embedding costs ~0.6 s per
    # second of audio on a Pi 4, so the answer for a long over arrived well into
    # the next one and marked the previous speaker's card. The over is therefore
    # matched while it runs, on its latest LIVE_WINDOW_S; the end of an over no
    # longer moves the mark.
    LIVE_CHECK_S = (4.0, 8.0, 12.0)
    LIVE_WINDOW_S = 8.0
    ENROL_MAX_S = 15.0    # audio behind one learned over; more only blocks the next check

    def _live_tick(self) -> None:
        if (self._live_hit or self._live_busy or not settings.spk_act
                or self._live_i >= len(self.LIVE_CHECK_S)
                or self._seg_speech < self.LIVE_CHECK_S[self._live_i]):
            return
        if any(h and t >= self._seg_t0 for (t, _c, h) in self._marks):
            return                       # picked by hand: nothing left to guess
        self._live_i += 1
        n = int(self.LIVE_WINDOW_S / self.FRAME_S)
        pcm = np.concatenate([b for b in self._seg[-n:] if len(b)])
        self._live_busy = True
        asyncio.create_task(self._live_job(pcm, self._seg_t0, self._seg_speech))

    async def _live_job(self, pcm, t0: float, speech: float) -> None:
        try:
            vec = await asyncio.to_thread(self._spk.embed, pcm)
            if vec is None:
                return
            self._live_vec = (t0, vec)
            m = await asyncio.to_thread(self._spk.match, vec,
                                        settings.spk_threshold, settings.spk_margin)
            # the over may have ended, or a card been picked, meanwhile
            current = bool(self._seg) and self._seg_t0 == t0
            picked = any(h and t >= t0 for (t, _c, h) in self._marks)
            self._log_match("live" if current and not picked else "live, too late",
                            speech, m)
            if not current or picked:
                return
            self._live_hit = bool(m["accept"])
            self._seg_stat["live"] = self._seg_stat.get("live", 0) + 1
            if m["accept"]:
                self._seg_stat["liveok"] = self._seg_stat.get("liveok", 0) + 1
            self._broadcast({"t": "asrvoice", "event": "match",
                             "act": settings.spk_act, "live": True,
                             "dur": round(speech, 1), **m})
        finally:
            self._live_busy = False

    @staticmethod
    def _log_match(when: str, speech: float, m: dict) -> None:
        logging.getLogger("tmv71").info(
            "voice match (%s, %.1f s): %s %.3f, next %s %.3f, margin %.3f -> %s",
            when, speech, m["call"] or "-", m["score"], m["second"] or "-",
            m["second_score"], m["margin"], "accepted" if m["accept"] else "rejected")

    async def _jam_job(self, pcm, t0: float) -> None:
        try:
            vec = await asyncio.to_thread(self._spk.embed, pcm)
            if vec is None:
                return
            m = self._spk.match_jammer(vec, settings.jam_threshold, settings.spk_margin)
            self._seg_stat["jamcheck"] = self._seg_stat.get("jamcheck", 0) + 1
            # the over may have ended meanwhile; a hit then belongs to no one
            if m["hit"] and self._seg and self._seg_t0 == t0 and not self._jam_hit:
                self._jam_hit = True
                self._seg_stat["jamdrop"] = self._seg_stat.get("jamdrop", 0) + 1
                await asyncio.to_thread(self._spk.note_drop, m["call"])
                self._broadcast({"t": "asrvoice", "event": "jam", **m})
        finally:
            self._jam_busy = False

    def spk_forget(self, call: str) -> dict:
        """Drop one voice profile — for a station whose profile went bad (an
        over with two voices in it, a mis-heard call enrolled under it)."""
        ok = self._spk.forget(call)
        self._challenge.pop((call or "").upper(), None)
        # a label still waiting for this over must not enrol it straight back
        self._marks = [m for m in self._marks if m[1] != call]
        logging.getLogger("tmv71").info("voice profile %s deleted%s", call,
                                        "" if ok else " (none)")
        st = self.status()
        self._broadcast({"t": "status", **st})
        return {"removed": bool(ok), **self.spk_status()}

    def spk_clear(self) -> dict:
        n = self._spk.clear_voices()
        self._challenge.clear()
        self._spk_last = None
        self._broadcast({"t": "status", **self.status()})
        return {"removed": n, **self.spk_status()}

    def spk_config(self, enabled=None, act=None, threshold=None,
                   margin=None, jam_drop=None, jam_threshold=None) -> dict:
        if jam_drop is not None:
            settings.jam_drop = bool(jam_drop)
        if jam_threshold is not None:
            settings.jam_threshold = float(jam_threshold)
        save_runtime(jam_drop=settings.jam_drop, jam_threshold=settings.jam_threshold)
        if enabled is not None:
            settings.spk_enabled = bool(enabled)
        if act is not None:
            settings.spk_act = bool(act)
        if threshold is not None:
            settings.spk_threshold = float(threshold)
        if margin is not None:
            settings.spk_margin = float(margin)
        save_runtime(spk_enabled=settings.spk_enabled, spk_act=settings.spk_act,
                     spk_threshold=settings.spk_threshold,
                     spk_margin=settings.spk_margin)
        if not settings.spk_enabled:                 # drop a half-collected over
            self._seg, self._seg_speech, self._seg_quiet = [], 0.0, 0.0
        st = self.status()
        self._broadcast({"t": "status", **st})
        return st

    async def suspend(self) -> None:
        """Stop listening while the radio is powered down — there is no RX audio
        to analyse. The user's preference is NOT written away: it is remembered
        here and re-applied by resume(), so switching the radio back on does not
        leave callsign detection silently off."""
        if self.enabled:
            self._suspended = True
            await self.set_enabled(False, persist=False)

    async def resume(self) -> None:
        if self._suspended:
            self._suspended = False
            await self.set_enabled(True, persist=False)

    async def set_region(self, code: str) -> None:
        """Switch country. Everything the region decides — model, words,
        callsign shape, register — is held by the recognizer and the loaded
        list, so both are dropped and rebuilt rather than patched in place."""
        if code == settings.asr_region:
            return
        settings.asr_region = code
        save_runtime(asr_region=code)
        was, self._calls = self.enabled, {}
        async with self._lock:
            self._rec = None
        if was:
            await self.set_enabled(False, persist=False)
            await self.set_enabled(True, persist=False)
        self._add_log(f"region set to {code.upper()}")

    async def set_enabled(self, on: bool, persist: bool = True) -> dict:
        async with self._lock:
            if on and self._rec is None:
                try:
                    self._rec = await asyncio.to_thread(
                        callsign_asr.CallsignRecognizer, self._model_dir(),
                        settings.callsign, 0.55, None, settings.asr_region)
                except Exception as exc:  # noqa: BLE001
                    logging.getLogger("tmv71").warning(
                        "callsign ASR: model load failed: %s", exc)
                    raise HTTPException(500, f"Vosk model load failed: {exc}")
            if on and not self._calls:
                # verify + enrich recognised calls from the official register of
                # the configured region — BNetzA or FCC (loads a pre-built cache;
                # empty on failure -> the call is shown, unverified)
                self._calls = await asyncio.to_thread(
                    callsign_list.load, settings.asr_calllist_pdf,
                    callsign_list.cache_path(settings.asr_region))
            if self._rec is not None:
                # let N-best rescoring prefer an assigned callsign (reads the
                # current dict, so a later reload is picked up)
                self._rec.set_validator(lambda c: c in self._calls)
            was = self.enabled
            self.enabled = on
            self.audio.set_asr_rx(on)
            if on != was:
                self._add_log("ASR enabled — listening while squelch open"
                              if on else "ASR disabled")
            if not on:
                self._seen.clear()
            if persist and settings.asr_callsign_enabled != on:
                settings.asr_callsign_enabled = on
                save_runtime(asr_callsign_enabled=on)
            st = self.status()
            # push the new state: without this the panel toggle and the ASR lamp
            # keep showing the old value when the change came from the server
            # side (radio powered off) rather than from a click.
            self._broadcast({"t": "status", **st})
            return st

    def set_own(self, call: str) -> None:
        if self._rec is not None:
            self._rec.set_own(call)

    def subscribe(self):
        q: asyncio.Queue = asyncio.Queue()
        self._subs.add(q)
        return q

    def unsubscribe(self, q) -> None:
        self._subs.discard(q)

    def _broadcast(self, msg: dict) -> None:
        for q in list(self._subs):
            try:
                q.put_nowait(msg)
            except Exception:  # noqa: BLE001
                pass

    def _add_log(self, line: str, call: str = None, valid: bool = None,
                 klass: str = None, conf: float = None, s: str = None,
                 band: str = None, text: str = None, nbest: list = None,
                 name: str = None, city: str = None, zip_code: str = None,
                 street: str = None, state: str = None, event: str = None,
                 manual: bool = False) -> None:
        """Append an entry to the ASR log (ring buffer for the debug panel) and push
        it live to subscribers. The panel renders each contact as a card, so the
        holder's name and town travel as their own fields rather than pre-joined
        into ``line``, and ``event`` says what the entry is: "shown" (a contact to
        card), "muted" (the same call heard again -> flash the existing card),
        "held" (unlisted, still collecting votes) or None (plain status line).
        conf/s/band/text/nbest feed the card's hover tooltip."""
        entry = {"time": time.strftime("%H:%M:%S"),
                 "date": time.strftime("%Y-%m-%d"), "line": line}
        if event:
            entry["event"] = event
        if manual:
            entry["manual"] = True
        if name:
            entry["name"] = name
        if city:
            entry["city"] = city
        if zip_code:
            entry["zip"] = zip_code
        if street:
            entry["street"] = street
        if state:
            entry["state"] = state
        if call is not None:
            entry["call"] = call
        if valid is not None:
            entry["valid"] = valid
        if klass:
            entry["klass"] = klass
        if conf is not None:
            entry["conf"] = round(conf, 2)
        if s:
            entry["s"] = s
        if band:
            entry["band"] = band
        if text:
            entry["text"] = text
        if nbest:
            entry["nbest"] = nbest
        self._log.append(entry)
        if len(self._log) > 200:
            del self._log[:-200]
        self._log_save()
        self._broadcast({"t": "asrlog", **entry})

    def log_history(self) -> list:
        return list(self._log)

    # The contact log lived in RAM only, so every service restart (an update, a
    # setting that needs one, the nightly reboot) wiped the cards of the day. It is
    # now written to asr_log.json on every change (≤ 200 entries, a few kB) and
    # read back at start. The file stays on the Pi (gitignored).
    _LOG_FILE = os.path.join(os.path.dirname(__file__), "asr_log.json")

    @classmethod
    def _log_load(cls) -> list:
        try:
            with open(cls._LOG_FILE, encoding="utf-8") as f:
                data = json.load(f)
            return [e for e in data if isinstance(e, dict)][-200:] if isinstance(data, list) else []
        except (OSError, ValueError):
            return []

    def _log_save(self) -> None:
        try:
            tmp = self._LOG_FILE + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(self._log, f, ensure_ascii=False)
            os.replace(tmp, self._LOG_FILE)
        except OSError as exc:
            logging.getLogger("tmv71").warning("ASR log: save failed: %s", exc)

    def add_manual(self, call: str) -> dict:
        """Add a contact card by hand — for when the recognition missed a call
        or got it wrong. Goes through the same log entry as a recognised one, so
        the card, the history and the delete button all behave identically.

        The call is NOT checked against the BNetzA list for validity: the whole
        point is that a human typed it, and a foreign or special call would be
        flagged VOID for no good reason. The list is still consulted to fill in
        name, town and licence class when it knows the call."""
        call = "".join(c for c in (call or "").upper() if c.isalnum())
        if len(call) < 3:
            raise HTTPException(400, "callsign too short")
        info = self._calls.get(call) or {}
        self._seen[call] = time.monotonic()      # don't re-announce it right away
        self.mark_manual(call)     # typing a call also says whose voice is on
        self._add_log("entered by hand", call=call, valid=True,
                      klass=info.get("class", ""), name=info.get("name", ""),
                      city=info.get("city", ""), zip_code=info.get("zip", ""),
                      street=info.get("street", ""), state=info.get("state", ""),
                      event="shown", manual=True)
        return {"call": call, "known": bool(info)}

    def drop_call(self, call: str) -> int:
        """Forget a misrecognised callsign: drop its entries from the log ring
        buffer and let it be reported again straight away. Without touching the
        server side, a card deleted in the browser would simply reappear from the
        history the next time the panel is opened."""
        call = (call or "").strip().upper()
        if not call:
            return 0
        before = len(self._log)
        self._log = [e for e in self._log if e.get("call") != call]
        self._log_save()
        self._seen.pop(call, None)                 # allow an immediate re-report
        self._recent = [(t, c) for (t, c) in self._recent if c != call]
        self._marks = [m for m in self._marks if m[1] != call]
        # a card removed as "misrecognised" must not leave its voiceprint behind
        self._spk.forget(call)
        self._broadcast({"t": "asrdrop", "call": call,
                         "profiles": self._spk.stats()["profiles"]})
        return before - len(self._log)

    def clear_log(self) -> int:
        """Empty the contact log — on the Pi, not just in one browser.

        CLEAR ALL used to clear the view only, so the next reload pulled the
        whole history back from the ring buffer. The de-dupe window is cleared
        with it, so a station heard again gets a fresh card instead of being
        muted for 90 s against a list that no longer exists.

        The voice profiles deliberately survive: they took real overs to learn,
        and clearing a list is not the same statement as “this was wrong”,
        which is what deleting a single card (drop_call) means."""
        n = len(self._log)
        self._log = []
        self._log_save()
        self._seen.clear()
        self._recent.clear()
        self._marks.clear()
        self._broadcast({"t": "asrclear"})
        return n

    def rename_call(self, old: str, new: str) -> dict:
        """Correct the callsign on a card.

        The voice profile moves with it: a mis-heard call would otherwise keep a
        profile under a callsign that never existed, while the station that
        actually spoke never accumulates one. Name, town and licence class are
        re-read from the BNetzA list for the corrected call."""
        old = (old or "").strip().upper()
        new = "".join(c for c in (new or "").upper() if c.isalnum())
        if len(new) < 3:
            raise HTTPException(400, "callsign too short")
        if old == new:
            return {"call": new, "renamed": 0, "known": bool(self._calls.get(new))}
        info = self._calls.get(new) or {}
        n = 0
        for e in self._log:
            if e.get("call") == old:
                e["call"] = new
                e["name"], e["city"] = info.get("name", ""), info.get("city", "")
                e["zip"], e["street"] = info.get("zip", ""), info.get("street", "")
                e["state"] = info.get("state", "")
                e["klass"] = info.get("class", "")
                e["valid"] = True          # a human typed it — see add_manual()
                n += 1
        if n:
            self._log_save()
        self._seen[new] = self._seen.pop(old, time.monotonic())
        self._recent = [(t, new if c == old else c) for (t, c) in self._recent]
        self._marks = [(t, new if c == old else c, h) for (t, c, h) in self._marks]
        if self._is_relay(new):
            self._spk.forget(old)      # no profile ever sits under a repeater call
        else:
            self._spk.rename(old, new)
        self._challenge.pop(old, None)
        self._broadcast({"t": "asrrename", "old": old, "new": new,
                         "name": info.get("name", ""), "city": info.get("city", ""),
                         "zip": info.get("zip", ""),
                         "street": info.get("street", ""),
                         "state": info.get("state", ""),
                         "klass": info.get("class", ""),
                         "profiles": self._spk.stats()["profiles"]})
        return {"call": new, "renamed": n, "known": bool(info)}

    @staticmethod
    def _s_label(s: float) -> str:
        """Format the FM-quieting S value as S0..S9. The meter saturates at S9,
        so the +20/+40/+60 branch is only a guard for a future extension."""
        return "S%d" % int(round(s)) if s <= 9 else "+%d" % int(round(20 * (s - 9) / 2))

    def _rx_context(self) -> tuple:
        """(S-value label, band+freq label) at detection time, for the log."""
        s = ""
        try:
            s = self._s_label(self.audio.rx_s)
        except Exception:  # noqa: BLE001
            pass
        band = ""
        try:
            st = service.status
            ab = st.audio_band
            freq = next((b.rx_freq for b in (st.bands or []) if b.band == ab), None)
            band = ("A" if ab == 0 else "B") + (" %.4f" % (freq / 1e6) if freq else "")
        except Exception:  # noqa: BLE001
            pass
        return s, band

    async def start(self) -> None:
        self._task = asyncio.create_task(self._decode_loop())

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()

    async def _decode_loop(self) -> None:
        tail = 0
        mic_end = 0.0                  # end of the MIC TEST hold-over (monotonic)
        while True:
            # ~0.25 s chunks give Vosk more context per step than 0.12 s did,
            # which measurably improves callsign recognition (fewer streaming-
            # boundary errors); the added latency is irrelevant here.
            await asyncio.sleep(0.25)
            if not self.enabled or self._rec is None:
                self.audio.pop_asr_rx()              # keep the tap drained
                tail = 0
                continue
            # active = squelch open (radio RX) OR mic test running (evaluate the
            # mic audio too, regardless of the radio's busy state).
            active = self.audio.rx_busy or self.audio.mic_test
            pcm = self.audio.pop_asr_rx()
            # MIC TEST is the operator at the mic, not a station on the air: the
            # call is shown (our own included), but no voice is learned from it.
            # Held on for a second after switch-off, while mic audio and the last
            # utterance are still in the pipe.
            if self.audio.mic_test:
                mic_end = time.monotonic() + 1.0
            mic = time.monotonic() < mic_end
            if settings.spk_enabled and self._spk.available:
                self._seg_tick(None if mic else pcm, active and not mic)
            calls, overs = [], []
            try:
                # Keep feeding for a couple of chunks after the over ends: the
                # chunk popped right after BUSY drops still carries the tail of
                # the speech, and the trailing silence lets Vosk commit the final
                # word. Cutting at BUSY swallowed the last spoken letter.
                if (active or tail > 0) and pcm is not None and len(pcm):
                    # speaker-jack card (dual): the radio de-emphasised it already
                    self._rec.deemph = self.audio.asr_flat
                    self._rec.allow_own = mic
                    calls = self._snap(await asyncio.to_thread(self._rec.feed, pcm), overs)
                if active:
                    tail = 2
                elif tail > 0:
                    tail -= 1
                    if tail == 0:                    # tail fed -> finalise
                        calls += self._snap(await asyncio.to_thread(self._rec.flush), overs)
            except Exception:  # noqa: BLE001
                calls = []
            for call, conf, text, nbest in calls:
                await self._emit(call, conf, text, nbest, mic)
            if overs and not mic:
                for over in overs:
                    self._emit_over(over)

    # ---- speaker segmentation ---------------------------------------------
    # An over is bounded by the PAUSE in speech, not by the carrier. Through a
    # repeater BUSY stays up for the whole QSO — often for the whole round — so
    # the falling edge never comes, and everyone would land in one segment with
    # their voices averaged into mush. The pause is the only boundary that
    # survives repeater operation, and it works in simplex too (where the
    # carrier drop simply arrives first and closes the segment as well).
    SPEECH_DB = -55.0     # absolute rule: below this it is always a pause
    # On the flat feed of a standing repeater carrier a pause is not silence: in
    # an 80 s recording no 50 ms frame fell below -45 dB, so the absolute rule
    # alone never ended an over and every station landed in one segment. Same
    # rule as DROP in the browser: the floor is the 5th percentile of the last
    # 30 s, and up to 8 dB above it counts as pause. Capped, so a loud floor
    # cannot swallow speech.
    FLOOR_S, FLOOR_PCT, FLOOR_MARGIN_DB, FLOOR_CAP_DB = 30.0, 5, 8.0, -32.0
    FLOOR_MIN_S = 3.0     # less history than this: absolute rule only
    # Measured on the two training recordings: the gaps between overs run from
    # 0.62 s upwards, and anything above that merged two stations into one
    # segment. 0.6 s split both recordings exactly (11/11 and 14/14 overs) with
    # no piece falling under the 2.5 s minimum. Splitting one over in two is
    # harmless — both halves match the same profile — merging two is not.
    PAUSE_S = 0.6
    # --- what may become a profile ---------------------------------------
    # A profile is the yardstick every later over is measured against, so it is
    # held to more than a match is. The first attempt learned from any over
    # that carried exactly one callsign, and the profiles of different stations
    # ended up 0.66-0.84 alike — too close to tell apart. The reason is in the
    # operating practice: the callsign in an over is very often the OTHER
    # station's. "DL1ABC, are you there?" files the caller's voice under the
    # called station, and two or three such overs are enough to smear a profile
    # into a mixture of two people.
    ENROL_SPEECH_S = 4.0   # a mean built from less is not worth keeping
    ENROL_TAIL = 0.40      # the label must fall in the last 40 % of the over,
    ENROL_TAIL_S = 3.0     # or within 3 s of its end: that is where an
                           # operator signs with their OWN call, while the
                           # start of an over is where the other one is named
    FRAME_S = 0.05        # level resolution; see _seg_tick
    MAX_SEG_S = speaker_id.MAX_SEG_S
    def _seg_tick(self, pcm, active: bool) -> None:
        """Run the segmenter over one popped block, in 50 ms frames.

        The block is ~0.25 s long, and judging it as a whole smeared the
        boundaries: a frame that is half speech and half silence still reads as
        speech, which ate enough of the 1.1–1.2 s gap between overs that two
        stations landed in one segment. Two voices averaged into one vector is
        the one error that must not happen — it poisons a profile — so the level
        is measured finely enough to see the gap."""
        n = int(48000 * self.FRAME_S)
        # The level history survives a carrier drop. Starting it anew let the
        # first FLOOR_MIN_S of every carrier be judged by the absolute rule, which
        # took the bare noise of a standing carrier for 3 s of speech.
        self._seg_thr = self._speech_thr()
        if pcm is None or not len(pcm):
            self._seg_step(None, active, 0.25)     # no audio = silence
            return
        for i in range(0, len(pcm), n):
            f = pcm[i:i + n]
            self._seg_step(f, active, len(f) / 48000.0)

    def _speech_thr(self) -> float:
        lev = self._seg_lev
        del lev[:-int(self.FLOOR_S / self.FRAME_S)]
        if len(lev) < self.FLOOR_MIN_S / self.FRAME_S:
            return self.SPEECH_DB
        floor = float(np.percentile(lev, self.FLOOR_PCT))
        return max(self.SPEECH_DB,
                   min(floor + self.FLOOR_MARGIN_DB, self.FLOOR_CAP_DB))

    def _seg_step(self, frame, active: bool, dt: float) -> None:
        speech = False
        if frame is not None and len(frame):
            rms = float(np.sqrt(np.mean(np.asarray(frame, dtype=np.float64) ** 2)))
            db = 20.0 * math.log10(rms / 32768.0) if rms >= 1.0 else -90.0
            speech = active and db > self._seg_thr
            if active:
                self._seg_lev.append(db)
        if speech:
            if not self._seg:
                self._seg_t0 = time.monotonic()
                self._jam_i, self._jam_hit = 0, False
                self._live_i, self._live_hit = 0, False
                # a new over has started: the panel uses this to release a manual
                # card selection, which only ever overrides the over it was made in
                self._broadcast({"t": "asrvoice", "event": "start"})
            if self._seg_speech < self.MAX_SEG_S:
                self._seg.append(np.asarray(frame).copy())
            self._seg_speech += dt
            self._seg_quiet = 0.0
            self._jam_tick()
            self._live_tick()
            return
        if not self._seg:
            return
        self._seg_quiet += dt
        # a short pause is part of the same over — keep it, it carries breath and
        # room tone the x-vector is happy to see
        if self._seg_quiet < self.PAUSE_S and active:
            if self._seg_speech < self.MAX_SEG_S and frame is not None and len(frame):
                self._seg.append(np.asarray(frame).copy())
            return
        self._seg_close()

    @staticmethod
    def _enrol_label(marks, t0: float, t1: float, speech: float, own: str,
                     known) -> tuple:
        """Which callsign this over may be filed under, and why not.

        `marks` is [(ts, call, by_hand)] collected anywhere in the over's
        window, `t0`/`t1` its bounds. Returns (call, reason) with call None when nothing may be
        learned; the reason names the counter to raise.
        """
        heard = sorted(marks)
        if own:
            heard = [m for m in heard if m[1] != own]          # never ourselves
        if not heard:
            return None, "nocall"
        # A card picked by hand says whose voice this is; everything below only
        # infers it. So the pick is taken as it stands — no length, position or
        # register test second-guesses a human.
        by_hand = [m for m in heard if m[2]]
        if by_hand:
            return by_hand[-1][1], "manual"
        distinct = {c for (_t, c, _h) in heard}
        call, why = heard[-1][1], "enrol"
        if len(distinct) > 1:
            # Two stations named in one over. Usually that is a call-up, and
            # the order carries the answer: the called station is named first,
            # the speaker signs with their own call last. We accept that only
            # in its clean form — exactly two calls, the other one confined to
            # the first half — and count it apart, so how much of the learning
            # rests on the convention stays visible.
            others = [t for (t, c, _h) in heard if c != call]
            if len(distinct) != 2 or not others \
                    or max(others) > t0 + max(t1 - t0, 0.1) * 0.6:
                return None, "multi"
            why = "order"
        if speech < CallsignService.ENROL_SPEECH_S:
            return None, "brief"
        if known and call not in known:
            return None, "void"        # a mishear must not become a profile
        span = max(t1 - t0, 0.1)
        last = heard[-1][0]
        if last < t1 - max(span * (1.0 - CallsignService.ENROL_TAIL),
                           span - CallsignService.ENROL_TAIL_S):
            return None, "early"
        return call, why

    def _seg_close(self) -> None:
        """The over ended (pause long enough, or the carrier dropped)."""
        buf, speech, t0 = self._seg, self._seg_speech, self._seg_t0
        self._seg, self._seg_speech, self._seg_quiet = [], 0.0, 0.0
        self._jam_i, self._jam_hit = 0, False
        # Below ~3 s of speech the x-vector is not worth trusting (measured:
        # d' 2.2 on 1.5–3 s pieces against 3.8 on whole overs), so a short
        # over is dropped rather than guessed at.
        self._seg_stat["overs"] += 1
        if speech < speaker_id.MIN_SPEECH_S or not buf:
            self._seg_stat["short"] += 1
            return
        pcm = np.concatenate([b for b in buf if len(b)])
        asyncio.create_task(self._speaker_job(pcm, t0, time.monotonic(), speech))

    async def _speaker_job(self, pcm, t0: float, t1: float, speech: float) -> None:
        # Vosk commits an utterance a moment after it ends, so a callsign spoken
        # at the very end of this over can still be emitted after the segment
        # closed. Waiting briefly is what lets that over count as labelled.
        await asyncio.sleep(0.7)
        lo, hi = t0 - 0.3, t1 + 0.8
        # a card picked by hand means the voice on the air at that moment, so it
        # belongs to this over only if it was clicked while this over ran
        def mine(m) -> bool:
            return (t0 <= m[0] <= t1) if m[2] else (lo <= m[0] <= hi)
        win = [m for m in self._marks if mine(m)]
        # consume them: the window of the NEXT over overlaps this one (it may
        # start 0.6 s after this one closed), and a call counted twice would file
        # the next speaker's voice under this speaker's callsign
        self._marks = [m for m in self._marks if not mine(m)]
        # a repeater named in the over is not a speaker: "DL1ABC über DB0BLO"
        # must label the over DL1ABC, not be thrown away for its last call
        relays = sum(1 for m in win if self._is_relay(m[1]))
        if relays:
            self._seg_stat["relay"] = self._seg_stat.get("relay", 0) + relays
            win = [m for m in win if not self._is_relay(m[1])]
        call, why = self._enrol_label(
            win, t0, t1, speech, callsign_asr.normalize_call(settings.callsign),
            self._calls)
        if call and not self.browsers:
            # Nobody is watching: only the HamBird server listens. A profile
            # learned now could not be seen going wrong, let alone corrected —
            # so the label is dropped and the over is only matched, like one
            # without a callsign.
            call, why = None, "unwatched"
        # "enrol"/"order"/"manual" are counted when the over was really
        # learned (below) — a label a guard then refuses is not "learned"
        if not call:
            self._seg_stat[why] = self._seg_stat.get(why, 0) + 1
        if not call and why in ("multi", "brief"):
            return          # labelled well enough for the card, not for a profile
        if self._is_mod(call) and why != "manual":
            # Net control is named in nearly every over, so a HEARD call is no
            # evidence that it was speaking. A card picked by hand is: only that
            # teaches its profile, which otherwise never gets good enough to be
            # assigned.
            self._seg_stat["mod"] = self._seg_stat.get("mod", 0) + 1
            return
        live = self._live_vec
        if not call and live and live[0] == t0:
            vec = live[1]   # matched while it ran: no second embedding
        else:
            vec = await asyncio.to_thread(
                self._spk.embed, pcm[-int(self.ENROL_MAX_S * 48000):])
        if vec is None:         # no voice in it: noise, a tone, an empty carrier
            self._seg_stat["novoice"] = self._seg_stat.get("novoice", 0) + 1
            logging.getLogger("tmv71").info(
                "voice: no voiceprint in this over (%.1f s%s)", speech,
                f", label {call} lost" if call else "")
            return
        if call == speaker_id.JAMMER:        # JAMMER pressed during this over
            self._file_jammer(vec)   # in the loop: it broadcasts
            return
        if call and why != "manual" and self._mod_voice(call, vec):
            call = None              # net control announcing: match, don't learn
        if call and why != "manual" and await asyncio.to_thread(
                self._label_doubt, call, vec):
            call = None              # the voice contradicts the label
        if call:
            self._seg_stat[why] = self._seg_stat.get(why, 0) + 1
            n = await asyncio.to_thread(self._spk.enrol, call, vec)
            # the panel shows the number of learned voices, so every change to
            # the profile set carries the new count with it
            self._broadcast({"t": "asrvoice", "event": "enrol", "call": call,
                             "n": n, "dur": round(speech, 1),
                             "profiles": self._spk.stats()["profiles"]})
            return
        # "early" and "void" fall through on purpose: the callsign heard there
        # is the one most likely to belong to someone else, so this is exactly
        # the voice worth matching against what we already know
        # Hold on to it: the operator often corrects the attribution just AFTER
        # an over ends ("that was DL2YP"), and that is a label for exactly this
        # voiceprint — see mark_manual().
        self._spk_last = (time.monotonic(), vec)
        m = await asyncio.to_thread(self._spk.match, vec,
                                    settings.spk_threshold, settings.spk_margin)
        self._seg_stat["match"] += 1
        if m.get("accept"):
            self._seg_stat["accept"] += 1
        self._log_match("end of over", speech, m)
        # report only: the next station may be speaking by now
        self._broadcast({"t": "asrvoice", "event": "match", "act": False,
                         "final": settings.spk_act, "dur": round(speech, 1), **m})

    def _snap(self, calls, overs: list | None = None):
        """Attach the recognizer's raw text / N-best to each call *now*.

        feed() and flush() can both run in one loop iteration; the second one
        overwrites last_text/last_nbest, so reading them later in _emit would
        label a call with another segment's words."""
        text = self._rec.last_text if self._rec else ""
        nbest = list(self._rec.last_nbest[1:]) if self._rec else []
        if overs is not None and self._rec and self._rec.last_all:
            overs.append(list(self._rec.last_all))
            self._rec.last_all = []                    # an utterance is reported once
        return [(c, cf, text, nbest) for c, cf in calls]

    def _correct(self, call: str) -> str:
        """A 6-char hit that isn't an assigned callsign but is one spurious letter
        away from one is corrected: first try dropping the last character (a
        trailing mishear or extra speech, DA1XY + "Portabel" -> DA1XYP), else a
        *unique* single-letter deletion within the suffix (an inserted letter,
        e.g. DO1XO heard as DO1XRO from "X-ray"). Prefix D+region+digit is kept."""
        if len(call) == 6 and self._calls and call not in self._calls:
            if call[:5] in self._calls:
                return call[:5]
            alts = {call[:i] + call[i + 1:] for i in range(3, 6)}
            assigned = [a for a in alts if a in self._calls]
            if len(assigned) == 1:
                return assigned[0]
        return call

    def _emit_over(self, calls: list) -> None:
        """Reports every callsign of one utterance, in the order spoken, to the
        HamBird server. Unlike the contact card this includes our own call and is
        neither voted on nor muted as a repeat: a pager has to see "DJ0SH from
        DO1YM" as the two calls it is, each time it is said. Calls that are not
        in the assigned list are left out, so a mishear pages nobody."""
        out = []
        for call, conf in calls:
            call = self._correct(call)
            info = self._calls.get(call)
            if self._calls and info is None:
                continue
            if out and out[-1]["call"] == call:
                continue
            out.append({"call": call, "conf": round(conf, 2), "valid": True,
                        "name": (info or {}).get("name", ""),
                        "city": (info or {}).get("city", "")})
        if out:
            self._broadcast({"t": "over", "calls": out})

    async def _emit(self, call: str, conf: float,
                    text: str = "", nbest: list | None = None,
                    mic: bool = False) -> None:
        heard = call
        call = self._correct(call)         # one spurious letter away from an assigned call
        # the correction may turn a misread (DJ0SHL) into our own call, which the
        # recognizer's filter could not see
        if not mic and call == callsign_asr.normalize_call(settings.callsign):
            return
        # Verify against the assigned-callsign list; a call not in it is flagged
        # VOID (still shown). When no list is loaded we can't verify -> valid.
        info = self._calls.get(call)
        valid = (not self._calls) or (info is not None)
        klass = (info or {}).get("class", "")
        corr = f"  ⟵ {heard}" if call != heard else ""     # note any correction
        # extra debug context: raw words heard, other N-best candidates, S-value, band
        s_lbl, band_lbl = self._rx_context()
        nbest = nbest or []
        now = time.monotonic()
        if valid and not mic:
            # Label for the speaker segmenter: this over carries a real callsign,
            # so its voiceprint can be filed under it. Recorded here rather than
            # after the de-dupe test, because a station repeating its call in a
            # later over is exactly the material a profile should grow on.
            self._marks.append((now, call, False))
            self._marks = [m for m in self._marks if now - m[0] <= 60.0]
        # Repetition voting: OMs send their call 2-3x. A list-valid call is trusted
        # at once; an unlisted (VOID) hit must be heard >=VOID_MIN_VOTES times in
        # the window before it is shown, which suppresses one-off mishears (e.g. a
        # garbled DG4FJ) while still surfacing a genuinely repeated unlisted call.
        self._recent.append((now, call))
        self._recent = [(t, c) for (t, c) in self._recent
                        if now - t <= VOTE_WINDOW_S]
        if not valid:
            votes = sum(1 for _t, c in self._recent if c == call)
            if votes < VOID_MIN_VOTES:
                self._add_log(f"held {votes}/{VOID_MIN_VOTES}{corr}",
                              call=call, valid=valid, klass=klass, conf=conf,
                              s=s_lbl, band=band_lbl, text=text, nbest=nbest,
                              event="held")
                return
        if now - self._seen.get(call, 0.0) < self._repeat_s:
            # the same call again inside the de-dupe window: no new card, but the
            # panel flashes and re-marks the one that is already there
            self._add_log(f"repeat, muted{corr}",
                          call=call, valid=valid, klass=klass, conf=conf,
                          s=s_lbl, band=band_lbl, text=text, nbest=nbest,
                          name=(info or {}).get("name", ""),
                          city=(info or {}).get("city", ""),
                          zip_code=(info or {}).get("zip", ""),
                          street=(info or {}).get("street", ""),
                          state=(info or {}).get("state", ""), event="muted")
            return
        self._seen[call] = now
        if len(self._seen) > 64:                      # prune stale entries
            self._seen = {k: v for k, v in self._seen.items()
                          if now - v < self._repeat_s}
        # QRZ is NOT queried here — only on a manual lookup in the log panel. The
        # name/town/class come from the offline BNetzA list.
        town = _town_line(info or {})
        det = " · ".join(x for x in ((info or {}).get("name", ""), town) if x)
        self._add_log((det + corr) if det else ("shown" + corr),
                      call=call, valid=valid, klass=klass, conf=conf,
                      s=s_lbl, band=band_lbl, text=text, nbest=nbest,
                      name=(info or {}).get("name", ""),
                      city=(info or {}).get("city", ""),
                      zip_code=(info or {}).get("zip", ""),
                      street=(info or {}).get("street", ""),
                      state=(info or {}).get("state", ""), event="shown")
        self._broadcast({"t": "callsign", "call": call, "conf": round(conf, 2),
                         "valid": valid,
                         "name": (info or {}).get("name", ""),
                         "city": (info or {}).get("city", ""),
                         "zip": (info or {}).get("zip", ""),
                         "street": (info or {}).get("street", ""),
                         "state": (info or {}).get("state", ""),
                         "klass": (info or {}).get("class", "")})


callsign_svc = CallsignService(radio_audio)

# Auto power off: the backend itself cuts GPIO power after a period of
# inactivity, so the radio shuts down even when the browser is gone (no API
# call required). Activity = any control command OR a connected WebSocket.
_last_activity = time.monotonic()

# Remote PTT safety: track a PTT engaged via the /api/ptt endpoint (held or
# latched). If every client disappears while the radio is still keyed (e.g. a
# Wi-Fi drop while PTT-locked), a watchdog drops it so the transmitter can't
# stay latched on with no one in control.
_remote_ptt = False
_remote_ptt_clientless_since: float | None = None


def touch_activity() -> None:
    global _last_activity
    _last_activity = time.monotonic()


def _set_remote_ptt(on: bool) -> None:
    global _remote_ptt, _remote_ptt_clientless_since
    _remote_ptt = on
    _remote_ptt_clientless_since = None


async def _shut_down_peripherals() -> None:
    """When the radio is powered off, also stop the HackRF and drop any WebRTC
    audio peers: there's nothing to listen to or control with the radio dark,
    and the SDR shouldn't keep holding the USB device. Best-effort / idempotent."""
    try:
        await sdr.stop()
    except Exception:  # noqa: BLE001
        pass
    for pc in list(pcs):
        try:
            await pc.close()
        except Exception:  # noqa: BLE001
            pass
        pcs.discard(pc)
    radio_audio.peers = 0
    try:
        await callsign_svc.suspend()      # no RX audio while the radio is dark
    except Exception:  # noqa: BLE001
        pass


def _remember_mem_for_boot() -> None:
    """Before power-off, capture EACH band's memory channel so both can be
    restored on the next boot — but only for bands actually in memory mode; a
    VFO-mode band is cleared so the boot doesn't force it into memory. Covers
    manual and auto off."""
    st = service.status
    for band, key in ((0, "boot_mem_a"), (1, "boot_mem_b")):
        bs = next((b for b in (st.bands or []) if b.band == band), None)
        ch = (bs.memory_channel if bs is not None and bs.mode == MR_MODE
              and bs.memory_channel is not None else -1)
        if getattr(settings, key) != ch:
            setattr(settings, key, ch)
            save_runtime(**{key: ch})
    cb = st.control_band if st.control_band is not None else -1   # also keep CTRL band
    if settings.boot_control_band != cb:
        settings.boot_control_band = cb
        save_runtime(boot_control_band=cb)


async def _restore_mem_after_boot() -> None:
    """After the radio is powered back on, wait for CAT then recall each band's
    channel captured at the last power-off (it otherwise comes up on M001)."""
    targets = [(b, ch) for b, ch in ((0, settings.boot_mem_a), (1, settings.boot_mem_b)) if ch >= 0]
    ctrl = settings.boot_control_band
    if not targets and ctrl < 0:
        return
    await asyncio.sleep(1.0)
    for _ in range(20):                      # ~40 s for the radio to boot + CAT
        if service.status.connected:
            for band, channel in targets:
                try:
                    await service.recall_memory(band, channel)
                except Exception:  # noqa: BLE001
                    pass
            if ctrl >= 0:                    # restore CTRL band last (recalls can shift it)
                try:
                    await service.set_control_band(ctrl)
                except Exception:  # noqa: BLE001
                    pass
            return
        await asyncio.sleep(2.0)


async def _rx_squelch_loop() -> None:
    """Fast BUSY poll for the software squelch: when enabled and someone is
    listening, read the audio band's BUSY (squelch-open) status ~16×/s and hand it
    to the audio path, which mutes once it's been closed past the hang time. The
    CAT link is RLock-serialised, so this coexists with the slow status poll."""
    while True:
        await asyncio.sleep(0.06)
        # Poll BUSY when the software squelch needs it (someone listening) OR when
        # callsign ASR is on (it gates recognition on the squelch being open).
        # dual sound card: the listen band's squelch also gates its meters
        want = ((radio_audio.rx_squelch or radio_audio.dual) and radio_audio.peers > 0) \
            or callsign_svc.enabled
        if not want:
            radio_audio.rx_busy = True                 # feature idle -> don't gate
            continue
        st = service.status
        if not st.connected or getattr(service, "_scanning", False):
            radio_audio.rx_busy = True                 # can't poll -> fail-open
            continue
        try:
            band = st.audio_band or 0
            radio_audio.rx_busy = await asyncio.to_thread(
                service.radio.get_squelch_open, band)
        except Exception:  # noqa: BLE001
            radio_audio.rx_busy = True                 # error -> pass audio


async def _auto_power_off_loop() -> None:
    while True:
        await asyncio.sleep(2.0)
        if not settings.auto_power_off_enabled:
            continue
        if settings.hambird_enabled:
            # the HamBird server listens through this radio around the clock;
            # the countdown starts afresh once the integration is switched off
            touch_activity()
            continue
        if not power_switch.available or power_switch.state is not True:
            continue
        # A connected client counts as activity (don't power off while watching).
        if manager.count > 0 or kiss_srv.active:
            touch_activity()
            continue
        if time.monotonic() - _last_activity >= settings.auto_power_off_seconds:
            try:
                _remember_mem_for_boot()       # capture channel before cutting power
                power_switch.set(False)
                settings.gpio_power_on = False
                save_runtime(gpio_power_on=False)
                await _shut_down_peripherals()
                logging.getLogger("tmv71").info(
                    "auto power off after %ds inactivity",
                    settings.auto_power_off_seconds)
            except Exception:  # noqa: BLE001
                pass
            touch_activity()   # avoid immediate re-trigger


async def _ptt_safety_loop() -> None:
    """Release a remotely engaged PTT when every client vanishes while keyed: a
    dropped link must never leave the transmitter latched on. Digi/selcall/DTMF
    transmits don't go through /api/ptt, so they're unaffected (they un-key
    themselves)."""
    global _remote_ptt_clientless_since
    grace = 4.0          # tolerate brief WebSocket reconnects
    while True:
        await asyncio.sleep(1.0)
        if not _remote_ptt or not service.transmitting or manager.count > 0:
            _remote_ptt_clientless_since = None
            continue
        now = time.monotonic()
        if _remote_ptt_clientless_since is None:
            _remote_ptt_clientless_since = now
        elif now - _remote_ptt_clientless_since >= grace:
            try:
                await service.set_ptt(False)
            except Exception:  # noqa: BLE001
                pass
            _set_remote_ptt(False)
            logging.getLogger("tmv71").warning(
                "remote PTT released: all clients gone while keyed")


async def _audio_watchdog() -> None:
    """Recover from a stalled PortAudio capture: if rx_frames stops advancing
    while the stream should be running, reopen it (USB sound cards occasionally
    drop their callback after an xrun, with no error)."""
    log = logging.getLogger("tmv71")
    last = -1
    stalls = 0
    last2, stalls2 = -1, 0
    while True:
        await asyncio.sleep(1.5)
        if not settings.audio_enabled:
            last = radio_audio.rx_frames
            continue
        # A failed reopen leaves connected=False; keep watching anyway so we
        # retry rather than giving up permanently when the USB device blips.
        if not radio_audio.connected:
            log.warning("audio stream down, attempting reopen")
            try:
                await asyncio.to_thread(radio_audio.reopen)
            except Exception:  # noqa: BLE001
                pass
            last = radio_audio.rx_frames
            stalls = 0
            continue
        cur = radio_audio.rx_frames
        if cur == last and last >= 0:
            stalls += 1
            if stalls >= 2:               # ~3 s without new frames -> stalled
                log.warning("audio capture stalled (frames=%d), reopening", cur)
                try:
                    await asyncio.to_thread(radio_audio.reopen)
                except Exception:  # noqa: BLE001
                    pass
                stalls = 0
        else:
            stalls = 0
        last = radio_audio.rx_frames
        # dual sound card: reopen a silent or failed listen card (every ~6 s)
        if radio_audio.dual:
            cur2 = radio_audio.rx_frames2
            if cur2 == last2:
                stalls2 += 1
                if stalls2 >= 4:
                    await asyncio.to_thread(radio_audio.restart_listen)
                    stalls2 = 0
            else:
                stalls2 = 0
            last2 = cur2


RECLAIM_EVERY_S = 300        # how often freed memory is handed back (5 min)


def _restore_power_switch() -> None:
    """Put the radio's DC line back the way it was before the restart.

    gpiozero releases the line when the process exits: the pin reverts to an
    input, the gate falls and the radio loses power -- so after a backend
    restart the rig was dark and answered nothing, which reads as "radio
    offline" and cost a manual power-on every time. The pin cannot be asked
    what it was, so the last commanded state is remembered in runtime.json.
    """
    if not power_switch.available or not settings.gpio_power_on:
        return
    if power_switch.state:                 # already on (pin survived somehow)
        return

    async def _go() -> None:
        # The line dropped moments ago, when the old process exited. Powering
        # straight back up is the one thing that leaves the rig hung, so wait
        # out the same minimum off time a click in the UI gets, then bring the
        # radio back exactly as the power-on endpoint does.
        await asyncio.sleep(MIN_OFF_S)
        try:
            power_switch.set(True)
            logging.getLogger("tmv71").info("power switch restored to on")
        except Exception as exc:  # noqa: BLE001
            logging.getLogger("tmv71").warning(
                "power switch restore failed: %s", exc)
            return
        await _restore_mem_after_boot()    # it reboots on M001 otherwise
        await callsign_svc.resume()

    asyncio.create_task(_go())


async def _sys_history_loop() -> None:
    """Sample the host metrics once a minute for the 24 h graph."""
    sys_history.load()
    while True:
        try:
            m = await asyncio.to_thread(system_info.collect)
            sys_history.add(m)
        except Exception as exc:  # noqa: BLE001
            logging.getLogger("tmv71").debug("system history sample failed: %s", exc)
        await asyncio.sleep(sys_history.STEP_S)


async def _reclaim_loop() -> None:
    """Give freed memory back to the system, every few minutes.

    Reported from a 1 GB Pi: the service grows until the machine locks up, and
    a nightly restart was the workaround. Measured here over twenty audio
    connect/disconnect cycles, the process grew by 6.5 MB and gc.collect() plus
    malloc_trim(0) handed 7.4 MB back — it ended BELOW where it started. So
    nothing leaks in the sense of objects nobody can reach; the memory is
    simply never handed back, and RSS then only ever rises, which a long-
    running process on a small Pi cannot afford.

    What this does NOT fix, measured later: while a listener streams, RSS still
    climbs about 45 MB/h and this loop reclaims none of it. That is the WebRTC
    stack allocating and freeing per packet in C (a bare aiortc loopback in an
    empty process does it too, +0.43 MB/min while gaining two Python objects in
    five minutes), and malloc_trim can only return pages nothing is using. The
    arena cap at the top of this module keeps that footprint from being
    multiplied across a heap per thread; the systemd ceiling bounds the rest.
    A peer that goes away is what this loop cleans up after.

    The whole thing costs about 7 ms (measured on this Pi, most of it the
    collection), so it runs on a plain timer rather than hunting for an idle
    moment.
    """
    import ctypes
    try:
        trim = ctypes.CDLL("libc.so.6").malloc_trim
    except Exception:  # noqa: BLE001
        trim = None                      # not glibc: the collection still helps
    while True:
        await asyncio.sleep(RECLAIM_EVERY_S)
        try:
            gc.collect()
            if trim is not None:
                trim(0)
        except Exception as exc:  # noqa: BLE001
            logging.getLogger("tmv71").debug("reclaim failed: %s", exc)


@asynccontextmanager
async def lifespan(app: FastAPI):
    opus_mono.install()          # before the first peer builds an encoder
    _restore_power_switch()
    await service.start()
    audio_wd = None
    if settings.audio_enabled:
        radio_audio.start(asyncio.get_running_loop())

        async def _couple_ptt(transmit: bool) -> None:
            radio_audio.set_ptt_open(transmit)

        async def _roger_beep() -> None:
            # A digital transmission ends when its last symbol has gone out:
            # the voice tail below would hold the key open waiting for mic audio
            # that keeps arriving (so it only ever ends at its time limit, with
            # speech on the air), and a roger beep after CW or a data frame is a
            # voice-mode habit that only corrupts the tail of the transmission.
            if radio_audio.digi_keyed:
                return
            # radio is still keyed + audio gate open here: first let the buffered
            # mic tail play out (so PTT release doesn't chop the last words),
            # then sound the roger beep.
            await radio_audio.drain_tx()
            if radio_audio.roger_beep and not radio_audio.test_tone:
                radio_audio.trigger_roger_beep()
                # wait exactly as long as the figure actually plays -- a hard-coded
                # value silently truncates the beep whenever its length changes
                await asyncio.sleep(ROGER_BEEP_S + 0.02)

        radio_audio.roger_beep = settings.roger_beep_enabled
        radio_audio.roger_beep_level = settings.roger_beep_level
        service.on_ptt = _couple_ptt
        service.on_unkey = _roger_beep
        # 1750 Hz tone call is generated on the mic path, not by the radio
        service.tone_1750_sink = lambda on: setattr(radio_audio, "tone_1750", on)
        # let the band scan read the live RX AF level
        service.level_provider = lambda: radio_audio.rx_db
        await digi.start()
        kiss_srv.allow_tx = settings.kiss_allow_tx
        if settings.kiss_enabled:
            await kiss_srv.start(settings.kiss_host, settings.kiss_port)
        await sel.start()
        await callsign_svc.start()
        # Restore the persisted "callsign ASR on" state (loads the Vosk model).
        if settings.asr_callsign_enabled and callsign_svc.available:
            try:
                await callsign_svc.set_enabled(True)
            except Exception as exc:  # noqa: BLE001
                logging.getLogger("tmv71").warning(
                    "callsign ASR: could not auto-enable: %s", exc)
        audio_wd = asyncio.create_task(_audio_watchdog())
        stall = StallWatch(radio_audio)        # logs who holds the audio up
        stall.start()
    apo_task = asyncio.create_task(_auto_power_off_loop())
    ptt_wd = asyncio.create_task(_ptt_safety_loop())
    sq_task = asyncio.create_task(_rx_squelch_loop())
    mem_task = asyncio.create_task(_reclaim_loop())
    hist_task = asyncio.create_task(_sys_history_loop())
    yield
    if audio_wd:
        audio_wd.cancel()
        stall.stop()
    await digi.stop()
    await kiss_srv.stop()
    await sel.stop()
    await callsign_svc.stop()
    apo_task.cancel()
    ptt_wd.cancel()
    sq_task.cancel()
    mem_task.cancel()
    hist_task.cancel()
    await sdr.stop()
    for pc in list(pcs):
        await pc.close()
    pcs.clear()
    radio_audio.stop()
    power_switch.close()
    await service.stop()


app = FastAPI(title="TM-V71 Remote", version=APP_VERSION + ".0", lifespan=lifespan)

@app.exception_handler(TMV71Error)
async def _radio_error_handler(request, exc: TMV71Error) -> JSONResponse:
    """Turn a radio CAT rejection/timeout into a clean 400 with a readable
    message, instead of a bare 500 the UI can't surface."""
    return JSONResponse(status_code=400,
                        content={"detail": f"Radio rejected the command ({exc})."})


# LAN-only deployment: allow any origin on the local network.
app.add_middleware(
    CORSMiddleware, allow_origins=["*"], allow_methods=["*"],
    allow_headers=["*"], allow_credentials=False,
)


@app.middleware("http")
async def _track_activity(request, call_next):
    # Any control mutation resets the auto-power-off timer; status polling (GET)
    # does not, so an idle-but-open page still relies on the WebSocket presence.
    if request.method in ("POST", "PUT", "DELETE"):
        touch_activity()
    response = await call_next(request)
    # The GUI assets aren't content-hashed: force the browser to revalidate them
    # (cheap ETag 304s) so a deploy or a VPN reconnect never leaves a stale page
    # cached with a dead WebSocket — which looks exactly like "the API is down".
    path = request.url.path
    if not (path.startswith("/api") or path.startswith("/ws")):
        response.headers["Cache-Control"] = "no-cache"
    return response


# --- control API ------------------------------------------------------------
@app.get("/api/status", response_model=RadioStatus)
async def get_status() -> RadioStatus:
    return service.status


@app.post("/api/frequency", response_model=RadioStatus)
async def set_frequency(req: FrequencyRequest) -> RadioStatus:
    await service.set_frequency(req.band, req.freq_hz)
    return service.status


@app.post("/api/band-mode", response_model=RadioStatus)
async def set_band_mode(req: BandModeRequest) -> RadioStatus:
    await service.set_band_mode(req.band, req.mode)
    return service.status


@app.post("/api/control-band", response_model=RadioStatus)
async def set_control_band(req: ControlBandRequest) -> RadioStatus:
    await service.set_control_band(req.control_band)
    return service.status


@app.post("/api/ptt-band", response_model=RadioStatus)
async def set_ptt_band(req: PttBandRequest) -> RadioStatus:
    await service.set_ptt_band(req.ptt_band)
    return service.status


@app.post("/api/data-band", response_model=RadioStatus)
async def set_data_band(req: DataBandRequest) -> RadioStatus:
    """External data band (MU 38): which band's audio reaches the data port."""
    try:
        return await service.set_data_band(req.band)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(400, f"data band: {exc}")


@app.post("/api/audio/band-lock", response_model=RadioStatus)
async def set_band_lock(req: BandLockRequest) -> RadioStatus:
    """Pin the external data band (MU 38) so this app never writes it — for a
    station that has given the data connector to a TNC and feeds the Pi from the
    speaker jack. RX-A/RX-B then only moves the app's own listen band."""
    try:
        return await service.set_band_lock(req.on)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(400, f"band lock: {exc}")


@app.post("/api/tone-1750", response_model=RadioStatus)
async def set_tone_1750(req: Tone1750Request) -> RadioStatus:
    """1750 Hz repeater tone call — generated in software on the mic path
    (sounds while PTT is keyed); the radio's menu-402 hold is not used."""
    try:
        return await service.set_tone_1750(req.on)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(400, f"1750 Hz: {exc}")


@app.post("/api/band-display", response_model=RadioStatus)
async def set_band_display(req: BandDisplayRequest) -> RadioStatus:
    await service.set_band_display(req.single, req.band)
    return service.status


@app.post("/api/vfo", response_model=RadioStatus)
async def update_vfo(req: VfoUpdate) -> RadioStatus:
    await service.update_vfo(req)
    return service.status


@app.post("/api/power", response_model=RadioStatus)
async def set_power(req: PowerRequest) -> RadioStatus:
    await service.set_power(req.band, req.level)
    return service.status


@app.post("/api/squelch", response_model=RadioStatus)
async def set_squelch(req: SquelchRequest) -> RadioStatus:
    await service.set_squelch(req.band, req.level)
    # persist per band so it can be restored after a radio power cycle
    if req.band == 0:
        settings.squelch_a = req.level
        save_runtime(squelch_a=req.level)
    else:
        settings.squelch_b = req.level
        save_runtime(squelch_b=req.level)
    return service.status


@app.post("/api/step", response_model=RadioStatus)
async def mic_step(req: StepRequest) -> RadioStatus:
    await service.mic_step(req.band, req.direction == "up")
    return service.status


@app.post("/api/recall", response_model=RadioStatus)
async def recall_memory(req: RecallRequest) -> RadioStatus:
    await service.recall_memory(req.band, req.channel)
    return service.status


@app.post("/api/airband", response_model=RadioStatus)
async def toggle_airband() -> RadioStatus:
    await service.toggle_airband_a()
    return service.status


# --- band scan --------------------------------------------------------------
@app.get("/api/scan")
async def scan_status() -> dict:
    return service.scan_status()


@app.post("/api/scan/start")
async def scan_start(req: ScanStartRequest) -> dict:
    try:
        return await service.start_scan(req.band, req.overwrite)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(400, str(exc))


@app.post("/api/scan/stop")
async def scan_stop() -> dict:
    service.stop_scan()
    return service.scan_status()


@app.post("/api/ptt", response_model=RadioStatus)
async def set_ptt(req: PttRequest) -> RadioStatus:
    if req.transmit:
        radio_audio.tx_src = req.client or None    # only this tab's mic goes out
    await service.set_ptt(req.transmit)
    _set_remote_ptt(req.transmit)
    return service.status


# --- device info / DTMF / serial config -------------------------------------
@app.get("/api/info", response_model=RadioInfo)
async def get_info() -> RadioInfo:
    return await service.get_info()


@app.get("/api/dtmf", response_model=list[DtmfMemory])
async def list_dtmf() -> list[DtmfMemory]:
    return await service.list_dtmf()


@app.put("/api/dtmf/{channel}", response_model=DtmfMemory)
async def put_dtmf(channel: int, m: DtmfMemory) -> DtmfMemory:
    if not 0 <= channel <= 9:
        raise HTTPException(400, "DTMF channel must be 0-9")
    return await service.set_dtmf(channel, m.code)


@app.post("/api/dtmf/{channel}/send")
async def send_dtmf(channel: int) -> dict:
    if not 0 <= channel <= 9:
        raise HTTPException(400, "DTMF channel must be 0-9")
    code = await service.send_dtmf_memory(channel)
    return {"channel": channel, "sent": code}


@app.get("/api/serial-config")
async def get_serial_config() -> dict:
    ports = []
    try:
        from serial.tools import list_ports
        ports = [{"device": p.device, "description": p.description}
                 for p in list_ports.comports()]
    except Exception:  # noqa: BLE001
        pass
    return {"port": service.radio.port, "baud": service.radio.baudrate,
            "available": ports,
            "bauds": [9600, 19200, 38400, 57600, 115200]}


# --- GPIO power switch (relay on the radio's DC line) ------------------------
def _power_switch_status() -> dict:
    st = power_switch.status()
    st["auto_off_enabled"] = settings.auto_power_off_enabled
    st["auto_off_seconds"] = settings.auto_power_off_seconds
    st["hambird"] = settings.hambird_enabled      # marks the power button: kept on for HamBird
    return st


@app.get("/api/power-switch")
async def get_power_switch() -> dict:
    return _power_switch_status()


@app.post("/api/power-switch")
async def set_power_switch(req: PowerSwitchRequest) -> dict:
    if not req.on:
        _remember_mem_for_boot()         # capture channel while the radio still answers
    else:
        # Don't re-apply power before the DC line has actually dropped: a fast
        # off/on leaves the rig hung (no CAT reply until the next slow cycle).
        wait = power_switch.off_remaining()
        if wait > 0:
            await asyncio.sleep(wait)
    try:
        power_switch.set(req.on)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(400, str(exc))
    if settings.gpio_power_on != req.on:
        settings.gpio_power_on = req.on
        save_runtime(gpio_power_on=req.on)
    if not req.on:
        await _shut_down_peripherals()   # radio off -> stop HackRF + audio peers
    else:
        asyncio.create_task(_restore_mem_after_boot())   # bring back the saved channel
        asyncio.create_task(callsign_svc.resume())       # ...and the ASR, if it was on
    touch_activity()
    return _power_switch_status()


@app.post("/api/auto-power-off")
async def set_auto_power_off(req: AutoPowerOffRequest) -> dict:
    settings.auto_power_off_enabled = req.enabled
    settings.auto_power_off_seconds = req.seconds
    save_runtime(auto_power_off_enabled=req.enabled,
                 auto_power_off_seconds=req.seconds)
    touch_activity()
    return _power_switch_status()


# --- HamBird integration ------------------------------------------------------
# A HamBird server (separate program, usually on the same Pi) reads /ws/callsign
# and pages the stations it hears being called. It needs the radio to listen all
# the time, so the switch holds off the auto power off and makes sure the
# callsign recognition is running.
_hambird_clients = 0          # HamBird servers currently reading /ws/callsign


def _hambird_status() -> dict:
    asr = callsign_svc.status()
    return {"enabled": settings.hambird_enabled,
            "clients": _hambird_clients,
            "asr_available": asr["available"], "asr_enabled": asr["enabled"],
            "asr_suspended": asr["suspended"],
            "radio_on": power_switch.state if power_switch.available else None,
            "auto_off_enabled": settings.auto_power_off_enabled}


@app.get("/api/hambird")
async def get_hambird() -> dict:
    return _hambird_status()


@app.post("/api/hambird")
async def set_hambird(req: HamBirdRequest) -> dict:
    if settings.hambird_enabled != req.enabled:
        settings.hambird_enabled = req.enabled
        save_runtime(hambird_enabled=req.enabled)
        logging.getLogger("tmv71").info(
            "HamBird integration %s", "on" if req.enabled else "off")
    if req.enabled and callsign_svc.available and not callsign_svc.enabled:
        if power_switch.available and power_switch.state is False:
            # radio dark: remember the wish, the ASR starts with the next power on
            if not settings.asr_callsign_enabled:
                settings.asr_callsign_enabled = True
                save_runtime(asr_callsign_enabled=True)
            callsign_svc._suspended = True
        else:
            try:
                await callsign_svc.set_enabled(True)
            except HTTPException:
                pass              # reported through asr_enabled in the status
    touch_activity()
    return _hambird_status()


@app.get("/api/callsign")
async def get_callsign() -> dict:
    return {"callsign": settings.callsign, "locator": settings.locator,
            "region": settings.asr_region}


@app.post("/api/callsign")
async def set_callsign(req: CallsignRequest) -> dict:
    cs = req.callsign.strip().upper()
    settings.callsign = cs
    save_runtime(callsign=cs)
    callsign_svc.set_own(cs)          # keep ASR from flagging our own callsign
    if req.locator is not None:
        loc = req.locator.strip().upper()
        if loc:                       # reject it here, not when the beacon keys
            try:
                aprs.locator_to_latlon(loc)
            except ValueError as e:
                raise HTTPException(400, str(e))
        settings.locator = loc
        save_runtime(locator=loc)
    if req.region is not None:
        await callsign_svc.set_region(req.region)
    return {"callsign": cs, "locator": settings.locator,
            "region": settings.asr_region}


# ---- logbook (Wavelog logging + QRZ.com lookup) --------------------------

def _control_band_rf():
    """Current control-band RX frequency (Hz) and ADIF mode for QSO auto-fill."""
    try:
        st = service.status
        b = st.control_band or 0
        if st.bands and b < len(st.bands):
            band = st.bands[b]
            return band.rx_freq, _FM_MODE.get(band.fm_mode, "FM")
    except Exception:  # noqa: BLE001
        pass
    return None, "FM"


@app.get("/api/log/config")
async def get_log_config() -> dict:
    return logbook.config()


@app.post("/api/log/config")
async def set_log_config(req: LogConfigRequest) -> dict:
    return logbook.configure(**req.model_dump(exclude_none=True))


@app.post("/api/log/test")
async def test_log() -> dict:
    return await asyncio.to_thread(logbook.wavelog.test)


@app.post("/api/log/qrz/test")
async def test_qrz() -> dict:
    return await asyncio.to_thread(logbook.qrz.test)


@app.get("/api/log/stations")
async def log_stations() -> dict:
    stations = await asyncio.to_thread(logbook.wavelog.stations)
    return {"stations": stations}


@app.post("/api/log/lookup")
async def log_lookup(req: LogLookupRequest) -> dict:
    call = req.callsign.strip().upper()
    if not call:
        raise HTTPException(400, "callsign required")
    freq, mode = _control_band_rf()
    band = req.band or band_for_hz(freq)
    try:
        return await asyncio.to_thread(
            logbook.lookup, call, band, req.mode or mode)
    except LogError as e:
        raise HTTPException(502, str(e))


@app.post("/api/log/qso")
async def log_qso(req: LogQsoRequest) -> dict:
    freq, mode = _control_band_rf()
    freq_hz = req.freq_hz or freq
    try:
        return await asyncio.to_thread(
            logbook.log,
            callsign=req.callsign, freq_hz=freq_hz, mode=req.mode or mode,
            name=req.name or "", rst_sent=req.rst_sent or "59",
            rst_rcvd=req.rst_rcvd or "59", comment=req.comment or "",
            gridsquare=req.gridsquare or "", email=req.email or "",
            qth=req.qth or "", address=req.address or "",
            state=req.state or "", country=req.country or "",
            power_w=req.power_w,
            station_callsign=settings.callsign or "")
    except LogError as e:
        raise HTTPException(502, str(e))


_log_search_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="logsearch")


@app.get("/api/log/search")
async def log_search(q: str = "") -> dict:
    """QSOs in the Wavelog log whose callsign or name contains `q`, newest first."""
    # on its own two threads: a Wavelog that hangs must never take the shared
    # worker pool (status polling, tuning, PTT) down with it
    try:
        return await asyncio.get_running_loop().run_in_executor(
            _log_search_pool, logbook.cache.search, q)
    except LogError as e:
        raise HTTPException(502, str(e))


@app.get("/api/log/recent")
async def log_recent() -> dict:
    # single statistics round-trip yields both reachability and the counts
    st = await asyncio.to_thread(logbook.stats_status)
    return {"recent": logbook.recent(), "stats": st["stats"],
            "enabled": logbook.wavelog.configured(), "online": st["online"]}


@app.post("/api/log/recent/delete")
async def log_recent_delete(req: LogDeleteRequest) -> dict:
    return logbook.delete_recent(req.ts)


@app.post("/api/log/recent/clear")
async def log_recent_clear() -> dict:
    return logbook.clear_recent()


@app.get("/api/theme")
async def get_theme() -> dict:
    return {"theme": settings.theme}


@app.post("/api/theme")
async def set_theme(req: ThemeRequest) -> dict:
    settings.theme = req.theme
    save_runtime(theme=req.theme)
    return {"theme": req.theme}


# ------------------------------------------------------------- TLS certificate
# A device that has not been told to trust the Pi's certificate meets a warning
# on every visit, and the installed app has no way past it at all. Both
# endpoints only hand out what the TLS handshake already shows the world.


@app.get("/api/cert")
async def cert_info() -> dict:
    return tlscert.info()


@app.get("/api/cert/download")
async def cert_download() -> FileResponse:
    path, cert, kind, reason = tlscert.resolve()
    if not path or cert is None:
        raise HTTPException(404, reason or "no certificate to install")
    # x-x509-ca-cert with an *inline* disposition: that is the combination iOS
    # needs to offer "Profile Downloaded" instead of dropping an unopenable
    # file in Downloads. The filename is still there for a desktop save.
    return FileResponse(
        path, media_type="application/x-x509-ca-cert",
        headers={"Cache-Control": "no-cache",
                 "Content-Disposition":
                     f'inline; filename="{tlscert.filename(kind, cert)}"'})


GITHUB_URL = "https://github.com/CQ-DJ0SH/tmv71-remote"


def _build_date() -> str:
    """Build date: the HEAD commit date, or this file's mtime as a fallback."""
    d = updater.head_date()
    if d:
        return d
    try:
        import datetime
        return datetime.date.fromtimestamp(os.path.getmtime(__file__)).isoformat()
    except Exception:  # noqa: BLE001
        return ""


@app.get("/api/version")
async def get_version() -> dict:
    """App version, build date + source link (radio-independent — page footer)."""
    return {"version": APP_VERSION, "built": _build_date(), "repo": GITHUB_URL}


@app.post("/api/gpio-config")
async def set_gpio_config(cfg: GpioConfigRequest) -> dict:
    power_switch.configure(cfg.pin)
    save_runtime(gpio_power_pin=cfg.pin)
    settings.gpio_power_pin = cfg.pin
    if cfg.pin is not None and not power_switch.available:
        raise HTTPException(400, power_switch.error or "GPIO init failed")
    return _power_switch_status()


@app.post("/api/serial-config")
async def set_serial_config(cfg: SerialConfig) -> dict:
    try:
        model = await service.reconnect(cfg.port, cfg.baud)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(400, f"connect failed: {exc}")
    return {"port": cfg.port, "baud": cfg.baud, "model": model,
            "connected": service.status.connected}


# --- branding (title-bar logo) ----------------------------------------------
# The logo lives in a gitignored directory: it may be a trademarked brand logo
# (e.g. Kenwood), so it must never be committed to the public repository.
_BRANDING_DIR = os.path.join(os.path.dirname(__file__), "branding")
_LOGO_EXTS = ("svg", "png", "jpg", "jpeg", "gif", "webp")
# Kenwood wordmark on Wikimedia Commons (File:Kenwood Logo.svg).
KENWOOD_LOGO_URL = "https://upload.wikimedia.org/wikipedia/commons/0/07/Kenwood_Logo.svg"


def _logo_path() -> str | None:
    files = sorted(glob.glob(os.path.join(_BRANDING_DIR, "logo.*")))
    return files[0] if files else None


def _save_logo(data: bytes, ext: str) -> None:
    ext = ext.lstrip(".").lower()
    if ext not in _LOGO_EXTS:
        ext = "png"
    os.makedirs(_BRANDING_DIR, exist_ok=True)
    for old in glob.glob(os.path.join(_BRANDING_DIR, "logo.*")):
        os.remove(old)
    with open(os.path.join(_BRANDING_DIR, f"logo.{ext}"), "wb") as fh:
        fh.write(data)


@app.get("/api/branding")
async def branding_status() -> dict:
    return {"has_logo": bool(_logo_path())}


@app.get("/api/branding/logo")
async def get_logo() -> FileResponse:
    p = _logo_path()
    if not p:
        raise HTTPException(404, "no logo set")
    mt = mimetypes.guess_type(p)[0] or "application/octet-stream"
    return FileResponse(p, media_type=mt,
                        headers={"Cache-Control": "no-cache"})


@app.post("/api/branding/logo")
async def upload_logo(file: UploadFile) -> dict:
    data = await file.read()
    ext = os.path.splitext(file.filename or "")[1] or ".png"
    _save_logo(data, ext)
    return {"has_logo": True}


@app.post("/api/branding/logo/kenwood")
async def fetch_kenwood_logo() -> dict:
    """Download the Kenwood wordmark from Wikimedia Commons (server-side)."""
    req = urllib.request.Request(
        KENWOOD_LOGO_URL,
        headers={"User-Agent": "tmv71-remote/2.1 (LAN ham radio remote)"})

    def _download() -> bytes:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return resp.read()

    try:
        data = await asyncio.to_thread(_download)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, f"download failed: {exc}")
    _save_logo(data, "svg")
    return {"has_logo": True}


@app.delete("/api/branding/logo")
async def delete_logo() -> dict:
    for f in glob.glob(os.path.join(_BRANDING_DIR, "logo.*")):
        os.remove(f)
    return {"has_logo": False}


# --- memory channels --------------------------------------------------------
@app.get("/api/memories", response_model=list[MemoryChannel])
async def list_memories(start: int = 0, end: int = 199) -> list[MemoryChannel]:
    if start < 0 or end > 999 or end < start:
        raise HTTPException(400, "invalid channel range")
    return await service.list_memories(start, end)


@app.get("/api/memories/{channel}", response_model=MemoryChannel)
async def get_memory(channel: int) -> MemoryChannel:
    m = await service.get_memory(channel)
    if m is None:
        raise HTTPException(404, "channel empty")
    return m


@app.put("/api/memories/{channel}", response_model=MemoryChannel)
async def put_memory(channel: int, m: MemoryChannel) -> MemoryChannel:
    m.channel = channel
    await service.set_memory(m)
    result = await service.get_memory(channel)
    if result is None:
        raise HTTPException(500, "write failed")
    return result


@app.delete("/api/memories/{channel}")
async def delete_memory(channel: int) -> dict:
    await service.delete_memory(channel)
    return {"deleted": channel}


@app.get("/api/memories.csv")
async def export_memories_csv(start: int = 0, end: int = 999) -> Response:
    rows = await service.list_memories(start, end)
    return Response(memory_io.export_csv(rows), media_type="text/csv",
                    headers={"Content-Disposition": "attachment; filename=tmv71-memories.csv"})


@app.post("/api/memories/import")
async def import_memories_csv(file: UploadFile) -> dict:
    text = (await file.read()).decode("utf-8-sig")
    channels = memory_io.import_csv(text)
    for m in channels:
        await service.set_memory(m)
    return {"imported": len(channels)}


# --- WebRTC audio (direct browser <-> radio, Opus) --------------------------
@app.get("/api/audio/status")
async def audio_status() -> dict:
    if not settings.audio_enabled:
        return {"enabled": False}
    return radio_audio.status()


@app.post("/api/audio/gain")
async def set_audio_gain(req: AudioGainRequest) -> dict:
    if req.rx_gain is not None:
        radio_audio.rx_gain = req.rx_gain
    if req.data_gain is not None:
        radio_audio.data_gain = req.data_gain
        settings.data_gain = req.data_gain
        save_runtime(data_gain=req.data_gain)
    if req.tx_gain is not None:
        radio_audio.tx_gain = req.tx_gain
    if req.tx_auto_gain is not None:
        radio_audio.tx_auto_gain = req.tx_auto_gain
        if req.tx_auto_gain:
            radio_audio._agc_gain = 12.0   # start at max sensitivity, then regulate down
    save_runtime(rx_gain=radio_audio.rx_gain, tx_gain=radio_audio.tx_gain,
                 tx_auto_gain=radio_audio.tx_auto_gain)
    settings.rx_gain = radio_audio.rx_gain
    settings.tx_gain = radio_audio.tx_gain
    settings.tx_auto_gain = radio_audio.tx_auto_gain
    return radio_audio.status()


@app.post("/api/audio/record")
async def set_audio_record(req: AudioRecordRequest) -> dict:
    """Start/stop the raw RX audio recorder (for WAV download / ASR training)."""
    if req.on is not None:
        radio_audio.set_record(req.on)
    return radio_audio.status()


@app.post("/api/audio/record/clear")
async def clear_audio_record() -> dict:
    radio_audio.rec_clear()
    return radio_audio.status()


@app.get("/api/audio/record.wav")
async def download_audio_record() -> Response:
    """The recorded raw RX buffer as a 16-bit mono 48 kHz WAV."""
    data = await asyncio.to_thread(radio_audio.rec_wav_bytes)
    # same stamped name as the download button builds client-side, so fetching
    # the URL directly does not produce a differently named file
    name = time.strftime("tmv71-rx-%Y-%m-%d_%H%M%S.wav")
    return Response(data, media_type="audio/wav", headers={
        "Content-Disposition": f'attachment; filename="{name}"'})


@app.post("/api/audio/buffer")
async def set_audio_buffer(req: AudioBufferRequest) -> dict:
    radio_audio.set_tx_timing(tx_buffer_ms=req.tx_buffer_ms,
                              ptt_tail_ms=req.ptt_tail_ms)
    radio_audio.set_rx_buffer(req.rx_buffer_ms)
    settings.tx_buffer_ms = radio_audio.tx_buffer_ms
    settings.ptt_tail_ms = radio_audio.ptt_tail_ms
    settings.rx_buffer_ms = radio_audio.rx_buffer_ms
    save_runtime(tx_buffer_ms=radio_audio.tx_buffer_ms,
                 ptt_tail_ms=radio_audio.ptt_tail_ms,
                 rx_buffer_ms=radio_audio.rx_buffer_ms)
    return radio_audio.status()


@app.get("/api/audio/devices")
async def audio_devices() -> dict:
    return {"current": radio_audio.device, "devices": radio_audio.list_devices(),
            "inputs": radio_audio.list_input_devices(),
            "dual": radio_audio.dual, "listen_device": radio_audio.listen_device,
            "listen_active": radio_audio.listen_active,
            "listen_error": radio_audio.listen_error}


@app.post("/api/audio/dual")
async def set_audio_dual(req: AudioDualRequest) -> dict:
    """Dual sound card mode: the listen path comes from a second, capture-only
    card on the speaker jack; the main card keeps the data jack (decoders, KISS
    TNC, TX). Switching it on also pins the data band, as the data jack then
    belongs to the TNC."""
    on = radio_audio.dual if req.on is None else bool(req.on)
    dev = None if req.device is None else req.device.strip()
    await asyncio.to_thread(radio_audio.set_dual, on, dev)
    settings.audio_dual = radio_audio.dual
    settings.audio_listen_device = radio_audio.listen_device
    save_runtime(audio_dual=settings.audio_dual,
                 audio_listen_device=settings.audio_listen_device)
    if on and not settings.audio_band_lock:
        await service.set_band_lock(True)
    if on:
        await asyncio.sleep(0.5)          # let the card deliver its first blocks
    return {**radio_audio.status(), "audio_band_lock": bool(settings.audio_band_lock)}


@app.post("/api/audio/device")
async def set_audio_device(req: AudioDeviceRequest) -> dict:
    radio_audio.set_device(req.device)
    save_runtime(audio_device=req.device)
    settings.audio_device = req.device
    if not radio_audio.connected:
        raise HTTPException(400, radio_audio.error or "audio device open failed")
    return radio_audio.status()


@app.post("/api/audio/tones")
async def set_audio_tones(req: TonesRequest) -> dict:
    if req.roger_beep is not None:
        radio_audio.roger_beep = req.roger_beep
        settings.roger_beep_enabled = req.roger_beep
        save_runtime(roger_beep_enabled=req.roger_beep)
    if req.roger_beep_level is not None:
        radio_audio.roger_beep_level = req.roger_beep_level
        settings.roger_beep_level = req.roger_beep_level
        save_runtime(roger_beep_level=req.roger_beep_level)
    if req.test_tone is not None:
        radio_audio.test_tone = req.test_tone
    if req.mic_test:
        radio_audio.tx_src = req.client or None    # meter/record this tab's mic only
    if req.mic_test is not None:
        # records while on; on switch-off, replays the take over RX (no keying)
        radio_audio.set_mic_test(req.mic_test)
        if not req.mic_test and not radio_audio._ptt_open:
            radio_audio.tx_db = None      # clear the meter when leaving mic test
    if req.tx_lowpass is not None:
        radio_audio.tx_lowpass = req.tx_lowpass
        settings.tx_lowpass_enabled = req.tx_lowpass
        save_runtime(tx_lowpass_enabled=req.tx_lowpass)
    if req.tx_preemph is not None:
        radio_audio.tx_preemph = req.tx_preemph
        settings.tx_preemph_enabled = req.tx_preemph
        save_runtime(tx_preemph_enabled=req.tx_preemph)
    if req.tx_comp is not None:
        radio_audio.tx_comp = req.tx_comp
        settings.tx_comp_enabled = req.tx_comp
        save_runtime(tx_comp_enabled=req.tx_comp)
    if req.rx_hp_hz is not None:
        radio_audio.set_rx_hp(req.rx_hp_hz)
        settings.rx_hp_hz = req.rx_hp_hz
        save_runtime(rx_hp_hz=req.rx_hp_hz)
    if req.rx_lowpass is not None:
        radio_audio.rx_lowpass = req.rx_lowpass
        settings.rx_lowpass_enabled = req.rx_lowpass
        save_runtime(rx_lowpass_enabled=req.rx_lowpass)
    if req.rx_deemph is not None:
        radio_audio.rx_deemph = req.rx_deemph
        settings.rx_deemph_enabled = req.rx_deemph
        save_runtime(rx_deemph_enabled=req.rx_deemph)
    if req.rx_deemph_us is not None:
        radio_audio.set_deemph_us(req.rx_deemph_us)
        settings.rx_deemph_us = radio_audio.rx_deemph_us
        save_runtime(rx_deemph_us=radio_audio.rx_deemph_us)
    if req.rx_squelch is not None:
        radio_audio.rx_squelch = req.rx_squelch
        settings.rx_squelch_enabled = req.rx_squelch
        save_runtime(rx_squelch_enabled=req.rx_squelch)
    return radio_audio.status()


# --- digimodes: CW / RTTY decode + encode -----------------------------------
@app.get("/api/digi")
async def digi_status() -> dict:
    return digi.status()


@app.post("/api/digi/config")
async def digi_configure(cfg: DigiConfig) -> dict:
    if not settings.audio_enabled:
        raise HTTPException(503, "audio disabled")
    return digi.configure(cfg)


@app.get("/api/kiss")
async def kiss_status() -> dict:
    return {"enabled": settings.kiss_enabled, **kiss_srv.status(),
            "port": settings.kiss_port, "tx_band": settings.kiss_tx_band}


@app.post("/api/kiss")
async def kiss_configure(req: KissConfigRequest) -> dict:
    if req.enabled and not settings.audio_enabled:
        raise HTTPException(503, "audio disabled")
    settings.kiss_enabled = req.enabled
    settings.kiss_port = req.port
    settings.kiss_allow_tx = req.allow_tx
    settings.kiss_tx_band = req.tx_band
    save_runtime(kiss_enabled=req.enabled, kiss_port=req.port, kiss_allow_tx=req.allow_tx,
                 kiss_tx_band=req.tx_band)
    kiss_srv.allow_tx = req.allow_tx
    if req.enabled:
        if not kiss_srv.listening or kiss_srv.port != req.port:
            await kiss_srv.start(settings.kiss_host, req.port)
    else:
        await kiss_srv.stop()
    return await kiss_status()


@app.post("/api/digi/tx")
async def digi_transmit(req: DigiTxRequest) -> dict:
    if not settings.audio_enabled:
        raise HTTPException(503, "audio disabled")
    return await digi.transmit(req.text, service.set_ptt)


@app.post("/api/digi/decode-recording")
async def digi_decode_recording() -> dict:
    """Decode the raw RX recorder buffer with the current-mode decoder."""
    return await digi.decode_recording()


@app.websocket("/ws/digi")
async def ws_digi(ws: WebSocket) -> None:
    await ws.accept()
    q = digi.subscribe()
    try:
        await ws.send_json({"t": "status", **digi.status()})
        while True:
            # while CW auto-speed is running, tick ~1x/s to push the live WPM;
            # otherwise the 15 s keep-alive is enough.
            live = digi.cw_wpm_live()
            try:
                text = await asyncio.wait_for(q.get(), timeout=1.0 if live is not None else 15)
            except asyncio.TimeoutError:
                w = digi.cw_wpm_live()
                if w is not None:
                    p = digi.cw_pitch_live()
                    await ws.send_json({"t": "wpm", "wpm": round(w, 1),
                                        "pitch": round(p) if p is not None else None})
                else:
                    await ws.send_json({"t": "idle"})   # keep-alive / detect drop
                continue
            if isinstance(text, dict):        # structured push (e.g. aprsstat)
                await ws.send_json(text)
            else:
                await ws.send_json({"t": "rx", "text": text})
    except WebSocketDisconnect:
        pass
    except Exception:  # noqa: BLE001
        pass
    finally:
        digi.unsubscribe(q)


# --- selcall: classic 5-tone selective calling ------------------------------
@app.get("/api/selcall")
async def selcall_status() -> dict:
    return sel.status()


@app.post("/api/selcall/config")
async def selcall_configure(cfg: SelcallConfig) -> dict:
    if not settings.audio_enabled:
        raise HTTPException(503, "audio disabled")
    return sel.configure(cfg)


@app.post("/api/selcall/tx")
async def selcall_transmit(req: SelcallTxRequest) -> dict:
    if not settings.audio_enabled:
        raise HTTPException(503, "audio disabled")
    return await sel.transmit(req.code, service.set_ptt)


@app.websocket("/ws/selcall")
async def ws_selcall(ws: WebSocket) -> None:
    await ws.accept()
    q = sel.subscribe()
    try:
        await ws.send_json({"t": "status", **sel.status()})
        while True:
            try:
                msg = await asyncio.wait_for(q.get(), timeout=15)
            except asyncio.TimeoutError:
                await ws.send_json({"t": "idle"})
                continue
            await ws.send_json(msg)
    except WebSocketDisconnect:
        pass
    except Exception:  # noqa: BLE001
        pass
    finally:
        sel.unsubscribe(q)


@app.get("/api/asr/config")
async def asr_config_get() -> dict:
    """Callsign-ASR state (for the settings toggle on load)."""
    return callsign_svc.status()


@app.post("/api/asr/config")
async def asr_config_set(req: AsrConfigRequest) -> dict:
    """Enable/disable off-air callsign recognition (loads the Vosk model)."""
    if req.enabled is not None:
        return await callsign_svc.set_enabled(req.enabled)
    return callsign_svc.status()


@app.post("/api/asr/list/url")
async def asr_list_url(req: AsrListUrlRequest) -> dict:
    """Set where the register of the current region is fetched from; an empty
    address puts the built-in one back."""
    if settings.asr_region not in callsign_list.REGISTER_URLS:
        raise HTTPException(400, "no register to fetch for this region")
    if callsign_svc._list_job["busy"]:
        raise HTTPException(409, "the register is being loaded")
    try:
        return callsign_svc.set_list_url(req.url)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@app.post("/api/asr/list/load")
async def asr_list_load() -> dict:
    """Fetch the current register of the region (BNetzA or FCC) and rebuild the
    register from it. Runs in the background; progress comes with the ASR status."""
    if settings.asr_region not in callsign_list.REGISTER_URLS:
        raise HTTPException(400, "no register to fetch for this region")
    if callsign_svc._list_job["busy"]:
        raise HTTPException(409, "the register is being loaded")
    # busy from this very answer on: the task has not run a line yet, and a
    # reply that still says "idle" leaves the button live for a second click
    callsign_svc._list_job.update(busy=True, error="")
    callsign_svc._list_task = asyncio.create_task(callsign_svc.load_list())
    return callsign_svc.status()


@app.post("/api/asr/log")
async def asr_log_add(req: AsrManualRequest) -> dict:
    """Add a contact card by hand (recognition missed or mangled the call)."""
    return callsign_svc.add_manual(req.call)


@app.delete("/api/asr/log")
async def asr_log_clear() -> dict:
    """Empty the contact log for every client (CLEAR ALL)."""
    return {"removed": callsign_svc.clear_log()}


@app.patch("/api/asr/log/{call}")
async def asr_log_rename(call: str, req: AsrRenameRequest) -> dict:
    """Correct the callsign on a contact card — the voice profile follows."""
    return callsign_svc.rename_call(call, req.call)


@app.post("/api/asr/mods")
async def asr_mods(req: AsrModsRequest) -> dict:
    """The contacts flagged MOD — their voices are not learned."""
    return callsign_svc.set_mods(req.calls)


@app.post("/api/asr/mark")
async def asr_mark(req: AsrManualRequest) -> dict:
    """A hand-picked card labels the current (or the just-ended) over."""
    return callsign_svc.mark_manual(req.call)


@app.get("/api/asr/speaker/{call}/near")
async def asr_speaker_near(call: str) -> dict:
    """Profiles that sound like this one — run when a card is flagged MOD: a
    profile this close to net control most likely holds its announcements."""
    call = call.upper()
    return {"call": call, "known": call in callsign_svc._spk._prof,
            "near": callsign_svc._spk.near(call, CallsignService.MOD_NEAR)}


@app.delete("/api/asr/speaker/{call}")
async def asr_speaker_forget(call: str) -> dict:
    """Forget one learned voice."""
    return callsign_svc.spk_forget(call)


@app.delete("/api/asr/speaker")
async def asr_speaker_clear() -> dict:
    """Forget every learned voice (jammer profiles stay)."""
    return callsign_svc.spk_clear()


@app.get("/api/asr/speaker")
async def asr_speaker() -> dict:
    """Speaker recognition state + the voice profiles collected so far."""
    return callsign_svc.spk_status()


@app.post("/api/asr/speaker")
async def asr_speaker_set(req: AsrSpeakerRequest) -> dict:
    return callsign_svc.spk_config(req.enabled, req.act, req.threshold, req.margin,
                                   req.jam_drop, req.jam_threshold)


@app.post("/api/asr/jammer")
async def asr_jammer() -> dict:
    """The over in progress (or the one just ended) was a jammer: learn its
    voice under the JAMMER profile, which auto-DROP listens for."""
    return callsign_svc.mark_jammer()


@app.patch("/api/asr/speaker/{call}/name")
async def asr_speaker_name(call: str, req: AsrNameRequest) -> dict:
    """Nickname of a voice profile — how a callsign-less jammer is shown."""
    return callsign_svc.spk_set_name(call, req.name)


@app.post("/api/asr/speaker/{call}/jammer")
async def asr_speaker_jammer(call: str, req: AsrJammerFlagRequest) -> dict:
    """Flag or clear one voice profile as a jammer."""
    return callsign_svc.spk_set_jammer(call, req.on)


@app.delete("/api/asr/log/{call}")
async def asr_log_drop(call: str) -> dict:
    """Remove a misrecognised callsign from the contact log (all clients)."""
    return {"removed": callsign_svc.drop_call(call)}


@app.websocket("/ws/callsign")
async def ws_callsign(ws: WebSocket) -> None:
    global _hambird_clients
    await ws.accept()
    hambird = ws.query_params.get("client") == "hambird"   # the HamBird server says who it is
    if hambird:
        _hambird_clients += 1
    else:
        callsign_svc.browsers += 1
    q = callsign_svc.subscribe()
    try:
        # "overs": this version also reports every callsign of an utterance ("over" messages)
        await ws.send_json({"t": "status", **callsign_svc.status(), "overs": True})
        await ws.send_json({"t": "asrloghist", "lines": callsign_svc.log_history()})
        while True:
            try:
                msg = await asyncio.wait_for(q.get(), timeout=15)
            except asyncio.TimeoutError:
                await ws.send_json({"t": "idle"})
                continue
            if msg.get("t") == "over" and not hambird:     # only the HamBird server reads these
                continue
            await ws.send_json(msg)
    except WebSocketDisconnect:
        pass
    except Exception:  # noqa: BLE001
        pass
    finally:
        callsign_svc.unsubscribe(q)
        if hambird:
            _hambird_clients -= 1
        else:
            callsign_svc.browsers -= 1


@app.get("/api/system")
async def get_system() -> dict:
    """Raspberry Pi host metrics for the settings ▸ Hardware tab."""
    return await asyncio.to_thread(system_info.collect)


@app.get("/api/system/history")
async def get_system_history(hours: float = 24.0) -> dict:
    """The same metrics over time — "has it been climbing all night?" is not a
    question the live figures can answer."""
    return sys_history.series(min(max(hours, 0.0), 24.0))


@app.get("/api/update")
async def update_status() -> dict:
    """Check the git checkout against its remote (settings ▸ Software update)."""
    return await asyncio.to_thread(updater.status)


@app.post("/api/update")
async def update_apply() -> dict:
    """Pull the latest code and restart the service."""
    return await asyncio.to_thread(updater.apply)


@app.get("/api/audio/mixer")
async def get_audio_mixer() -> dict:
    return await asyncio.to_thread(mixer.list_controls)


@app.post("/api/audio/mixer")
async def set_audio_mixer(req: MixerSetRequest) -> dict:
    try:
        return await asyncio.to_thread(
            mixer.set_control, req.name, req.percent, req.switch_on)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(400, str(exc))


def _force_opus_mono(sdp: str) -> str:
    """Pin Opus to a single channel in both directions by setting
    stereo=0;sprop-stereo=0 on every Opus fmtp line. The radio audio is mono;
    without this Chrome negotiates stereo Opus and our mono RX frame only fills
    the left channel (the right carries static), so per-sample processing like
    the RX low-pass appears to affect just one ear."""
    sep = "\r\n" if "\r\n" in sdp else "\n"
    lines = sdp.split(sep)
    pts = re.findall(r"a=rtpmap:(\d+) opus/48000", sdp)
    for pt in pts:
        prefix = f"a=fmtp:{pt} "
        idx = next((i for i, ln in enumerate(lines) if ln.startswith(prefix)), None)
        if idx is None:
            rt = next((i for i, ln in enumerate(lines)
                       if ln.startswith(f"a=rtpmap:{pt} opus")), None)
            if rt is not None:
                lines.insert(rt + 1, prefix + "minptime=10;useinbandfec=1;"
                                              "stereo=0;sprop-stereo=0")
            continue
        params = [p for p in lines[idx][len(prefix):].split(";") if p.strip()]
        kept = [p for p in params
                if p.split("=", 1)[0].strip() not in ("stereo", "sprop-stereo")]
        kept += ["stereo=0", "sprop-stereo=0"]
        lines[idx] = prefix + ";".join(kept)
    return sep.join(lines)


@app.post("/api/webrtc/offer")
async def webrtc_offer(req: WebRTCOffer) -> dict:
    """Browser SDP offer -> answer. Adds the radio RX track and consumes the
    browser mic track (Opus both ways, forced mono). Non-trickle ICE."""
    pc = RTCPeerConnection()
    pcs.add(pc)
    radio_audio.peers += 1

    @pc.on("connectionstatechange")
    async def _on_state() -> None:
        # "disconnected" is usually a transient ICE blip that recovers on its own;
        # only tear down on the terminal states so a brief glitch doesn't kill the
        # stream and force a full renegotiation. aiortc escalates to "failed" if it
        # genuinely can't recover.
        if pc.connectionState in ("failed", "closed"):
            await pc.close()
            if pc in pcs:
                pcs.discard(pc)
                radio_audio.peers = max(0, radio_audio.peers - 1)

    @pc.on("track")
    def _on_track(track) -> None:
        if track.kind == "audio":
            asyncio.ensure_future(consume_mic(track, radio_audio, req.client))

    pc.addTrack(RadioRxTrack(radio_audio))
    await pc.setRemoteDescription(
        RTCSessionDescription(sdp=_force_opus_mono(req.sdp), type=req.type))
    answer = await pc.createAnswer()
    await pc.setLocalDescription(answer)
    while pc.iceGatheringState != "complete":   # non-trickle: wait for gather
        await asyncio.sleep(0.05)
    return {"sdp": _force_opus_mono(pc.localDescription.sdp),
            "type": pc.localDescription.type}


# --- live status WebSocket --------------------------------------------------
@app.websocket("/ws")
async def ws_status(ws: WebSocket) -> None:
    await manager.connect(ws)
    try:
        await ws.send_json(service.status.model_dump())
        while True:
            # We only push; ignore anything the client sends but keep the
            # socket alive / detect disconnects.
            await ws.receive_text()
    except WebSocketDisconnect:
        await manager.disconnect(ws)
    except Exception:  # noqa: BLE001
        await manager.disconnect(ws)



# --- HackRF spectrum / waterfall --------------------------------------------
@app.get("/api/hackrf")
async def hackrf_status() -> dict:
    await sdr.detect()        # refresh the cached "device connected" probe
    return sdr.status()


@app.post("/api/hackrf/start")
async def hackrf_start(cfg: HackRFConfig) -> dict:
    return await sdr.start(**cfg.model_dump(exclude_none=True))


@app.post("/api/hackrf/stop")
async def hackrf_stop() -> dict:
    return await sdr.stop()


@app.post("/api/hackrf/config")
async def hackrf_config(cfg: HackRFConfig) -> dict:
    return await sdr.configure(**cfg.model_dump(exclude_none=True))


@app.websocket("/ws/hackrf")
async def ws_hackrf(ws: WebSocket) -> None:
    await ws.accept()
    q = sdr.subscribe()
    try:
        await ws.send_json({"t": "status", **sdr.status()})
        while True:
            try:
                frame = await asyncio.wait_for(q.get(), timeout=15)
            except asyncio.TimeoutError:
                await ws.send_json({"t": "idle"})   # keep-alive / detect disconnect
                continue
            await ws.send_json(frame)
    except WebSocketDisconnect:
        pass
    except Exception:  # noqa: BLE001
        pass
    finally:
        sdr.unsubscribe(q)


# --- static frontend (catch-all at "/", must be mounted last) ----------------
_frontend = os.path.join(os.path.dirname(__file__), settings.frontend_dir)
if os.path.isdir(_frontend):
    app.mount("/", StaticFiles(directory=_frontend, html=True), name="frontend")
