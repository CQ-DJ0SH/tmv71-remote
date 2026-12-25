# TM-V71 Remote

Modern web-based remote control for the **Kenwood TM-V71(A/E)** dual-band FM
transceiver — comparable to RigPi, but built around a direct serial driver and a
clean, dependency-light stack. Full radio control in the browser, direct two-way
browser audio (WebRTC/Opus), and complete memory-channel management.

![TM-V71 Remote — dark theme](docs/preview.png)

*A light and a dark theme are both included — switch between them any time with
the theme toggle in the header (dark is the default; the choice is kept on the
Pi, so it follows you to every browser).*

![TM-V71 Remote — light theme](docs/preview-light.png)

> Built for a Raspberry Pi with the radio on `/dev/ttyUSB0` (FTDI programming
> cable) at 57600 baud and a USB sound interface wired to the radio's data /
> mic / speaker connections.

---

📖 **Full manual (PDF):** [English](docs/Manual-EN.pdf) · [Deutsch](docs/Handbuch-DE.pdf)

## Features

- **Full live control** — both bands (A/B): frequency, VFO/memory mode, repeater
  shift & offset, CTCSS/DCS tone, step, control-band selection, and **PTT over
  CAT** (no separate PTT line). Beside each band's SQL slider a **frequency
  shuttle** (as in FT-950 Remote): hold left/right of the centre to tune down/up,
  the further out the bigger the step (channel step · 100 kHz · 1 MHz).
- **Memory channels (CHIRP-level)** — read, write, delete and rename any of the
  1000 channels, plus CSV import/export.
- **Live status** — frequency, mode, tone, squelch/busy push to the browser over
  a WebSocket; transmit state lights the whole UI.
- **Two-way audio (direct WebRTC)** — the radio's RX/TX audio is bridged
  straight to the browser over **WebRTC/Opus** via `aiortc` — no extra app
  or proxy. Listen in the browser; the mic is fed to the radio only
  while PTT is engaged.
- **Digimodes & selcall** — a **Digi** panel encodes/decodes **CW** (MCW), **RTTY**
  (AFSK) and **POCSAG** paging (512/1200/2400 baud, numeric + alphanumeric, with
  BCH error correction) straight over the FM audio — e.g. monitor **DAPNET**
  (439.9875 MHz) with per-page RIC/FUNC/timestamp output and a "listen all"
  toggle. CW **auto mode** locks onto the received **speed and tone pitch**
  (both shown live on the sliders), and a **REC** button decodes a captured RX
  buffer off-line. A separate **Selcall** panel does classic 5-tone selective
  calling (ZVEI/CCIR/EEA …), both decode and transmit.
