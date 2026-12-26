"""Runtime configuration, overridable via environment variables (TMV71_*)."""
from __future__ import annotations

import json
import os

from pydantic_settings import BaseSettings, SettingsConfigDict

APP_VERSION = "4.1"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="TMV71_", env_file=".env")

    # Serial link to the radio
    serial_port: str = "/dev/ttyUSB0"
    serial_baud: int = 57600
    serial_timeout: float = 1.0

    # HTTPS server (LAN only for now)
    host: str = "0.0.0.0"
    port: int = 8443

    # How often the background poller refreshes radio status (seconds)
    poll_interval: float = 0.8

    # Audio: direct WebRTC (Opus) between browser and backend via aiortc,
    # bridged to the radio's USB sound interface.
    audio_enabled: bool = True
    audio_device: str = "NAD"        # substring matched against sound devices
    # dual sound card mode: a second, capture-only card on the speaker jack
    # for listening; the main card stays on the data jack (decoders, KISS, TX)
    audio_dual: bool = False
    audio_listen_device: str = ""
    rx_gain: float = 1.0             # digital gain radio -> browser
    data_gain: float = 1.0           # dual sound card: gain of the data-jack card (decoders)
    tx_gain: float = 1.0             # digital gain browser mic -> radio
    tx_auto_gain: bool = False       # AGC on the TX mic path (overrides tx_gain)

    # Squelch threshold (0..31) per band, persisted so it is restored on the
    # radio after a power cycle. None = leave the radio's own setting alone.
    squelch_a: int | None = None
    squelch_b: int | None = None
    # TX path timing (ms). tx_buffer = mic backlog cap (latency vs jitter
    # tolerance); ptt_tail = how long TX stays keyed after release so the
    # buffered/in-flight tail plays out instead of being chopped.
    tx_buffer_ms: int = 150   # smaller caps starve and overflow — see webrtc_audio
    ptt_tail_ms: int = 250

    # TLS (required for browser microphone access / getUserMedia). When both are
    # set the run command / systemd unit should pass them to uvicorn.
    ssl_certfile: str = ""
    ssl_keyfile: str = ""

    # GPIO power switch: BCM pin driving a relay/MOSFET on the radio's DC line.
    # None = feature disabled until a pin is set (changeable in the web settings).
    gpio_power_pin: int | None = None
    gpio_active_high: bool = True    # False for active-low relay boards

    # Auto power off: the backend cuts power via GPIO after this many seconds of
    # inactivity (no control commands AND no connected client), without any API
    # call from the browser. Changeable in the web settings.
    auto_power_off_enabled: bool = False
    auto_power_off_seconds: int = 60
    # HamBird: a HamBird server next to this backend follows the callsign
    # recognition around the clock and pages the stations it hears being called.
    # While this is on, the radio is not powered off for inactivity.
    hambird_enabled: bool = False
    # KISS over TCP for external APRS/packet programs (Graywolf, YAAC, Xastir …):
    # off by default, since a connected program can key the transmitter
    kiss_enabled: bool = False
    kiss_host: str = "0.0.0.0"
    kiss_port: int = 8001
    kiss_allow_tx: bool = True
    kiss_tx_band: int = -1            # -1 = the current PTT band, 0 = A, 1 = B

    # Last commanded state of that switch. The GPIO line is released when the
    # process exits — the pin falls back to input and the radio loses its DC —
    # so the hardware cannot be asked "were you on?" after a restart. Remember
    # it here instead and re-apply it on startup.
    gpio_power_on: bool = False

    # Operator callsign shown in the title bar. Persisted server-side so it
    # survives across browsers/devices (not just in one browser's localStorage).
    callsign: str = ""

    # Play a short beep on the radio mic at the end of each transmission.
    roger_beep_enabled: bool = False
    roger_beep_level: float = 0.01   # roger-beep amplitude (0..1 of full scale)

    # Leave the radio's external data band (MU 38) alone. The RX-A/RX-B switch
    # normally moves it, because the data connector carries the audio of one
    # band only and that is where the Pi's sound card usually sits. A station
    # that has given the data connector to a TNC — APRS, packet — and taken the
    # Pi's audio off the speaker jack instead needs that field to stay exactly
    # where the TNC wants it: one CAT write to it cuts the TNC's audio off. With
    # this on, nothing in the app writes that field; RX-A/RX-B then only tells
    # the app which band the operator is listening to (``listen_band``), which
    # is what the software squelch, the S-meter feed and the recognition's band
    # label go by. Over the speaker jack both bands are audible anyway.
    audio_band_lock: bool = False
    listen_band: int = 0             # 0=A, 1=B — only consulted while locked

    # Band-limit the transmitted (mic) audio with a low-pass filter so only the
    # voice range goes out — tames hiss/high-frequency content on TX.
    tx_lowpass_enabled: bool = False

    # TX modulation: pre-emphasis (only into a FLAT input such as the 9600-baud
    # data port — the mic input emphasises by itself) and a dynamics compressor
    # that raises the average modulation without overdeviating.
    tx_preemph_enabled: bool = True
    tx_comp_enabled: bool = False

    # Same voice low-pass on the received audio — cuts high-frequency hiss/noise
    # from the radio for more comfortable listening.
    rx_lowpass_enabled: bool = False
    rx_hp_hz: int = 300              # listen-path high-pass corner; 0 = off

    # RX de-emphasis (6 dB/oct) for a flat discriminator / 9600-baud audio source.
    # On by default; the time constant (µs) is adjustable.
    rx_deemph_enabled: bool = True
    rx_deemph_us: float = 75.0

    # RX jitter buffer between the sound-card callback and the WebRTC track, in
    # ms (20 ms = one block). Absorbs the drift between the audio clock and the
    # event loop, which otherwise repeats or skips a block — an audible click.
    rx_buffer_ms: int = 60

    # Software squelch gated by the radio's BUSY status (for the always-open
    # discriminator/9600 output that bypasses the hardware squelch).
    rx_squelch_enabled: bool = False

    # Off-air callsign recognition: grammar-constrained Vosk ASR on the RX audio.
    # Detects German callsigns (spoken phonetic alphabet + German digits) while the
    # squelch is open, looks them up on QRZ, and shows them in the title bar.
    asr_callsign_enabled: bool = False
    # Which country the station is listening in. It picks the Vosk model, the
    # phonetic words operators spell with, the shape a callsign may have and the
    # register used to verify it: "de" = BNetzA, "us" = FCC ULS.
    asr_region: str = "de"
    # Vosk model directory. Empty -> <repo>/models/<the region's model>.
    asr_model_dir: str = ""
    # Official callsign register used to verify recognised callsigns; a call not
    # in it is flagged VOID. The BNetzA PDF or the FCC ULS zip, depending on the
    # region. Empty -> the region's default path. Neither the register nor its
    # extracted cache is committed (gitignored).
    asr_calllist_pdf: str = ""
    # Where "Load from ..." fetches the register, per region, when the operator
    # has put another address in the settings. Empty -> callsign_list's own.
    asr_list_urls: dict = {}

    # Speaker recognition ("voice"): attribute an over that carries no spoken
    # callsign to a station whose voice has already been heard. Profiles build
    # themselves from the overs the ASR did recognise (see speaker_id.py).
    #   spk_act False = stage 1, observe only: decide and report, change nothing.
    #   spk_act True  = stage 2, act: move the mark and the talk timer.
    # Thresholds are the measured operating point (0.55 score, 0.10 margin).
    spk_enabled: bool = False     # off by default — switched on with VOICE in the panel
    spk_act: bool = False
    spk_threshold: float = 0.55
    spk_margin: float = 0.10
    # auto-DROP: a profile flagged as a jammer mutes the web audio for its over
    jam_drop: bool = False
    jam_threshold: float = 0.65    # stricter than spk_threshold: a wrong hit mutes a station
    # contacts flagged MOD (net control) in the panel: no voice is learned for them
    asr_mods: list = []

    # Maidenhead locator of this station (Settings > General). Used as the
    # position of the APRS beacon; 6 characters or more, or the square is
    # larger than the town.
    locator: str = ""

    # UI colour theme ("light" | "dark"). Persisted server-side so the choice
    # survives across browsers/devices and storage clears. Dark is the one the
    # app ships in: it is what a radio console looks like, and it matches the
    # stylesheet's own base (light is a class on top of it), so a fresh install
    # paints the right thing before the first script runs.
    theme: str = "dark"

    # Logbook integration: Wavelog (locally installed) for QSO logging, QRZ.com
    # for callsign lookup. Secrets live only in runtime.json (gitignored).
    wavelog_url: str = ""            # e.g. https://wavelog.local
    wavelog_key: str = ""            # read/write API key
    wavelog_station_id: str = ""     # station profile id to log under
    qrz_api_key: str = ""
    qrz_username: str = ""
    qrz_password: str = ""

    # Own 5-tone selcall ID and last-used call (destination) code. Persisted
    # server-side so they survive restarts and are shared across browsers/devices.
    selcall_own: str = ""
    selcall_code: str = ""

    # Memory channel to restore after the radio is powered back on. Captured at
    # power-off (manual or auto) only if the control band was in memory mode, so
    # the radio doesn't come up on M001. -1 = nothing to restore.
    boot_mem_a: int = -1     # per-band memory channel to restore (-1 = not in memory)
    boot_mem_b: int = -1
    boot_control_band: int = -1   # control band to restore after boot (-1 = none)

    # Highest memory channel number to scan when listing (TM-V71 has 0..999)
    max_memory_channels: int = 1000

    # Directory holding the (build-free) frontend, served at "/".
    # Relative to the app package dir (backend/app).
    frontend_dir: str = "../../frontend"


# Runtime overrides (e.g. serial port/baud changed from the web UI) are
# persisted next to the package so they survive restarts but stay out of git.
_RUNTIME_FILE = os.path.join(os.path.dirname(__file__), "runtime.json")
_RUNTIME_KEYS = ("serial_port", "serial_baud", "gpio_power_pin",
                 "rx_gain", "tx_gain", "tx_auto_gain", "audio_device", "data_gain",
                 "squelch_a", "squelch_b",
                 "tx_buffer_ms", "ptt_tail_ms",
                 "auto_power_off_enabled", "auto_power_off_seconds", "hambird_enabled",
                 "kiss_enabled", "kiss_port", "kiss_allow_tx", "kiss_tx_band",
                 "gpio_power_on",
                 "callsign", "locator", "roger_beep_enabled", "roger_beep_level", "theme",
                 "tx_lowpass_enabled", "rx_lowpass_enabled", "rx_hp_hz", "rx_deemph_enabled",
                 "tx_preemph_enabled", "tx_comp_enabled",
                 "rx_deemph_us", "rx_squelch_enabled", "asr_callsign_enabled",
                 "asr_region", "asr_list_urls",
                 "rx_buffer_ms",
                 "audio_band_lock", "listen_band", "audio_dual", "audio_listen_device",
                 "wavelog_url", "wavelog_key", "wavelog_station_id",
                 "qrz_api_key", "qrz_username", "qrz_password",
                 "selcall_own", "selcall_code",
                 "boot_mem_a", "boot_mem_b", "boot_control_band",
                 "spk_enabled", "spk_act", "spk_threshold", "spk_margin",
                 "jam_drop", "jam_threshold", "asr_mods")


def _load_runtime() -> dict:
    try:
        with open(_RUNTIME_FILE, encoding="utf-8") as f:
            return json.load(f)
    except (FileNotFoundError, ValueError):
        return {}


def save_runtime(**values) -> None:
    """Persist a subset of settings (serial_port/serial_baud) to disk."""
    data = _load_runtime()
    data.update({k: v for k, v in values.items() if k in _RUNTIME_KEYS})
    with open(_RUNTIME_FILE, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)


settings = Settings()

# Apply persisted runtime overrides on top of env/defaults.
for _k, _v in _load_runtime().items():
    if _k in _RUNTIME_KEYS:
        setattr(settings, _k, _v)