- **SDR waterfall (optional, HackRF)** — if a HackRF One is connected, an extra
  panel shows a live spectrum + waterfall: a real-time **panadapter** centred on
  the tuned frequency (auto-following the radio) or a **wideband sweep** across a
  range. Receive-only and entirely optional — see [below](#sdr-waterfall-optional-hackrf).
- **Logbook (Wavelog + QRZ.com)** — a dedicated panel logs QSOs straight to a
  (typically self-hosted) [Wavelog](https://www.wavelog.org/) instance over its
  API. Enter just the callsign and name — frequency, band and mode are taken from
  the radio, and a [QRZ.com](https://www.qrz.com/) lookup auto-fills name, grid,
  QTH, e-mail and country. A "worked before" check and the latest contacts/totals
  are shown inline; recent entries are kept locally so they survive restarts.
- **Off-air callsign recognition (optional, Vosk)** — a speech-recognition pass on
  the RX audio that reads out callsigns spelled in the **ITU/NATO phonetic
  alphabet** ("Delta Bravo null Sierra Papa", "Kilo one Juliet Tango"). A
  grammar-constrained [Vosk](https://alphacephei.com/vosk/) model keeps
  recognition usable on noisy FM voice; each hit shows in the title bar (in the
  active RX band's colour) and as a toast. Runs only while the squelch is open,
  ignores your own callsign, and can also grade the mic-test audio. Off by
  default. See [Callsign recognition](#callsign-recognition-vosk).
  - **Germany or the United States**, switched in one place (*Settings >
    General > Callsign region*): it picks the speech model
    (`vosk-model-small-de-0.15` / `vosk-model-small-en-us-0.15`), the digits
    operators actually say (**zwo** for 2, **niner** for 9 — a missing one drops
    the digit out of the callsign), the shape a call may have (BNetzA blocks /
    K·N·W·A[A–L] + digit + 1–3 letters) and the register it is checked against:
    the **BNetzA Rufzeichenliste** (69,904 calls) or the **FCC ULS** amateur
    dump (823,264 active licences). A call that is not in the register is still
    shown, flagged **·VOID**. Switching reloads model and register in about
    three seconds; the voice profiles are language-independent and survive it.
  - **Auto-DROP on jammers** — a voice flagged as a jammer (JAMMER in the ASR
    panel teaches it, or JAM on any profile under PROFILES) mutes the web audio
    — each jammer gets its own profile (JAMMER-1, -2 …, listed under PROFILES
    with a nickname, overs learned, drops and last hit) —
    for its over with the same DROP as the PTT-panel button. Checked at ~3 s and
    6 s of speech, so the first seconds are heard; the jammer must beat every
    regular profile by the margin, so similar voices keep their audio. Speech
    only, web audio only. *Settings ▸ Audio ▸ Voice ID*.
- **Band lock (CTRL / PTT)** — a switch in *Settings ▸ General* freezes the
  control and transmit band where they stand, so a stray tap on CTRL or PTT can
  no longer put you on the band you were not watching. The four buttons then carry
  a padlock and say what is going on instead of acting; a press held for ~0.7 s
  still switches. Per browser, so the phone can run locked while the shack PC
  does not.
- **A console you can trim** — *Settings ▸ Panels* switches off whatever the
  station does not use (HackRF, digimodes, selcall, logbook, scan, contact
  cards, down to a whole VFO). The panel leaves the desktop console, and in the
  PWA its tab leaves the deck bar with it, so the swipe order closes up behind
  it instead of snapping onto an empty slide. Nothing is unloaded — a panel
  switched back on is live in the same moment — and the choice belongs to the
  browser, so the phone in the car and the PC in the shack may show different
  consoles.
- **No build step for the control UI** — the SPA is plain HTML/CSS/JS served
  directly by the backend. No Node toolchain required on the Pi.
- **Installable PWA / mobile-ready** — runs as an installable Progressive Web App
  (*Add to Home Screen* → full-screen, offline app shell). On phones the panels
  become a horizontal **swipe deck** with a bottom tab bar, forced to landscape.
  See [Mobile app (PWA)](#mobile-app-pwa).

## Why not hamlib?

hamlib's TM-V71 backends are unreliable in practice (model `2034` rejects the
reply termination, model `2035` hangs). The radio's documented PC command set,
however, works perfectly over a direct serial connection and exposes the radio's
*full* feature set — including per-channel memory programming, which hamlib does
not. So the backend owns the serial port directly (`backend/app/tmv71.py`).
Protocol reference: [LA3QMA/TM-V71_TM-D710-Kenwood](https://github.com/LA3QMA/TM-V71_TM-D710-Kenwood).

## Architecture

```
                          Raspberry Pi
 ┌───────────────────────────────────────────────────────────────┐
 │  /dev/ttyUSB0 (57600) ─ tmv71 driver ─┐                       │
 │                                       ▼                       │
 │   FastAPI backend ── REST + WebSocket (live status)           │
 │     • control (freq/mode/band/PTT)   • memory CRUD + CSV      │
 │     • PTT couples the audio bridge                            │
 │                                                               │
 │   USB sound ── aiortc WebRTC ◄──► browser (Opus, PTT-gated)   │
 │     (RX→browser track, browser mic→radio mic)                 │
 │                                                               │
 │   FastAPI serves the SPA at "/" and the WebRTC signalling at  │
 │   "/api/webrtc/offer" (SDP offer/answer, same origin/TLS)     │
 └───────────────────────────────────────────────────────────────┘
        ▲ LAN (HTTPS)
   Web browser  ·  installable PWA (control + audio, mobile-ready)
```

## Requirements

- Raspberry Pi (tested on Debian 13 / aarch64), Python 3.11+
- Kenwood TM-V71(A/E) on a serial port (FTDI programming cable)
- A USB sound interface wired to the radio (data port or mic/speaker), full-duplex
- System packages: `portaudio19-dev` (sounddevice), `swig` + `liblgpio-dev`
  (build `lgpio` for the optional GPIO power switch). WebRTC/Opus audio is
  in-process via `aiortc` (pip) — no audio server needed.
- Optional: a **HackRF One** plus the `hackrf` host tools for the SDR waterfall
  (see [SDR waterfall](#sdr-waterfall-optional-hackrf)).
- Optional: **`vosk`** + the small speech model of your region (German or
  US English) for off-air callsign recognition
  (see [Callsign recognition](#callsign-recognition-vosk)).

### Python dependencies

Installed from [`backend/requirements.txt`](backend/requirements.txt):

| Package | Purpose |
| --- | --- |
| `fastapi`, `uvicorn[standard]` | REST + WebSocket server (HTTPS/TLS) |
| `pydantic`, `pydantic-settings` | request/response models, config |
| `pyserial` | serial CAT link to the radio |
| `python-multipart` | file uploads (logo, CSV import) |
| `aiortc` | **two-way browser audio over WebRTC/Opus** |
| `sounddevice` | USB sound-card I/O (PortAudio); `av`/`numpy` pulled in for frames |
| `numpy` | audio sample processing (levels, gain, tones, filters) |
| `gpiozero`, `lgpio` | optional GPIO power switch (Raspberry Pi) |
| `vosk` | optional offline speech recognition for callsign detection |

## Radio setup

On the TM-V71(A/E), set the menu items:

- **519 (PC port baud rate) → 57600** — the CAT/serial rate this app uses
  (matches `TMV71_SERIAL_BAUD`).


The USB sound interface uses **two** jacks, on opposite sides of the radio:

| Direction | Radio connector | Pins |
|---|---|---|
| TX (card out → radio) | **MIC jack**, 8-pin modular, side of the control head | 6 = MIC, 5 = MIC GND |
| RX (radio → card in) | **DATA jack**, 6-pin mini-DIN, rear panel | 4 = PR9 (flat), 2 = DE (GND) |
| Power on/off (optional) | the radio's **13.8 V PLUS lead**, via relay or high-side MOSFET | GPIO BCM 25 (configurable) |

Power is switched on the **plus** lead, never the minus: Pi and radio already
share ground through the audio and CAT cables, which would bridge a switch in
the negative lead. Size it for the transmitter (~13 A at 50 W) and drive the
relay coil from a logic-level MOSFET or an opto-isolated board with a flyback
diode — a GPIO pin cannot drive a coil. Don't power the Pi from the switched
side. The GPIO line is released when the backend process exits — the pin falls
back to an input and the radio loses its supply — so the service remembers the
switch state and restores it on startup; a restart no longer leaves the rig
dark. TX needs about 40 dB of attenuation (line level → a few mV into 600 Ω); a 1:1
transformer in that lead also breaks the ground loop between the Pi's supply and
the radio. TX cannot use the data connector: PTT is keyed over CAT (serial), and
the TM-V71 only routes **transmit** audio to the data connector when a
**hardware** PTT keys it — a serial PTT never switches that path. RX is taken
from **PR9**, the flat pin straight off the discriminator: de-emphasis would
tilt the two AFSK tones against each other and cost APRS decodes, so the
software puts the de-emphasis back for voice instead (on by default) and
high-passes the sub-audible CTCSS tone the flat output passes. Both receive
pins are at a fixed level, independent of the volume knob. If PR9 is silent on
your unit, set menu 518 (data speed) to 9600 — on some radios that menu also
switches the receive path. See the wiring diagram in the manual (chapter 4).

## Install

```bash
sudo apt-get install -y portaudio19-dev python3-venv swig liblgpio-dev

git clone https://github.com/CQ-DJ0SH/tmv71-remote.git
cd tmv71-remote/backend
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

Add the service user to the `dialout` (serial) and `audio` groups.

## Run

Browser microphone access (`getUserMedia`) requires a **secure context**, so the
server is run over **HTTPS**. Generate a self-signed certificate (use your Pi's
LAN IP in the SAN) and start uvicorn with TLS:

```bash
cd backend
mkdir -p certs
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -keyout certs/key.pem -out certs/cert.pem -subj "/CN=tmv71-remote" \
  -addext "subjectAltName=IP:<pi-ip>,DNS:localhost,IP:127.0.0.1"

.venv/bin/uvicorn app.main:app --host 0.0.0.0 --port 8443 \
  --ssl-keyfile certs/key.pem --ssl-certfile certs/cert.pem
```

Open **`https://<pi-ip>:8443/`** and accept the self-signed certificate once.
This single process serves radio control, live status and the WebRTC audio
signalling — no extra services. For a reboot-proof setup see [`deploy/`](deploy/).

> Plain HTTP also works for control, but browser audio needs HTTPS (or a browser
> exception for the origin) because `getUserMedia` requires a secure context.
>
> A **self-signed** certificate is fine on the desktop (accept the warning once),
> but it is **not enough for the PWA on a phone**: installing to the home screen
> and the service worker both require a *trusted* secure context. Click-through
> exceptions don't count. To install the app on a phone, sign the certificate
> with your own root CA and trust that CA on the phone — see
> [Mobile app (PWA)](#mobile-app-pwa).

**Memory.** The backend sits at roughly **320 MB** on this build — most of it
the callsign list and, when callsign recognition is on, the two Vosk models —
and it stays there: with nobody listening, 361 MB at the start of a ten-hour
stretch with the sound card running the whole time and the same at the end,
±1 MB; a connected listener costs about a megabyte an hour. *Settings ▸
Hardware* shows the service's own resident size next to the host's, and the
**24 h graph** below it answers the question a single reading cannot — whether
it has been climbing all night.

Freed memory is handed back every five minutes (`gc.collect()` plus
`malloc_trim(0)`, about 7 ms a run), and the allocator is capped to two arenas
at startup, since glibc otherwise gives each of the process's threads its own
64 MB arena (`MALLOC_ARENA_MAX` overrides the cap). The systemd unit in
[`deploy/`](deploy/) adds a `MemoryHigh`/`MemoryMax` ceiling and
`Restart=always`, so a runaway costs a restart rather than a frozen board.

## Audio

Two-way audio is **direct WebRTC** between the browser and the backend (via
`aiortc`), using the **Opus** codec — no extra audio server or proxy. The backend bridges
the radio's USB sound device to a WebRTC peer: RX audio is sent to the browser,
and the browser microphone is fed to the radio's mic input **only while PTT is
engaged** (keyed from the web UI).

In the web UI, open the **AUDIO** panel, click **CONNECT** and allow the
microphone. Listen there; hold the large **PTT** button to transmit. Pick which
band's RX audio you hear with the **BAND** switch (RX‑A / RX‑B); TX always goes
via the radio's front mic input.

**Sharing the radio with a TNC.** RX-A/RX-B normally moves the radio's external
data band (menu 38), because the data connector carries one band's audio only.
If that connector belongs to a KISS TNC (APRS, packet) and the Pi listens on the
speaker jack instead, switch on *Settings → Audio → Disable audio channel
switching*: the app then never writes menu 38, and RX-A/RX-B moves only its own
listen band (the label reads LISTEN). Note the speaker output is low-passed, so
the digimode and selcall decoders need the flat data connector.

Optional processing (Settings → Audio; the decoders always get the raw signal):

- **RX de-emphasis** (adjustable time constant, on by default) — restores natural
  voice tone when the RX audio is taken from a flat **discriminator / 9600-baud
  data output** (which has no built-in de-emphasis). That output is ideal for the
  digimode decoders (POCSAG etc.) since it keeps the full low-frequency content.
- **RX squelch (software)** — the data output bypasses the hardware squelch, so
  this re-applies muting from the radio's own **BUSY** status (polled ~16×/s over
  CAT). It gates only what you hear (S-meter + level graph follow); the decoders
  still receive the un-squelched signal.
- **TX AGC** — automatic transmit-level control on the mic path (fast attack, slow
  release), overriding the manual TX Gain. A voice low-pass and per-device mic
  gain round out the audio options.

## Callsign recognition (Vosk)

An optional, offline speech-recognition pass on the RX audio that detects spoken
callsigns — **German** (prefix D) or **US** (K/N/W/A…), whichever region is set —
and surfaces them in the UI. It is off by default; enable **Callsign detect** in
*Settings → Audio*, and pick the region in *Settings → General*.

**How it works.** Callsigns are read out letter-by-letter over the air, so free
dictation would be hopeless on noisy FM. Instead a [Vosk](https://alphacephei.com/vosk/)
recognizer is **grammar-constrained** to just the spelling vocabulary — the
**ITU/NATO phonetic alphabet** (Alfa…Zulu) plus the region's digits — which stays
reliable even on weak signals (the German spelling alphabet and letter names were
dropped: their short, homophone-prone words caused most false matches). Both
languages include the digit word operators use to survive a noisy channel,
**zwo** for 2 and **niner** for 9; without it in the grammar the word is absorbed
as unknown and the digit drops silently out of the callsign.
Recognised words are mapped back to letters and a valid callsign for the region
is pulled out. Every
hit is shown in a framed field in the title bar (coloured to the active RX band)
and announced as a toast; the toast and the field's tooltip are **enriched from
the offline register** with the holder's **name, address and licence class**
(A/E/N in Germany; Novice … Extra in the States) — no online lookup (QRZ is only used for a manual lookup in the log
panel). Hits are de-duplicated for ~90 s, your **own callsign is ignored**, and
recognition only runs while the squelch reports **BUSY** (open). It can also grade
the **mic-test** audio, so you can try it with your own voice without a signal.

**ASR audio conditioning.** The recognizer feeds on the *flat*
discriminator / 9600-baud output (independent of the listening filters) and
applies its own front-end — **75 µs de-emphasis** (the flat output has none, so
it is otherwise too bright for the acoustic model) and a **~250 Hz high-pass**
(drops CTCSS/sub-audio + DC) — before decoding at 16 kHz. This is the single
biggest factor for good accuracy from a data-port feed.

**Setup.** From the repo root on the Pi:

```bash
# 1) speech model — dependency + the model of your region into ./models
#    (gitignored, ~45 MB each). Germany:
backend/.venv/bin/pip install vosk
mkdir -p models && cd models
curl -LO https://alphacephei.com/vosk/models/vosk-model-small-de-0.15.zip
unzip vosk-model-small-de-0.15.zip && rm vosk-model-small-de-0.15.zip && cd ..
#    United States:
cd models
curl -LO https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip
unzip vosk-model-small-en-us-0.15.zip && rm vosk-model-small-en-us-0.15.zip && cd ..

# 2) speaker model (optional — voice ID for overs with no spoken callsign, ~14 MB)
cd models
curl -LO https://alphacephei.com/vosk/models/vosk-model-spk-0.4.zip
unzip vosk-model-spk-0.4.zip && rm vosk-model-spk-0.4.zip && cd ..

# 3) callsign register (optional — enables name/address/class + VOID verification)
#    Germany: the BNetzA Rufzeichenliste PDF at /opt/rufzeichenliste_afu.pdf
backend/.venv/bin/pip install pypdf
cd backend && .venv/bin/python -m app.callsign_list && cd ..   # -> models/rufzeichenliste.txt
#    United States: the FCC ULS amateur dump (no pypdf needed, ~200 MB download)
curl -Lo /opt/l_amat.zip https://data.fcc.gov/download/pub/uls/complete/l_amat.zip
cd backend && .venv/bin/python -m app.callsign_list --region us && cd ..  # -> models/fcc-amateur.txt
```

**Region.** *Settings > General > Callsign region* switches the whole chain in
one place — speech model, the phonetic words operators spell with, the shape a
callsign may have, and the register it is checked against:

| | Germany (`de`) | United States (`us`) |
|---|---|---|
| Model | `vosk-model-small-de-0.15` | `vosk-model-small-en-us-0.15` |
| Digits | null … neun, **zwo** for 2 | zero … nine, **niner** for 9 |
| Callsign | BNetzA blocks, DA–DR + 2–3 letters | K/N/W/A[A–L] + digit + 1–3 letters |
| Register | BNetzA PDF → `models/rufzeichenliste.txt` | FCC ULS zip → `models/fcc-amateur.txt` |
| Licence class | A / E / N | Novice, Tech, General, Advanced, Extra |

Switching takes a moment: the model is reloaded and the register re-read. The
speaker model is language-independent and is not touched.

The backend expects the model at `models/<the region's model>` (override with
`TMV71_ASR_MODEL_DIR`). On a Raspberry Pi 4 the model loads in ~1–2 s and runs
comfortably in real time on one core (only while enabled). The callsign list is
optional: without it, detection still works but nothing is verified/flagged VOID.

**Verification against the official callsign register.** Every recognised call is
checked against the register of the region — the **BNetzA *Rufzeichenliste*** in
Germany, the **FCC ULS** amateur dump in the States — a call that is actually assigned shows normally (in the RX band's
colour); one that is **not** in the list is still shown but flagged **·VOID** (in
red), so mishears stand out at a glance. Supply the current list PDF on the Pi at
`/opt/rufzeichenliste_afu.pdf` (override with `TMV71_ASR_CALLLIST_PDF`) and run
the converter **once** to parse it (~700 pages, a few minutes) into a gitignored
tab-separated cache at `models/rufzeichenliste.txt` (`CALL⇥CLASS⇥NAME⇥CITY`).
At runtime only the cache is read (~30 ms for ~70k calls) — it is **never rebuilt
automatically** (a multi-minute parse must not stall startup). If no cache is
present, verification is skipped (nothing is flagged VOID).

The German list can also be renewed from the web panel: **Settings → Callsign list →
Load from Bundesnetzagentur** fetches the current PDF and runs the same converter in a
process of its own. The old list stays in use until the new one is ready, and a failed
run leaves PDF and cache as they were. It happens only on that click.

The American register needs no text extraction: `l_amat.zip` is a set of
pipe-separated tables, so the converter reads it in about 25 s (against 85 s for
the German PDF) and keeps the 823,000 licences that are actually active — the
dump carries every expired and cancelled one too. Both end up in the same cache
format, `CALL⇥CLASS⇥NAME⇥CITY⇥STREET⇥ZIP⇥STATE`, and each run also writes the
list as JSON beside it for other tools.

To **refresh** the list later, drop in a newer register and re-run the converter
(`python -m app.callsign_list [--region us]`; custom paths:
`python -m app.callsign_list [--region us] <SOURCE> <CACHE>`), then restart the
service. The FCC publishes a fresh full dump every week.

> Best-effort assist on voice — expect the occasional miss; the strict callsign
> pattern plus the assigned-list check filter most noise. **QRZ.com is not queried
> by the ASR** — only on a manual lookup in the log panel. Detections are only
> *shown*, never auto-logged.

**Raw RX recorder.** The audio panel has a small recorder (**● REC / ▶ PLAY**)
that captures the raw, un-squelched RX feed — exactly the signal the ASR ingests —
into a server-side ring buffer and offers it as a **WAV download** (16-bit mono
48 kHz). Play it back in the browser, or download it to build ASR training/test
data. The buffer holds up to **60 minutes** (older audio rolls off); hover the
recorder to see the current duration and RAM use (~330 MB for a full hour).
Endpoints: `POST /api/audio/record`, `/api/audio/record/clear`,
`GET /api/audio/record.wav`.

## HamBird integration

[HamBird](https://hambird.de) is a pager for radio amateurs; its server is a
separate program that reads this backend's callsign recognition
(`/ws/callsign`) and pages the stations it hears being called.
*Settings → General → HamBird* prepares the radio for that:

- the radio is **not powered off for inactivity** while the switch is on — the
  auto power off setting is kept and takes effect again when it is switched off;
- the **callsign recognition is switched on** (or comes up with the next power
  on, if the radio is dark);
- the **power button carries an orange ring and the mark "HB"**, so it is plain
  why the radio stays on;
- the status line shows whether a HamBird server is connected. The server says
  who it is by connecting to `/ws/callsign?client=hambird`.

Switching the radio off by hand still works. `GET`/`POST /api/hambird`
(`{"enabled": true}`) reads and sets the switch.

## KISS TNC (external APRS / packet programs)

The TM-V71 has no TNC of its own; the APRS modem in the Digi panel is one in
software. *Settings → General → KISS TNC* hands it to programs that speak
**KISS over TCP**, the way Direwolf does on port 8001: Graywolf (KISS interface
type `tcp-client`, mode TNC), YAAC, Xastir, APRSIS32, Pat. APRS messaging,
digipeating and iGate then come from that program.

- **Receive:** every AX.25 frame decoded with a good CRC goes to every connected
  client. This works with the Digi panel off or in another mode — a second,
  silent decoder then runs on the same audio.
- **Transmit:** data frames from a client are queued (16 at most), wait for a
  clear channel (squelch closed, no voice or digimode TX, p-persistence 63/256 in
  100 ms slots, up to 20 s — then dropped with a note in the Digi panel) and go
  out keyed like the APRS beacon. Frames queued meanwhile share one key-up
  (≤ 600 bytes). KISS TXDELAY is honoured (100–1000 ms, default 300).
  *Allow transmit* off makes it receive-only. *TX band* A or B moves the PTT
  band there for each key-up and back afterwards (voice keeps its band); the
  default sends on whatever the PTT band is.
- Off by default. Only KISS port 0 exists. A connected client counts as activity
  for auto power off. Reception follows the data band (RX-A/RX-B), so that has to
  sit on the APRS band.

## Dual sound card (listen to one band, TNC on the other)

The data connector carries one band only, so with the TNC on B, RX-A would take
its audio away. *Settings → Audio → Dual sound card* adds a second, capture-only
USB sound card on the speaker jack **SP1** (through an attenuator to line level):

- **Second card (speaker jack):** web audio, AF meter, recorder, callsign
  recognition, selcall decoder. The radio already squelches and de-emphasises
  this output, so the software squelch and de-emphasis stay out of it (greyed out
  in Settings while dual is on), and the callsign recognition drops its own
  de-emphasis for it. While SP2
  is unused the radio bridges it to SP1, so SP1 carries both bands; with a plug in
  SP2 (a speaker, or just a dummy plug) the bands are split between the two jacks and SP1 carries one band only.
- **Main card (data connector):** APRS / digimode decoders, KISS TNC and all
  transmitting, as before.
- **Two S-meters:** the data band's S-meter is measured on the data jack (flat
  9600 output, noise above 6 kHz). The band you hear gets its own, measured on
  the speaker jack in the 3.5–5.5 kHz band (the radio filters the higher noise
  off there) — an estimate that calibrates itself to the card and attenuator.
  It and the AF bar only move while that band's squelch is open, so traffic on
  the other band does not show on it even with SP2 free.
- **Two gains:** RX GAIN in the audio panel sets the listening level (second
  card); a DATA GAIN slider appears beside it for the data-jack card into the
  decoders and the KISS TNC.
- Switching it on also pins the data band (*Disable audio channel switching*), so
  RX-A/RX-B never moves the TNC's band. If the second card fails or goes silent,
  listening falls back to the main card and the watchdog keeps retrying it.

## Mobile app (PWA)

The UI is an installable **Progressive Web App**. Once installed it runs
full-screen (no browser chrome), and on phones the panels turn into a vertical
**swipe deck** — one panel per screen (VFO A · VFO B · PTT · Audio · HackRF ·
Selcall · Digi · Log · Info), swipe up/down or tap the side **tab rail** to
switch. The title bar becomes a slim vertical strip on the left, the tab rail
sits on the right. The app is forced to **landscape**; in portrait it shows a
"rotate" hint. The app shell is cached by a service worker, so it launches
instantly and the layout works offline (live control/audio still need the
backend reachable). The screen is kept awake (Wake Lock) while the app is open.

| | |
|---|---|
| **VFO A** | **VFO B** |
| ![PWA VFO A](docs/pwa-band-a.png) | ![PWA VFO B](docs/pwa-band-b.png) |
| **PTT** (transmitting — count-up timer + ring sweep) | **Audio** (WebRTC/Opus, RX/MIC levels) |
| ![PWA PTT](docs/pwa-ptt.png) | ![PWA audio](docs/pwa-audio.png) |
| **HackRF** waterfall (panadapter) | **Selcall** (5-tone) |
| ![PWA HackRF](docs/pwa-hackrf.png) | ![PWA selcall](docs/pwa-selcall.png) |
| **Digimodes — CW** | **Digimodes — RTTY / POCSAG** |
| ![PWA digimodes CW](docs/pwa-digi-cw.png) | ![PWA digimodes RTTY](docs/pwa-digi-rtty.png) |
| **Band / memory scan** | **App & browser info** |
| ![PWA scan](docs/pwa-scan.png) | ![PWA info](docs/pwa-info.png) |

*The PTT panel has mini RX/TX VU bars (with 1 s peak-hold) flanking the key, and
shows a count-up timer with a clock-style ring sweep while transmitting.*

Panels the station does not need are switched off under *Settings ▸ Panels*:
they leave the deck and take their tab in the rail with them, so a two-panel
console is two swipes wide. The setting is per browser — the phone may carry a
different console than the PC in the shack.

To install: open the site, then in the browser menu choose **Install** /
**Add to Home Screen** (Chrome offers an install icon in the address bar; on iOS
use **Safari → Share → Add to Home Screen**).

### Trusted certificate (required for install)

PWA install + service worker only work in a **trusted** secure context. A
self-signed certificate triggers a warning that you can click through on the
desktop, but mobile browsers then still **refuse to install the app or register
the service worker**. The fix is to run your own tiny **root CA**, sign the
server certificate with it, and trust that CA on the phone.

```bash
cd backend/certs

# 1) one-time: create a root CA (keep ca.key secret; valid 10 years)
mkdir -p ca
openssl genrsa -out ca/ca.key 4096
openssl req -x509 -new -key ca/ca.key -sha256 -days 3650 \
  -subj "/CN=TM-V71 Remote Root CA" \
  -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
  -addext "keyUsage=critical,keyCertSign,cRLSign" -out ca/ca.crt

# 2) server cert signed by the CA — list every name/IP you reach it by in the SAN
cat > leaf.ext <<'EXT'
basicConstraints = CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = @alt
[alt]
DNS.1 = tm-v71.example.lan
DNS.2 = localhost
IP.1  = 192.168.1.50
IP.2  = 127.0.0.1
EXT
openssl genrsa -out key.pem 2048
openssl req -new -key key.pem -subj "/CN=tm-v71.example.lan" -out server.csr
openssl x509 -req -in server.csr -CA ca/ca.crt -CAkey ca/ca.key -CAcreateserial \
  -days 825 -sha256 -extfile leaf.ext -out cert.pem
rm -f server.csr && chmod 600 ca/ca.key key.pem
sudo systemctl restart tmv71-remote.service   # pick up the new cert
```

The leaf cert is valid 825 days; re-run step 2 to renew (the CA is unchanged, so
phones that already trust it keep working). **Install the CA on the phone:**

1. Get the CA onto the phone — the app hands it out itself. A **download link
   sits on the power-off plate** (the sign that covers the console while the
   radio is off, where a device that has just arrived meets it first) and under
   **Settings ▸ General**. Both point at `/api/cert/download`, which serves
   whatever this server is really using for HTTPS: the root CA above the
   server certificate, or a self-signed server certificate itself. Name and
   validity are printed beside the link; `GET /api/cert` adds the SHA-256
   fingerprint and the names the certificate is valid for. Nothing has to be
   copied into the web root, and the link is simply absent when there is
   nothing to install. This matters most in the **installed app**, which has no "proceed
   anyway" button of its own.
2. Android: **Settings → Security → Encryption & credentials → Install a
   certificate → CA certificate**, then pick the file. iOS: open the `.crt`,
   install the profile, then enable it under **Settings → General → About →
   Certificate Trust Settings**.
3. Reload the site — no more warning, and **Install** becomes available.

> The certificate matches a hostname only if the phone resolves it to the Pi.
> For a private LAN name add a DNS record (router / Pi-hole) or just use the Pi's
> IP (it is in the SAN). The CA's private key (`ca/ca.key`) must stay on the Pi;
> the whole `backend/certs/` directory is git-ignored.

> ⚠️ Only transmit into a dummy load or with a valid amateur radio licence.

## SDR waterfall (optional, HackRF)

If a **HackRF One** is plugged into the Pi, the UI gains an extra collapsible
**HACKRF WATERFALL** panel (above the band scan) with a live spectrum and
waterfall. It is **receive-only** and **fully optional** — without a HackRF the
panel just reports "no HackRF detected" and nothing else is affected.

![HackRF waterfall panel](docs/waterfall.png)

- **Panadapter** — live IQ via `hackrf_transfer`, FFT'd to a ~2 MHz span centred
  on the tuned frequency. With *follow* on it tracks the radio as you retune; a
  centre line marks the current frequency.
- **Sweep** — a wideband power sweep (`hackrf_sweep`) across a chosen range, for
  an overview of where the activity is.
- **LNA / VGA / AMP** set the HackRF's RF gain; the **LEVEL** slider sets the
  display contrast (peak height). **Hover** the graph to read frequency + dB;
  **double-click to tune the control VFO** to that point.

It needs the HackRF host tools (`hackrf_transfer`, `hackrf_sweep`):

```bash
sudo apt-get install -y hackrf
```

The HackRF is used exclusively while the panel is on; collapsing it or turning
it off releases the device.

## Configuration

All settings are overridable via `TMV71_*` environment variables (see
[`backend/.env.example`](backend/.env.example)). Common ones:

| Variable | Default | Meaning |
|---|---|---|
| `TMV71_SERIAL_PORT` | `/dev/ttyUSB0` | radio serial device |
| `TMV71_SERIAL_BAUD` | `57600` | serial baud rate |
| `TMV71_PORT` | `8443` | HTTPS port |
| `TMV71_AUDIO_DEVICE` | `NAD` | substring matched against the USB sound device |
| `TMV71_RX_GAIN` / `TMV71_TX_GAIN` | `1.0` | digital audio gain |
| `TMV71_AUDIO_ENABLED` | `true` | open the audio device / WebRTC bridge |
| `TMV71_GPIO_POWER_PIN` | _(unset)_ | BCM pin for the GPIO power relay |

**Logbook credentials** (Wavelog URL/API key/station id, QRZ.com
username/password/key) are entered in the web UI under *Settings → Logging* and
stored server-side in `runtime.json`, which is gitignored — secrets never enter
the repository.

## API

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/status` | full radio status snapshot |
| `POST` | `/api/frequency` | `{band, freq_hz}` set VFO frequency |
| `POST` | `/api/band-mode` | `{band, mode}` 0=VFO 1=memory 2=call |
| `POST` | `/api/control-band` | `{control_band}` |
| `POST` | `/api/recall` | `{band, channel}` recall a memory channel |
| `POST` | `/api/ptt` | `{transmit}` key/unkey TX (gates mic→radio) |
| `POST` | `/api/power` | `{band, level}` TX power 0=50W/1=10W/2=5W |
| `POST` | `/api/squelch` | `{band, level}` squelch 0–31 |
| `POST` | `/api/band-display` | `{single, band}` dual/single band (DL) |
| `GET` | `/api/memories?start&end` | list populated channels |
| `GET`/`PUT`/`DELETE` | `/api/memories/{ch}` | read / write / delete a channel |
| `GET` | `/api/memories.csv` | CSV export |
| `POST` | `/api/memories/import` | CSV import (multipart) |
| `GET` | `/api/audio/status` | WebRTC audio bridge status + levels |
| `POST` | `/api/webrtc/offer` | WebRTC SDP offer → answer (browser audio) |
| `POST` | `/api/audio/gain` | `{rx_gain, tx_gain, tx_auto_gain}` RX/TX gain + TX AGC |
| `POST` | `/api/audio/tones` | roger beep / mic test / TX+RX low-pass / **de-emphasis** / **software squelch** |
| `POST` | `/api/audio/record` · `/record/clear` | start/stop / clear the raw RX recorder |
| `POST` | `/api/audio/dual` | `{on, device}` dual sound card mode: listen card on the speaker jack |
| `GET` | `/api/audio/record.wav` | download the recording (16-bit mono 48 kHz WAV) |
| `POST` | `/api/data-band` | `{band}` which VFO's RX audio you hear |
| `GET`/`POST` | `/api/power-switch` | GPIO power on/off + auto-power-off status |
| `GET`/`POST` | `/api/digi` · `/api/digi/config` · `/api/digi/tx` | CW / RTTY / **POCSAG** decode + transmit |
| `GET`/`POST` | `/api/kiss` | KISS TCP server status / `{enabled, port, allow_tx, tx_band}` |
| `POST` | `/api/digi/decode-recording` | decode the raw RX recorder buffer (current mode) |
| `POST` | `/api/selcall/config` | 5-tone selcall config + transmit |
| `GET`/`POST` | `/api/asr/config` | off-air callsign recognition state / enable (Vosk) |
| `GET` | `/api/hackrf` | SDR waterfall status (optional HackRF) |
| `POST` | `/api/hackrf/start` · `/stop` · `/config` | control the SDR waterfall |
| `GET`/`POST` | `/api/log/config` | get / set logbook (Wavelog + QRZ) settings |
| `POST` | `/api/log/test` · `/api/log/qrz/test` | test Wavelog / QRZ connection |
| `GET` | `/api/log/stations` | list Wavelog station profiles |
| `POST` | `/api/log/lookup` | callsign lookup (QRZ + worked-before) |
| `POST` | `/api/log/qso` | log a QSO to the configured providers |
| `GET` | `/api/log/recent` | recent local QSOs + Wavelog totals/online |
| `POST` | `/api/log/recent/delete` · `/recent/clear` | remove / clear local recents |
| `WS` | `/ws` | live status stream |
| `WS` | `/ws/hackrf` | live spectrum / waterfall frames (optional HackRF) |
| `WS` | `/ws/digi` · `/ws/selcall` | decoded digimode / selcall text stream |
| `WS` | `/ws/callsign` | recognised-callsign events (+ QRZ details) |

## Security

LAN-only by design. There is no authentication. Do **not** expose port 8443
directly to the internet — use a VPN (e.g. WireGuard/Tailscale) or a reverse
proxy with TLS + auth. The same goes for the KISS port (8001 by default): any
program that reaches it can key the transmitter.

## Status & roadmap

- ✅ Serial control, memory management, live status, web UI
- ✅ Direct two-way browser audio over WebRTC/Opus (`aiortc`)
- ✅ GPIO power switch, single-band (DL), TX power, squelch, in-display S-meter
- ✅ systemd packaging (see [`deploy/`](deploy/))
- ✅ Optional HackRF SDR waterfall (panadapter + wideband sweep)
- ✅ Installable PWA with a mobile swipe-deck layout (Add to Home Screen)
- ✅ Logbook panel — Wavelog QSO logging + QRZ.com lookup
- ✅ Digimodes — CW, RTTY and POCSAG (512/1200/2400, DAPNET) encode/decode
- ✅ 5-tone selcall (ZVEI/CCIR/EEA …) decode + transmit
- ✅ Audio processing — RX de-emphasis, BUSY-gated software squelch, TX AGC
- ✅ Off-air callsign recognition — grammar-constrained Vosk ASR + QRZ toast
- ✅ Raw RX recorder with WAV download (for ASR training data)

## Credits

- Kenwood PC protocol docs — [LA3QMA/TM-V71_TM-D710-Kenwood](https://github.com/LA3QMA/TM-V71_TM-D710-Kenwood)
- [aiortc](https://github.com/aiortc/aiortc) (WebRTC/Opus), [sounddevice](https://python-sounddevice.readthedocs.io/)
- Fonts: Saira, IBM Plex Mono, DSEG (7-segment)

## License

GNU GPL v3 — see [LICENSE](LICENSE).
