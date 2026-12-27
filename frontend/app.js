/* TM-V71 Remote — frontend controller (no build step, vanilla ES) */
"use strict";

const $ = (s, r = document) => r.querySelector(s);
// One id per open tab: sent with the audio offer, PTT and MIC TEST, so the Pi
// transmits only the mic of the tab that keyed — not every connected device.
const CLIENT_ID = (crypto.randomUUID ? crypto.randomUUID()
  : Date.now().toString(36) + Math.random().toString(36).slice(2)).slice(0, 36);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

// Ham convention: show the zero in a callsign slashed, so DJ0SH cannot be misread
// as DJOSH. Purely presentational -- the real "0" stays in the data, because the
// logbook, QRZ and the BNetzA list would all reject a U+00D8. Everything that
// *uses* a callsign must therefore read it from a data attribute, never from the
// rendered text. (Done as a character swap rather than the OpenType `zero`
// feature: the self-hosted fonts are Google-Fonts subsets, which usually drop it.)
const callDisp = c => (c || "").replace(/0/g, "Ø");
// buttons with an icon keep it: only their label span is rewritten
const setBtnLabel = (b, t) => { if (b) (b.querySelector(".ds-lbl, .sc-lbl, .sm-lbl") || b).textContent = t; };

// RX mute sources (PTT panel), declared up here because render() reads them long
// before their handlers are wired up: permMuted is the plain MUTE toggle, sqMuted
// the DROP button that lifts itself when the busy signal falls.
let permMuted = false, sqMuted = false;


let last = null;          // last RadioStatus
let memBase = 0;          // quick-key channel offset: 0 normally, 50 in the air band
let airbandRx = false;    // Band A in the air band → receive-only, TX blocked
let txActive = false;
let lastRegion = "de";    // ASR region as the server last reported it
let linkDown = false;     // backend status WebSocket is down (shown to the user)
let pttTimerStart = 0, pttTimerIv = null;   // PTT up-timer (counts up while TX)
function fmtMMSS(s) {
  const m = Math.floor(s / 60), ss = s % 60;
  return String(m).padStart(2, "0") + ":" + String(ss).padStart(2, "0");
}
function startPttTimer() {
  pttTimerStart = Date.now();
  const el = document.getElementById("ptt-timer"); if (el) el.textContent = "00:00";
  const tick = () => {
    const ms = Date.now() - pttTimerStart;
    const e = document.getElementById("ptt-timer");
    if (e) e.textContent = fmtMMSS(Math.floor(ms / 1000));
    // clock sweep: one revolution per minute (6° per second)
    const ptt = document.getElementById("ptt");
    if (ptt) ptt.style.setProperty("--sweep", (((ms / 1000) % 60) * 6).toFixed(1));
  };
  tick();
  pttTimerIv = setInterval(tick, 120);
}
function stopPttTimer() {
  if (pttTimerIv) { clearInterval(pttTimerIv); pttTimerIv = null; }
  pttTimerStart = 0;
  const el = document.getElementById("ptt-timer"); if (el) el.textContent = "00:00";
  const ptt = document.getElementById("ptt"); if (ptt) ptt.style.setProperty("--sweep", "0");
}
let selcallMuted = false; // RX muted by the selcall "MUTE until call" button
let micTestActive = false; // RX muted while MIC TEST is on (silence radio noise)
let micTestTimer = null;   // auto-stop the mic test after a cap (see bindAudio)
let pttLock = false;      // latched (continuous) transmit
let lockConfirmed = false; // radio has actually reported TX since locking
let setPttLock = null;    // assigned in bindControls()
let memCache = {};        // channel -> MemoryChannel, for the editor
let edState = { channel: null, isNew: false };

// ---- API backend ----------------------------------------------------------
// Which backend this browser talks to. Empty = same origin (the host that
// served this page). Stored per-browser so the static UI can point at a
// remote backend. Trailing slashes are stripped.
function apiBase() {
  return (localStorage.getItem("tmv71.apiBase") || "").replace(/\/+$/, "");
}
// Absolute URL for an API path, honouring the configured backend.
function apiUrl(path) {
  return apiBase() + path;
}
// WebSocket URL for a path, honouring the configured backend (http→ws, https→wss).
function wsUrl(path) {
  const b = apiBase();
  if (b) return b.replace(/^http/, "ws") + path;
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${path}`;
}

// ---- helpers --------------------------------------------------------------
// FastAPI answers a rejected body with a LIST of error objects, not a string.
// Concatenated into a message that became "[object Object]" on screen — which
// says nothing at all, where the objects themselves say exactly which field
// was wrong. Flatten them into something a person can act on.
function errText(detail) {
  if (!detail) return "";
  if (typeof detail === "string") return detail;
  const one = e => {
    if (typeof e === "string") return e;
    const where = Array.isArray(e?.loc) ? e.loc.filter(x => x !== "body").join(".") : "";
    const msg = e?.msg || e?.detail || JSON.stringify(e);
    return where ? `${where}: ${msg}` : msg;
  };
  return (Array.isArray(detail) ? detail.map(one) : [one(detail)]).join("; ");
}

async function api(method, path, body) {
  const opt = { method, headers: {} };
  if (body !== undefined) { opt.headers["Content-Type"] = "application/json"; opt.body = JSON.stringify(body); }
  const r = await fetch(apiUrl(path), opt);
  if (!r.ok) {
    let detail = "";
    try { detail = errText((await r.json()).detail); } catch {}
    throw new Error(detail || `An error occurred: ${r.status}`);
  }
  return r.headers.get("content-type")?.includes("json") ? r.json() : r.text();
}

let toastTimer;
function hideToast() {
  const t = $("#toast");
  if (!t) return;
  clearTimeout(toastTimer);
  t.className = "toast";
}

function toast(msg, kind = "", ms = 2600) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = `toast show ${kind}`;
  // Tap to dismiss: on a phone the plate sits over the PTT LOCK key, and
  // waiting out the timer to reach a transmit control is the wrong order of
  // things. Assigning the handler (rather than adding a listener) keeps it at
  // one, however often a toast is shown.
  t.onpointerdown = hideToast;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = "toast"), ms);
}

// Themed confirmation dialog — drop-in async replacement for window.confirm().
// Returns a Promise<boolean>. Falls back to the native confirm if the markup
// isn't present. opts: {title, okText, cancelText, danger}.
function confirmDialog(message, opts = {}) {
  const m = $("#confirm-dialog");
  if (!m) return Promise.resolve(window.confirm(message));
  $("#confirm-title").textContent = opts.title || "Confirm";
  $("#confirm-msg").textContent = message;
  const okBtn = $("#confirm-ok"), cancelBtn = $("#confirm-cancel");
  okBtn.textContent = opts.okText || "OK";
  cancelBtn.textContent = opts.cancelText || "CANCEL";
  okBtn.className = opts.danger ? "btn-danger" : "btn-primary";
  cancelBtn.hidden = !!opts.info;            // a plain notice: OK only
  // an optional second way to go on, between CANCEL and OK: resolves "alt"
  const altBtn = $("#confirm-alt");
  if (altBtn) { altBtn.hidden = !opts.altText; altBtn.textContent = opts.altText || ""; }
  return new Promise(resolve => {
    const onAlt = () => close("alt");
    altBtn?.addEventListener("click", onAlt);
    const close = val => {
      m.classList.remove("open");
      altBtn?.removeEventListener("click", onAlt);
      okBtn.removeEventListener("click", onOk);
      cancelBtn.removeEventListener("click", onCancel);
      m.removeEventListener("mousedown", onBackdrop);
      document.removeEventListener("keydown", onKey);
      resolve(val);
    };
    const onOk = () => close(true);
    const onCancel = () => close(false);
    const onBackdrop = e => { if (e.target === m) close(false); };
    const onKey = e => {
      if (e.key === "Escape") { e.preventDefault(); close(false); }
      else if (e.key === "Enter") { e.preventDefault(); close(true); }
    };
    okBtn.addEventListener("click", onOk);
    cancelBtn.addEventListener("click", onCancel);
    m.addEventListener("mousedown", onBackdrop);
    document.addEventListener("keydown", onKey);
    m.classList.add("open");
    okBtn.focus();
  });
}

const fmtMHz = (hz) => (hz / 1e6).toFixed(4);
// German amateur radio bands within the TM-V71's range (Hz)
const AFU_BANDS = [[144e6, 146e6], [430e6, 440e6]];
const isAfu = (hz) => AFU_BANDS.some(([lo, hi]) => hz >= lo && hz <= hi);
function showFreq(band, hz) {
  $(`#freq-${band}`).textContent = fmtMHz(hz);
  const ind = document.getElementById(`afu-${band}`);
  if (ind) ind.hidden = !isAfu(hz);
}
const SHIFT = { 0: "SIMPLEX", 1: "SHIFT +", 2: "SHIFT −" };
const FMMODE = { 0: "FM", 1: "NFM", 2: "AM" };

// Mirror of the radio's lookup tables (see backend/app/tmv71.py).
const CTCSS_TONES = [67.0,69.3,71.9,74.4,77.0,79.7,82.5,85.4,88.5,91.5,94.8,97.4,100.0,103.5,107.2,110.9,114.8,118.8,123.0,127.3,131.8,136.5,141.3,146.2,151.4,156.7,162.2,167.9,173.8,179.9,186.2,192.8,203.5,206.5,210.7,218.1,225.7,229.1,233.6,241.8,250.3,254.1];
const DCS_CODES = [23,25,26,31,32,36,43,47,51,53,54,65,71,72,73,74,114,115,116,122,125,131,132,134,143,145,152,155,156,162,165,172,174,205,212,223,225,226,243,244,245,246,251,252,255,261,263,265,266,271,274,306,311,315,325,331,332,343,346,351,356,364,365,371,411,412,413,423,431,432,445,446,452,454,455,462,464,465,466,503,506,516,523,526,532,546,565,606,612,624,627,631,632,654,662,664,703,712,723,731,732,734,743,754];
const STEP_HZ = [5000,6250,28330,10000,12500,15000,20000,25000,30000,50000,100000];

const toneHz = (i) => CTCSS_TONES[i - 1];           // radio tone index is 1-based
const dcsCode = (i) => DCS_CODES[i];                // dcs index is 0-based

function shiftLabel(m) {
  if (m.shift === 1) return "+" + (m.offset / 1000) + "k";
  if (m.shift === 2) return "−" + (m.offset / 1000) + "k";
  return "—";
}
function toneLabel(m) {
  if (m.ctcss_on) return "C " + (toneHz(m.ctcss_idx)?.toFixed(1) ?? "?");
  if (m.tone_on) return "T " + (toneHz(m.tone_idx)?.toFixed(1) ?? "?");
  if (m.dcs_on) return "D" + String(dcsCode(m.dcs_idx) ?? "?").padStart(3, "0");
  return "—";
}

// ---- rendering ------------------------------------------------------------
const shLive = [{ hz: 0, until: 0 }, { hz: 0, until: 0 }];   // frequency shuttle per band (see bindShuttles)
function setSqlUi(band, val) {
  const v = Number(val);
  const lbl = document.getElementById(`sql-val-${band}`);
  if (lbl) lbl.textContent = v;
  const sl = document.getElementById(`sql-${band}`);
  if (sl) sl.style.setProperty("--sqlpct", Math.round(v / 31 * 100) + "%");
}

function renderBand(b) {
  const i = b.band;
  // while the shuttle tunes, the display shows its target, not the lagging radio
  if (Date.now() >= shLive[i].until) showFreq(i, b.rx_freq);

  // mirror the live frequency into the tuner digits unless the user is editing;
  // on a repeater memory that is its input (see spinShownHz)
  const shown = spinShownHz(b);
  if (!dirty[i]) { editHz[i] = shown; setSpinner(i, shown); }
  const sp = document.getElementById(`spin-${i}`);
  if (sp) {
    const tx = txShiftHz(b) != null;
    sp.title = tx ? `Repeater input ${fmtMHz(txShiftHz(b))} (output ${fmtMHz(b.rx_freq)} ${b.shift === 1 ? "+" : "−"} ${(b.offset / 1e6).toFixed(3)} MHz) — ✓ tunes the VFO to the input` : "";
  }

  $(`#step-${i}`).textContent = b.step_hz ? `${(b.step_hz / 1000).toString()} kHz` : "";
  $(`#fmode-${i}`).textContent = FMMODE[b.fm_mode] || "FM";   // AM auto in air band

  // air-band switch (Band A only) lit when A's frequency is in the air band
  if (i === 0) {
    const air = $("#air-0");
    if (air) air.classList.toggle("active", b.rx_freq >= 118e6 && b.rx_freq <= 137e6);
  }

  const mn = $(`#memname-${i}`);
  mn.textContent = (b.mode === 1 && b.memory_name)
    ? `M${String(b.memory_channel ?? 0).padStart(3, "0")} ${b.memory_name}` : "";

  const panel = $(`#band-${i}`);
  panel.classList.toggle("is-busy", !!b.squelch_open);
  $(`#pb-busy-${i}`)?.classList.toggle("on", !!b.squelch_open);   // PTT-panel busy lamp

  // mode toggle active state
  $$(`.mode-toggle[data-band="${i}"] .mt`).forEach(btn =>
    btn.classList.toggle("active", Number(btn.dataset.mode) === b.mode));

  // transmit-power switch active state
  $$(`#band-${i} .pwr-seg .sg`).forEach(x =>
    x.classList.toggle("active", b.power != null && Number(x.dataset.pwr) === b.power));

  // squelch slider (skip while the user is dragging it)
  const sqlEl = document.getElementById(`sql-${i}`);
  if (sqlEl && document.activeElement !== sqlEl && b.squelch_level != null) {
    sqlEl.value = b.squelch_level;
    setSqlUi(i, b.squelch_level);
  }

  updateVfoParams(b);
}

function render(st) {
  last = st;
  try { hrfFieldsPaint(); } catch {}          // HackRF Center/Range follow the radio
  sqMuteCheck(st);                       // release the squelch mute when clear
  $("#stat-radio").classList.toggle("online", st.connected);
  $("#stat-radio").classList.toggle("fault", !st.connected && !!st.error);
  document.body.classList.toggle("disconnected", !st.connected);

  (st.bands || []).forEach(renderBand);
  updateMemBase(st);
  // sweep in follow mode: re-centre the 20 MHz window when the radio drifts
  if (hrf.ws && hrf.mode === "sweep" && hrf.follow) {
    const cf = hrfControlFreq();
    if (cf && Math.abs(cf - hrf.sweepCenter) > 5e6) hrfReconfig();
  }

  // control band highlight + per-band TX lamp + single-band dimming
  $$(".band").forEach(p => {
    const band = Number(p.dataset.band);
    p.classList.toggle("is-ctrl", band === st.control_band);
    p.classList.toggle("is-ptt", band === st.ptt_band);
    p.classList.toggle("is-tx", !!st.transmitting && st.ptt_band === band);
    p.classList.toggle("is-off", !!st.single_band && band !== st.control_band);
  });
  // audio-band switch reflects the radio (data band 2/3 -> RX band). While the
  // data band is pinned the field says nothing about what is audible, so the
  // backend sends the app's own listen band in audio_band and that is followed.
  paintAudioChannelLock(st);
  if (st.data_band != null) {
    const rxBand = st.audio_band != null
      ? (st.audio_band === 1 ? 1 : 0)
      : ((st.data_band === 1 || st.data_band === 2) ? 1 : 0);
    $$("#audio-band-seg .sg").forEach(b => b.classList.toggle("active", Number(b.dataset.band) === rxBand));
    // detected-callsign field follows the active RX band's colour
    const rc = $("#rx-call");
    if (rc) { rc.classList.toggle("band-a", rxBand === 0); rc.classList.toggle("band-b", rxBand === 1); }
  }
  const pttLabel = $("#ptt-band");
  pttLabel.textContent = `PTT → BAND ${st.ptt_band === 1 ? "B" : "A"}`;
  pttLabel.classList.toggle("is-b", st.ptt_band === 1);   // color = selected band
  document.body.classList.toggle("ptt-b", st.ptt_band === 1);
  document.body.classList.toggle("ctrl-b", st.control_band === 1);   // memory-key colour
  highlightActiveMem(st);

  // 1750 Hz tone hold (menu 402) — reflect the radio state on the side button
  const t1750 = $("#btn-1750");
  if (t1750 && st.tone_1750 != null) {
    t1750.classList.toggle("on", !!st.tone_1750);
    t1750.setAttribute("aria-pressed", String(!!st.tone_1750));
  }

  // transmit state
  txActive = !!st.transmitting;
  document.body.classList.toggle("transmitting", txActive);
  $("#ptt").classList.toggle("tx", txActive);
  // PTT up-timer: count up from 00:00 while transmitting (any source)
  if (txActive && !pttTimerIv) startPttTimer();
  else if (!txActive && pttTimerIv) stopPttTimer();
  // mute browser RX output whenever transmitting (covers PTT-lock, spacebar,
  // and radio-side TX, not just the key() button handler)
  // RX is NOT muted during TX in the browser: a half-duplex rig isn't receiving
  // while it transmits, and toggling the <audio> element upsets Bluetooth
  // routing. The mic is gated in the backend instead (only sent to the radio
  // while keyed). Selcall/mic-test muting stays.
  rxApplyMute();
  // keep the PTT-Lock honest: clear it only after TX was confirmed then dropped
  // on the radio side (e.g. time-out timer), never during the engage round-trip.
  if (pttLock && setPttLock) {
    if (txActive) lockConfirmed = true;
    else if (lockConfirmed) setPttLock(false);
  }

  updateSmeters();
}

// ---- audio level floor (shared by the S-meter and the topbar RX strip) ----
const VU_FLOOR = -54;     // dBFS at the bottom of a level bar

// ---- S-meter — RX: receive-audio level / TX: mic (modulation) level -------
const SM_SEGMENTS = 30;
const SM_PEAK_HOLD = 1000;                        // hold the peak marker (ms)
// The S-bar shares the top S-scale (S 1 3 5 7 9 +20 +40 +60); the "9" tick sits
// at ~0.61 of the bar width. The quieting meter saturates at S9, so a full-scale
// signal fills to there — it cannot drive the +20/+40/+60 region (above full
// quieting the AF noise follows the modulation, not the signal strength).
const S9_POS = 0.61;
let lastRxDb = null, lastTxDb = null, lastRxS = null;  // Pi-measured RX/mic/S
// dual sound card: second S-meter (speaker-jack card) + that band's squelch
let lastDual = false, lastRxS2 = null, lastListenBusy = false;
const DATA_BAND_RX = { 0: 0, 1: 1, 2: 1, 3: 0 };   // radio menu 38 -> band whose RX is on the data jack
const smPeak = [{ seg: 0, t: 0 }, { seg: 0, t: 0 }];   // AF-bar peak-hold state

function buildSmeter(band) {
  [`sm-bar-${band}`, `sm-sbar-${band}`].forEach(id => {
    const el = document.getElementById(id);
    if (!el || el.childElementCount) return;
    for (let i = 0; i < SM_SEGMENTS; i++) {
      const s = document.createElement("span");
      s.className = "sm-seg";
      el.appendChild(s);
    }
  });
}
// S0-9 quieting bar (real signal estimate), driven by the Pi's rx_s.
function renderSbar(band, sval) {
  const bar = document.getElementById(`sm-sbar-${band}`);
  if (!bar) return;
  const frac = Math.max(0, Math.min(9, sval || 0)) / 9 * S9_POS;
  const lit = Math.round(frac * SM_SEGMENTS);
  const segs = bar.children;                       // no peak-hold on the S-meter
  for (let i = 0; i < segs.length; i++) {
    const cls = "sm-seg" + (i < lit ? " son" : "");
    if (segs[i].className !== cls) segs[i].className = cls;   // skip no-op writes
  }
}
function renderSmeter(band, frac, tx) {
  const bar = document.getElementById(`sm-bar-${band}`);
  const wrap = document.getElementById(`sm-${band}`);
  if (!bar) return;
  if (wrap) wrap.classList.toggle("tx", !!tx);
  const lit = Math.round(Math.max(0, Math.min(1, frac)) * SM_SEGMENTS);
  // peak hold: keep the highest segment lit for ~1 s, then let it fall a step
  // per update. The marker sits at the held peak even above the current level.
  const pk = smPeak[band], now = Date.now();
  if (lit >= pk.seg) { pk.seg = lit; pk.t = now; }
  else if (now - pk.t > SM_PEAK_HOLD) pk.seg = Math.max(lit, pk.seg - 1);
  const peakIdx = pk.seg - 1;
  const segs = bar.children;
  for (let i = 0; i < segs.length; i++) {
    let cls = "sm-seg" + (i < lit ? (tx ? " on-tx" : " on") : "");
    if (i === peakIdx) cls += tx ? " peak-tx" : " peak";
    if (segs[i].className !== cls) segs[i].className = cls;   // skip no-op writes
  }
}
function updateSmeters() {
  if (!last || !last.bands) return;
  last.bands.forEach(b => {
    if (last.transmitting && last.ptt_band === b.band) {
      // TX: show the live mic (modulation) level; no S-meter while transmitting
      const f = (lastTxDb != null) ? (lastTxDb - VU_FLOOR) / (0 - VU_FLOOR) : 0;
      renderSmeter(b.band, f, true);
      renderSbar(b.band, 0);
    } else if (lastDual) {
      // Dual sound card: the band you hear (speaker jack) gets the AF bar and
      // its own S-meter, both only while its squelch is open — SP1 also carries
      // the other band while SP2 is free. The data band's S-meter comes from
      // the data jack, measured there all along.
      const lb = last.audio_band ?? 0, db = DATA_BAND_RX[last.data_band] ?? 0;
      const isL = b.band === lb, isD = b.band === db;
      const f = (isL && lastListenBusy && lastRxDb != null)
        ? Math.max(0, (lastRxDb - VU_FLOOR) / (0 - VU_FLOOR)) : 0;
      renderSmeter(b.band, f, false);
      const s = isD ? lastRxS : (isL && lastListenBusy ? lastRxS2 : 0);
      renderSbar(b.band, s != null ? s : 0);
    } else {
      // RX: Pi audio comes from the data band's RX side only, so show the
      // measured AF level on that band; the other band stays empty. Driven by
      // rx_db directly (not squelch_open, which reads false on an open squelch
      // even while audio/noise is passing), so it tracks what you actually hear.
      const onAudio = b.band === (last.audio_band ?? last.control_band);
      const f = (onAudio && lastRxDb != null)
        ? Math.max(0, (lastRxDb - VU_FLOOR) / (0 - VU_FLOOR)) : 0;
      renderSmeter(b.band, f, false);
      // real S-meter (FM quieting) on the audio band only
      renderSbar(b.band, (onAudio && lastRxS != null) ? lastRxS : 0);
    }
  });
}

// mini PTT VU bars with 1 s peak-hold (lvl is 0..1; bar fills from the bottom)
const VU_HOLD = 1000;
const vuPeak = { rx: { v: 0, t: 0 }, tx: { v: 0, t: 0 } };
function vuUpdate(key, lvl, maskId, pkId) {
  const mask = $(maskId);
  if (!mask) return;
  const p = vuPeak[key], now = Date.now();
  if (lvl >= p.v) { p.v = lvl; p.t = now; }
  else if (now - p.t > VU_HOLD) p.v = Math.max(lvl, p.v - 0.05);   // decay after hold
  const h = (100 - lvl * 100).toFixed(1) + "%";
  if (mask.style.height !== h) mask.style.height = h;
  const pk = $(pkId);
  if (pk) {
    const b = (Math.max(0, Math.min(1, p.v)) * 100).toFixed(1) + "%";
    if (pk.style.bottom !== b) pk.style.bottom = b;
  }
}

async function refreshAudio() {
  try {
    const a = await api("GET", "/api/audio/status");
    // audio panel LED + text
    const led = $("#audio-led"), txt = $("#audio-text");
    if (led) {
      const ok = a.enabled && a.connected;
      led.classList.toggle("on", ok);
      led.classList.toggle("off", a.enabled && !a.connected);
      txt.textContent = !a.enabled ? "disabled"
        : !a.connected ? (a.error || "not ready")
        : "USB Audio";
    }
    // feed the in-display S-meter with the live RX / mic audio levels
    lastRxDb = a.rx_db; lastTxDb = a.tx_db; lastRxS = a.rx_s;
    lastDual = !!(a.dual && a.listen_active); lastRxS2 = a.rx_s2; lastListenBusy = !!a.listen_busy;
    sqQuietCheck(a.rx_db);            // DROP: also release after 3 s of silence
    overQuietCheck(a.rx_db);          // and let go of the card on a long pause
    updateSmeters();
    // mini VU bars flanking the PTT button (PWA): RX left, TX right, with 1 s
    // peak-hold. The mask covers the empty (top) part → fills upward from bottom.
    vuUpdate("rx", lvlNorm(a.rx_db), "#ptt-vu-rx-mask", "#ptt-vu-rx-pk");
    vuUpdate("tx", lvlNorm(a.tx_db), "#ptt-vu-tx-mask", "#ptt-vu-tx-pk");
    // ROGER toggle button in the PTT panel reflects the roger-beep state
    const rb = $("#btn-roger");
    if (rb) { rb.classList.toggle("on", !!a.roger_beep); rb.setAttribute("aria-pressed", String(!!a.roger_beep)); }
    const rbs = $("#set-roger"); if (rbs) rbs.checked = !!a.roger_beep;   // audio-panel switch
    // two-tone test active -> warning triangle in the PTT panel + reflect switch
    const warn = $("#ptt-warn"); if (warn) warn.hidden = !a.test_tone;
    const tt = $("#set-testtone"); if (tt && document.activeElement !== tt) tt.checked = !!a.test_tone;
    const mt = $("#audio-mictest"); if (mt && document.activeElement !== mt) mt.checked = !!a.mic_test;
    const rec = $("#mt-record"); if (rec) rec.hidden = !a.mic_test;   // recording indicator
    const pb = $("#mt-playback"); if (pb) pb.hidden = !a.echo_busy;   // replay indicator
    reflectRec(a);                                                    // raw RX recorder state
    // scroll the level graph only while the browser audio is connected
    if (audioConnected()) pushLevel(a.rx_db, a.tx_db);
    else if (levelHist.length) { levelHist.length = 0; drawLevelGraph(); }
    updateAudioBytes();     // WebRTC RX/TX data rate readout (throttled inside)
    // mirror gain sliders unless the user is dragging them
    const dgr = $("#data-gain-row"); if (dgr) dgr.hidden = !a.dual;   // dual sound card only
    ["rx", "tx", "data"].forEach(k => {
      const sl = document.getElementById(k + "-gain"), g = a[k + "_gain"];
      // while AUTO is on, show the live AGC factor in the (disabled) TX slider
      const v = (k === "tx" && a.tx_auto_gain && a.agc_gain != null) ? a.agc_gain : g;
      if (sl && v != null && document.activeElement !== sl) { sl.value = v; setGainUi(k, v); }
    });
    // PTT-panel RX/TX gain readout (TX shows the live AGC factor while AUTO is on)
    const pgr = $("#pb-gain-rx"), pgt = $("#pb-gain-tx");
    if (pgr && a.rx_gain != null) pgr.textContent = "RX " + Number(a.rx_gain).toFixed(0) + "×";
    if (pgt) {
      const txv = (a.tx_auto_gain && a.agc_gain != null) ? a.agc_gain : a.tx_gain;
      if (txv != null) pgt.textContent = "TX " + Number(txv).toFixed(1) + "×";
    }
    const ta = $("#tx-auto");
    if (ta && document.activeElement !== ta) {
      // don't let the shared backend override this app's saved toggle position;
      // reflect it only until the app has its own remembered preference
      if (localStorage.getItem(txAgcKey()) === null) ta.checked = !!a.tx_auto_gain;
      setTxAutoUi(!!a.tx_auto_gain);
    }
  } catch {}
}

// ---- scrolling RX/MIC level graph (newest on the right) -------------------
const GRAPH_MAX = 150;            // ~30 s of history at 200 ms/sample
const levelHist = [];             // {rx,tx} normalized to 0..1
const SAMPLE_MS = 200;            // status-poll cadence (see refreshAudio interval)
let lastSampleTs = 0;             // when the newest sample arrived (for smooth scroll)
let levelRAF = null, lastLvlDraw = 0, graphOnScreen = true;
const lvlNorm = db =>
  db == null ? 0 : Math.max(0, Math.min(1, (db - VU_FLOOR) / (0 - VU_FLOOR)));

function sizeLevelGraph() {
  const cv = $("#level-graph"); if (!cv) return;
  const r = cv.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  cv.width = Math.max(1, Math.round(r.width * dpr));
  cv.height = Math.max(1, Math.round(r.height * dpr));
  drawLevelGraph();
}

function drawSeries(ctx, vals, xAt, H, stroke, fill, lw) {
  if (vals.length < 2) return;
  ctx.beginPath();
  vals.forEach((v, i) => { const x = xAt(i), y = H - v * H; i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
  ctx.lineTo(xAt(vals.length - 1), H); ctx.lineTo(xAt(0), H); ctx.closePath();
  ctx.fillStyle = fill; ctx.fill();
  ctx.beginPath();
  vals.forEach((v, i) => { const x = xAt(i), y = H - v * H; i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
  ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.lineJoin = "round"; ctx.stroke();
}

function drawLevelGraph(offset = 0) {
  const cv = $("#level-graph"); if (!cv) return;
  const ctx = cv.getContext("2d");
  const W = cv.width, H = cv.height;
  const dpr = window.devicePixelRatio || 1;
  ctx.clearRect(0, 0, W, H);
  // dBFS scale: horizontal gridlines + labels (0 dB top … −54 floor bottom)
  ctx.font = `${Math.round(9 * dpr)}px ui-monospace, monospace`;
  ctx.textBaseline = "middle";
  [0, -20, -40].forEach(db => {
    const v = (db - VU_FLOOR) / (0 - VU_FLOOR);
    const y = Math.round(H - v * H) + 0.5;
    ctx.strokeStyle = "rgba(127,140,150,0.16)"; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
    ctx.fillStyle = "rgba(127,140,150,0.75)";
    ctx.fillText(`${db}`, 4 * dpr, y + (db === 0 ? 7 * dpr : 0));
  });
  ctx.fillStyle = "rgba(127,140,150,0.5)";
  ctx.fillText("dBFS", 4 * dpr, H - 8 * dpr);
  // time grid: vertical divisions every 5 s across the ~30 s window
  // (newest sample at the right edge). Stronger line every 10 s.
  for (let t = 5; t < 30; t += 5) {
    const x = Math.round(W * (30 - t) / 30) + 0.5;
    const major = (t % 10 === 0);
    ctx.strokeStyle = major ? "rgba(127,140,150,0.22)" : "rgba(127,140,150,0.10)";
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
  }
  const n = levelHist.length; if (!n) return;
  const dx = W / (GRAPH_MAX - 1);
  // smooth scroll: shift everything left by up to one sample-width between polls
  // (offset 0→1), so motion is continuous instead of stepping 5×/s
  const shift = Math.max(0, Math.min(1, offset)) * dx;
  const xAt = i => W - (n - 1 - i) * dx - shift; // newest sample at the right edge
  const lw = Math.max(1.5, (window.devicePixelRatio || 1) * 1.3);
  drawSeries(ctx, levelHist.map(s => s.rx), xAt, H, "rgba(139,122,214,0.9)",  "rgba(139,122,214,0.16)", lw);   // RX = audio-panel violet
  drawSeries(ctx, levelHist.map(s => s.tx), xAt, H, "rgba(207,97,89,0.95)", "rgba(207,97,89,0.14)",  lw);   // muted MIC red
}

// WebRTC audio data-rate readout (bytes/s) shown in the graph corner. Computed
// from getStats() byte deltas; throttled to ~1 s so the rate is stable.
let _rtcPrev = null;      // {rx, tx, t}
function fmtRate(bps) {
  if (bps >= 1e6) return (bps / 1e6).toFixed(1) + " MB/s";
  if (bps >= 1e3) return (bps / 1e3).toFixed(1) + " kB/s";
  return Math.round(bps) + " B/s";
}
async function updateAudioBytes() {
  const el = $("#graph-bytes"); if (!el) return;
  if (!audioPc || !audioConnected()) { el.textContent = ""; _rtcPrev = null; return; }
  const now = performance.now();
  if (_rtcPrev && now - _rtcPrev.t < 900) return;      // throttle to ~1 s
  let stats; try { stats = await audioPc.getStats(); } catch { return; }
  let rx = 0, tx = 0;
  stats.forEach(r => {
    if (r.type === "inbound-rtp" && r.kind === "audio") rx += r.bytesReceived || 0;
    if (r.type === "outbound-rtp" && r.kind === "audio") tx += r.bytesSent || 0;
  });
  if (_rtcPrev) {
    const dt = (now - _rtcPrev.t) / 1000;
    if (dt > 0) el.innerHTML =
      '<span class="gb-rx">↓ ' + fmtRate((rx - _rtcPrev.rx) / dt) + '</span> ' +
      '<span class="gb-tx">↑ ' + fmtRate((tx - _rtcPrev.tx) / dt) + '</span>';
  }
  _rtcPrev = { rx, tx, t: now };
}
function pushLevel(rxDb, txDb) {
  levelHist.push({ rx: lvlNorm(rxDb), tx: lvlNorm(txDb) });
  if (levelHist.length > GRAPH_MAX) levelHist.shift();
  lastSampleTs = performance.now();
  startLevelLoop();
}
// Smooth-scroll render loop — decoupled from the 200 ms data poll. Runs at ~30fps
// only while the graph is on-screen, audio is connected and the tab is visible;
// otherwise it stops so it costs nothing when you're not watching it.
// A dialog (Settings, channel editor, profiles …) covers the console: the
// animations behind it pause — nobody sees them, and redrawing canvases under
// an overlay is what doubled the CPU load while Settings was open.
const uiCovered = () => !!document.querySelector(".modal.open");
function startLevelLoop() { if (levelRAF == null) levelRAF = requestAnimationFrame(levelTick); }
function levelTick(now) {
  if (!audioConnected() || document.hidden || !graphOnScreen || uiCovered()) {
    levelRAF = null; drawLevelGraph(0); return;      // settle at the final position
  }
  if (now - lastLvlDraw >= 33) {                     // ~30 fps
    drawLevelGraph((now - lastSampleTs) / SAMPLE_MS);
    lastLvlDraw = now;
  }
  levelRAF = requestAnimationFrame(levelTick);
}

// ---- websocket ------------------------------------------------------------
function connectWS() {
  const ws = new WebSocket(wsUrl("/ws"));
  ws.onopen = () => {
    document.body.classList.remove("disconnected");
    if (linkDown) { linkDown = false; toast("Connection restored", "ok"); }
  };
  ws.onmessage = (e) => { try { render(JSON.parse(e.data)); } catch {} };
  ws.onclose = () => {
    document.body.classList.add("disconnected");
    // Surface the lost backend link to the user (once per outage), regardless of
    // whether transmit is keyed.
    if (!linkDown) { linkDown = true; toast("Connection lost — reconnecting…", "err"); }
    // Safety: a latched (continuous) PTT must not stay keyed when the link to
    // the backend drops. Release it locally and best-effort tell the radio; the
    // backend PTT watchdog covers the case where the radio is unreachable too.
    if (pttLock && setPttLock) { setPttLock(false); toast("Link lost — PTT released", "err"); }
    setTimeout(connectWS, 1500);
  };
  ws.onerror = () => ws.close();
  // keepalive
  ws._ka = setInterval(() => ws.readyState === 1 && ws.send("ping"), 15000);
  ws.addEventListener("close", () => clearInterval(ws._ka));
}

// ---- controls -------------------------------------------------------------
async function setFreqHz(band, hz) {
  if (!hz || hz < 1e6) return toast("Invalid frequency", "err");
  try {
    await api("POST", "/api/frequency", { band, freq_hz: hz });
    toast(`Band ${band ? "B" : "A"} → ${(hz / 1e6).toFixed(4)} MHz`, "ok");
  } catch (e) { toast("Frequency: " + e.message, "err"); }
}

// ---- per-digit frequency tuner --------------------------------------------
// Hz value of each of the 7 digits: 100/10/1 MHz . 100/10/1 kHz / 100 Hz
const PLACES = [100000000, 10000000, 1000000, 100000, 10000, 1000, 100];
const editHz = [null, null];      // pending frequency per band
const dirty = [false, false];     // user has changed it but not applied yet

function buildSpinner(band) {
  const el = document.getElementById(`spin-${band}`);
  if (!el || el.childElementCount) return;
  PLACES.forEach((p, idx) => {
    if (idx === 3) {              // decimal point before the fractional digits
      const dot = document.createElement("span");
      dot.className = "fdot"; dot.textContent = "."; el.appendChild(dot);
    }
    // Each digit is a column: clickable bar above (+1), the digit, bar below (-1).
    const cell = document.createElement("div");
    cell.className = "dcell";

    const up = document.createElement("span");
    up.className = "dbar dbar-up"; up.dataset.idx = idx;
    up.setAttribute("aria-label", "increment digit");   // no title → no hover tooltip
    up.addEventListener("click", () => bump(band, idx, +1));
    cell.appendChild(up);

    const dig = document.createElement("input");
    dig.className = "dig"; dig.type = "text"; dig.inputMode = "numeric";
    dig.maxLength = 1; dig.dataset.idx = idx;
    dig.addEventListener("beforeinput", e => {
      if (e.data && /\D/.test(e.data)) e.preventDefault();   // block non-digits
    });
    dig.addEventListener("input", () => {
      dig.value = dig.value.replace(/\D/g, "").slice(-1);    // digits only, single char
      onDigitType(band);
      if (dig.value.length >= 1) {       // auto-advance to the next digit cell
        const next = el.querySelectorAll(".dig")[idx + 1];
        if (next) { next.focus(); next.select(); }
      }
    });
    dig.addEventListener("keydown", e => {
      if (e.key === "Enter") applySpinner(band);
      else if (e.key === "ArrowUp") { e.preventDefault(); bump(band, idx, +1); }
      else if (e.key === "ArrowDown") { e.preventDefault(); bump(band, idx, -1); }
      else if (e.key === "Backspace" && !dig.value) {   // step back when empty
        const prev = el.querySelectorAll(".dig")[idx - 1];
        if (prev) { prev.focus(); prev.select(); }
      }
    });
    cell.appendChild(dig);

    const dn = document.createElement("span");
    dn.className = "dbar dbar-dn"; dn.dataset.idx = idx;
    dn.setAttribute("aria-label", "decrement digit");   // no title → no hover tooltip
    dn.addEventListener("click", () => bump(band, idx, -1));
    cell.appendChild(dn);

    el.appendChild(cell);
  });
  const unit = document.createElement("span");
  unit.className = "spin-unit"; unit.textContent = "MHz"; el.appendChild(unit);
  // small apply button: commit the entered frequency to the radio
  const apply = document.createElement("button");
  apply.type = "button"; apply.className = "spin-apply"; apply.textContent = "✓";
  apply.title = "Apply frequency"; apply.setAttribute("aria-label", "Apply frequency");
  apply.addEventListener("click", () => applySpinner(band));
  el.appendChild(apply);
}

function digitsOf(hz) {
  const mhz = Math.floor(hz / 1e6), frac = Math.round((hz % 1e6) / 100);
  return (String(mhz).padStart(3, "0") + String(frac).padStart(4, "0"))
    .split("").map(Number);
}
function setSpinner(band, hz) {
  const el = document.getElementById(`spin-${band}`); if (!el) return;
  const d = digitsOf(hz);
  el.querySelectorAll(".dig").forEach((inp, i) => {
    if (document.activeElement !== inp) inp.value = d[i];
  });
}
function readSpinner(band) {
  const el = document.getElementById(`spin-${band}`);
  const s = [...el.querySelectorAll(".dig")]
    .map(i => (i.value.replace(/\D/g, "") || "0").slice(-1)).join("");
  return parseInt(s.slice(0, 3), 10) * 1e6 + parseInt(s.slice(3), 10) * 100;
}
function markDirty(band, on) {
  dirty[band] = on;
  document.getElementById(`spin-${band}`)?.classList.toggle("pending", on);
}
// TX frequency of a memory channel with a repeater shift, else null
function txShiftHz(b) {
  if (!b || b.mode !== 1 || !b.shift || !b.offset || !b.rx_freq) return null;
  return b.shift === 1 ? b.rx_freq + b.offset : b.rx_freq - b.offset;
}
// On a repeater memory the spinner holds the repeater's INPUT (where the users
// transmit, DB0SP2: 145.000), ready to go: one click on ✓ puts the VFO there to
// listen to the input directly. Whatever the spinner shows is applied exactly
// as shown — there is no conversion back to the output any more (that added the
// offset a second time on the VFO). Otherwise it shows the receive frequency.
const spinShownHz = b => txShiftHz(b) ?? (b?.rx_freq || 0);
function bump(band, idx, dir) {
  if (editHz[band] == null) editHz[band] = spinShownHz(last?.bands?.[band]);
  // each digit rolls over on its own (9 → 0 up, 0 → 9 down) without carrying
  // into the next digit — what you click is the only digit that changes
  const P = PLACES[idx], hz = editHz[band];
  const d = Math.floor(hz / P) % 10, nd = (d + dir + 10) % 10;
  editHz[band] = Math.max(0, Math.min(999_999_900, hz + (nd - d) * P));
  markDirty(band, true); setSpinner(band, editHz[band]);
}
function onDigitType(band) { editHz[band] = readSpinner(band); markDirty(band, true); }
async function applySpinner(band) {
  const hz = editHz[band] ?? readSpinner(band);
  await setFreqHz(band, hz);
  markDirty(band, false);
}

// ---- CTRL / PTT band lock --------------------------------------------------
// CTRL moves the control band — what the spinner, the frequency entry and a
// memory recall act on. PTT moves the transmit band. Both are a single tap and
// both reach the radio at once (one BC command), so a stray tap leaves you
// tuning the band you are not watching, or keying the one you did not mean to.
// On a phone that is easy to do: the two buttons sit in the band head, a
// thumb's width from the swipe you were aiming for.
//
// The lock freezes the pair where they stand. The four buttons stop reacting
// and say why — a padlock on the button, not a grey-out, because a disabled
// control explains nothing. A press held for BAND_LOCK_HOLD_MS still gets
// through: the point is to stop the accident, not to make a band change
// something you have to go and unlock first.
const BAND_LOCK_KEY = "tmv71.bandLock";
const BAND_LOCK_HOLD_MS = 700;
let bandLocked = false;
try { bandLocked = localStorage.getItem(BAND_LOCK_KEY) === "1"; } catch {}

function paintBandLock() {
  const sw = $("#set-band-pick-lock");
  if (sw) sw.checked = bandLocked;
  $$(".ctrl-band-btn, .ptt-band-btn").forEach(btn => {
    btn.classList.toggle("is-locked", bandLocked);
    // aria-disabled, not disabled: the button still takes a held press, and a
    // disabled one would also drop out of the tab order for good.
    btn.setAttribute("aria-disabled", String(bandLocked));
  });
}

function setBandLock(on, say = true) {
  bandLocked = !!on;
  try { localStorage.setItem(BAND_LOCK_KEY, bandLocked ? "1" : "0"); } catch {}
  paintBandLock();
  if (say) toast(bandLocked
    ? "CTRL/PTT band locked — hold a band button to switch anyway"
    : "CTRL/PTT band unlocked", "ok");
}

// Both pickers work the same way, so they are bound the same way: a tap
// switches, and while the lock is on only a held press does.
function bindBandPicker(sel, kind) {
  const label = kind === "ctrl" ? "CTRL" : "PTT";
  const send = async btn => {
    const band = Number(btn.dataset.band);
    try {
      if (kind === "ctrl") await api("POST", "/api/control-band", { control_band: band });
      else await api("POST", "/api/ptt-band", { ptt_band: band });
    } catch (e) { toast(`${label}: ${e.message}`, "err"); }
  };
  $$(sel).forEach(btn => {
    let timer = 0, passed = false;
    const stop = () => { if (timer) { clearTimeout(timer); timer = 0; } };
    btn.addEventListener("pointerdown", () => {
      if (!bandLocked) return;
      passed = false;
      timer = setTimeout(() => {
        timer = 0;
        passed = true;                 // the click that follows must not repeat it
        btn.classList.add("lock-passed");
        setTimeout(() => btn.classList.remove("lock-passed"), 320);
        toast(`${label} → Band ${Number(btn.dataset.band) ? "B" : "A"} (held past the lock)`, "ok");
        send(btn);
      }, BAND_LOCK_HOLD_MS);
    });
    ["pointerup", "pointercancel", "pointerleave"].forEach(
      ev => btn.addEventListener(ev, stop));
    btn.addEventListener("click", () => {
      if (!bandLocked) { send(btn); return; }
      if (passed) { passed = false; return; }
      toast(`Band choice locked — hold ${label} to switch`);
    });
  });
}

// Frequency shuttle beside SQL (as in FT-950 Remote): offset from the centre =
// direction and step size — the band's channel step, 100 kHz, 1 MHz. The
// display follows at once; the radio gets the newest target, one request at a time.
function bindShuttles() {
  const STEPS = [[0.12, 0], [0.5, -1], [0.82, 100000], [1.01, 1000000]];   // -1 = channel step
  const fmtStep = (s) => (s >= 1e6 ? s / 1e6 + " MHz" : s / 1000 + " kHz");
  $$(".shuttle").forEach(sh => {
    const band = Number(sh.dataset.band), knob = sh.querySelector(".sh-knob"), lbl = sh.querySelector(".sh-lbl");
    const live = shLive[band];
    let held = false, frac = 0, timer = null, busy = false, want = 0;
    const stepOf = (f) => {
      const s = (STEPS.find(([lim]) => Math.abs(f) < lim) || STEPS[STEPS.length - 1])[1];
      return s < 0 ? (last?.bands?.[band]?.step_hz || 12500) : s;
    };
    const place = (f) => {
      knob.style.left = `${50 + f * 50}%`;
      const s = stepOf(f);
      lbl.textContent = held && s ? (f < 0 ? `◀ ${fmtStep(s)}` : `${fmtStep(s)} ▶`) : "TUNE";
      sh.classList.toggle("down", held && f < 0 && !!s);
      sh.classList.toggle("up", held && f > 0 && !!s);
    };
    const at = (e) => {
      const r = sh.getBoundingClientRect();
      frac = Math.max(-1, Math.min(1, (e.clientX - (r.left + r.width / 2)) / (r.width / 2)));
      place(frac);
    };
    const send = async () => {
      if (busy) return;
      busy = true;
      while (want) {
        const hz = want; want = 0;
        try { await api("POST", "/api/frequency", { band, freq_hz: hz }); }
        catch (e) { toast("Frequency: " + e.message, "err"); live.until = 0; want = 0; }
      }
      busy = false;
    };
    const tick = () => {
      const s = stepOf(frac);
      if (!s) return;
      const base = Date.now() < live.until && live.hz ? live.hz : last?.bands?.[band]?.rx_freq;
      if (!base) return;
      // next point of the step grid in the tuning direction
      const hz = frac < 0 ? Math.ceil(base / s - 1) * s : Math.floor(base / s + 1) * s;
      if (hz < 1e6) return;
      live.hz = hz; live.until = Date.now() + 1500;
      showFreq(band, hz);
      want = hz; send();
    };
    sh.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      held = true;
      sh.setPointerCapture(e.pointerId);
      at(e); tick();
      clearInterval(timer);
      timer = setInterval(tick, 200);
    });
    sh.addEventListener("pointermove", (e) => { if (held) at(e); });
    const release = () => { held = false; clearInterval(timer); frac = 0; place(0); };
    for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) sh.addEventListener(ev, release);
  });
}

function bindControls() {
  bindShuttles();
  // mic UP / DW keys — step the displayed band one step (Enter applies a freq)
  $$(".step-btn").forEach(btn => btn.addEventListener("click", async () => {
    const band = Number(btn.dataset.band), direction = btn.dataset.dir;
    try { await api("POST", "/api/step", { band, direction }); }
    catch (e) { toast("Step: " + e.message, "err"); }
  }));

  // mode toggle
  $$(".mode-toggle .mt").forEach(btn => btn.addEventListener("click", async () => {
    const band = Number(btn.closest(".mode-toggle").dataset.band);
    try { await api("POST", "/api/band-mode", { band, mode: Number(btn.dataset.mode) }); }
    catch (e) { toast("Mode: " + e.message, "err"); }
  }));

  // control band, and the PTT (transmit) band — the radio takes both in one BC
  // command, and both are guarded by the band lock (see above)
  bindBandPicker(".ctrl-band-btn", "ctrl");
  bindBandPicker(".ptt-band-btn", "ptt");
  $("#set-band-pick-lock")?.addEventListener("change",
    e => setBandLock(e.target.checked));
  paintBandLock();

  // air-band toggle (Band A): on → air band (memory 997), off → back to 2 m
  const airBtn = $("#air-0");
  if (airBtn) airBtn.addEventListener("click", async () => {
    try {
      const st = await api("POST", "/api/airband");
      render(st);
      const b0 = st.bands && st.bands[0];
      const inAir = b0 && b0.rx_freq >= 118e6 && b0.rx_freq <= 137e6;
      toast(inAir ? "Band A → air band (M997)" : "Band A → 2 m", "ok");
    } catch (e) { toast("AIR: " + e.message, "err"); }
  });

  // band power / single-band (DL): solo this band, or back to dual
  $$(".band-power").forEach(btn => btn.addEventListener("click", async () => {
    const band = Number(btn.dataset.band);
    const single = !!last?.single_band, ctrl = last?.control_band;
    // active band in single mode -> back to dual; otherwise solo this band
    const body = (single && band === ctrl) ? { single: false } : { single: true, band };
    try { await api("POST", "/api/band-display", body); }
    catch (e) { toast("Band: " + e.message, "err"); }
  }));

  // transmit power (50W / 10W / 5W)
  $$(".pwr-seg .sg").forEach(btn => btn.addEventListener("click", async () => {
    const band = Number(btn.closest(".band").dataset.band);
    try { await api("POST", "/api/power", { band, level: Number(btn.dataset.pwr) }); }
    catch (e) { toast("Leistung: " + e.message, "err"); }
  }));

  // squelch slider — live label while dragging, send on release
  $$(".sql-slider").forEach(sl => {
    const band = Number(sl.closest(".sql-row").dataset.band);
    sl.addEventListener("input", () => setSqlUi(band, sl.value));
    sl.addEventListener("change", async () => {
      try { await api("POST", "/api/squelch", { band, level: Number(sl.value) }); }
      catch (e) { toast("Squelch: " + e.message, "err"); }
    });
  });

  // PTT (pointer + spacebar), hold-to-talk; PTT-Lock latches continuous TX
  const ptt = $("#ptt");
  const lockBtn = $("#ptt-lock");
  let keying = false;
  const key = async (on) => {
    if (on && airbandRx) { toast("Air band is receive-only — TX disabled", "err"); return; }
    if (on && !audioConnected()) { toast("Connect audio first to transmit", "err"); return; }
    if (keying === on) return; keying = on;
    // (TX audio is wired to the radio's front mic input, so it modulates the PTT
    // band regardless of the data-band setting — no audio-band/PTT-band check.)
    // RX is not muted for TX (see render()); keep only selcall/mic-test muting
    rxApplyMute();
    try { await api("POST", "/api/ptt", { transmit: on, client: CLIENT_ID }); }
    catch (e) { toast("PTT: " + e.message, "err"); }

    // 1750 Hz tone call is a one-shot: auto-disable the hold after releasing PTT
    if (!on) {
      const t1750 = $("#btn-1750");
      if (t1750 && t1750.classList.contains("on")) {
        t1750.classList.remove("on");
        t1750.setAttribute("aria-pressed", "false");
        try { const st = await api("POST", "/api/tone-1750", { on: false }); render(st); }
        catch (e) { toast("1750 Hz: " + e.message, "err"); }
      }
    }
  };
  // expose to updatePanels so a radio-side TX drop clears the latch
  setPttLock = (on) => {
    if (on && !audioConnected()) { toast("Connect audio first to transmit", "err"); return; }
    pttLock = on;
    lockConfirmed = false;
    lockBtn.classList.toggle("locked", on);
    lockBtn.setAttribute("aria-pressed", String(on));
    lockBtn.textContent = on ? "PTT-LOCK · AN" : "PTT-LOCK";
    key(on);
  };
  lockBtn.addEventListener("click", () => setPttLock(!pttLock));
  ptt.addEventListener("pointerdown", e => { e.preventDefault(); ptt.setPointerCapture(e.pointerId); key(true); });
  ptt.addEventListener("pointerup", () => { if (!pttLock) key(false); });
  ptt.addEventListener("pointercancel", () => { if (!pttLock) key(false); });
  ptt.addEventListener("lostpointercapture", () => { if (!pttLock) key(false); });
  window.addEventListener("keydown", e => {
    if (e.code === "Space" && !e.repeat && document.activeElement.tagName !== "INPUT") { e.preventDefault(); key(true); }
  });
  window.addEventListener("keyup", e => {
    if (e.code !== "Space" || document.activeElement.tagName === "INPUT") return;
    e.preventDefault();      // stop Space from "clicking" a focused button (e.g. VFO/MEMORY)
    if (!pttLock) key(false);
  });

  // ROGER — toggle the roger beep (mic beep on PTT release)
  const rogerBtn = $("#btn-roger");
  rogerBtn?.addEventListener("click", async () => {
    const on = !rogerBtn.classList.contains("on");
    rogerBtn.classList.toggle("on", on);                 // optimistic
    rogerBtn.setAttribute("aria-pressed", String(on));
    const rbs = $("#set-roger"); if (rbs) rbs.checked = on;
    try { await api("POST", "/api/audio/tones", { roger_beep: on }); }
    catch (e) { rogerBtn.classList.toggle("on", !on); toast("Roger beep: " + e.message, "err"); }
  });
  // 1750 — toggle the 1750 Hz tone hold (radio menu 402)
  const tone1750Btn = $("#btn-1750");
  tone1750Btn?.addEventListener("click", async () => {
    const on = !tone1750Btn.classList.contains("on");
    tone1750Btn.classList.toggle("on", on);              // optimistic; render() confirms
    tone1750Btn.setAttribute("aria-pressed", String(on));
    try { const st = await api("POST", "/api/tone-1750", { on }); render(st); }
    catch (e) { tone1750Btn.classList.toggle("on", !on); toast("1750 Hz: " + e.message, "err"); }
  });
}

// ---- memory ---------------------------------------------------------------
async function loadMemories() {
  const start = Number($("#mem-start").value || 0);
  const end = Number($("#mem-end").value || 49);
  const body = $("#mem-body");
  body.innerHTML = `<tr><td colspan="8" class="empty">Loading channels ${start}–${end} …</td></tr>`;
  try {
    const rows = await api("GET", `/api/memories?start=${start}&end=${end}`);
    if (!rows.length) { body.innerHTML = `<tr><td colspan="8" class="empty">No occupied channels in ${start}–${end}.</td></tr>`; return; }
    body.innerHTML = "";
    memCache = {};
    for (const m of rows) {
      memCache[m.channel] = m;
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td class="ch">${String(m.channel).padStart(3, "0")}</td>
        <td class="name">${m.name || ""}</td>
        <td>${fmtMHz(m.rx_freq)}</td>
        <td>${shiftLabel(m)}</td>
        <td>${toneLabel(m)}</td>
        <td>${FMMODE[m.fm_mode] || "FM"}</td>
        <td>${STEP_HZ[m.step] ? STEP_HZ[m.step] / 1000 + " kHz" : "—"}</td>
        <td class="row-actions">
          <button class="edit" data-ch="${m.channel}" title="Edit">✎</button>
          <button class="recall" data-ch="${m.channel}" title="Recall to band A">→A</button>
          <button class="recall-b" data-ch="${m.channel}" title="Recall to band B">→B</button>
          <button class="del" data-ch="${m.channel}" title="Delete">✕</button>
        </td>`;
      body.appendChild(tr);
    }
    $$(".edit", body).forEach(b => b.onclick = () => openEditor(Number(b.dataset.ch)));
    $$(".recall", body).forEach(b => b.onclick = () => recall(0, Number(b.dataset.ch)));
    $$(".recall-b", body).forEach(b => b.onclick = () => recall(1, Number(b.dataset.ch)));
    $$(".del", body).forEach(b => b.onclick = () => delMem(Number(b.dataset.ch)));
  } catch (e) { body.innerHTML = `<tr><td colspan="8" class="empty">Error: ${e.message}</td></tr>`; }
}

async function recall(band, ch) {
  try { await api("POST", "/api/recall", { band, channel: ch }); toast(`Channel ${ch} → Band ${band ? "B" : "A"}`, "ok"); }
  catch (e) { toast("Recall: " + e.message, "err"); }
}
async function delMem(ch) {
  if (!await confirmDialog(`Delete memory channel ${ch}?`,
        { title: "Delete channel", okText: "DELETE", danger: true })) return;
  try { await api("DELETE", `/api/memories/${ch}`); toast(`Channel ${ch} deleted`, "ok"); loadMemories(); loadQuickMemNames(); }
  catch (e) { toast("Delete: " + e.message, "err"); }
}

function bindMemory() {
  $("#mem-load").onclick = loadMemories;
  $("#mem-export").addEventListener("click", e => {
    e.target.href = apiUrl(`/api/memories.csv?start=${$("#mem-start").value || 0}&end=${$("#mem-end").value || 999}`);
  });
  $("#mem-import").addEventListener("change", async e => {
    const f = e.target.files[0]; if (!f) return;
    const fd = new FormData(); fd.append("file", f);
    try { const r = await fetch(apiUrl("/api/memories/import"), { method: "POST", body: fd }); const j = await r.json();
      toast(`${j.imported} channels imported`, "ok"); loadMemories(); loadQuickMemNames(); }
    catch (err) { toast("Import fehlgeschlagen", "err"); }
    e.target.value = "";
  });
}

// ---- memory editor --------------------------------------------------------
// The radio refuses a memory write whose frequency isn't a multiple of the
// channel step. Keep the chosen step if it fits, else pick the finest that does
// (so e.g. 123.780 MHz air-band channels save at a 5 kHz step instead of failing).
function alignStepIndex(freqHz, preferred) {
  if (STEP_HZ[preferred] && freqHz % STEP_HZ[preferred] === 0) return preferred;
  const order = STEP_HZ.map((s, i) => i).sort((a, b) => STEP_HZ[a] - STEP_HZ[b]);
  for (const i of order) if (STEP_HZ[i] && freqHz % STEP_HZ[i] === 0) return i;
  return preferred;
}
// True when a frequency in MHz falls in the (RX-only, AM) air band.
const isAirbandMHz = mhz => mhz >= 118 && mhz <= 137;

// Normalise the RX field so the MHz.kHz decimal point is always shown: e.g.
// "145" → "145.600"? no — "145" → "145.000", "123.78" → "123.780". Keeps finer
// precision (down to 10 Hz) but never drops below 3 decimals (kHz separator).
function fmtRxField(v) {
  const f = parseFloat(v);
  if (!isFinite(f)) return v;
  let s = f.toFixed(5).replace(/0+$/, "");
  if (s.endsWith(".")) s += "000";
  if ((s.split(".")[1] || "").length < 3) s = f.toFixed(3);
  return s;
}

function fillStepOptions(sel) {
  sel.innerHTML = STEP_HZ.map((s, i) =>
    `<option value="${i}">${s / 1000} kHz</option>`).join("");
}
function fillToneOptions(selected) {
  const type = $("#ed-tonetype").value, val = $("#ed-toneval");
  if (type === "dcs")
    val.innerHTML = DCS_CODES.map((c, i) =>
      `<option value="${i}">D${String(c).padStart(3, "0")}</option>`).join("");
  else if (type === "ctcss" || type === "tone")
    val.innerHTML = CTCSS_TONES.map((h, i) =>
      `<option value="${i + 1}">${h.toFixed(1)} Hz</option>`).join("");
  else val.innerHTML = "<option value=''>—</option>";
  val.disabled = (type === "none");
  if (selected != null) val.value = String(selected);
}

function openEditor(ch, isNew = false) {
  const m = (!isNew && memCache[ch]) ? memCache[ch] : null;
  edState = { channel: ch, isNew };
  $("#ed-title").textContent = isNew
    ? "New memory channel" : `Edit channel ${String(ch).padStart(3, "0")}`;
  const chIn = $("#ed-channel");
  chIn.value = ch ?? 0; chIn.disabled = !isNew;
  $("#ed-name").value = m?.name || "";
  $("#ed-rx").value = m ? fmtRxField(m.rx_freq / 1e6) : "";
  $("#ed-mode").value = String(m?.fm_mode ?? 0);
  fillStepOptions($("#ed-step")); $("#ed-step").value = String(m?.step ?? 4);
  $("#ed-shift").value = String(m?.shift ?? 0);
  $("#ed-offset").value = m ? (m.offset / 1000) : 0;
  let tt = "none", sel = null;
  if (m?.ctcss_on) { tt = "ctcss"; sel = m.ctcss_idx; }
  else if (m?.tone_on) { tt = "tone"; sel = m.tone_idx; }
  else if (m?.dcs_on) { tt = "dcs"; sel = m.dcs_idx; }
  $("#ed-tonetype").value = tt; fillToneOptions(sel);
  $("#editor").classList.add("open");
}
function closeEditor() { $("#editor").classList.remove("open"); }

async function saveEditor() {
  const ch = Number($("#ed-channel").value);
  if (ch < 0 || ch > 999) return toast("Channel number 0–999", "err");
  const rx = Math.round(parseFloat($("#ed-rx").value) * 1e6);
  if (!rx || rx < 1e6) return toast("Invalid RX frequency", "err");
  const tt = $("#ed-tonetype").value, tv = Number($("#ed-toneval").value) || 1;
  const chosenStep = Number($("#ed-step").value);
  const step = alignStepIndex(rx, chosenStep);
  if (step !== chosenStep) $("#ed-step").value = String(step);  // reflect the fix
  // air-band channels are AM by definition — force it (and reflect in the UI)
  const fm_mode = isAirbandMHz(rx / 1e6) ? 2 : Number($("#ed-mode").value);
  if (fm_mode === 2) $("#ed-mode").value = "2";
  const m = {
    channel: ch, name: $("#ed-name").value.slice(0, 8), rx_freq: rx, tx_freq: 0,
    step, shift: Number($("#ed-shift").value),
    reverse: 0, offset: Math.round(Number($("#ed-offset").value) * 1000),
    fm_mode,
    tone_on: tt === "tone", ctcss_on: tt === "ctcss", dcs_on: tt === "dcs",
    tone_idx: tt === "tone" ? tv : 1, ctcss_idx: tt === "ctcss" ? tv : 1,
    dcs_idx: tt === "dcs" ? tv : 0, lockout: 0,
  };
  try {
    await api("PUT", `/api/memories/${ch}`, m);
    const note = step !== chosenStep ? ` (step → ${STEP_HZ[step] / 1000} kHz)` : "";
    toast(`Channel ${ch} saved${note}`, "ok");
    closeEditor(); loadMemories(); loadQuickMemNames();
  } catch (e) { toast("Save: " + e.message, "err"); }
}

function bindEditor() {
  const rxIn = $("#ed-rx");
  // always render the MHz.kHz decimal separator once the field loses focus
  rxIn.addEventListener("blur", () => { if (rxIn.value.trim()) rxIn.value = fmtRxField(rxIn.value); });
  // live: an air-band frequency is RX-only AM — switch the mode select to AM
  // (and back off AM again if the frequency leaves the air band)
  rxIn.addEventListener("input", e => {
    // auto-insert the MHz.kHz separator once three digits (the MHz part) are
    // typed — but not while deleting, so backspacing past the dot still works.
    const del = e.inputType && e.inputType.startsWith("delete");
    if (!del && /^\d{3}$/.test(rxIn.value)) rxIn.value += ".";
    const sel = $("#ed-mode");
    if (isAirbandMHz(parseFloat(rxIn.value))) sel.value = "2";
    else if (sel.value === "2") sel.value = "0";
  });
  $("#ed-tonetype").addEventListener("change", () => fillToneOptions());
  $("#ed-save").addEventListener("click", saveEditor);
  $("#ed-cancel").addEventListener("click", closeEditor);
  $("#editor").addEventListener("click", e => { if (e.target.id === "editor") closeEditor(); });
  $("#mem-new").addEventListener("click", () => openEditor(Number($("#mem-start").value || 0), true));
  window.addEventListener("keydown", e => { if (e.key === "Escape") closeEditor(); });
}

// ---- audio panel (direct WebRTC <-> Pi, Opus) -----------------------------
// Keep a Bluetooth headset permanently on A2DP (good-quality stereo playback) so
// RX audio always reaches it. A2DP can't carry a microphone, and using the
// headset's mic would force Android onto the mono HFP/SCO profile (which also
// gets stuck until Bluetooth is toggled). So we capture TX audio from a
// NON-Bluetooth input — the phone's built-in mic — which never triggers SCO. The
// headset then stays on A2DP the whole time; the radio mic comes from the phone.
let audioPc = null, audioMic = null;
let audioWant = false;          // user wants audio on → auto-reconnect on drops
let audioReconnectT = null;     // pending reconnect timer
let audioReconnectDelay = 400;  // reconnect backoff (ms), reset on a good connect
let audioGraceT = null;         // grace timer: ride out a transient "disconnected"

// Pick an audio input that is NOT the Bluetooth headset (so the headset stays on
// A2DP). Returns a deviceId or null. Labels are only populated after mic
// permission has been granted.
async function pickNonBtMicId() {
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const ins = devs.filter(d => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default");
    const isBt = l => /bluetooth|headset|hands?-?free|hfp|sco|airpod|buds|wh-|wf-/i.test(l || "");
    const builtin = ins.find(d => /built|internal|phone|handset|mic|mikrofon/i.test(d.label) && !isBt(d.label));
    const nonBt = builtin || ins.find(d => d.label && !isBt(d.label));
    return nonBt ? nonBt.deviceId : null;
  } catch { return null; }
}
// Mic capture constraints depend on the platform — two conflicting needs:
//  • Mobile / installed PWA: a Bluetooth headset must stay on A2DP. The browser
//    enables echoCancellation by default, which switches the headset to mono
//    HFP/SCO (pulling RX playback off A2DP, onto the phone speaker). So we force
//    EC/NS/AGC OFF there to keep playback on the headset.
//  • Desktop (e.g. macOS): forcing those off makes the browser reconfigure the
//    input device and drop the level very low (across all browsers), so we leave
//    them at the browser default.
const isPwaMode = () => !!(window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);
// An iPad running Safari calls itself a Mac: since iPadOS 13 ("desktop-class
// browsing") its user agent says Macintosh and carries no iPad, while Firefox
// for iOS keeps iPad in its own. A Mac has no touch screen, so touch points
// are what tells the two apart.
const isTouchMac = () => /Mac/i.test(navigator.platform || navigator.userAgent || "")
                         && (navigator.maxTouchPoints || 0) > 1;
const isIos = () => /iPhone|iPad|iPod/i.test(navigator.userAgent || "") || isTouchMac();
const isMobile = () => /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || "")
                       || isTouchMac() || isPwaMode();
// Which path the microphone takes. The two are a real trade, not a right and a
// wrong answer, so the choice is the operator's and is remembered per browser:
//   "auto" — the browser's own processing, as on a desktop. On iOS that is
//            Apple's voice unit: loud and levelled, but it pulls a Bluetooth
//            headset onto the mono HFP profile and shapes the speech.
//   "off"  — echo cancellation, noise suppression and automatic gain forced
//            off: the headset stays on A2DP and nothing is shaped, but the raw
//            iOS microphone is quiet.
// Android keeps "off" by default — that is where a headset dropping to HFP was
// first seen — while iOS defaults to "auto", where the level is the complaint.
const micModeKey = () => "tmv71.micMode." + (isPwaMode() ? "pwa" : "browser");
function micMode() {
  const v = localStorage.getItem(micModeKey());
  if (v === "auto" || v === "off") return v;
  return (isMobile() && !isIos()) ? "off" : "auto";
}
function micConstraintsBase() {
  return micMode() === "off"
    ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
    : {};
}
function setMicMode(v) {
  try { localStorage.setItem(micModeKey(), v); } catch {}
  if (audioPc) audioDropped();      // constraints are chosen when the mic is taken
}
// TX AGC toggle position is remembered per app (browser vs installed PWA). They
// share one localStorage (same origin), so key it by display mode to separate.
const txAgcKey = () => "tmv71.txAgc." + (isPwaMode() ? "pwa" : "browser");
// Capture the mic, preferring a non-Bluetooth (built-in) input.
async function captureBuiltinMic() {
  const base = micConstraintsBase();
  let id = await pickNonBtMicId();                 // works if permission persisted
  let stream = await navigator.mediaDevices.getUserMedia({
    audio: id ? { ...base, deviceId: { exact: id } } : base });
  if (!id) {
    // first run: labels are available now — switch to a non-BT mic if needed
    const id2 = await pickNonBtMicId();
    const cur = stream.getAudioTracks()[0]?.getSettings?.().deviceId;
    if (id2 && id2 !== cur) {
      stream.getTracks().forEach(tr => tr.stop());
      stream = await navigator.mediaDevices.getUserMedia({ audio: { ...base, deviceId: { exact: id2 } } });
    }
  }
  return stream;
}

function audioConnected() {
  return !!audioPc && ["connected", "completed"].includes(audioPc.connectionState);
}
function updateAudioToggle() {
  const t = $("#audio-toggle");
  if (t) {
    const reconnecting = audioWant && !audioPc;
    t.textContent = reconnecting ? "…" : audioPc ? "DISCONNECT" : "CONNECT";
    t.classList.toggle("connected", !!audioPc || reconnecting);
  }
  updatePttEnabled();
}
// PTT / PTT-LOCK only make sense with audio (the mic) connected: disable them
// when audio is off so transmit can't be keyed without modulation.
function updatePttEnabled() {
  const ok = audioConnected();
  ["#ptt", "#ptt-lock"].forEach(sel => {
    const el = document.querySelector(sel);
    if (el) { el.disabled = !ok; el.classList.toggle("tx-disabled", !ok); }
  });
}
// End any active transmit (held key or latched lock) when audio goes away.
function endTxOnAudioLoss() {
  if (pttLock && setPttLock) setPttLock(false);
  else if (txActive) api("POST", "/api/ptt", { transmit: false, client: CLIENT_ID }).catch(() => {});
}
function teardownAudio() {
  if (audioGraceT) { clearTimeout(audioGraceT); audioGraceT = null; }
  if (audioPc) { try { audioPc.close(); } catch {} audioPc = null; }
  if (audioMic) { audioMic.getTracks().forEach(tr => tr.stop()); audioMic = null; }
  const a = $("#rx-audio"); if (a) a.srcObject = null;
  specStop();
}
function scheduleAudioReconnect() {
  if (audioReconnectT || !audioWant) return;
  const d = audioReconnectDelay;
  audioReconnectDelay = Math.min(audioReconnectDelay * 2, 4000);  // back off on repeated failures
  audioReconnectT = setTimeout(() => {
    audioReconnectT = null;
    if (audioWant && !audioPc) audioConnect();
  }, d);
}
// Unexpected drop (ICE failed/disconnected, negotiation error): tear the peer
// down and retry while the user still wants audio.
function audioDropped() {
  const was = audioWant;
  endTxOnAudioLoss();          // never keep transmitting without audio
  teardownAudio();
  updateAudioToggle();
  if (was) { toast("Audio lost — reconnecting…", "err"); scheduleAudioReconnect(); }
}
async function audioConnect() {
  specStart();
  audioWant = true;
  try { localStorage.setItem("tmv71.audioOn", "1"); } catch {}   // persist: auto-connect next launch
  const t = $("#audio-toggle");
  if (t) { t.disabled = true; t.textContent = "…"; }
  let mic;
  try {
    mic = await captureBuiltinMic();     // non-BT mic → headset stays on A2DP
  } catch (e) {
    // mic permission / device error — needs the user, so don't loop on it
    toast("Audio: " + e.message, "err"); audioDisconnect();
    if (t) t.disabled = false; return;
  }
  try {
    audioMic = mic;
    audioPc = new RTCPeerConnection();
    audioMic.getTracks().forEach(tr => audioPc.addTrack(tr, audioMic));
    specAttach("mic", audioMic);
    audioPc.addEventListener("track", e => {
      const st = e.streams[0] || new MediaStream([e.track]);
      $("#rx-audio").srcObject = st;
      specAttach("rx", st);
    });
    audioPc.addEventListener("connectionstatechange", () => {
      updateAudioToggle();
      if (!audioPc) return;
      const st = audioPc.connectionState;
      if (st === "connected") {
        audioReconnectDelay = 400;                       // healthy → reset backoff
        if (audioGraceT) { clearTimeout(audioGraceT); audioGraceT = null; }
      } else if (st === "failed" || st === "closed") {
        audioDropped();                                  // terminal → reconnect now
      } else if (st === "disconnected" && !audioGraceT) {
        // transient blip: give ICE a short moment to self-heal before tearing
        // down. If it recovers to "connected" the grace timer is cancelled above.
        audioGraceT = setTimeout(() => {
          audioGraceT = null;
          if (audioPc && audioPc.connectionState === "disconnected") audioDropped();
        }, 1200);
      }
    });
    const offer = await audioPc.createOffer({ offerToReceiveAudio: true });
    await audioPc.setLocalDescription(offer);
    await new Promise(res => {                       // non-trickle: gather ICE
      if (audioPc.iceGatheringState === "complete") return res();
      const h = () => { if (audioPc.iceGatheringState === "complete") { audioPc.removeEventListener("icegatheringstatechange", h); res(); } };
      audioPc.addEventListener("icegatheringstatechange", h);
      setTimeout(res, 1500);   // LAN host candidates gather fast; cap the wait short
    });
    const ans = await api("POST", "/api/webrtc/offer",
      { sdp: audioPc.localDescription.sdp, type: audioPc.localDescription.type, client: CLIENT_ID });
    await audioPc.setRemoteDescription(ans);
    toast("Audio connected", "ok");
  } catch (e) {
    // backend/negotiation failure: retry (e.g. service still coming back up)
    toast("Audio: " + e.message, "err"); audioDropped();
  }
  if (t) t.disabled = false;
  updateAudioToggle();
}
function audioDisconnect() {       // user-initiated: stop and don't reconnect
  audioWant = false;
  endTxOnAudioLoss();              // end PTT/PTT-LOCK when audio goes away
  try { localStorage.setItem("tmv71.audioOn", "0"); } catch {}
  audioReconnectDelay = 400;
  if (audioReconnectT) { clearTimeout(audioReconnectT); audioReconnectT = null; }
  teardownAudio();
  updateAudioToggle();
}
function setGainUi(key, val) {
  const sl = document.getElementById(key + "-gain");
  // whole-step sliders show no decimal — except below 1×, where the AGC may
  // sit while it holds a loud signal back: "0×" would read as silence
  const dec = (sl && Number(sl.step) >= 1 && Math.abs(Number(val)) >= 1) ? 0 : 1;
  const el = document.getElementById(key + "-gain-val");
  if (el) el.textContent = Number(val).toFixed(dec) + "×";
  if (sl) {
    const pct = (sl.value - sl.min) / (sl.max - sl.min) * 100;
    sl.style.setProperty("--gpct", pct + "%");
  }
}
// TX auto-gain on → the manual TX slider is overridden; grey + disable it.
function setTxAutoUi(on) {
  const sl = $("#tx-gain"); if (sl) sl.disabled = on;
  const lbl = sl && sl.closest(".acg"); if (lbl) lbl.classList.toggle("is-auto", on);
}
async function loadAudioDevices() {
  const sel = $("#audio-device"); if (!sel) return;
  let d;
  try { d = await api("GET", "/api/audio/devices"); } catch { return; }
  sel.innerHTML = (d.devices || []).map(x => `<option value="${x.name}">${x.name}</option>`).join("");
  const cur = (d.current || "").toLowerCase();
  const m = [...sel.options].find(o => o.value.toLowerCase().includes(cur) || cur.includes(o.value.toLowerCase()));
  if (m) sel.value = m.value;
  else if (d.current) {
    const o = document.createElement("option");
    o.value = d.current; o.textContent = d.current + " (current)";
    sel.appendChild(o); sel.value = d.current;
  }
  renderAudioDual(d);
}
// dual sound card (settings ▸ Audio): listen card on the speaker jack
function renderAudioDual(d) {
  const sw = $("#set-audio-dual"), sel = $("#audio-listen-device"); if (!sw || !sel) return;
  if (d.inputs) {
    const main = (d.current || "").toLowerCase();
    sel.replaceChildren(new Option("— choose —", ""), ...d.inputs
      .filter(x => !main || !x.name.toLowerCase().includes(main))
      .map(x => new Option(x.name, x.name)));
    const want = (d.listen_device || "").toLowerCase();
    const m = want && [...sel.options].find(o => o.value && o.value.toLowerCase().includes(want));
    if (m) sel.value = m.value;
    else if (d.listen_device) {
      const o = document.createElement("option");
      o.value = d.listen_device; o.textContent = d.listen_device + " (not found)";
      sel.appendChild(o); sel.value = d.listen_device;
    }
  }
  sw.checked = !!d.dual;
  paintDualOverrides(!!d.dual);
  const s = $("#audio-dual-status");
  if (s) s.textContent = !d.dual ? ""
    : d.listen_active ? "● listening through the second card"
    : d.listen_error ? `✗ second card: ${d.listen_error} — listening on the main card`
    : "… second card starting";
}
// Dual sound card: the speaker jack comes de-emphasised and squelched by the
// radio, so de-emphasis (+ τ) and the software squelch do not apply there —
// greyed out with a note; their values stay for a fallback to the main card.
function paintDualOverrides(dual) {
  ["#set-rx-deemph", "#deemph-us", "#set-rx-squelch"].forEach(sel => {
    const el = $(sel); if (!el) return;
    el.disabled = dual;
    el.closest(".mixer-field")?.classList.toggle("dual-off", dual);
  });
  $$(".dual-note").forEach(p => { p.hidden = !dual; });
}
async function setAudioDual(body) {
  try {
    const st = await api("POST", "/api/audio/dual", body);
    renderAudioDual(st);
    if (st.audio_band_lock) { const bl = $("#set-band-lock"); if (bl) bl.checked = true; }
    if (body.on === true) toast(st.listen_active ? "Dual sound card on" : "Dual sound card on — second card not delivering", st.listen_active ? "ok" : "err");
    else if (body.on === false) toast("Dual sound card off", "ok");
  } catch (err) { toast("Dual sound card: " + err.message, "err"); loadAudioDevices(); }
}
// USB sound-card mixer (settings ▸ Audio): a slider (+ on/off) per control
async function loadMixer() {
  const box = $("#mixer-list"); if (!box) return;
  let d;
  try { d = await api("GET", "/api/audio/mixer"); }
  catch { box.innerHTML = '<p class="pane-hint">Mixer unavailable.</p>'; return; }
  if (!d.controls || !d.controls.length) {
    box.innerHTML = '<p class="pane-hint">No mixer controls — this USB device has no software volume.</p>';
    return;
  }
  // Friendly labels for the radio audio path: a capture control (or a "Mic"
  // monitor) is the radio RX into the Pi; the main playback output
  // (PCM/Speaker/Headphone) drives the radio mic (TX).
  const TX_NAMES = new Set(["PCM", "Speaker", "Headphone", "Master"]);
  const RX_NAMES = new Set(["Mic", "Capture"]);
  const mxLabel = c => (c.kind === "capture" || RX_NAMES.has(c.name)) ? "RX"
                     : (TX_NAMES.has(c.name) ? "TX" : c.name);
  box.innerHTML = "";
  d.controls.forEach(c => {
    const row = document.createElement("div");
    row.className = "mixer-row";
    const label = mxLabel(c);
    row.innerHTML =
      `<span class="mx-name">${label} · ${c.kind}</span>` +
      `<input type="range" class="mx-slider" min="0" max="100" step="1" value="${c.percent ?? 0}">` +
      `<span class="mx-val">${c.percent ?? 0}%</span>` +
      (c.has_switch ? `<label class="mx-mute"><input type="checkbox" class="mx-sw" ${c.switch_on ? "checked" : ""}>on</label>` : "");
    const sl = row.querySelector(".mx-slider"), val = row.querySelector(".mx-val"),
          sw = row.querySelector(".mx-sw");
    sl.style.setProperty("--gpct", (c.percent ?? 0) + "%");
    // recommended-default marker on the tick: RX (capture) 85 %, TX (playback) 33 %
    if (label === "RX") sl.style.setProperty("--def-pct", "85%");
    else if (label === "TX") sl.style.setProperty("--def-pct", "33%");
    sl.addEventListener("input", () => {
      val.textContent = sl.value + "%";
      sl.style.setProperty("--gpct", sl.value + "%");
    });
    sl.addEventListener("change", async () => {
      try { await api("POST", "/api/audio/mixer", { name: c.name, percent: Number(sl.value) }); }
      catch (e) { toast("Mixer: " + e.message, "err"); }
    });
    if (sw) sw.addEventListener("change", async () => {
      try { await api("POST", "/api/audio/mixer", { name: c.name, switch_on: sw.checked }); }
      catch (e) { toast("Mixer: " + e.message, "err"); }
    });
    box.appendChild(row);
  });
}

function setMsUi(id, val) {
  const el = document.getElementById(id + "-val");
  if (el) el.textContent = Math.round(Number(val)) + " ms";
  const sl = document.getElementById(id);
  if (sl) sl.style.setProperty("--gpct",
    (sl.value - sl.min) / (sl.max - sl.min) * 100 + "%");
}

// The RX-A/RX-B segment has two meanings, and it has to say which one is in
// force: normally it moves the radio's external data band, but with audio
// channel switching disabled (Settings > Audio — a TNC owns the data
// connector) it moves nothing but the app's own listen band. So the label
// reads LISTEN instead of BAND, the segment goes dashed (the narrow panel drops
// the label, and then the dashes are all that is left to say it), and the
// tooltip spells it out.
function paintAudioChannelLock(st) {
  const on = !!st.audio_band_lock;
  const sw = $("#set-band-lock"); if (sw) sw.checked = on;
  const lbl = $("#audio-band-lbl");
  if (lbl) lbl.textContent = on ? "LISTEN" : "BAND";
  const seg = $("#audio-band-seg");
  if (!seg) return;
  seg.classList.toggle("locked", on);
  seg.title = on
    ? "Which VFO you are listening to. The radio's data band is left where it stands (Settings \u25b8 Audio), so this only tells the app — the software squelch, the S-meter and the callsign recognition follow it."
    : "Which VFO's received audio you hear (TX always goes via the radio's front mic input, so only the RX band matters)";
}

async function loadTones() {
  try {
    const s = await api("GET", "/api/audio/status");
    // ROGER toggle lives in the PTT panel; reflect its persisted state
    const rb = $("#btn-roger");
    if (rb) { rb.classList.toggle("on", !!s.roger_beep); rb.setAttribute("aria-pressed", String(!!s.roger_beep)); }
    const rbs = $("#set-roger"); if (rbs) rbs.checked = !!s.roger_beep;
    const tt = $("#set-testtone"); if (tt) tt.checked = !!s.test_tone;
    const lp = $("#set-tx-lowpass"); if (lp) lp.checked = !!s.tx_lowpass;
    const tc = $("#set-tx-comp"); if (tc) tc.checked = !!s.tx_comp;
    const pe = $("#set-tx-preemph"); if (pe) pe.checked = !!s.tx_preemph;
    const rlp = $("#set-rx-lowpass"); if (rlp) rlp.checked = !!s.rx_lowpass;
    const rhp = $("#set-rx-hp"); if (rhp && s.rx_hp_hz != null) rhp.value = String(s.rx_hp_hz);
    const rde = $("#set-rx-deemph"); if (rde) rde.checked = !!s.rx_deemph;
    const rsq = $("#set-rx-squelch"); if (rsq) rsq.checked = !!s.rx_squelch;
    if (s.rx_deemph_us != null) { const sl = $("#deemph-us"); if (sl) { sl.value = s.rx_deemph_us; setDeemphUi(s.rx_deemph_us); } }
    paintDualOverrides(!!s.dual);
    if (s.roger_beep_level != null) { const sl = $("#roger-level"); if (sl) { const v = Math.round(s.roger_beep_level * 1000); sl.value = v; setRogerUi(v); } }
    if (s.tx_buffer_ms != null) { const sl = $("#tx-buffer"); if (sl) sl.value = s.tx_buffer_ms; setMsUi("tx-buffer", s.tx_buffer_ms); }
    if (s.ptt_tail_ms != null) { const sl = $("#ptt-tail"); if (sl) sl.value = s.ptt_tail_ms; setMsUi("ptt-tail", s.ptt_tail_ms); }
    if (s.rx_buffer_ms != null) { const sl = $("#rx-buffer"); if (sl) sl.value = s.rx_buffer_ms; setMsUi("rx-buffer", s.rx_buffer_ms); }
  } catch { /* leave as-is */ }
}

function bindAudio() {
  const t = $("#audio-toggle"); if (!t) return;
  // only run the smooth-scroll graph loop while its canvas is actually on-screen
  const gcv = $("#level-graph");
  if (gcv && "IntersectionObserver" in window) {
    new IntersectionObserver(es => {
      graphOnScreen = es[0].isIntersecting;
      if (graphOnScreen && audioConnected()) startLevelLoop();
    }, { threshold: 0.01 }).observe(gcv);
  }
  $$("#audio-band-seg .sg").forEach(b => b.addEventListener("click", async () => {
    const band = Number(b.dataset.band);
    // the backend decides what this means: with the data band pinned it moves
    // the app's listen band only, otherwise it moves the radio's MU 38
    try { const st = await api("POST", "/api/data-band", { band }); render(st); }
    catch (err) { toast("Audio band: " + err.message, "err"); }
  }));
  // Pin the data band: for a station whose data connector belongs to a TNC and
  // whose Pi listens on the speaker jack, one write to MU 38 takes the TNC's
  // audio away. Server-side, so it holds for every browser and across restarts.
  $("#set-band-lock")?.addEventListener("change", async e => {
    const on = e.target.checked;
    try {
      render(await api("POST", "/api/audio/band-lock", { on }));
      toast(on ? "Audio channel switching off — the radio's data band stays put"
               : "Audio channel switching on — RX-A/RX-B moves the data band", "ok");
    } catch (err) {
      toast("Band lock: " + err.message, "err");
      e.target.checked = !on;
    }
  });
  $("#set-testtone")?.addEventListener("change", async e => {
    try {
      await api("POST", "/api/audio/tones", { test_tone: e.target.checked });
      toast(e.target.checked ? "Two-tone test ON — key PTT" : "Two-tone test off", e.target.checked ? "ok" : "");
    } catch (err) { toast("Test tone: " + err.message, "err"); e.target.checked = !e.target.checked; }
  });
  $("#audio-mictest")?.addEventListener("change", async e => {
    const on = e.target.checked;
    if (on && !audioConnected())
      toast("Connect audio first to test the mic", "");
    // mute the radio RX (noise) while testing; un-mute on switch-off so the
    // echo replay is audible
    micTestActive = on;
    { const a = $("#rx-audio"); if (a) a.muted = on || permMuted || sqMuted || selcallMuted; }
    // cap the test at 30 s — auto-switch off (which starts the replay)
    if (micTestTimer) { clearTimeout(micTestTimer); micTestTimer = null; }
    if (on) micTestTimer = setTimeout(() => {
      const cb = $("#audio-mictest");
      if (cb && cb.checked) { cb.checked = false; cb.dispatchEvent(new Event("change")); }
    }, 30000);
    try {
      const st = await api("POST", "/api/audio/tones", { mic_test: on, client: CLIENT_ID });
      toast(on ? "Mic test ON (max 30 s) — speak; switch off to hear it back"
               : (st && st.echo_busy ? "Replaying your mic test…" : "Mic test off"),
            on || (st && st.echo_busy) ? "ok" : "");
    } catch (err) {
      toast("Mic test: " + err.message, "err");
      e.target.checked = !on; micTestActive = !on;
      const a = $("#rx-audio"); if (a) a.muted = (!on) || permMuted || sqMuted || selcallMuted;
    }
  });
  $("#set-tx-lowpass")?.addEventListener("change", async e => {
    try {
      await api("POST", "/api/audio/tones", { tx_lowpass: e.target.checked });
      toast(e.target.checked ? "TX low-pass on" : "TX low-pass off", e.target.checked ? "ok" : "");
    } catch (err) { toast("TX low-pass: " + err.message, "err"); e.target.checked = !e.target.checked; }
  });
  // TX modulation stages — same pattern as the low-pass switch above
  [["#set-tx-comp", "tx_comp", "TX compressor"],
   ["#set-tx-preemph", "tx_preemph", "TX pre-emphasis"]].forEach(([sel, key, label]) => {
    $(sel)?.addEventListener("change", async e => {
      const on = e.target.checked;
      try {
        await api("POST", "/api/audio/tones", { [key]: on });
        toast(label + (on ? " on" : " off"), on ? "ok" : "");
      } catch (err) { toast(label + ": " + err.message, "err"); e.target.checked = !on; }
    });
  });
  $("#set-rx-lowpass")?.addEventListener("change", async e => {
    try {
      await api("POST", "/api/audio/tones", { rx_lowpass: e.target.checked });
      toast(e.target.checked ? "RX low-pass on" : "RX low-pass off", e.target.checked ? "ok" : "");
    } catch (err) { toast("RX low-pass: " + err.message, "err"); e.target.checked = !e.target.checked; }
  });
  $("#set-rx-hp")?.addEventListener("change", async e => {
    const hz = Number(e.target.value);
    try {
      await api("POST", "/api/audio/tones", { rx_hp_hz: hz });
      toast(hz ? `RX high-pass ${hz} Hz` : "RX high-pass off", hz ? "ok" : "");
    } catch (err) { toast("RX high-pass: " + err.message, "err"); }
  });
  $("#set-rx-deemph")?.addEventListener("change", async e => {
    try {
      await api("POST", "/api/audio/tones", { rx_deemph: e.target.checked });
      toast(e.target.checked ? "RX de-emphasis on" : "RX de-emphasis off", e.target.checked ? "ok" : "");
    } catch (err) { toast("RX de-emphasis: " + err.message, "err"); e.target.checked = !e.target.checked; }
  });
  $("#set-rx-squelch")?.addEventListener("change", async e => {
    try {
      await api("POST", "/api/audio/tones", { rx_squelch: e.target.checked });
      toast(e.target.checked ? "RX squelch on" : "RX squelch off", e.target.checked ? "ok" : "");
    } catch (err) { toast("RX squelch: " + err.message, "err"); e.target.checked = !e.target.checked; }
  });
  t.addEventListener("click", () => { (audioWant || audioPc) ? audioDisconnect() : audioConnect(); });

  $("#set-audio-dual")?.addEventListener("change", e =>
    setAudioDual({ on: e.target.checked, device: $("#audio-listen-device")?.value || "" }));
  $("#audio-listen-device")?.addEventListener("change", e => setAudioDual({ device: e.target.value }));
  $("#audio-device").addEventListener("change", async e => {
    try { await api("POST", "/api/audio/device", { device: e.target.value }); toast("Audio device switched", "ok"); }
    catch (err) { toast("Audio device: " + err.message, "err"); loadAudioDevices(); }
  });
  const mm = $("#mic-mode");
  if (mm) {
    mm.value = micMode();
    mm.addEventListener("change", () => {
      setMicMode(mm.value);
      toast(mm.value === "off" ? "Mic: processing off (Bluetooth-safe)"
                               : "Mic: browser default", "ok");
    });
  }
  ["rx", "tx", "data"].forEach(k => {
    const sl = document.getElementById(k + "-gain"); if (!sl) return;
    sl.addEventListener("input", () => setGainUi(k, sl.value));
    sl.addEventListener("change", async () => {
      const body = {}; body[k + "_gain"] = Number(sl.value);
      try { await api("POST", "/api/audio/gain", body); }
      catch (e) { toast("Gain: " + e.message, "err"); }
    });
  });
  const txAuto = $("#tx-auto");
  if (txAuto) {
    // apply this app's remembered TX AGC position (backend is shared/global, so
    // pushing it here makes this app's preference take effect on launch)
    const stored = localStorage.getItem(txAgcKey());
    if (stored !== null) {
      const on = stored === "1";
      txAuto.checked = on; setTxAutoUi(on);
      api("POST", "/api/audio/gain", { tx_auto_gain: on }).catch(() => {});
    }
    txAuto.addEventListener("change", async () => {
      setTxAutoUi(txAuto.checked);
      try { localStorage.setItem(txAgcKey(), txAuto.checked ? "1" : "0"); } catch {}
      try { await api("POST", "/api/audio/gain", { tx_auto_gain: txAuto.checked }); }
      catch (e) { toast("Auto gain: " + e.message, "err"); txAuto.checked = !txAuto.checked; setTxAutoUi(txAuto.checked); }
    });
  }
  [["tx-buffer", "tx_buffer_ms"], ["ptt-tail", "ptt_tail_ms"],
   ["rx-buffer", "rx_buffer_ms"]].forEach(([id, key]) => {
    const sl = document.getElementById(id); if (!sl) return;
    sl.addEventListener("input", () => setMsUi(id, sl.value));
    sl.addEventListener("change", async () => {
      const body = {}; body[key] = Number(sl.value);
      try { await api("POST", "/api/audio/buffer", body); }
      catch (e) { toast("Audio timing: " + e.message, "err"); }
    });
  });
  const du = $("#deemph-us");
  if (du) {
    du.addEventListener("input", () => setDeemphUi(du.value));
    du.addEventListener("change", async () => {
      try { await api("POST", "/api/audio/tones", { rx_deemph_us: Number(du.value) }); }
      catch (e) { toast("De-emphasis: " + e.message, "err"); }
    });
  }
  const rl = $("#roger-level");
  if (rl) {
    rl.addEventListener("input", () => setRogerUi(rl.value));
    rl.addEventListener("change", async () => {
      try { await api("POST", "/api/audio/tones", { roger_beep_level: Number(rl.value) / 1000 }); }
      catch (e) { toast("Roger level: " + e.message, "err"); }
    });
  }
  $("#set-roger")?.addEventListener("change", async e => {
    const on = e.target.checked;
    const rb = $("#btn-roger");
    if (rb) { rb.classList.toggle("on", on); rb.setAttribute("aria-pressed", String(on)); }
    try { await api("POST", "/api/audio/tones", { roger_beep: on }); }
    catch (err) { toast("Roger beep: " + err.message, "err"); e.target.checked = !on; }
  });
}
function setDeemphUi(val) {
  const el = $("#deemph-us-val"); if (el) el.textContent = Math.round(val) + " µs";
  const sl = $("#deemph-us");
  if (sl) sl.style.setProperty("--gpct", (sl.value - sl.min) / (sl.max - sl.min) * 100 + "%");
}
function setRogerUi(v) {                            // v = amplitude in per-mille (0..1000)
  const el = $("#roger-level-val"); if (el) el.textContent = (v / 10).toFixed(1) + " %";
  const sl = $("#roger-level");
  if (sl) sl.style.setProperty("--gpct", (sl.value - sl.min) / (sl.max - sl.min) * 100 + "%");
}

// ---- VFO live parameters (shift / bandwidth / CTCSS) ----------------------
function buildToneSelects() {
  $$(".tone-sel").forEach(sel => {
    sel.innerHTML = '<option value="">CTCSS off</option>' +
      CTCSS_TONES.map((h, i) => `<option value="${i + 1}">CTCSS ${h.toFixed(1)}</option>`).join("");
  });
  $$(".tone-tx-sel").forEach(sel => {
    sel.innerHTML = '<option value="">Tone off</option>' +
      CTCSS_TONES.map((h, i) => `<option value="${i + 1}">Tone ${h.toFixed(1)}</option>`).join("");
  });
}
async function sendVfo(band, fields) {
  try { await api("POST", "/api/vfo", { band, ...fields }); toast(`Band ${band ? "B" : "A"} updated`, "ok"); }
  catch (e) { toast("VFO: " + e.message, "err"); }
}
function updateVfoParams(b) {
  const p = document.querySelector(`.vfo-params[data-band="${b.band}"]`);
  if (!p) return;
  p.querySelectorAll(".shift-seg .sg").forEach(x =>
    x.classList.toggle("active", Number(x.dataset.shift) === b.shift));
  p.querySelectorAll(".bw-seg .sg").forEach(x =>
    x.classList.toggle("active", Number(x.dataset.mode) === b.fm_mode));
  const ts = p.querySelector(".tone-sel");
  if (ts && document.activeElement !== ts) {
    let v = "";
    if (b.ctcss_on && b.ctcss_hz) {
      const idx = CTCSS_TONES.findIndex(h => Math.abs(h - b.ctcss_hz) < 0.05);
      if (idx >= 0) v = String(idx + 1);
    }
    ts.value = v;
  }
  if (ts) ts.classList.toggle("active", !!ts.value);
  const tx = p.querySelector(".tone-tx-sel");
  if (tx && document.activeElement !== tx) {
    let v = "";
    if (b.tone_on && b.tone_hz) {
      const idx = CTCSS_TONES.findIndex(h => Math.abs(h - b.tone_hz) < 0.05);
      if (idx >= 0) v = String(idx + 1);
    }
    tx.value = v;
  }
  if (tx) tx.classList.toggle("active", !!tx.value);
  const off = p.querySelector(".offset-in");
  if (off && document.activeElement !== off) off.value = Math.round(b.offset / 1000);
}
function bindVfoParams() {
  buildToneSelects();
  $$(".shift-seg .sg").forEach(btn => btn.onclick = () =>
    sendVfo(Number(btn.closest(".vfo-params").dataset.band), { shift: Number(btn.dataset.shift) }));
  $$(".bw-seg .sg").forEach(btn => btn.onclick = () =>
    sendVfo(Number(btn.closest(".vfo-params").dataset.band), { fm_mode: Number(btn.dataset.mode) }));
  $$(".tone-sel").forEach(sel => sel.onchange = () => {
    sel.classList.toggle("active", !!sel.value);
    const band = Number(sel.closest(".vfo-params").dataset.band);
    sendVfo(band, sel.value
      ? { ctcss_on: true, ctcss_idx: Number(sel.value), tone_on: false, dcs_on: false }
      : { ctcss_on: false, tone_on: false, dcs_on: false });
  });
  // Tone (TX-only). Tone, CTCSS and DCS are mutually exclusive on the radio.
  $$(".tone-tx-sel").forEach(sel => sel.onchange = () => {
    sel.classList.toggle("active", !!sel.value);
    const band = Number(sel.closest(".vfo-params").dataset.band);
    sendVfo(band, sel.value
      ? { tone_on: true, tone_idx: Number(sel.value), ctcss_on: false, dcs_on: false }
      : { tone_on: false, ctcss_on: false, dcs_on: false });
  });
  $$(".offset-in").forEach(inp => {
    inp.addEventListener("input", () => { inp.value = inp.value.replace(/\D/g, ""); });
    inp.addEventListener("keydown", e => {
      if (e.key !== "Enter") return;
      const band = Number(inp.closest(".vfo-params").dataset.band);
      sendVfo(band, { offset: Number(inp.value || 0) * 1000 });
      inp.blur();
    });
  });
}

// ---- settings (tabbed: General / Info / Memory / DTMF) ----------------
function renderCallsign() {
  // render the cached value instantly, then refresh from the server (the
  // callsign is persisted server-side so it survives across browsers/devices).
  $("#callsign").textContent = callDisp(localStorage.getItem("tmv71.callsign") || "");
}

async function syncCallsign() {
  try {
    const cs = (await api("GET", "/api/callsign")).callsign || "";
    localStorage.setItem("tmv71.callsign", cs);
    $("#callsign").textContent = callDisp(cs);
  } catch { /* keep cached value if backend unreachable */ }
}

// Title-bar logo (stored server-side in a gitignored dir, never committed).
// Certificate download (settings): the same offer as on the power-off plate,
// and the same source — /api/cert reads what the backend is actually serving
// HTTPS with, so this needs no copy of the CA under frontend/ and is right
// again after a renewal. Hidden when there is nothing to install.
async function refreshCaLink() {
  const field = $("#cert-field"), link = $("#ca-download");
  if (!field || !link) return;
  let c = null;
  try { c = await api("GET", "/api/cert"); } catch {}
  field.hidden = !c?.available;
  if (!c?.available) return;
  link.href = apiUrl("/api/cert/download");
  link.textContent = c.kind === "ca" ? "Download CA certificate"
                                      : "Download certificate";
  link.title = `${c.filename} · ${c.subject} · valid to ${c.not_after}`
             + (c.names?.length ? `\nValid for: ${c.names.join(", ")}` : "");
  const mSubj = $("#cert-meta-subj"), mValid = $("#cert-meta-valid");
  if (mSubj) mSubj.textContent = c.subject || "";
  if (mValid) mValid.textContent = c.not_after ? ` · valid to ${c.not_after}` : "";
}

async function refreshLogo() {
  let has = false;
  try { has = (await api("GET", "/api/branding")).has_logo; } catch {}
  const src = has ? apiUrl(`/api/branding/logo?t=${Date.now()}`) : "";
  const img = $("#brand-logo"), mark = $("#brand-mark"), prev = $("#logo-preview");
  if (img) { img.hidden = !has; if (has) img.src = src; }
  if (mark) mark.hidden = has;          // the logo replaces the ▚ glyph
  if (prev) prev.innerHTML = has ? `<img src="${src}" alt="Logo">` : "";
}

// GPIO power switch (relay on the radio's DC line)
let powerState = null;
function refreshPowerUi() {
  const btn = $("#power-switch");
  if (!btn || !powerState) return;
  const avail = !!powerState.available, on = powerState.on;
  btn.classList.toggle("unavailable", !avail);
  btn.classList.toggle("on", avail && on === true);
  btn.classList.toggle("off", avail && on === false);
  // Dim the band panels while the radio is powered off (GPIO relay open).
  document.body.classList.toggle("radio-off", avail && on === false);
  // Radio off -> also drop audio and the HackRF (the backend stops them too;
  // this keeps the UI in sync). Idempotent: only acts when something is active.
  if (avail && on === false) {
    if (audioWant || audioPc) audioDisconnect();
    if (hrf.on) { hrf.on = false; updateHrfPower(); hrfSync(); }
  }
  // HamBird integration on: the radio is kept on for the HamBird server
  const hb = avail && !!powerState.hambird;
  btn.classList.toggle("hambird", hb);
  btn.title = (!avail ? "Set the GPIO pin in Settings"
    : on === true ? "Radio is ON — click to turn off"
    : on === false ? "Radio is OFF — click to turn on"
    : "Radio on/off (GPIO)") +
    (hb ? (on === false ? " · HamBird integration is on, but the radio is off: nothing is monitored"
                        : " · kept on for HamBird: auto power off on hold") : "");
  updateRadioHint();
}
async function refreshPower() {
  try { powerState = await api("GET", "/api/power-switch"); refreshPowerUi(); } catch {}
}
// After a GPIO power-on the radio needs a few seconds before it answers CAT.
// Wait until it's connected, then (re)label the M0-M9 quick keys — they're
// loaded once at startup, so otherwise they keep the dimmed "M<n>" placeholder
// that was read while the radio was still off.
// The radio's memory channel is captured/restored across power cycles by the
// backend (covers manual + auto power-off, shared across devices); here we just
// relabel the quick keys once CAT is back.
async function relabelQuickMemAfterBoot() {
  await new Promise(r => setTimeout(r, 1000));   // give it time before the first CAT query
  for (let i = 0; i < 15; i++) {
    let st;
    try { st = await api("GET", "/api/status"); } catch { st = null; }
    if (st?.connected) { await loadQuickMemNames(); return; }
    await new Promise(r => setTimeout(r, 2000));
  }
}
function bindPower() {
  $("#power-switch").addEventListener("click", async () => {
    if (!powerState?.available) {
      toast("Set the GPIO pin in Settings", "err");
      $("#open-settings").click();
      return;
    }
    const turnOff = powerState.on === true;
    if (turnOff && !await confirmDialog("Really turn off the radio?",
          { title: "Turn off radio", okText: "TURN OFF", danger: true })) return;
    try {
      powerState = await api("POST", "/api/power-switch", { on: !turnOff });
      refreshPowerUi();
      toast(powerState.on ? "Radio on" : "Radio off", "ok");
      if (powerState.on) relabelQuickMemAfterBoot();   // wait for CAT, then relabel
    } catch (e) { toast("Power: " + e.message, "err"); }
  });
}

let serialCfg = null;       // last-known {port, baud} from the backend

function switchTab(name) {
  $$(".tab").forEach(t => t.classList.toggle("active", t.dataset.tab === name));
  $$(".tab-pane").forEach(p => p.classList.toggle("active", p.dataset.pane === name));
  if (sysTimer) { clearInterval(sysTimer); sysTimer = null; }   // leaving hardware
  if (sysHistTimer) { clearInterval(sysHistTimer); sysHistTimer = null; }
  if (name === "info") loadInfo();
  if (name === "dtmf") loadDtmf();
  if (name === "audio") { loadAudioDevices(); loadMixer(); loadTones(); }
  if (name === "logging") loadLogConfig();
  if (name === "panels") renderPanelRows();
  if (name === "hardware") {
    loadSystem(); sysTimer = setInterval(loadSystem, 2000);
    loadSysHistory();                       // one sample a minute — poll to match
    sysHistTimer = setInterval(loadSysHistory, 60000);
  }
}

async function loadSerialConfig() {
  try {
    const c = await api("GET", "/api/serial-config");
    serialCfg = { port: c.port, baud: c.baud };
    $("#set-port").value = c.port || "";
    $("#port-list").innerHTML = (c.available || [])
      .map(p => `<option value="${p.device}">${p.description || ""}</option>`).join("");
    const sel = $("#set-baud");
    const bauds = c.bauds && c.bauds.length ? c.bauds : [57600];
    if (!bauds.includes(c.baud)) bauds.push(c.baud);
    sel.innerHTML = bauds.sort((a, b) => a - b).map(b => `<option value="${b}">${b}</option>`).join("");
    sel.value = String(c.baud);
  } catch { /* radio offline: leave the fields as entered */ }
}

async function loadInfo() {
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = (v ?? "") === "" ? "—" : v; };
  const yesno = v => v == null ? null : (v ? "yes" : "no");
  try {
    const i = await api("GET", "/api/info");
    set("inf-model", i.model); set("inf-serial", i.serial_number);
    set("inf-firmware", i.firmware);
    set("inf-market", i.market === "M" ? "M · EU" : i.market === "K" ? "K · US" : i.market);
    set("inf-crossband", yesno(i.crossband));
    set("inf-type", i.radio_type);
  } catch (e) { toast("Info: " + e.message, "err"); }
}

// ---- hardware tab (Raspberry Pi metrics, auto-refresh while open) ----
let sysTimer = null;
let sysHistTimer = null;
let sysHist = null;          // {ts, temp_c, load1, mem_used_mb, app_rss_mb}
let sysRangeH = 24;          // selected window in hours
let sysHover = -1;           // hovered sample index, -1 = none
const fmtBytes = n => {
  if (!n) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
};
const fmtUptime = s => {
  s = Math.floor(s); const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600),
    m = Math.floor(s % 3600 / 60);
  return (d ? `${d}d ` : "") + (d || h ? `${h}h ` : "") + `${m}m`;
};
async function loadSystem() {
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  let s;
  try { s = await api("GET", "/api/system"); }
  catch (e) { toast("System: " + e.message, "err"); return; }
  const pct = (u, t) => t ? ` (${Math.round(u / t * 100)}%)` : "";
  set("sys-model", s.model);
  set("sys-cpu", `${s.cpu_percent}% · ${s.cores} cores${s.freq_mhz ? " @ " + s.freq_mhz + " MHz" : ""}`);
  set("sys-load", (s.load || []).join("  ·  "));
  set("sys-temp", s.temp_c != null ? `${s.temp_c} °C` : "—");
  set("sys-mem", `${fmtBytes(s.mem_used)} / ${fmtBytes(s.mem_total)}${pct(s.mem_used, s.mem_total)}`);
  set("sys-swap", s.swap_total ? `${fmtBytes(s.swap_used)} / ${fmtBytes(s.swap_total)}${pct(s.swap_used, s.swap_total)}` : "none");
  set("sys-disk", `${fmtBytes(s.disk_used)} / ${fmtBytes(s.disk_total)}${pct(s.disk_used, s.disk_total)}`);
  // the backend's own footprint, next to the host's: "is the service growing?"
  // is a question host memory cannot answer
  set("sys-app", s.app_rss ? `${fmtBytes(s.app_rss)} · ${s.app_threads} threads` : "—");
  set("sys-uptime", fmtUptime(s.uptime_sec));
  // RX dropout counters of the audio path (since the service started)
  try {
    const a = await api("GET", "/api/audio/status");
    set("sys-audio-card", a.rx_overflows == null ? "—" :
      `${a.rx_overflows} overflows · ${a.out_underflows} underflows · ${a.cb_slow} slow (max ${a.cb_max_ms} ms)`);
    set("sys-audio-web", a.rx_gaps == null ? "—" :
      `${a.rx_gaps} gaps · ${a.rx_drops} drops · ${a.peers} listening`);
  } catch { /* audio status is optional here */ }
}

// ---- 24 h graph: temperature, load, memory ----
// Three panels rather than three lines in one frame: °C, load and MB share no
// scale, and a second y-axis is how a chart starts lying. One series each (the
// memory panel pairs host and service, which are both MB), a shared time axis.
async function loadSysHistory() {
  try { sysHist = await api("GET", "/api/system/history?hours=24"); }
  catch (e) { sysHist = null; }
  drawSysGraph();
}

const SYS_PANELS = [
  { key: "temp_c", title: "TEMPERATURE", slot: 1,
    fmt: v => `${v.toFixed(1)} °C`, min0: false },
  { key: "load1", title: "LOAD (1 MIN)", slot: 2,
    fmt: v => v.toFixed(2), min0: true },
  { key: "app_rss_mb", title: "MEMORY", slot: 0,
    fmt: v => `${v} MB`, min0: true, with: "mem_used_mb" },
];

// Validated categorical slots (dataviz palette, both modes checked against this
// panel's surface): 1 = blue, 2 = orange, 3 = aqua.
const SYS_HUES = {
  dark:  ["#3987e5", "#d95926", "#199e70"],
  light: ["#2a78d6", "#eb6834", "#1baf7a"],
};

function sysVar(name, fallback) {
  const v = getComputedStyle(document.body).getPropertyValue(name).trim();
  return v || fallback;
}

function sysNiceMax(v) {
  if (!(v > 0)) return 1;
  const mag = Math.pow(10, Math.floor(Math.log10(v)));
  for (const step of [1, 1.5, 2, 2.5, 3, 4, 5, 7.5, 10]) {
    if (v <= step * mag) return step * mag;
  }
  return 10 * mag;
}

function sysWindow() {
  // client-side slice: the whole day arrives in one request, so changing the
  // range must not cost another round trip
  if (!sysHist || !sysHist.n) return null;
  const cut = (sysHist.ts[sysHist.n - 1] || 0) - sysRangeH * 3600;
  let from = 0;
  while (from < sysHist.n && sysHist.ts[from] < cut) from++;
  return { from, n: sysHist.n - from };
}

function drawSysGraph() {
  const cv = $("#sys-canvas"); if (!cv) return;
  const dpr = window.devicePixelRatio || 1;
  // measure before every draw: a canvas sized while its pane was hidden comes
  // out 1x1 and nothing re-measures it (see drawScan)
  const r = cv.getBoundingClientRect();
  const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  const ctx = cv.getContext("2d"), W = cv.width, H = cv.height;
  const light = document.body.classList.contains("theme-light");
  const hues = light ? SYS_HUES.light : SYS_HUES.dark;
  const ink = sysVar("--text", "#c9d6df"), dim = sysVar("--text-dim", "#93a6b4");
  ctx.clearRect(0, 0, W, H);

  const win = sysWindow();
  if (!win || win.n < 2) {
    ctx.fillStyle = dim;
    ctx.font = `${11 * dpr}px ${sysVar("--font-ui", "sans-serif")}`;
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText(sysHist ? "collecting — one sample a minute" : "no history yet",
                 W / 2, H / 2);
    return;
  }

  const padL = 44 * dpr, padR = 10 * dpr, padT = 8 * dpr, padB = 18 * dpr;
  const gap = 10 * dpr;
  const plotW = W - padL - padR;
  const panelH = (H - padT - padB - gap * (SYS_PANELS.length - 1)) / SYS_PANELS.length;
  const t0 = sysHist.ts[win.from], t1 = sysHist.ts[sysHist.n - 1];
  const span = Math.max(1, t1 - t0);
  const xOf = t => padL + (t - t0) / span * plotW;

  SYS_PANELS.forEach((p, pi) => {
    const top = padT + pi * (panelH + gap), bot = top + panelH;
    const cols = [sysHist[p.key]].concat(p.with ? [sysHist[p.with]] : []);
    let hi = -Infinity, lo = Infinity;
    cols.forEach(col => {
      for (let i = win.from; i < sysHist.n; i++) {
        const v = col[i]; if (v == null) continue;
        if (v > hi) hi = v; if (v < lo) lo = v;
      }
    });
    if (!isFinite(hi)) { hi = 1; lo = 0; }
    let yMax, yMin;
    if (p.min0) { yMin = 0; yMax = sysNiceMax(hi) || 1; }
    else {        // temperature: a padded band reads better than 0-based
      const pad = Math.max(2, (hi - lo) * 0.25);
      yMin = Math.floor((lo - pad) / 5) * 5; yMax = Math.ceil((hi + pad) / 5) * 5;
    }
    const yOf = v => bot - (v - yMin) / Math.max(1e-9, yMax - yMin) * panelH;

    // recessive frame + grid
    ctx.strokeStyle = "rgba(127,140,150,0.12)"; ctx.lineWidth = 1 * dpr;
    for (let g = 0; g <= 2; g++) {
      const y = Math.round(top + panelH * g / 2) + 0.5;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
    }
    // y labels: just the two ends, in text ink — never the series colour
    ctx.fillStyle = dim; ctx.textAlign = "right"; ctx.textBaseline = "middle";
    ctx.font = `${9 * dpr}px ${sysVar("--font-mono", "monospace")}`;
    const lab = v => (p.key === "load1" ? v.toFixed(1) : String(Math.round(v)));
    ctx.fillText(lab(yMax), padL - 6 * dpr, top + 5 * dpr);
    ctx.fillText(lab(yMin), padL - 6 * dpr, bot - 5 * dpr);

    // the paired host series first, as a recessive area behind the line
    if (p.with) {
      ctx.beginPath(); ctx.moveTo(xOf(sysHist.ts[win.from]), bot);
      for (let i = win.from; i < sysHist.n; i++) {
        const v = sysHist[p.with][i]; if (v == null) continue;
        ctx.lineTo(xOf(sysHist.ts[i]), yOf(v));
      }
      ctx.lineTo(xOf(t1), bot); ctx.closePath();
      ctx.fillStyle = light ? "rgba(90,105,118,0.16)" : "rgba(147,166,180,0.18)";
      ctx.fill();
    }
    // the series itself: 2px line, no markers at this density
    ctx.strokeStyle = hues[p.slot]; ctx.lineWidth = 2 * dpr;
    ctx.lineJoin = "round"; ctx.beginPath();
    let pen = false;
    for (let i = win.from; i < sysHist.n; i++) {
      const v = sysHist[p.key][i];
      if (v == null) { pen = false; continue; }      // gap, not a jump to zero
      const x = xOf(sysHist.ts[i]), y = yOf(v);
      pen ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      pen = true;
    }
    ctx.stroke();

    // header: swatch + title, and the figures as text (the light-mode aqua sits
    // under 3:1 on this surface, so the values must be readable without it)
    const sw = 7 * dpr, hx = padL + 2 * dpr, hy = top + 9 * dpr;
    ctx.fillStyle = hues[p.slot];
    ctx.fillRect(hx, hy - sw / 2, sw, sw);
    ctx.textAlign = "left"; ctx.textBaseline = "middle";
    ctx.font = `${9 * dpr}px ${sysVar("--font-ui", "sans-serif")}`;
    ctx.fillStyle = dim;
    ctx.fillText(p.title, hx + sw + 5 * dpr, hy);
    const last = (col) => {
      for (let i = sysHist.n - 1; i >= win.from; i--) if (col[i] != null) return col[i];
      return null;
    };
    const now = last(sysHist[p.key]);
    let txt = now == null ? "—" : `${p.fmt(now)}   min ${p.fmt(lo)}   max ${p.fmt(hi)}`;
    if (p.with) {
      const hv = last(sysHist[p.with]);
      txt = `service ${now == null ? "—" : p.fmt(now)}   host ${hv == null ? "—" : p.fmt(hv)}`;
    }
    ctx.textAlign = "right"; ctx.fillStyle = ink;
    ctx.font = `${10 * dpr}px ${sysVar("--font-mono", "monospace")}`;
    ctx.fillText(txt, W - padR - 2 * dpr, hy);
  });

  // shared time axis, labelled under the bottom panel
  ctx.fillStyle = dim; ctx.textBaseline = "top"; ctx.textAlign = "center";
  ctx.font = `${9 * dpr}px ${sysVar("--font-mono", "monospace")}`;
  const ticks = Math.min(6, Math.max(2, Math.round(plotW / (70 * dpr))));
  for (let i = 0; i <= ticks; i++) {
    const t = t0 + span * i / ticks, x = xOf(t);
    const d = new Date(t * 1000);
    const s2 = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    ctx.textAlign = i === 0 ? "left" : (i === ticks ? "right" : "center");
    ctx.fillText(s2, x, H - padB + 4 * dpr);
  }

  // crosshair for the hovered sample
  if (sysHover >= win.from && sysHover < sysHist.n) {
    const x = Math.round(xOf(sysHist.ts[sysHover])) + 0.5;
    ctx.strokeStyle = light ? "rgba(27,39,49,0.35)" : "rgba(201,214,223,0.35)";
    ctx.lineWidth = 1 * dpr;
    ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, H - padB); ctx.stroke();
    SYS_PANELS.forEach((p, pi) => {
      const top = padT + pi * (panelH + gap), bot = top + panelH;
      const v = sysHist[p.key][sysHover]; if (v == null) return;
      let yMax, yMin, hi = -Infinity, lo = Infinity;
      const cols = [sysHist[p.key]].concat(p.with ? [sysHist[p.with]] : []);
      cols.forEach(col => { for (let i = win.from; i < sysHist.n; i++) {
        const q = col[i]; if (q == null) continue; if (q > hi) hi = q; if (q < lo) lo = q; } });
      if (p.min0) { yMin = 0; yMax = sysNiceMax(hi) || 1; }
      else { const pad = Math.max(2, (hi - lo) * 0.25);
             yMin = Math.floor((lo - pad) / 5) * 5; yMax = Math.ceil((hi + pad) / 5) * 5; }
      const y = bot - (v - yMin) / Math.max(1e-9, yMax - yMin) * panelH;
      ctx.beginPath(); ctx.arc(x, y, 3.2 * dpr, 0, Math.PI * 2);
      ctx.fillStyle = hues[p.slot]; ctx.fill();
      ctx.strokeStyle = sysVar("--panel-2", "#161e25"); ctx.lineWidth = 2 * dpr; ctx.stroke();
    });
  }
}

function sysGraphHover(ev) {
  const cv = $("#sys-canvas"), tip = $("#sys-tip");
  if (!cv || !tip) return;
  const win = sysWindow();
  if (!win || win.n < 2) return;
  const r = cv.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const padL = 44, padR = 10;
  const plotW = Math.max(1, r.width - padL - padR);
  const f = Math.min(1, Math.max(0, (ev.clientX - r.left - padL) / plotW));
  const t0 = sysHist.ts[win.from], t1 = sysHist.ts[sysHist.n - 1];
  const t = t0 + (t1 - t0) * f;
  let best = win.from, bd = Infinity;
  for (let i = win.from; i < sysHist.n; i++) {
    const d = Math.abs(sysHist.ts[i] - t);
    if (d < bd) { bd = d; best = i; }
  }
  sysHover = best;
  const d = new Date(sysHist.ts[best] * 1000);
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const tc = sysHist.temp_c[best], ld = sysHist.load1[best];
  tip.innerHTML = `<b>${hhmm}</b><br>`
    + `${tc == null ? "—" : tc.toFixed(1) + " °C"} &middot; load ${ld == null ? "—" : ld.toFixed(2)}<br>`
    + `service ${sysHist.app_rss_mb[best]} MB &middot; host ${sysHist.mem_used_mb[best]} MB`;
  tip.hidden = false;
  const x = padL + f * plotW;
  tip.style.left = `${Math.min(r.width - 10, Math.max(60, x))}px`;
  tip.style.top = `${Math.max(0, ev.clientY - r.top - 54)}px`;
  drawSysGraph();
}

function sysGraphLeave() {
  const tip = $("#sys-tip");
  if (tip) tip.hidden = true;
  sysHover = -1;
  drawSysGraph();
}

// ---- software update (git pull from GitHub) ----
async function loadUpdate() {
  const st = $("#update-status"), btn = $("#update-apply");
  if (!st) return;
  st.textContent = "checking…"; if (btn) btn.disabled = true;
  try {
    const u = await api("GET", "/api/update");
    if (!u.is_repo) { st.textContent = "not a git checkout"; return; }
    if (u.dirty) { st.textContent = `local changes present (${u.current}) — update blocked`; return; }
    if (u.behind > 0) {
      st.textContent = `${u.behind} update${u.behind > 1 ? "s" : ""} available · on ${u.current} (${u.branch})`;
      if (btn) { btn.disabled = false; btn.title = u.changes || ""; }
    } else {
      st.textContent = `up to date · ${u.current} (${u.branch})`;
    }
  } catch (e) { st.textContent = "check failed: " + e.message; }
}
async function applyUpdate() {
  const st = $("#update-status");
  if (!await confirmDialog("Pull the latest code from GitHub and restart the service?",
        { title: "Update & restart", okText: "UPDATE" })) return;
  st.textContent = "updating…";
  try {
    const r = await api("POST", "/api/update");
    if (r.ok) {
      toast("Updated — service restarting", "ok");
      st.textContent = "updated · service restarting…";
      setTimeout(() => location.reload(), 6000);
    } else {
      toast("Update failed", "err");
      st.textContent = (r.output || "update failed").slice(0, 200);
    }
  } catch (e) { toast("Update: " + e.message, "err"); st.textContent = "update failed: " + e.message; }
}

async function loadDtmf() {
  const list = $("#dtmf-list");
  let rows;
  try { rows = await api("GET", "/api/dtmf"); }
  catch (e) { list.innerHTML = `<p class="pane-hint">Error: ${e.message}</p>`; return; }
  list.innerHTML = "";
  rows.forEach(m => {
    const row = document.createElement("div");
    row.className = "dtmf-row";
    row.innerHTML =
      `<span class="dtmf-ch">${m.channel}</span>` +
      `<input maxlength="16" placeholder="—" aria-label="DTMF memory ${m.channel}">` +
      `<button class="dtmf-save" data-ch="${m.channel}">SAVE</button>`;
    const inp = row.querySelector("input"), btn = row.querySelector(".dtmf-save");
    inp.value = m.code || "";
    inp.addEventListener("input", () => {
      inp.value = inp.value.toUpperCase().replace(/[^0-9A-D*#]/g, "").slice(0, 16);
      btn.classList.add("dirty");
    });
    inp.addEventListener("keydown", e => { if (e.key === "Enter") btn.click(); });
    btn.addEventListener("click", async () => {
      try {
        await api("PUT", `/api/dtmf/${m.channel}`, { channel: m.channel, code: inp.value });
        btn.classList.remove("dirty");
        toast(`DTMF ${m.channel} saved`, "ok");
      } catch (e) { toast("DTMF: " + e.message, "err"); }
    });
    list.appendChild(row);
  });
}

// ---- HamBird integration (Settings > General) ------------------------------
let hambirdCfg = null;
function renderHambird(h) {
  hambirdCfg = h;
  $("#set-hambird-on").checked = !!h.enabled;
  let txt = "";
  if (h.enabled) {
    const parts = [h.clients ? "HamBird server connected" : "no HamBird server connected"];
    if (h.radio_on === false) parts.push("radio is off");
    else if (!h.asr_available) parts.push("callsign recognition not installed");
    else if (!h.asr_enabled) parts.push("callsign recognition is off");
    else parts.push("listening");
    if (h.auto_off_enabled) parts.push("auto power off on hold");
    txt = parts.join(" · ");
  }
  $("#hambird-status").textContent = txt;
}
async function loadHambird() {
  try { renderHambird(await api("GET", "/api/hambird")); }
  catch { hambirdCfg = null; $("#hambird-status").textContent = "status unavailable"; }
}

// ---- KISS TNC (Settings > General) ----------------------------------------
let kissCfg = null;
function renderKiss(k) {
  kissCfg = k;
  $("#set-kiss-on").checked = !!k.enabled;
  $("#set-kiss-tx").checked = !!k.allow_tx;
  $("#set-kiss-port").value = k.port ?? 8001;
  $("#set-kiss-band").value = String(k.tx_band ?? -1);
  let txt;
  if (!k.enabled) txt = "";          // the switch already says so
  else if (k.error) txt = "not listening — " + k.error;
  else {
    const cl = (k.clients || []).map(c => c.addr.replace(/:\d+$/, "")).join(", ");
    txt = `listening on port ${k.port} · ` + (cl ? `connected: ${cl}` : "no client") +
      ` · ${k.rx} received · ${k.tx} sent` + (k.dropped ? ` · ${k.dropped} not sent` : "");
  }
  $("#kiss-status").textContent = txt;
}
async function loadKiss() {
  try { renderKiss(await api("GET", "/api/kiss")); }
  catch { kissCfg = null; $("#kiss-status").textContent = "status unavailable"; }
}

function bindSettings() {
  $("#open-settings").addEventListener("click", async () => {
    $("#set-apiurl").value = apiBase();
    $("#set-callsign").value = localStorage.getItem("tmv71.callsign") || "";
    try {
      const c = await api("GET", "/api/callsign");   // callsign and locator
      if (c.callsign !== undefined) $("#set-callsign").value = c.callsign;
      if (c.locator != null) $("#set-locator").value = c.locator;
      if (c.region) { $("#set-region").value = c.region; lastRegion = c.region; }
    } catch { /* fall back to the cached callsign */ }
    $("#set-gpio").value = powerState?.pin ?? "";
    $("#set-apo-on").checked = !!powerState?.auto_off_enabled;
    $("#set-apo-sec").value = powerState?.auto_off_seconds ?? 60;
    loadKiss();
    loadHambird();
    switchTab("general");
    loadSerialConfig();
    refreshLogo();
    refreshCaLink();
    $("#settings").classList.add("open");
  });

  // logo: upload / Kenwood download / remove
  $("#logo-file").addEventListener("change", async e => {
    const f = e.target.files[0]; if (!f) return;
    const fd = new FormData(); fd.append("file", f);
    try {
      const r = await fetch(apiUrl("/api/branding/logo"), { method: "POST", body: fd });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.status);
      await refreshLogo(); toast("Logo set", "ok");
    } catch (err) { toast("Logo upload: " + err.message, "err"); }
    e.target.value = "";
  });
  $("#logo-kenwood").addEventListener("click", async () => {
    try { await api("POST", "/api/branding/logo/kenwood"); await refreshLogo(); toast("Kenwood logo loaded", "ok"); }
    catch (e) { toast("Kenwood logo: " + e.message, "err"); }
  });
  $("#logo-remove").addEventListener("click", async () => {
    try { await api("DELETE", "/api/branding/logo"); await refreshLogo(); toast("Logo removed", "ok"); }
    catch (e) { toast("Entfernen: " + e.message, "err"); }
  });
  const close = () => {
    if (sysTimer) { clearInterval(sysTimer); sysTimer = null; }
    if (sysHistTimer) { clearInterval(sysHistTimer); sysHistTimer = null; }
    $("#settings").classList.remove("open");
  };
  // every settings tab ends in the same bar; its CLOSE carries .set-close
  $$("#settings .set-close").forEach(b => b.addEventListener("click", close));
  $("#set-panels-all")?.addEventListener("click", () => {
    if (!panelsOff.size) { toast("Every panel is already shown", "ok"); return; }
    [...panelsOff].forEach(k => setPanelHidden(k, false));   // copy: the set shrinks
    renderPanelRows();
    toast("All panels shown", "ok");
  });
  $("#set-close").addEventListener("click", close);
  $("#settings").addEventListener("click", e => { if (e.target.id === "settings") close(); });
  $$(".tab").forEach(t => t.addEventListener("click", () => switchTab(t.dataset.tab)));
  $("#info-refresh").addEventListener("click", loadInfo);
  $("#sys-refresh")?.addEventListener("click", () => { loadSystem(); loadSysHistory(); });
  $$(".sys-range-btn").forEach(b => b.addEventListener("click", () => {
    sysRangeH = Number(b.dataset.hours) || 24;
    $$(".sys-range-btn").forEach(o => o.classList.toggle("is-on", o === b));
    const cap = $("#sys-graph-cap");
    if (cap) cap.textContent = sysRangeH === 1 ? "Last hour" : `Last ${sysRangeH} hours`;
    sysHover = -1; drawSysGraph();
  }));
  const sysCv = $("#sys-canvas");
  if (sysCv) {
    sysCv.addEventListener("pointermove", sysGraphHover);
    sysCv.addEventListener("pointerleave", sysGraphLeave);
  }
  window.addEventListener("resize", () => { if (sysHist) drawSysGraph(); });
  $("#update-check")?.addEventListener("click", loadUpdate);
  $("#update-apply")?.addEventListener("click", applyUpdate);
  window.addEventListener("keydown", e => { if (e.key === "Escape") close(); });

  $("#set-save").addEventListener("click", async () => {
    // API backend URL is a per-browser client setting. Changing which server
    // we talk to means re-establishing the WS / WebRTC / polling, so persist
    // it and reload rather than trying to live-migrate every connection.
    const apiRaw = $("#set-apiurl").value.trim().replace(/\/+$/, "");
    if (apiRaw !== apiBase()) {
      if (apiRaw) localStorage.setItem("tmv71.apiBase", apiRaw);
      else localStorage.removeItem("tmv71.apiBase");
      toast(apiRaw ? `Backend → ${apiRaw}` : "Backend → this server", "ok");
      setTimeout(() => location.reload(), 600);
      return;
    }
    const cs = $("#set-callsign").value.trim().toUpperCase();
    const loc = ($("#set-locator")?.value || "").trim().toUpperCase();
    const reg = $("#set-region")?.value || "de";
    localStorage.setItem("tmv71.callsign", cs);
    // the region reloads the speech model and the register, so it is worth
    // saying so — the switch takes a moment and changes what the ASR accepts
    const regChanged = reg !== lastRegion;
    try {
      await api("POST", "/api/callsign", { callsign: cs, locator: loc, region: reg });
      if (regChanged) {
        lastRegion = reg;
        toast(reg === "us" ? "Region → United States (FCC)"
                           : "Region → Germany (BNetzA)", "ok");
      }
    }
    catch (e) { toast("Callsign/locator: " + e.message, "err"); }
    renderCallsign();
    // GPIO power pin (server-side, persisted)
    const gpioRaw = $("#set-gpio").value.trim();
    const gpioPin = gpioRaw === "" ? null : Number(gpioRaw);
    if (gpioPin !== (powerState?.pin ?? null)) {
      try { powerState = await api("POST", "/api/gpio-config", { pin: gpioPin }); refreshPowerUi(); }
      catch (e) { toast("GPIO: " + e.message, "err"); }
    }
    // Auto-Power-Off (server-side timer)
    const apoOn = $("#set-apo-on").checked;
    const apoSec = Math.max(10, Number($("#set-apo-sec").value) || 60);
    if (apoOn !== !!(powerState?.auto_off_enabled) || apoSec !== (powerState?.auto_off_seconds ?? 60)) {
      try { powerState = await api("POST", "/api/auto-power-off", { enabled: apoOn, seconds: apoSec }); }
      catch (e) { toast("Auto power off: " + e.message, "err"); }
    }
    // HamBird integration (server-side, persisted)
    if (hambirdCfg && $("#set-hambird-on").checked !== hambirdCfg.enabled) {
      try { renderHambird(await api("POST", "/api/hambird", { enabled: $("#set-hambird-on").checked })); }
      catch (e) { toast("HamBird: " + e.message, "err"); }
      refreshPower();                    // the power button carries the HamBird mark
    }
    // KISS TNC (server-side, persisted)
    if (kissCfg) {
      const kOn = $("#set-kiss-on").checked, kTx = $("#set-kiss-tx").checked;
      const kPort = Number($("#set-kiss-port").value) || 8001;
      const kBand = Number($("#set-kiss-band").value);
      if (kOn !== kissCfg.enabled || kTx !== kissCfg.allow_tx || kPort !== kissCfg.port ||
          kBand !== (kissCfg.tx_band ?? -1)) {
        try { renderKiss(await api("POST", "/api/kiss", { enabled: kOn, port: kPort, allow_tx: kTx, tx_band: kBand })); }
        catch (e) { toast("KISS: " + e.message, "err"); }
      }
    }
    const port = $("#set-port").value.trim();
    const baud = Number($("#set-baud").value);
    if (serialCfg && port && (port !== serialCfg.port || baud !== serialCfg.baud)) {
      try {
        const r = await api("POST", "/api/serial-config", { port, baud });
        serialCfg = { port, baud };
        toast(r.connected ? `Connected: ${r.model || port}`
                          : `Port ${port} set — no response`, r.connected ? "ok" : "err");
      } catch (e) { toast("Port: " + e.message, "err"); }
    } else {
      toast("Settings saved", "ok");
    }
  });
}

// ---- clock ----------------------------------------------------------------
function tickClock() {
  const d = new Date();
  $("#clock").textContent = d.toLocaleTimeString("de-DE", { hour12: false }) + " UTC" +
    (d.getTimezoneOffset() <= 0 ? "+" : "−") + Math.abs(d.getTimezoneOffset() / 60);
}

// When Band A sits in the air band, the quick-memory keys switch from M0–M9 to
// M50–M66 (a dedicated bank of air-band presets). Re-label only when the base
// actually changes, so the live status stream doesn't trigger constant fetches.
function updateMemBase(st) {
  const b0 = (st.bands || [])[0];
  const inAir = !!b0 && b0.rx_freq >= 118e6 && b0.rx_freq <= 137e6;
  // The air band is receive-only: flag it, badge the panel, and let CSS border
  // the M-keys in Band A's colour while disabling PTT/DTMF/side keys.
  airbandRx = inAir;
  document.body.classList.toggle("airband", inAir);
  const base = inAir ? 50 : 0;
  if (base === memBase) return;
  memBase = base;
  loadQuickMemNames();
}

// ---- quick keys: memory recall (M0-M16 / M50-M66 in air band) + DTMF --------
const QMEM_COUNT = 17;   // M0–M16 (10 in the left column, 7 in the right)
const QMEM_LEFT = 10;
const QDTMF_COUNT = 3;   // DTMF 0–2

function bindQuickKeys() {
  const mem = $("#quick-mem"), mem2 = $("#quick-mem2"), dt = $("#quick-dtmf");
  if (!mem || !dt) return;
  for (let n = 0; n < QMEM_COUNT; n++) {
    const m = document.createElement("button");
    m.className = "qbtn qmem empty"; m.dataset.ch = n; m.textContent = "M" + n;
    m.title = `Recall memory ${n} to the CTRL band`;
    m.addEventListener("click", async () => {
      const ch = memBase + n;
      const band = memBase ? 0 : (last?.control_band ?? 0);  // air-band presets → Band A
      try { await api("POST", "/api/recall", { band, channel: ch }); toast(`Memory ${ch} → Band ${band ? "B" : "A"}`, "ok"); }
      catch (e) { toast("M" + ch + ": " + e.message, "err"); }
    });
    (n < QMEM_LEFT ? mem : (mem2 || mem)).appendChild(m);
  }
  for (let n = 0; n < QDTMF_COUNT; n++) {
    const d = document.createElement("button");
    d.className = "qbtn qdtmf"; d.textContent = "DTMF" + n;
    d.title = `Send DTMF memory ${n} (DT, transmitter is keyed briefly)`;
    d.addEventListener("click", async () => {
      if (d.classList.contains("sending")) return;
      d.classList.add("sending");
      try {
        const r = await api("POST", `/api/dtmf/${n}/send`);
        toast(r.sent ? `DTMF ${n} sent: ${r.sent}` : `DTMF ${n} is empty`, r.sent ? "ok" : "err");
      } catch (e) { toast("DTMF " + n + ": " + e.message, "err"); }
      finally { d.classList.remove("sending"); }
    });
    dt.appendChild(d);
  }
  loadQuickMemNames();
}

// Make the quick-memory key whose channel is loaded on the active CTRL VFO glow.
// Only the control band counts (mode === 1 → memory_channel); match it against
// the visible bank (memBase+0 … memBase+9).
function highlightActiveMem(st = last) {
  const cb = (st?.bands || []).find(b => b.band === (st?.control_band ?? 0));
  const active = (cb && cb.mode === 1) ? cb.memory_channel : null;
  $$(".qbtn.qmem").forEach(b =>
    b.classList.toggle("active", active != null && memBase + Number(b.dataset.ch) === active));
}

// Label the quick keys with the stored memory name for the current bank
// (channels memBase+0 … memBase+9), or keep the "M<ch>" placeholder (dimmed)
// when the channel is empty — width stays fixed.
async function loadQuickMemNames() {
  const base = memBase;          // capture: memBase can change while the fetch is in flight
  let rows;
  try { rows = await api("GET", `/api/memories?start=${base}&end=${base + QMEM_COUNT - 1}`); }
  catch { return; }
  // A newer call for a different bank superseded us (e.g. base 0 fetched at boot
  // resolving after we've switched to the air-band M50 bank) — don't clobber it.
  if (base !== memBase) return;
  const byCh = {}; rows.forEach(r => { byCh[r.channel] = r; });
  $$(".qbtn.qmem").forEach(b => {
    const ch = base + Number(b.dataset.ch), m = byCh[ch];
    const name = (m && m.name && m.name.trim()) ? m.name.trim() : "";
    b.textContent = name || ("M" + ch);
    b.classList.toggle("empty", !name);
    b.title = name ? `Recall M${ch} · ${name}` : `Memory ${ch} (empty)`;
  });
  highlightActiveMem();
}

// ---- band scan (spectrum + waterfall) -------------------------------------
let scanBand = null, scanRunning = false, scanTimer = null, scanMeta = null;
const scanSweeps = [];                 // completed sweeps (newest first), each = normalized levels
let scanPoints = [];                   // live points of the current/last sweep
let lastWfSweep = -1;                  // last sweep id pushed to the waterfall (repeat mode)

// shape scanMeta from a /api/scan response (frequency sweep or memory bank)
function scanMetaFrom(s) {
  return s.kind === "mem"
    ? { kind: "mem", total: s.total || 0, ch_start: s.ch_start, ch_end: s.ch_end }
    : { kind: "freq", total: s.total, start_hz: s.start_hz, end_hz: s.end_hz, step_hz: s.step_hz };
}
// NF window: noise floor … strong signal. Higher NF level = stronger occupancy.
const SCAN_FLOOR = -45, SCAN_TOP = -10;
const scanNorm = db => Math.max(0, Math.min(1, (db - SCAN_FLOOR) / (SCAN_TOP - SCAN_FLOOR)));
const scanLevel = p => scanNorm(p.db);

// Heat ramp low→high → cyan → amber → red. The bottom of the ramp used to be
// rgb(12,18,24) against a graph background of rgb(10,16,21): three units apart,
// which made a swept but quiet band indistinguishable from a waterfall that was
// never drawn — the panel looked broken when it was merely reporting silence.
// Both floors now sit clear of their background, so "scanned, nothing heard"
// reads as a dim band and only an empty history stays blank.
const SCAN_PAL_DARK  = [[26,38,48],[16,72,76],[63,224,208],[255,178,62],[255,70,58]];
const SCAN_PAL_LIGHT = [[206,214,221],[120,200,205],[34,165,170],[240,158,48],[222,52,42]];
function scanHeat(t) {
  t = Math.max(0, Math.min(1, t));
  const s = document.body.classList.contains("theme-light") ? SCAN_PAL_LIGHT : SCAN_PAL_DARK;
  const x = t * (s.length - 1), i = Math.floor(x), f = x - i;
  const a = s[i], b = s[Math.min(i + 1, s.length - 1)];
  return `rgb(${Math.round(a[0]+(b[0]-a[0])*f)},${Math.round(a[1]+(b[1]-a[1])*f)},${Math.round(a[2]+(b[2]-a[2])*f)})`;
}

function sizeScanCanvas() {
  const cv = $("#scan-canvas"); if (!cv) return;
  const r = cv.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  cv.width = Math.max(1, Math.round(r.width * dpr));
  cv.height = Math.max(1, Math.round(r.height * dpr));
  drawScan();
}

function drawScan() {
  const cv = $("#scan-canvas"); if (!cv) return;
  const dpr = window.devicePixelRatio || 1;
  // Match the bitmap to the box before every draw. A canvas measured while its
  // panel was collapsed comes out 1x1, and nothing then re-measured it: the
  // scan ran, the data arrived, and the graph stayed empty because everything
  // was being painted into a single pixel. Cheap to check, impossible to get
  // wrong again — whatever made the panel visible, the next frame fits.
  const r = cv.getBoundingClientRect();
  const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  const ctx = cv.getContext("2d"), W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H);
  // give the waterfall more room so several history rows are visible
  const specH = Math.round(H * 0.6), wfH = H - specH;
  const total = (scanMeta && scanMeta.total) ? scanMeta.total : (scanPoints.length || 1);
  // per-column slot; cap the drawn width so a handful of channels don't blow up
  // into giant bars — keep them at a normal size, centred in their slot.
  const slot = W / total, maxBar = 18 * dpr;
  // spectrum grid
  ctx.strokeStyle = "rgba(127,140,150,0.12)"; ctx.lineWidth = 1;
  for (let g = 1; g < 3; g++) { const y = Math.round(specH * g / 3) + 0.5; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }
  // spectrum bars (current sweep)
  if (scanPoints.length) {
    const barW = Math.max(1, Math.min(slot - 0.4, maxBar));
    scanPoints.forEach((p, i) => {
      const v = scanLevel(p), h = v * (specH - 4);
      ctx.fillStyle = scanHeat(v);
      ctx.fillRect(i * slot + (slot - barW) / 2, specH - h, barW, h);
    });
  }
  // separator
  ctx.strokeStyle = "rgba(127,140,150,0.28)"; ctx.beginPath(); ctx.moveTo(0, specH + 0.5); ctx.lineTo(W, specH + 0.5); ctx.stroke();
  // waterfall (completed sweeps, newest just under the separator)
  if (scanSweeps.length && total) {
    const rowH = Math.max(4, Math.round(5 * dpr)), maxRows = Math.floor(wfH / rowH);
    const cellW = Math.max(1, Math.min(slot + 0.4, maxBar));
    for (let r = 0; r < Math.min(scanSweeps.length, maxRows); r++) {
      const sweep = scanSweeps[r], y = specH + 1 + r * rowH;
      for (let i = 0; i < sweep.length; i++) { ctx.fillStyle = scanHeat(sweep[i]); ctx.fillRect(i * slot + (slot - cellW) / 2, y, cellW, rowH); }
    }
  }
}

function setScanAxis() {
  if (!scanMeta) return;
  if (scanMeta.kind === "mem") {
    $("#scan-f0").textContent = "M" + (scanMeta.ch_start ?? 0);
    $("#scan-fc").textContent = "memory bank";
    $("#scan-f1").textContent = "M" + (scanMeta.ch_end ?? 99);
    return;
  }
  const mhz = h => (h / 1e6).toFixed(3);
  $("#scan-f0").textContent = mhz(scanMeta.start_hz);
  $("#scan-fc").textContent = mhz((scanMeta.start_hz + scanMeta.end_hz) / 2);
  $("#scan-f1").textContent = mhz(scanMeta.end_hz);
}

function updateScanUi() {
  $$(".scan-band").forEach(x => {
    x.classList.toggle("active", x.dataset.band === scanBand);
    x.classList.toggle("running", scanRunning && x.dataset.band === scanBand);
  });
}

// Clear the graph: spectrum + waterfall history (leaves any running scan to
// repopulate it on the next sweep).
function clearScan() {
  scanPoints = []; scanSweeps.length = 0; lastWfSweep = -1;
  drawScan();
  if (!scanRunning) $("#scan-prog").textContent = "ready";
}

// Pressing a band button starts its scan; pressing again (while running) stops.
function onScanBand(b) {
  if (scanRunning) { stopScan(); return; }
  scanBand = b; startScan();
}

async function startScan(overwrite = false) {
  if (!scanBand || scanRunning) return;
  try {
    const s = await api("POST", "/api/scan/start", { band: scanBand, overwrite });
    // The air band is swept by recalling memories, so its grid has to be in
    // them. When it is not, the backend reports back instead of starting: 760
    // stored channels are about to be replaced, and that is the operator's
    // call, not ours. Asked once — afterwards the grid is there and the
    // question does not come back.
    if (s.needs_overwrite) {
      const ok = await confirmDialog(
        `The air-band scan is tuned by recalling memory channels, so it needs its `
        + `own grid in memories ${s.mem_start}–${s.mem_end}. Writing it replaces `
        + `whatever those ${s.total} channels hold now. Everything below it stays `
        + `as it is — the quick keys and the 0–199 the memory scan sweeps — as do `
        + `960–996 and the reserved 997–999. Writing takes a minute or two; `
        + `later scans reuse the grid and write nothing.`,
        { title: "Overwrite memories " + s.mem_start + "–" + s.mem_end + "?",
          okText: "OVERWRITE", danger: true });
      if (!ok) { $("#scan-prog").textContent = "ready"; return; }
      return startScan(true);
    }
    scanMeta = scanMetaFrom(s);
    scanPoints = []; scanSweeps.length = 0; lastWfSweep = -1; setScanAxis();
    scanRunning = true; updateScanUi();
    pollScan();
  } catch (e) { toast("Scan: " + e.message, "err"); }
}

async function stopScan() { try { await api("POST", "/api/scan/stop"); } catch {} }

async function pollScan() {
  let s;
  try { s = await api("GET", "/api/scan"); }
  catch { scanTimer = setTimeout(pollScan, 600); return; }
  if (!scanMeta && (s.total || s.kind)) { scanMeta = scanMetaFrom(s); setScanAxis(); }
  if (scanMeta && s.total) scanMeta.total = s.total;   // mem total grows after sweep 1
  scanPoints = s.points || [];
  // while repeating, push one waterfall row per completed sweep
  if (s.running && s.total && s.index >= s.total && s.sweep && s.sweep !== lastWfSweep && scanPoints.length) {
    scanSweeps.unshift(scanPoints.map(scanLevel));
    if (scanSweeps.length > 60) scanSweeps.pop();
    lastWfSweep = s.sweep;
  }
  drawScan();
  const lp = scanPoints.length ? scanPoints[scanPoints.length - 1] : null;
  const lastTxt = lp ? (lp.ch != null ? `M${lp.ch} · ${fmtMHz(lp.f)} MHz` : `${fmtMHz(lp.f)} MHz`) : "";
  // the air band writes its grid into memory on the very first run; without
  // saying so the panel just sits at 0/760 for a minute and looks stuck
  const pre = s.running && s.phase === "preload"
    ? `preparing memories ${s.mem_start}–${s.mem_end} · ${s.index}/${s.total}` : "";
  $("#scan-prog").textContent = pre ? pre : s.running
    ? `running · ${s.index}/${s.total} · ${lastTxt}`
    : s.error ? "Error: " + s.error
    : s.done ? `done · ${s.total} channels` : "ready";
  if (s.running) { scanTimer = setTimeout(pollScan, 400); return; }
  // sweep ended (stopped/done/error) → add the final partial sweep as a row
  if (scanPoints.length && lastWfSweep !== (s.sweep || 0)) {
    scanSweeps.unshift(scanPoints.map(scanLevel));
    if (scanSweeps.length > 60) scanSweeps.pop();
  }
  // clear selection so the band button returns to its normal state.
  scanRunning = false; scanBand = null; updateScanUi(); drawScan();
}

// map a pointer X (client px) to the nearest scanned channel under it
function scanFreqAtX(clientX) {
  if (!scanMeta) return null;
  const cv = $("#scan-canvas"); if (!cv) return null;
  const r = cv.getBoundingClientRect();
  let frac = (clientX - r.left) / r.width;
  frac = Math.max(0, Math.min(1, frac));
  const total = scanMeta.total || 1;
  const idx = Math.max(0, Math.min(total - 1, Math.round(frac * (total - 1))));
  const p = scanPoints[idx];
  const freq = p ? p.f : (scanMeta.start_hz != null ? scanMeta.start_hz + idx * scanMeta.step_hz : 0);
  return { idx, freq, p, xCss: frac * r.width, gw: r.width };
}

function bindScan() {
  $$(".scan-band").forEach(b => b.addEventListener("click", () => onScanBand(b.dataset.band)));
  $("#scan-clear")?.addEventListener("click", clearScan);
  sizeScanCanvas();
  window.addEventListener("resize", sizeScanCanvas);
  // hover readout
  const cv = $("#scan-canvas"), cur = $("#scan-cur"), tip = $("#scan-tip");
  if (cv) {
    cv.addEventListener("mousemove", e => {
      const info = scanFreqAtX(e.clientX);
      if (!info) { cur.hidden = true; tip.hidden = true; return; }
      cur.hidden = false; cur.style.left = info.xCss + "px";
      const occ = info.p ? Math.round(scanNorm(info.p.db) * 100) + "%" : "—";
      tip.hidden = false;
      const fTxt = info.freq ? `${(info.freq / 1e6).toFixed(4)} MHz · ` : "";
      tip.textContent = (info.p && info.p.ch != null ? `M${info.p.ch} · ` : "") + `${fTxt}${occ}`;
      tip.style.left = Math.max(34, Math.min(info.gw - 34, info.xCss)) + "px";
    });
    cv.addEventListener("mouseleave", () => { cur.hidden = true; tip.hidden = true; });
    // double-click tunes the control VFO to the channel under the cursor
    cv.addEventListener("dblclick", e => {
      const info = scanFreqAtX(e.clientX);
      if (!info) return;
      setFreqHz(last?.control_band ?? 0, info.freq);
    });
  }
  // resume if a scan is already running server-side (e.g. after a page reload)
  api("GET", "/api/scan").then(s => {
    if (s && s.running) {
      scanBand = s.band;
      scanMeta = scanMetaFrom(s); lastWfSweep = -1;
      setScanAxis(); scanRunning = true; updateScanUi(); pollScan();
    }
  }).catch(() => {});
}

// ---- collapsible panels ----------------------------------------------------
function bindPanels() {
  $$(".panel-toggle").forEach(btn => {
    const section = btn.closest("section");
    if (!section) return;
    const setState = collapsed => {
      section.classList.toggle("collapsed", collapsed);
      btn.setAttribute("aria-expanded", String(!collapsed));
      btn.textContent = collapsed ? "▲" : "▼";   // down arrow when expanded
    };
    const saved = localStorage.getItem("tmv71.collapse." + section.id);
    if (saved != null) setState(saved === "1");
    btn.addEventListener("click", () => {
      const collapsed = !section.classList.contains("collapsed");
      setState(collapsed);
      localStorage.setItem("tmv71.collapse." + section.id, collapsed ? "1" : "0");
      if (section.id === "hackrf-zone") { if (!collapsed) sizeHrfCanvases(); hrfSync(); }
      else if (section.id === "log-zone") { if (!collapsed) loadLogRecent(); }
      else if (!collapsed) sizeScanCanvas();        // re-measure scan on expand
    });
  });
}

// ---- panels this station does without --------------------------------------
// A shack without a HackRF, or one that never runs digimodes, carries two
// screens of furniture around. Switching a panel off here hides it on the
// desktop AND drops its tab from the PWA deck, so the swipe order closes up
// behind it instead of snapping onto an empty slide.
//
// Hidden, not removed: the markup stays in the DOM and keeps taking its status
// updates, so a panel switched back on is live in the same moment — which also
// means no other code has to learn about this setting. The one place that pays
// for a hidden panel is the HackRF, where the sweep really does cost the Pi
// something; hrfVisible() reads layout rather than a class, so simply hiding
// the panel is enough to make hrfSync() stop it.
//
// Per browser, like the collapse arrows beside it: the phone in the car and the
// PC in the shack are allowed to show different consoles.
// One tile per panel, in the order and the shape they have in the console:
// `half` marks the four that share a row there (the two VFOs, then PTT beside
// audio), the rest run the full width. So the list is a small map of the
// console, and a switched-off tile shows the console you are going to get. No
// note under a name: a taller row breaks the pitch of the switches, and what
// the few special cases need to say stands once under the map.
const PANELS = [
  { key: "band-a",  sel: "#band-0",       name: "VFO A",            half: true },
  { key: "band-b",  sel: "#band-1",       name: "VFO B",            half: true },
  { key: "ptt",     sel: ".ptt-zone",     name: "PTT · memory",     half: true },
  { key: "audio",   sel: ".audio",        name: "Audio · Opus",     half: true },
  { key: "hackrf",  sel: "#hackrf-zone",  name: "HackRF waterfall" },
  { key: "selcall", sel: "#selcall-zone", name: "Selcall · DTMF" },
  { key: "digi",    sel: "#digi-zone",    name: "Digimodes" },
  { key: "log",     sel: "#log-zone",     name: "Logbook" },
  { key: "scan",    sel: "#scan-zone",    name: "Band · memory scan" },
  { key: "asr",     sel: "#debug-zone",   name: "ASR · contacts" },
  { key: "foot",    sel: ".console-foot", name: "App & browser info" },
];
const PANELS_KEY = "tmv71.panelsOff";
let panelsOff = new Set();
// Keys of panels this build no longer has are dropped on the way in: a stale
// one would sit in the set for good and make SHOW ALL a button that does
// nothing (the set never empties).
try {
  const saved = JSON.parse(localStorage.getItem(PANELS_KEY) || "[]");
  panelsOff = new Set(saved.filter(k => PANELS.some(p => p.key === k)));
} catch {}

function panelEl(p) { return document.querySelector(p.sel); }
// The deck tab pointing at this panel, if it has one (scan, ASR and the footer
// have none). Matched by resolving data-target, not by string, so the tab bar
// and this list cannot drift apart.
function panelDeckTab(el) {
  return $$(".panel-tabs .ptab").find(t => {
    try { return document.querySelector(t.dataset.target) === el; } catch { return false; }
  });
}
let deckResync = null;                  // set by bindPanelDeck once it is wired

function applyPanelVisibility() {
  PANELS.forEach(p => {
    const el = panelEl(p);
    if (!el) return;
    const off = panelsOff.has(p.key);
    el.classList.toggle("panel-off", off);
    panelDeckTab(el)?.classList.toggle("panel-off", off);
  });
  if (deckResync) deckResync();
}

function setPanelHidden(key, hidden) {
  const p = PANELS.find(x => x.key === key);
  if (!p) return;
  if (hidden) panelsOff.add(key); else panelsOff.delete(key);
  try { localStorage.setItem(PANELS_KEY, JSON.stringify([...panelsOff])); } catch {}
  applyPanelVisibility();
  // A canvas laid out while its panel was hidden comes up zero-sized, and a
  // list that was never on screen was never filled: re-measure on the way back.
  if (!hidden) {
    try {
      if (key === "audio") sizeLevelGraph();
      else if (key === "scan") sizeScanCanvas();
      else if (key === "log") loadLogRecent();
      else if (key === "hackrf") sizeHrfCanvases();
      else if (key === "asr") { asrFillSlots(); asrRailBuild(); }
    } catch {}
  }
  if (key === "hackrf") hrfSync();      // hidden: stop the sweep, shown: resume
}

// Settings ▸ Panels — one tile per panel, switch on = on screen. Built from
// PANELS rather than written out in the HTML, so a new panel needs one line.
function renderPanelRows() {
  const box = $("#panel-list");
  if (!box) return;
  box.textContent = "";
  PANELS.forEach(p => {
    if (!panelEl(p)) return;            // a panel this build does not have
    const tile = document.createElement("label");
    tile.className = "switch-label panel-tile" + (p.half ? " is-half" : "");
    tile.title = p.name;                // the name is clipped in a half tile
    const txt = document.createElement("span");
    txt.className = "panel-row-txt";
    txt.textContent = p.name;
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.className = "switch";
    cb.checked = !panelsOff.has(p.key);
    tile.classList.toggle("is-off", !cb.checked);
    cb.addEventListener("change", () => {
      tile.classList.toggle("is-off", !cb.checked);
      setPanelHidden(p.key, !cb.checked);
      toast(`${p.name}: ${cb.checked ? "shown" : "hidden"}`, "ok");
    });
    // name first, switch at the right edge: in a tile the switch is the control
    // and the name is the label, the other way round from a plain settings row
    tile.append(txt, cb);
    box.appendChild(tile);
  });
}

// ---- HackRF waterfall ------------------------------------------------------
const hrf = {
  on: false, mode: "pan", follow: true, lna: 40, vga: 34, amp: false,
  center: null, sweepStart: 144e6, sweepStop: 146e6, sweepCenter: 0,
  ws: null, meta: null, floorEMA: null,   // auto-tracked noise floor (dB)
  level: Number(localStorage.getItem("tmv71.hrf.level") || 50),  // display peak height
  peakHold: localStorage.getItem("tmv71.hrf.peak") !== "0",      // draw a max-hold line (default on)
  smooth: null, peak: null,               // per-bin EMA trace and decaying peak buffers
};
const HRF_PEAK = "#ffcf6a";    // peak-hold line — soft amber, distinct from the live green
const HRF_BLUE = "#3a9ff0";
const HRF_GREEN = "#6fd89a";   // HackRF spectrum trace above the separator (soft green)
// waterfall ramp low→high: blue "water" at the bottom, hot yellow→red for
// strong signals — deep navy → blue → cyan → yellow → red.
const HRF_PAL_DARK  = [[10,14,30],[26,60,150],[40,130,225],[70,205,225],[245,225,70],[220,55,40]];
const HRF_PAL_LIGHT = [[223,230,239],[120,165,222],[40,120,212],[40,178,205],[232,195,55],[208,48,38]];
// The ramp, baked once into 256 steps. The waterfall asks for a colour per
// FFT bin — 512 bins, 15 frames a second — and returning a fresh array each
// time meant some 8,000 short-lived objects a second. That is not slow in
// itself; it is what the garbage collector then has to clear away, once or
// twice a second, which is exactly how often the graph was seen to stutter.
const HRF_LUT = {light: null, dark: null};
function hrfLut() {
  const light = document.body.classList.contains("theme-light");
  const key = light ? "light" : "dark";
  if (HRF_LUT[key]) return HRF_LUT[key];
  const s = light ? HRF_PAL_LIGHT : HRF_PAL_DARK, lut = new Uint8Array(256 * 3);
  for (let k = 0; k < 256; k++) {
    const x = (k / 255) * (s.length - 1), i = Math.floor(x), f = x - i;
    const a = s[i], b = s[Math.min(i + 1, s.length - 1)];
    lut[k * 3] = a[0] + (b[0] - a[0]) * f;
    lut[k * 3 + 1] = a[1] + (b[1] - a[1]) * f;
    lut[k * 3 + 2] = a[2] + (b[2] - a[2]) * f;
  }
  HRF_LUT[key] = lut;
  return lut;
}
function hrfHeatRGB(t) {
  const lut = hrfLut(), k = Math.max(0, Math.min(255, Math.round(t * 255))) * 3;
  return [lut[k], lut[k + 1], lut[k + 2]];
}
function hrfHeat(t) { const c = hrfHeatRGB(t); return `rgb(${c[0]},${c[1]},${c[2]})`; }

// "Visible" = the body is actually laid out. On desktop a collapsed panel hides
// its body (display:none → offsetHeight 0). In the PWA deck every panel keeps
// the .collapsed class but its body is force-shown, so the class is unreliable.
function hrfVisible() { const b = $("#hrf-body"); return !!(b && b.offsetParent !== null && b.offsetHeight > 0); }
function hrfShouldRun() { return hrf.on && hrfVisible(); }
function hrfStat(msg) { const e = $("#hrf-stat"); if (e) e.textContent = msg; }
function hrfMhz(h) { return (h / 1e6).toFixed(3); }

function hrfControlFreq() {
  try { const b = last?.control_band ?? 0; return last?.bands?.[b]?.rx_freq || null; }
  catch { return null; }
}
function hrfCfg() {
  const c = { mode: hrf.mode, follow: hrf.follow, lna: hrf.lna, vga: hrf.vga, amp: hrf.amp };
  if (hrf.mode === "pan" && !hrf.follow && hrf.center) c.center = hrf.center;
  if (hrf.mode === "sweep") {
    if (hrf.follow) {                       // 20 MHz window centred on the radio
      const cf = hrfControlFreq() || hrf.center || 145e6;
      hrf.sweepCenter = cf;
      c.sweep_start = cf - 10e6; c.sweep_stop = cf + 10e6;
    } else { c.sweep_start = hrf.sweepStart; c.sweep_stop = hrf.sweepStop; }
  }
  return c;
}

async function hrfSync() {
  if (hrfShouldRun() && !hrf.ws) {
    try { await api("POST", "/api/hackrf/start", hrfCfg()); }
    catch (e) { toast("HackRF: " + e.message, "err"); hrf.on = false; updateHrfPower(); return; }
    openHrfWs();
    hrfStat("starting…");
  } else if (!hrfShouldRun() && hrf.ws) {
    closeHrfWs();
    try { await api("POST", "/api/hackrf/stop"); } catch {}
    hrfStat("");
    const cl = $("#hrf-centerline"); if (cl) cl.hidden = true;
  }
}
async function hrfReconfig() {
  if (!hrfShouldRun()) return;
  try { applyHrfStatus(await api("POST", "/api/hackrf/config", hrfCfg())); }
  catch (e) { toast("HackRF: " + e.message, "err"); }
}

function openHrfWs() {
  closeHrfWs();
  const ws = new WebSocket(wsUrl("/ws/hackrf"));
  hrf.ws = ws;
  ws.onmessage = ev => { try { hrfFrame(JSON.parse(ev.data)); } catch {} };
  ws.onclose = () => { if (hrf.ws === ws) hrf.ws = null; };
  ws.onerror = () => {};
}
function closeHrfWs() { if (hrf.ws) { try { hrf.ws.close(); } catch {} hrf.ws = null; } }

// Frames arrive about 15 times a second, the display refreshes 60: drawing
// straight out of the socket means that whenever the main thread was busy for a
// moment, the frames that piled up behind it are all drawn back to back, none
// of them seen. Keep the newest and paint it on the next animation frame, which
// is the only moment painting is worth anything.
let hrfPending = null, hrfRaf = 0;
function hrfPaint() {
  hrfRaf = 0;
  if (uiCovered()) return;            // behind a dialog: skip; the next frame after it closes draws
  const m = hrfPending; hrfPending = null;
  if (!m) return;
  hrfUpdateFloor(m.db);
  drawHrfWaterfall(m.db);
  drawHrfSpectrum(m.db);
}

function hrfFrame(m) {
  if (m.t === "status") { applyHrfStatus(m); return; }
  if (m.t !== "pan" && m.t !== "sweep") return;       // idle/ping
  hrf.meta = m;
  hrfPending = m;
  if (!hrfRaf) hrfRaf = requestAnimationFrame(hrfPaint);
  setHrfAxis(m);
  updateHrfCenterline(m);
  hrfStat(`${m.t === "pan" ? "PAN" : "SWEEP"} · ${hrfMhz(m.center)} MHz`);
  // Center / Range are painted by hrfFieldsPaint (via setHrfAxis above)
}

function applyHrfStatus(s) {
  if (!s) return;
  if (s.center) hrf.center = s.center;
  if (s.error) hrfStat("⚠ " + s.error);
}

// Track the noise floor (slow EMA of a low percentile) so it sits at the bottom
// of the waterfall in any RF/gain condition.
function hrfUpdateFloor(db) {
  // A 10th percentile, without copying and sorting 512 values every frame: a
  // 1 dB histogram over the range these values live in. The floor is a slow
  // average anyway, so a 1 dB grid is finer than it needs.
  const n = db.length;
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < n; i++) { const v = db[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
  if (!isFinite(lo)) return;
  const bins = Math.max(1, Math.min(512, Math.ceil(hi - lo) + 1));
  if (!hrfHist || hrfHist.length !== bins) hrfHist = new Uint16Array(bins);
  else hrfHist.fill(0);
  const scale = bins / Math.max(1e-6, hi - lo + 1e-6);
  for (let i = 0; i < n; i++) {
    let k = Math.floor((db[i] - lo) * scale);
    if (k < 0) k = 0; else if (k >= bins) k = bins - 1;
    hrfHist[k]++;
  }
  const target = Math.floor(n * 0.10);
  let acc = 0, k = 0;
  for (; k < bins; k++) { acc += hrfHist[k]; if (acc > target) break; }
  const p = lo + (k + 0.5) / scale;
  hrf.floorEMA = hrf.floorEMA == null ? p : hrf.floorEMA * 0.93 + p * 0.07;
}
let hrfHist = null;         // reused histogram for the floor estimate
// dB→0..1 with the auto floor at the bottom; the LEVEL slider sets the dB span
// above it (= peak height / contrast): more level → smaller span → taller peaks.
function hrfNorm() {
  const floor = hrf.floorEMA == null ? -60 : hrf.floorEMA;
  const dr = Math.max(8, 80 - (hrf.level / 100) * 70);   // level 0→80 dB … 100→10 dB
  return v => Math.max(0, Math.min(1, (v - floor) / dr));
}

function sizeHrfCanvases() {
  const dpr = window.devicePixelRatio || 1;
  ["#hrf-spectrum", "#hrf-wf"].forEach(sel => {
    const cv = $(sel); if (!cv) return;
    const r = cv.getBoundingClientRect();
    const w = Math.max(1, Math.round(r.width * dpr));
    const h = Math.max(1, Math.round(r.height * dpr));
    // Assigning width/height clears the canvas — only do it on a real size
    // change, so navigating away and back (re-measuring the visible panel)
    // keeps the accumulated waterfall instead of wiping it.
    if (cv.width !== w) cv.width = w;
    if (cv.height !== h) cv.height = h;
  });
}

let hrfRowCv = null;        // offscreen 1-row buffer (bin resolution)
let hrfRowImg = null;       // its pixel buffer, reused frame to frame
function drawHrfWaterfall(db) {
  const cv = $("#hrf-wf"); if (!cv) return;
  const ctx = cv.getContext("2d"), W = cv.width;
  const dpr = window.devicePixelRatio || 1;
  // sweeps land ~once every several seconds, so draw them as fat rows that
  // visibly advance; the panadapter streams fast, so thin rows.
  const sweep = hrf.meta && hrf.meta.t === "sweep";
  const rowH = Math.max(1, Math.round((sweep ? 8 : 2) * dpr));
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(cv, 0, rowH);                          // crisp integer scroll down
  // paint the new row at bin resolution into an offscreen strip…
  const n = db.length, norm = hrfNorm();
  if (!hrfRowCv || hrfRowCv.width !== n) {
    hrfRowCv = document.createElement("canvas"); hrfRowCv.width = n; hrfRowCv.height = 1;
  }
  const rctx = hrfRowCv.getContext("2d");
  if (!hrfRowImg || hrfRowImg.width !== n) hrfRowImg = rctx.createImageData(n, 1);
  const d = hrfRowImg.data, lut = hrfLut();       // one buffer, one table, no garbage
  for (let i = 0; i < n; i++) {
    const k = Math.max(0, Math.min(255, Math.round(norm(db[i]) * 255))) * 3, o = i * 4;
    d[o] = lut[k]; d[o + 1] = lut[k + 1]; d[o + 2] = lut[k + 2]; d[o + 3] = 255;
  }
  rctx.putImageData(hrfRowImg, 0, 0);
  // …then stretch it across the canvas with interpolation → smooth, not blocky
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(hrfRowCv, 0, 0, n, 1, 0, 0, W, rowH);
}

function drawHrfSpectrum(db) {
  const cv = $("#hrf-spectrum"); if (!cv) return;
  const ctx = cv.getContext("2d"), W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H);
  ctx.strokeStyle = "rgba(127,140,150,0.12)"; ctx.lineWidth = 1;
  for (let g = 1; g < 3; g++) { const y = Math.round(H * g / 3) + 0.5; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }
  const norm = hrfNorm(), n = db.length;
  const yOf = v => H - norm(v) * (H - 2);

  // Temporal smoothing calms the fast, jittery panadapter trace (EMA per bin).
  // Sweep frames are slow and already discrete, so leave those raw.
  const pan = hrf.meta && hrf.meta.t === "pan";
  let trace = db;
  if (pan) {
    if (!hrf.smooth || hrf.smooth.length !== n) hrf.smooth = Float32Array.from(db);
    else { const S = 0.62; for (let i = 0; i < n; i++) hrf.smooth[i] = hrf.smooth[i] * S + db[i] * (1 - S); }
    trace = hrf.smooth;
  } else hrf.smooth = null;

  // filled area + live line (from the smoothed trace)
  ctx.beginPath(); ctx.moveTo(0, H);
  for (let i = 0; i < n; i++) ctx.lineTo(i / (n - 1) * W, yOf(trace[i]));
  ctx.lineTo(W, H); ctx.closePath();
  ctx.fillStyle = "rgba(111,216,154,0.18)"; ctx.fill();
  ctx.beginPath(); ctx.moveTo(0, yOf(trace[0]));
  for (let i = 1; i < n; i++) ctx.lineTo(i / (n - 1) * W, yOf(trace[i]));
  ctx.strokeStyle = HRF_GREEN; ctx.lineWidth = 1.2 * dprOf(); ctx.stroke();

  // optional peak hold: max of the raw level per bin, decaying slowly each frame
  if (hrf.peakHold) {
    if (!hrf.peak || hrf.peak.length !== n) hrf.peak = Float32Array.from(db);
    else { const DEC = 0.5; for (let i = 0; i < n; i++) hrf.peak[i] = db[i] > hrf.peak[i] ? db[i] : hrf.peak[i] - DEC; }
    ctx.beginPath(); ctx.moveTo(0, yOf(hrf.peak[0]));
    for (let i = 1; i < n; i++) ctx.lineTo(i / (n - 1) * W, yOf(hrf.peak[i]));
    ctx.strokeStyle = HRF_PEAK; ctx.lineWidth = 1 * dprOf(); ctx.stroke();
  } else hrf.peak = null;
}
function dprOf() { return window.devicePixelRatio || 1; }

// Center and Range always show what is (or would be) on screen, with the unit:
// from the last frame while running, else worked out from the radio frequency.
// A field being edited is left alone.
function hrfFieldsPaint() {
  const m = hrf.meta, cf = hrfControlFreq() || hrf.center;
  const ci = $("#hrf-center-in"), ri = $("#hrf-range-in");
  const set = (el, v) => { if (el && document.activeElement !== el && v) el.value = v; };
  let c = null, lo = null, hi = null;
  if (m && hrf.ws) { c = m.center; lo = m.f0; hi = m.f1; }
  else if (hrf.mode === "sweep") {
    if (hrf.follow && cf) { lo = cf - 10e6; hi = cf + 10e6; } else { lo = hrf.sweepStart; hi = hrf.sweepStop; }
    c = (lo + hi) / 2;
  } else {
    c = hrf.follow ? cf : (hrf.center || cf);
    if (c) { lo = c - 1e6; hi = c + 1e6; }      // the panadapter shows about 2 MHz
  }
  if (c) set(ci, hrfMhz(c) + " MHz");
  if (lo && hi) set(ri, `${hrfMhz(lo)}–${hrfMhz(hi)} MHz`);
  // axis under the graph: the same span, the unit on the right end (as "4 kHz"
  // under the audio spectrum) — filled even while the HackRF is off
  if (lo && hi && c) {
    const a = $("#hrf-f0"), b = $("#hrf-fc"), z = $("#hrf-f1");
    if (a) a.textContent = hrfMhz(lo) + " MHz";
    if (b) b.textContent = hrfMhz(c) + " MHz";
    if (z) z.textContent = hrfMhz(hi) + " MHz";
  }
}
function setHrfAxis(m) {
  hrfFieldsPaint();
}

// vertical marker at the currently tuned radio frequency (centre in follow mode)
function updateHrfCenterline(m) {
  const el = $("#hrf-centerline"); if (!el) return;
  const cf = hrfControlFreq();
  if (!cf || !m || m.f1 <= m.f0) { el.hidden = true; return; }
  const frac = (cf - m.f0) / (m.f1 - m.f0);
  if (frac < 0 || frac > 1) { el.hidden = true; return; }
  el.hidden = false; el.style.left = (frac * 100).toFixed(2) + "%";
}

function hrfFreqAtX(clientX) {
  const m = hrf.meta; if (!m) return null;
  const g = $(".hrf-graph"); if (!g) return null;
  const r = g.getBoundingClientRect();
  let frac = (clientX - r.left) / r.width;
  frac = Math.max(0, Math.min(1, frac));
  const n = m.db.length, idx = Math.max(0, Math.min(n - 1, Math.round(frac * (n - 1))));
  return { freq: Math.round(m.f0 + frac * (m.f1 - m.f0)), db: m.db[idx],
           xCss: frac * r.width, gw: r.width };
}

function updateHrfPower() {
  const b = $("#hrf-power"); if (!b) return;
  b.textContent = hrf.on ? "ON" : "OFF";
  b.setAttribute("aria-pressed", String(hrf.on));
  $("#hackrf-zone")?.classList.toggle("hrf-off", !hrf.on);   // dim the panel when off
}
function updateHrfModeUi() {
  setTimeout(hrfFieldsPaint, 0);
  $$(".hrf-m").forEach(x => x.classList.toggle("active", x.dataset.mode === hrf.mode));
  $$(".hrf-pan-only").forEach(x => x.hidden = hrf.mode !== "pan");
  $$(".hrf-sweep-only").forEach(x => x.hidden = hrf.mode !== "sweep");
  const ci = $("#hrf-center-in"); if (ci) ci.disabled = (hrf.mode === "pan" && hrf.follow);
  // Range only takes input for a sweep without follow; otherwise it just shows the span
  const ri = $("#hrf-range-in"); if (ri) ri.disabled = (hrf.mode === "pan" || hrf.follow);
}

function bindHackRF() {
  if (!$("#hackrf-zone")) return;
  // availability check — show "HackRF ready" when a device is connected,
  // otherwise disable the power button.
  api("GET", "/api/hackrf").then(s => {
    const present = s && s.available !== false && s.detected !== false;
    const ready = $("#hrf-ready");
    if (present) {
      if (ready) ready.hidden = false;
    } else {
      if (ready) ready.hidden = true;
      hrfStat(s && s.available === false ? "hackrf tools missing" : "no HackRF detected");
      $("#hrf-power").disabled = true;
    }
  }).catch(() => {});

  $("#hrf-power")?.addEventListener("click", () => { hrf.on = !hrf.on; updateHrfPower(); hrfSync(); });
  $$(".hrf-m").forEach(b => b.addEventListener("click", () => {
    hrf.mode = b.dataset.mode; updateHrfModeUi();
    if (hrfShouldRun()) hrfReconfig(); }));
  $("#hrf-follow")?.addEventListener("change", e => {
    hrf.follow = e.target.checked; updateHrfModeUi(); hrfReconfig(); });
  $("#hrf-amp")?.addEventListener("change", e => { hrf.amp = e.target.checked; hrfReconfig(); });
  const peakCb = $("#hrf-peak");
  if (peakCb) {
    peakCb.checked = hrf.peakHold;
    peakCb.addEventListener("change", e => {
      hrf.peakHold = e.target.checked;
      hrf.peak = null;                                  // restart the hold from the next frame
      localStorage.setItem("tmv71.hrf.peak", hrf.peakHold ? "1" : "0");
      if (hrf.meta) drawHrfSpectrum(hrf.meta.db);       // reflect immediately
    });
  }
  // colored track fill (--gpct) like the audio-panel sliders
  const fillRange = el => { if (!el) return; const lo = +el.min || 0, hi = +el.max || 100;
    el.style.setProperty("--gpct", ((el.value - lo) / (hi - lo) * 100) + "%"); };
  const lna = $("#hrf-lna"), vga = $("#hrf-vga");
  lna?.addEventListener("input", () => { $("#hrf-lna-v").textContent = lna.value; fillRange(lna); });
  vga?.addEventListener("input", () => { $("#hrf-vga-v").textContent = vga.value; fillRange(vga); });
  lna?.addEventListener("change", () => { hrf.lna = Number(lna.value); hrfReconfig(); });
  vga?.addEventListener("change", () => { hrf.vga = Number(vga.value); hrfReconfig(); });
  fillRange(lna); fillRange(vga);
  const lvl = $("#hrf-level");
  if (lvl) {
    lvl.value = hrf.level; $("#hrf-level-v").textContent = hrf.level; fillRange(lvl);
    lvl.addEventListener("input", () => {            // display-only: no radio restart
      hrf.level = Number(lvl.value);
      $("#hrf-level-v").textContent = lvl.value;
      fillRange(lvl);
      localStorage.setItem("tmv71.hrf.level", lvl.value);
      if (hrf.meta) drawHrfSpectrum(hrf.meta.db);    // live preview on the spectrum line
    });
  }
  $("#hrf-center-in")?.addEventListener("change", e => {
    const mhz = parseFloat(e.target.value);
    if (isFinite(mhz)) { hrf.center = Math.round(mhz * 1e6); hrfReconfig(); }
  });
  $("#hrf-range-in")?.addEventListener("change", e => {
    const m = e.target.value.match(/(\d+(?:\.\d+)?)\s*[-–:]\s*(\d+(?:\.\d+)?)/);
    if (m) { hrf.sweepStart = Math.round(parseFloat(m[1]) * 1e6); hrf.sweepStop = Math.round(parseFloat(m[2]) * 1e6); hrfReconfig(); }
  });
  // hover readout (frequency + dB) over the whole graph; double-click → VFO
  const cv = $(".hrf-graph"), cur = $("#hrf-cur"), tip = $("#hrf-tip");
  if (cv) {
    cv.addEventListener("mousemove", e => {
      const info = hrfFreqAtX(e.clientX);
      if (!info) { cur.hidden = tip.hidden = true; return; }
      cur.hidden = false; cur.style.left = info.xCss + "px";
      tip.hidden = false;
      tip.textContent = `${hrfMhz(info.freq)} MHz · ${Math.round(info.db)} dB`;
      tip.style.left = Math.max(48, Math.min(info.gw - 48, info.xCss)) + "px";
    });
    cv.addEventListener("mouseleave", () => { cur.hidden = tip.hidden = true; });
    cv.addEventListener("dblclick", e => {
      const info = hrfFreqAtX(e.clientX);
      if (!info) return;
      setFreqHz(last?.control_band ?? 0, info.freq);
      toast(`VFO → ${hrfMhz(info.freq)} MHz`, "ok");
    });
  }
  window.addEventListener("resize", sizeHrfCanvases);
  updateHrfPower(); updateHrfModeUi();
  if (hrfVisible()) sizeHrfCanvases();
}

// ---- theme (hell / dunkel) ------------------------------------------------
function applyTheme(light, persist = true) {
  document.body.classList.toggle("theme-light", light);
  // (color-scheme is declared statically as "light dark" in CSS so the WebView
  // never force-darkens; do NOT pin it to one value here.)
  const tc = document.querySelector('meta[name="theme-color"]');
  if (tc) tc.setAttribute("content", light ? "#f4f7fa" : "#0c1115");
  const btn = $("#theme-toggle");
  if (btn) {                              // show the mode you'd switch TO
    btn.textContent = light ? "☾" : "☀";
    btn.setAttribute("aria-pressed", String(light));
    btn.title = light ? "Switch to dark" : "Switch to light";
  }
  const name = light ? "light" : "dark";
  localStorage.setItem("tmv71.theme", name);   // local cache → no flash on reload
  // persist server-side so the choice survives across browsers/devices
  if (persist) api("POST", "/api/theme", { theme: name }).catch(() => {});
  // recolor the canvases that use a theme-dependent palette
  try { drawScan(); drawLevelGraph(); } catch {}
}
function bindTheme() {
  // apply the cached theme at once (avoids a flash), then sync the
  // server-persisted choice without re-saving it.
  // dark unless this browser has asked for light — the same default the backend
  // ships with, and the one the stylesheet's base already paints
  applyTheme(localStorage.getItem("tmv71.theme") === "light", false);
  api("GET", "/api/theme").then(r => {
    if (r && (r.theme === "light" || r.theme === "dark")) applyTheme(r.theme === "light", false);
  }).catch(() => {});
  $("#theme-toggle").addEventListener("click",
    () => applyTheme(!document.body.classList.contains("theme-light")));
}

// ---- mobile panel deck (swipe + bottom tab bar) ---------------------------
// On phones the console becomes a horizontal scroll-snap "deck": one panel per
// screen. The bottom tab bar reflects and drives the current panel. Desktop is
// untouched (the deck CSS only applies under the mobile breakpoint).
function bindPanelDeck() {
  const deck = document.querySelector(".console");
  const tabs = $$(".panel-tabs .ptab");
  if (!deck || !tabs.length) return;
  const mq = window.matchMedia("(max-width:760px)");
  const targets = tabs.map(t => document.querySelector(t.dataset.target));
  // a panel switched off in Settings ▸ Panels is not part of the deck at all
  const shown = el => !!el && !el.classList.contains("panel-off");

  tabs.forEach((t, i) => t.addEventListener("click", () => {
    const el = targets[i];
    if (shown(el)) deck.scrollTo({ top: el.offsetTop, behavior: "smooth" });
  }));

  const setActive = i => tabs.forEach((t, k) => t.classList.toggle("active", k === i));

  // a panel becoming visible: light its tab + re-measure its canvas (a canvas
  // laid out while its panel was off-screen can come up zero-sized)
  const onShown = el => {
    try {
      if (el.matches(".audio")) sizeLevelGraph();
      else if (el.matches(".hackrf-zone")) { sizeHrfCanvases(); hrfSync(); }
      else if (el.matches(".log-zone")) loadLogRecent();
      else if (el.matches(".scan-zone")) sizeScanCanvas();
    } catch {}
  };

  const io = new IntersectionObserver(entries => {
    entries.forEach(e => {
      if (e.isIntersecting && e.intersectionRatio >= 0.5) {
        const i = targets.indexOf(e.target);
        if (i >= 0) setActive(i);
        onShown(e.target);
      }
    });
  }, { root: deck, threshold: [0.5, 0.75] });

  let observing = false;
  // Idempotent: also called when a panel is switched on or off, where the set of
  // slides changes under the observer.
  const sync = () => {
    if (observing) {
      targets.forEach(el => el && io.unobserve(el));
      observing = false;
    }
    if (!mq.matches) return;
    targets.forEach(el => { if (shown(el)) io.observe(el); });
    observing = true;
    setActive(targets.findIndex(shown));      // -1 = everything off, no tab lit
  };
  mq.addEventListener("change", sync);
  deckResync = sync;
  sync();
}

// Keep the phone screen awake while the app is open: the radio remote needs to
// stay visible (PTT, meters, waterfall). The wake lock is released by the
// browser whenever the page is hidden, so re-acquire it on visibility change.
let wakeLock = null;
async function requestWakeLock() {
  if (!("wakeLock" in navigator) || document.visibilityState !== "visible") return;
  try {
    wakeLock = await navigator.wakeLock.request("screen");
    wakeLock.addEventListener("release", () => { wakeLock = null; });
  } catch { /* denied / unsupported / not focused — ignore */ }
}
function bindWakeLock() {
  requestWakeLock();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !wakeLock) requestWakeLock();
  });
}

// Best-effort lock to landscape. The manifest already forces it for the
// installed PWA; this covers the fullscreen case. Throws in a normal browser
// tab (no permission) — ignored; the CSS rotate hint handles portrait there.
function lockLandscape() {
  try { screen.orientation?.lock?.("landscape").catch(() => {}); } catch {}
}

// Fade the launch/splash screen once the app has booted.
function hideLaunch() {
  const l = $("#launch");
  if (!l || l.classList.contains("gone")) return;
  l.classList.add("gone");
  setTimeout(() => l.remove(), 600);
}

// Radio-off hint: shown when the GPIO power switch is available and the radio is
// off. Tapping it (not the ✕) powers the radio on. Dismiss is remembered until
// the radio next comes on.
function updateRadioHint() {
  const el = $("#radio-hint");
  if (!el) return;
  const off = !!(powerState && powerState.available && powerState.on === false);
  if (!off) el.dataset.dismissed = "";          // re-arm once it's on
  el.hidden = !off || el.dataset.dismissed === "1";
  if (!el.hidden) loadCertOffer();              // lazy: only once it is on screen
}
// The certificate the Pi serves HTTPS with, offered on the power-off plate: a
// new device needs it before anything is warning-free, and the installed app
// has no "proceed anyway" to click past at all. Fetched once, the first time
// the plate is really shown — a browser that never sees the radio off never
// asks. The backend decides what is worth installing (the private CA above the
// server certificate, or a self-signed one itself) and answers
// available:false when there is nothing, which leaves the row hidden.
let certOfferDone = false;
async function loadCertOffer() {
  if (certOfferDone) return;
  certOfferDone = true;
  const box = $("#rh-cert");
  if (!box) return;
  let c;
  try { c = await api("GET", "/api/cert"); } catch { return; }
  if (!c || !c.available) return;
  const dl = $("#rh-cert-dl");
  if (dl) {
    dl.href = apiUrl("/api/cert/download");
    // deliberately NO download attribute: iOS only offers to install a
    // certificate when Safari opens it as a profile, and that attribute sends
    // it to Files instead. Desktop browsers cannot render the type and save it
    // anyway, under the name the backend puts in Content-Disposition.
    dl.title = `${c.filename} — ${c.kind === "ca" ? "root CA" : "server certificate"}`
             + (c.names?.length ? `, valid for ${c.names.join(", ")}` : "");
  }
  const label = $("#rh-cert-label");
  if (label) label.textContent = c.kind === "ca" ? "INSTALL CA CERTIFICATE"
                                                 : "INSTALL CERTIFICATE";
  // the date in its own no-wrap piece: one text node for both split "2036-06-16"
  const subj = $("#rh-cert-subj"), valid = $("#rh-cert-valid");
  if (subj) subj.textContent = c.subject || "";
  if (valid) valid.textContent = c.not_after ? ` · valid to ${c.not_after}` : "";
  const meta = $("#rh-cert-meta");
  if (meta && c.names?.length) meta.title = `Reach the Pi by one of these, or the `
    + `certificate does not match: ${c.names.join(", ")}`;
  box.hidden = false;
}

function bindRadioHint() {
  const el = $("#radio-hint");
  if (!el) return;
  // informational only — switching on is done with the power button, not here
  $("#radio-hint-x")?.addEventListener("click", () => {
    el.dataset.dismissed = "1"; el.hidden = true;
  });
}

// Hide/show the title bar (mobile) to give the panels full height. Persisted.
function bindHeaderHide() {
  const set = on => {
    document.body.classList.toggle("hdr-collapsed", on);
    localStorage.setItem("tmv71.hdrCollapsed", on ? "1" : "0");
  };
  $("#hdr-hide")?.addEventListener("click", () => set(true));
  $("#hdr-reveal")?.addEventListener("click", () => set(false));
  if (localStorage.getItem("tmv71.hdrCollapsed") === "1") set(true);
}

// ---- digimodes (CW / RTTY) ------------------------------------------------
function bindDigi() {
  const decode = $("#digi-decode");
  if (!decode) return;
  const post = async body => {
    try { return await api("POST", "/api/digi/config", body); }
    catch (e) { toast("Digi: " + e.message, "err"); }
  };
  const fill = el => {
    const pct = (el.value - el.min) / (el.max - el.min) * 100;
    el.style.setProperty("--gpct", pct + "%");
  };
  // mode toggle
  $$(".digi-mode").forEach(b => b.addEventListener("click", () => {
    const mode = b.dataset.mode;
    $$(".digi-mode").forEach(x => x.classList.toggle("active", x === b));
    $("#digi-params-cw").hidden = mode !== "cw";
    $("#digi-params-rtty").hidden = mode !== "rtty";
    $("#digi-params-pocsag").hidden = mode !== "pocsag";
    $("#digi-params-aprs").hidden = mode !== "aprs";
    const dh = $(".digi-hint-pocsag"); if (dh) dh.hidden = mode !== "pocsag";
    const da = $(".digi-hint-aprs"); if (da) da.hidden = mode !== "aprs";
    // APRS sends a position beacon; the text field carries its comment
    const ti = $("#digi-text");
    if (ti) {
      ti.disabled = false;
      ti.placeholder = mode === "aprs" ? "comment for the beacon (optional)…"
                                       : "text to transmit…";
    }
    const sb = $("#digi-send");
    if (sb) {
      sb.disabled = false;
      setBtnLabel(sb, mode === "aprs" ? "BEACON" : "SEND");
      sb.title = mode === "aprs"
        ? "Send a position beacon from the locator (keys PTT)"
        : "Encode & transmit (keys PTT)";
    }
    if (mode === "cw") { const el = $("#digi-text"); if (el) el.value = el.value.toUpperCase(); }
    post({ mode });
  }));
  // range params (value label + fill + server update on release)
  const range = (id, vid, suffix, key) => {
    const el = $(id), v = $(vid);
    if (!el) return;
    const upd = () => { v.textContent = el.value + suffix; fill(el); };
    el.addEventListener("input", upd);
    el.addEventListener("change", () => post({ [key]: Number(el.value) }));
    upd();
  };
  range("#digi-wpm", "#digi-wpm-v", "", "cw_wpm");
  range("#digi-pitch", "#digi-pitch-v", " Hz", "cw_pitch");
  $("#digi-auto")?.addEventListener("change", e => {
    post({ cw_auto: e.target.checked });
    toast(e.target.checked ? "CW auto-WPM on" : "CW auto-WPM off", "ok");
    const v = $("#digi-wpm-v"), pv = $("#digi-pitch-v");
    if (e.target.checked) {                    // sliders now show the detected speed + pitch
      if (v) v.classList.add("auto");
      if (pv) pv.classList.add("auto");
    } else {                                    // back to manual: restore the set values
      if (v) v.classList.remove("auto");
      if (pv) pv.classList.remove("auto");
      api("GET", "/api/digi").then(s => {
        if (!s) return;
        if (s.cw_wpm != null) reflectDigiWpm(s.cw_wpm);
        if (s.cw_pitch != null) reflectDigiPitch(s.cw_pitch);
      });
    }
  });
  range("#digi-mark", "#digi-mark-v", " Hz", "rtty_mark");
  $("#digi-baud")?.addEventListener("change", e => post({ rtty_baud: Number(e.target.value) }));
  $("#digi-shift")?.addEventListener("change", e => post({ rtty_shift: Number(e.target.value) }));
  // POCSAG params
  $("#aprs-debug")?.addEventListener("change", e => post({ aprs_debug: e.target.checked }));
  $("#pocsag-baud")?.addEventListener("change", e => post({ pocsag_baud: Number(e.target.value) }));
  $("#pocsag-func")?.addEventListener("change", e => post({ pocsag_func: Number(e.target.value) }));
  $("#pocsag-alpha")?.addEventListener("change", e => post({ pocsag_alpha: e.target.checked }));
  $("#pocsag-all")?.addEventListener("change", e => {
    post({ pocsag_listen_all: e.target.checked });
    toast(e.target.checked ? "POCSAG: listen to all RICs" : "POCSAG: filter to RIC", "ok");
  });
  $("#pocsag-addr")?.addEventListener("change", e => {
    const v = Math.max(0, Math.min(2097151, parseInt(e.target.value, 10) || 0));
    e.target.value = String(v); post({ pocsag_addr: v });
  });
  // decoder on/off
  $("#digi-rx")?.addEventListener("change", e => {
    post({ rx: e.target.checked });
    toast(e.target.checked ? "Decoder on" : "Decoder off", e.target.checked ? "ok" : "");
  });
  $("#digi-clear")?.addEventListener("click", () => { decode.textContent = ""; });
  // decode the raw RX recorder buffer with the current mode (result via WS)
  $("#digi-decode-rec")?.addEventListener("click", async () => {
    const b = $("#digi-decode-rec");
    b.disabled = true; const lbl = b.textContent; b.textContent = "…";
    try {
      const r = await api("POST", "/api/digi/decode-recording", {});
      if (r && r.empty) toast("No recording — press ● REC in the audio panel first", "err");
      else toast(r && r.text ? "Decoded: " + r.text.slice(0, 40) : "Nothing decoded", r && r.text ? "ok" : "");
    } catch (e) { toast("Decode: " + e.message, "err"); }
    finally { b.disabled = false; b.textContent = lbl; }
  });
  // transmit
  const sendBtn = $("#digi-send"), txt = $("#digi-text");
  // The APRS beacon carries its own position; the text is only a comment, so an
  // empty field must not block it — in the other modes the text IS the message.
  const digiMode = () => $(".digi-mode.active")?.dataset.mode || "cw";
  const sendLabel = () => (digiMode() === "aprs" ? "BEACON" : "SEND");
  const send = async () => {
    const t = txt.value.trim();
    if (!t && digiMode() !== "aprs") return;
    sendBtn.disabled = true; sendBtn.classList.add("tx"); setBtnLabel(sendBtn, "SENDING…");
    try { const r = await api("POST", "/api/digi/tx", { text: t }); if (r && r.sent) txt.value = ""; }
    catch (e) { toast("Send: " + e.message, "err"); }
    finally {
      sendBtn.disabled = false; sendBtn.classList.remove("tx");
      setBtnLabel(sendBtn, sendLabel());   // not always "SEND": APRS says BEACON
    }
  };
  sendBtn?.addEventListener("click", send);
  txt?.addEventListener("keydown", e => { if (e.key === "Enter") send(); });
  // CW is case-insensitive Morse — force the text input to upper case in CW mode
  txt?.addEventListener("input", () => {
    if ($(".digi-mode.active")?.dataset.mode !== "cw") return;
    const p = txt.selectionStart;
    txt.value = txt.value.toUpperCase();     // same length -> caret keeps its place
    if (p != null) txt.setSelectionRange(p, p);
  });
  // reflect persisted server state
  api("GET", "/api/digi").then(s => {
    if (!s) return;
    $$(".digi-mode").forEach(x => x.classList.toggle("active", x.dataset.mode === s.mode));
    $("#digi-params-cw").hidden = s.mode !== "cw";
    $("#digi-params-rtty").hidden = s.mode !== "rtty";
    $("#digi-params-pocsag").hidden = s.mode !== "pocsag";
    $("#digi-params-aprs").hidden = s.mode !== "aprs";
    if (sendBtn) {
      setBtnLabel(sendBtn, s.mode === "aprs" ? "BEACON" : "SEND");
      sendBtn.title = s.mode === "aprs"
        ? "Send a position beacon from the locator (keys PTT)"
        : "Encode & transmit (keys PTT)";
    }
    if (txt) txt.placeholder = s.mode === "aprs" ? "comment for the beacon (optional)…"
                                                 : "text to transmit…";
    const ad = $("#aprs-debug"); if (ad && s.aprs_debug != null) ad.checked = !!s.aprs_debug;
    // the running totals belong here, not under every frame in the log
    if (s.aprs) aprsStatPaint(s.aprs);
    const das = $(".digi-hint-aprs"); if (das) das.hidden = s.mode !== "aprs";
    { const dh = $(".digi-hint-pocsag"); if (dh) dh.hidden = s.mode !== "pocsag"; }
    const set = (id, val, vid, suffix) => {
      const el = $(id); if (!el) return;
      el.value = val; fill(el);
      if (vid) $(vid).textContent = val + (suffix || "");
    };
    set("#digi-wpm", s.cw_wpm, "#digi-wpm-v", "");
    set("#digi-pitch", s.cw_pitch, "#digi-pitch-v", " Hz");
    set("#digi-mark", s.rtty_mark, "#digi-mark-v", " Hz");
    if ($("#digi-baud")) $("#digi-baud").value = String(s.rtty_baud);
    if ($("#digi-shift")) $("#digi-shift").value = String(s.rtty_shift);
    if ($("#pocsag-baud") && s.pocsag_baud != null) $("#pocsag-baud").value = String(s.pocsag_baud);
    if ($("#pocsag-addr") && s.pocsag_addr != null) $("#pocsag-addr").value = String(s.pocsag_addr);
    if ($("#pocsag-func") && s.pocsag_func != null) $("#pocsag-func").value = String(s.pocsag_func);
    if ($("#pocsag-alpha")) $("#pocsag-alpha").checked = !!s.pocsag_alpha;
    if ($("#pocsag-all") && s.pocsag_listen_all != null) $("#pocsag-all").checked = !!s.pocsag_listen_all;
    if ($("#digi-rx")) $("#digi-rx").checked = !!s.rx;
    if ($("#digi-auto")) $("#digi-auto").checked = s.cw_auto !== false;
    if ($("#digi-wpm-v")) $("#digi-wpm-v").classList.toggle("auto", s.cw_auto !== false);
    if ($("#digi-pitch-v")) $("#digi-pitch-v").classList.toggle("auto", s.cw_auto !== false);
  }).catch(() => {});
  connectDigiWS(decode);
}

// reflect a WPM value on the slider (thumb + fill + label) — used for the live
// auto-detected speed and to restore the manual value when auto is switched off
function reflectDigiWpm(w) {
  const sl = $("#digi-wpm"), v = $("#digi-wpm-v");
  if (!sl) return;
  const val = Math.min(Number(sl.max), Math.max(Number(sl.min), Math.round(w)));
  sl.value = val;
  sl.style.setProperty("--gpct", (val - sl.min) / (sl.max - sl.min) * 100 + "%");
  if (v) v.textContent = String(val);        // label follows the (clamped) slider
}

// same for the CW tone (PITCH slider) when auto-pitch tracks the RX
function reflectDigiPitch(p) {
  const sl = $("#digi-pitch"), v = $("#digi-pitch-v");
  if (!sl) return;
  const val = Math.min(Number(sl.max), Math.max(Number(sl.min), Math.round(p)));
  sl.value = val;
  sl.style.setProperty("--gpct", (val - sl.min) / (sl.max - sl.min) * 100 + "%");
  if (v) v.textContent = val + " Hz";
}

// APRS counters in the panel head — from the initial status and from every
// "aprsstat" push while traffic runs
// painted once at load with zeros: the fixed fields are in place before the
// first counters arrive and while DECODE is off
setTimeout(() => aprsStatPaint({ frames: 0, damaged: 0, stations: 0, noise: 0 }), 0);
function aprsStatPaint(a) {
  const el = $("#aprs-stat");
  if (!el || !a) return;
  // damaged real frames and noise candidates are different statements: the
  // first says stations were lost, the second only that the channel is noisy
  // each count in a right-aligned field of fixed width, so the words between
  // them stay put while the numbers grow (counts are numbers, never markup)
  const num = (v, w) => `<b class="as-n" style="--w:${w}">${Number(v) || 0}</b>`;
  el.innerHTML = `${num(a.frames, 4)} frames · ${num(a.damaged, 3)} damaged · `
    + `${num(a.stations, 2)} <span class="as-w">${a.stations === 1 ? "station" : "stations"}</span>`
    + ` · ${num(a.noise, 4)}× noise`;
}

function connectDigiWS(decode) {
  let ws;
  try { ws = new WebSocket(wsUrl("/ws/digi")); } catch { return; }
  ws.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.t === "aprsstat") { aprsStatPaint(m); return; }   // live APRS counters
    if (m.t === "wpm" && m.wpm != null) {          // live auto-detected CW speed + pitch
      if ($("#digi-auto")?.checked) {
        reflectDigiWpm(m.wpm);
        if (m.pitch != null) reflectDigiPitch(m.pitch);
      }
      return;
    }
    if (m.t === "rx" && m.text) {
      let text = m.text;
      // POCSAG pages arrive as complete lines — prefix each with a timestamp
      if (document.querySelector(".digi-mode.active")?.dataset.mode === "pocsag") {
        const ts = new Date().toLocaleTimeString([], { hour12: false });
        text = text.split("\n").map(l => (l ? ts + "  " + l : l)).join("\n");
      }
      decode.textContent += text;
      if (decode.textContent.length > 4000) decode.textContent = decode.textContent.slice(-3000);
      decode.scrollTop = decode.scrollHeight;
    }
  };
  ws.onclose = () => setTimeout(() => connectDigiWS(decode), 2500);
  ws.onerror = () => { try { ws.close(); } catch {} };
}

// ---- selcall (classic 5-tone selective calling) ---------------------------
function bindSelcall() {
  const decode = $("#sel-decode");
  if (!decode) return;
  const post = async b => {
    try { return await api("POST", "/api/selcall/config", b); }
    catch (e) { toast("Selcall: " + e.message, "err"); }
  };
  const digitsOf = sel => $$(sel + " .sel-d").map(i => i.value).join("");
  const setDigits = (sel, str) => $$(sel + " .sel-d").forEach((el, i) => { el.value = str[i] || ""; });
  // auto-advancing 5-digit group
  const wire = (sel, onChange) => {
    const els = $$(sel + " .sel-d");
    els.forEach((el, i) => {
      el.addEventListener("input", () => {
        el.value = el.value.replace(/[^0-9]/g, "").slice(0, 1);
        if (el.value && i < els.length - 1) els[i + 1].focus();
        if (onChange) onChange();
      });
      el.addEventListener("keydown", e => {
        if (e.key === "Backspace" && !el.value && i > 0) els[i - 1].focus();
      });
    });
  };
  wire("#sel-code", () => post({ code: digitsOf("#sel-code") }));
  wire("#sel-own", () => post({ own: digitsOf("#sel-own") }));
  $("#sel-standard")?.addEventListener("change", e => post({ standard: e.target.value }));
  $("#sel-tone")?.addEventListener("change", e => post({ tone_ms: Number(e.target.value) }));
  $("#sel-rx")?.addEventListener("change", e => {
    post({ rx: e.target.checked });
    toast(e.target.checked ? "Selcall decode on" : "Selcall decode off", e.target.checked ? "ok" : "");
  });
  // CALL (transmit)
  const callBtn = $("#sel-call");
  callBtn?.addEventListener("click", async () => {
    const code = digitsOf("#sel-code");
    if (code.length < 5) { toast("Enter 5 digits", "err"); return; }
    const lbl = callBtn.querySelector(".sc-lbl") || callBtn;
    callBtn.disabled = true; callBtn.classList.add("tx"); lbl.textContent = "…";
    try { await api("POST", "/api/selcall/tx", { code }); toast("Called " + code, "ok"); }
    catch (e) { toast("Call: " + e.message, "err"); }
    finally { callBtn.disabled = false; callBtn.classList.remove("tx"); lbl.textContent = "CALL"; }
  });
  // MUTE until call: mutes RX audio; releases when the own code (or any, if no
  // own set) is decoded. Arming also turns the decoder on.
  const muteBtn = $("#sel-mute");
  let muted = false;
  const setMute = on => {
    muted = on;
    selcallMuted = on;
    const a = $("#rx-audio"); if (a) a.muted = on || permMuted || sqMuted || micTestActive;
    muteBtn.classList.toggle("armed", on);
    (muteBtn.querySelector(".sm-lbl") || muteBtn).textContent = on ? "MUTED" : "MUTE";
    if (on && $("#sel-rx") && !$("#sel-rx").checked) { $("#sel-rx").checked = true; post({ rx: true }); }
  };
  muteBtn?.addEventListener("click", () => setMute(!muted));
  // reflect server state
  api("GET", "/api/selcall").then(s => {
    if (!s) return;
    if ($("#sel-standard")) $("#sel-standard").value = s.standard;
    if ($("#sel-tone")) $("#sel-tone").value = String(Math.round(s.tone_ms || 70));
    if ($("#sel-rx")) $("#sel-rx").checked = !!s.rx;
    if (s.own) setDigits("#sel-own", s.own);
    if (s.code) setDigits("#sel-code", s.code);
  }).catch(() => {});
  connectSelcallWS(decode, () => muted, setMute);
}

function connectSelcallWS(decode, isMuted, setMute) {
  let ws;
  try { ws = new WebSocket(wsUrl("/ws/selcall")); } catch { return; }
  ws.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.t === "call" && m.code) {
      const own = $$("#sel-own .sel-d").map(i => i.value).join("");
      const release = m.mine || own.length < 5;     // no own set -> any call releases
      const line = document.createElement("div");
      if (m.mine) line.className = "mine";
      line.textContent = (m.mine ? "► " : "") + m.code;
      decode.appendChild(line);
      decode.scrollTop = decode.scrollHeight;
      while (decode.childElementCount > 50) decode.removeChild(decode.firstChild);
      if (isMuted() && release) { setMute(false); toast("Call received: " + m.code, "ok"); }
    }
  };
  ws.onclose = () => setTimeout(() => connectSelcallWS(decode, isMuted, setMute), 2500);
  ws.onerror = () => { try { ws.close(); } catch {} };
}

// The register behind the detection: how many callsigns, from when, and the
// state of a reload started with the button in the settings.
// what the register of a region is, in the words of the settings
function asrListSrc(region) {
  return region === "us"
    ? { who: "FCC", size: "about 190 MB", time: "around two minutes",
        hint: "Fetches the current weekly ULS dump of the amateur service (zip, about 190 MB) "
          + "from the FCC and rebuilds the register from it — callsign, class, name, street and town. "
          + "Takes around two minutes; the old list stays in use until the new one is ready. "
          + "Only on this click, never by itself." }
    : { who: "Bundesnetzagentur", size: "about 10 MB", time: "around five minutes",
        hint: "Fetches the current Rufzeichenliste (PDF, about 10 MB) from the Bundesnetzagentur "
          + "and rebuilds the register from it — callsign, class, name, street and town. "
          + "Takes around five minutes; the old list stays in use until the new one is ready. "
          + "Only on this click, never by itself." };
}
let asrListWas = null;      // {busy, count} last seen, to notice the end of a reload
function reflectAsrList(l, region) {
  const btn = $("#asr-list-load"), st = $("#asr-list-state");
  if (btn) {
    btn.disabled = !!l.busy || !l.url;
    btn.classList.toggle("busy", !!l.busy);
    btn.textContent = l.busy ? "Loading …" : "Load from " + asrListSrc(region).who;
  }
  const hint = $("#asr-list-hint");
  if (hint) { hint.textContent = asrListSrc(region).hint; hint.dataset.url = l.url || ""; }
  // the address it is fetched from: editable, the built-in one as the fallback
  const uin = $("#asr-list-url"), usave = $("#asr-list-url-save"), ureset = $("#asr-list-url-reset");
  if (uin) {
    // never overwrite an edit that is not saved yet; otherwise follow the server
    const dirty = uin.dataset.saved !== undefined && uin.value.trim() !== uin.dataset.saved;
    if (!dirty) uin.value = l.url || "";
    uin.dataset.saved = l.url || "";
    uin.placeholder = l.url_default || "https://…";
    uin.disabled = !!l.busy || !l.url_default;
  }
  if (usave) usave.disabled = !!l.busy || !l.url_default;
  if (ureset) ureset.disabled = !!l.busy || !l.url_default || l.url === l.url_default;
  // The reload takes minutes: say when it is over, and what came of it. Only
  // where the start was seen on this page — a page opened later stays quiet.
  if (asrListWas?.busy && !l.busy) {
    const before = asrListWas.count;
    if (l.error) confirmDialog("The callsign list could not be loaded:\n" + l.error
      + "\n\nThe previous list stays in use.", { title: "CALLSIGN LIST", info: true });
    else confirmDialog((l.count || 0).toLocaleString() + " callsigns loaded from the " + asrListSrc(region).who
      + (before ? " (before: " + before.toLocaleString() + ")." : "."),
      { title: "CALLSIGN LIST", info: true });
  }
  asrListWas = { busy: !!l.busy, count: l.busy ? (asrListWas?.count ?? l.count) : l.count };
  if (!st) return;
  if (l.busy) st.textContent = "loading and reading the list …";
  else if (l.error) st.textContent = "failed: " + l.error;
  else st.textContent = (l.count ? l.count.toLocaleString() + " callsigns" : "no list loaded")
    + (l.date ? ", file of " + new Date(l.date * 1000).toLocaleDateString() : "");
}

// ---- callsign auto-detect (Vosk ASR) --------------------------------------
function reflectAsr(s) {
  if (!s) return;
  if (s.region && s.region !== asrRegion) {
    asrRegion = s.region;                 // redraw: the class boxes differ
    lastRegion = s.region;
    asrCardsRebuildKlass();
  }
  const tgl = $("#set-asr-callsign");
  if (tgl) { tgl.checked = !!s.enabled; tgl.disabled = !s.available; }
  if (s.list) reflectAsrList(s.list, s.region);
  if (s.spk) reflectSpk(s.spk);
  // The detected-callsign field stays on screen too — it is the place a call
  // appears, and an empty frame says that more clearly than a gap in the bar.
  const rc = $("#rx-call");
  if (rc) {
    rc.hidden = false;
    if (!s.enabled) { rc.textContent = ""; delete rc.dataset.call; }
  }
  const lg = $("#rx-call-log"); if (lg) lg.hidden = !s.enabled;
  // The ASR field stays on screen in every state; only its LED changes, so the
  // absence of detection is visible instead of the whole indicator vanishing.
  const live = $("#asr-live");
  if (live) {
    live.hidden = false;
    live.classList.toggle("suspended", !!s.suspended);
    live.classList.toggle("off", !s.enabled && !s.suspended);
    live.title = s.suspended ? "Callsign recognition suspended — the radio is off"
               : s.enabled   ? "Callsign ASR active"
                             : "Callsign recognition off";
  }
  $("#pb-asr")?.classList.toggle("on", !!s.enabled);        // PTT status-line ASR lamp
  $("#pb-asr")?.classList.toggle("suspended", !!s.suspended);
  const hint = $("#asr-hint");
  if (hint && !s.available)
    hint.textContent = "Vosk model not found on the Pi — install vosk-model-small-de-0.15 under models/ to enable callsign detection.";
}

let rxCallTimer = null;
function clearRxCall() {
  if (rxCallTimer) { clearTimeout(rxCallTimer); rxCallTimer = null; }
  const chip = $("#rx-call");
  if (chip) {
    chip.textContent = ""; delete chip.dataset.call;
    chip.classList.remove("flash", "void");
    chip.title = "Auto-detected callsign (none yet)";
  }
}

// The town as it is written on an envelope where the register comes from:
// "12249 Berlin" in Germany, "Dayton, OH 45402" in the States. City, postcode
// and state stay separate fields everywhere else — the Wavelog QTH takes the
// plain town and the state goes into the ADIF STATE field of its own.
function townLine(e) {
  if (e.state) return [[e.city, e.state].filter(Boolean).join(", "), e.zip]
    .filter(Boolean).join(" ");
  return [e.zip, e.city].filter(Boolean).join(" ");
}

// the mailing address for the ADIF ADDRESS field: "Street 1, 12249 Berlin"
function addressLine(e) {
  return [e.street, townLine(e)].filter(Boolean).join(", ");
}

// name · town · licence class from the offline BNetzA list
function callDetails(m) {
  return [m.name, townLine(m), m.klass ? "Kl. " + m.klass : ""].filter(Boolean).join(" · ");
}

function showRxCall(m) {
  const chip = $("#rx-call");
  if (!chip) return;
  const isVoid = m.valid === false;                  // not in the assigned-callsign list
  const det = callDetails(m);
  chip.textContent = callDisp(m.call);                // always show the recognised call
  chip.dataset.call = m.call;                         // real value for the logbook
  chip.classList.toggle("void", isVoid);
  const hint = window.matchMedia("(max-width:760px)").matches
    ? " · tap for the contact cards" : " · click to clear";
  chip.title = (isVoid ? m.call + " — not in the callsign list (VOID)"
                       : m.call + (det ? " — " + det : " (auto-detected)")) + hint;
  chip.classList.remove("flash"); void chip.offsetWidth; chip.classList.add("flash");   // restart flash
  if (rxCallTimer) clearTimeout(rxCallTimer);
  rxCallTimer = setTimeout(clearRxCall, 30000);      // auto-clear 30 s after a detection
}

// Fill the logbook form and submit it. Used by the title-bar LOG button and by
// the per-card button; no QRZ lookup, the name comes from the offline list.
async function logCallDirect(call, name, qth, address, state) {
  if (!call) { toast("No callsign detected", "err"); return false; }
  const inp = $("#log-call"); if (inp) inp.value = call;
  const nm = $("#log-name"); if (nm) nm.value = name || "";
  const qt = $("#log-qth"); if (qt) qt.value = qth || "";
  const ad = $("#log-address"); if (ad) ad.value = address || "";
  const stt = $("#log-state"); if (stt) stt.value = state || "";
  // clear any stale details so the bare call (+ auto band/freq/mode) is logged
  ["#log-grid", "#log-comment"].forEach(s => { const el = $(s); if (el) el.value = ""; });
  toast("📖 Logging " + call + "…", "ok");
  try { return await logQso(); }
  catch (e) { toast("Log: " + e.message, "err"); return false; }
}

// send the detected callsign to the logbook — no QRZ lookup, just log the call
async function logRxCall() {
  const call = ($("#rx-call")?.dataset.call || "").trim();   // NOT textContent: that is slashed
  await logCallDirect(call, "");
}

function bindCallsign() {
  const chip = $("#rx-call");
  // In the mobile deck the contact panel has no tab of its own (it sits past the
  // band scan), so the detected callsign doubles as the shortcut to it. On the
  // desktop, where the panel is simply on the page, the click still clears the
  // chip — there is nothing to navigate to.
  if (chip) chip.addEventListener("click", () => {
    const deck = document.querySelector(".console");
    const dbg = document.querySelector(".debug-zone");
    if (deck && dbg && !dbg.classList.contains("panel-off")
        && window.matchMedia("(max-width:760px)").matches) {
      deck.scrollTo({ top: dbg.offsetTop, behavior: "smooth" });
      return;
    }
    clearRxCall();
  });
  $("#rx-call-log")?.addEventListener("click", logRxCall);
  const spkSel = $("#set-spk-mode");
  if (spkSel) spkSel.addEventListener("change", async e => {
    const v = e.target.value;
    try {
      reflectAsr(await api("POST", "/api/asr/speaker",
                           { enabled: v !== "off", act: v === "act" }));
      toast(v === "act" ? "Voice ID: assign"
          : v === "observe" ? "Voice ID: observe"
                            : "Voice ID off", v === "off" ? "" : "ok");
    } catch (err) { toast("Voice ID: " + err.message, "err"); }
  });
  const listUrlSet = async url => {
    try {
      const s = await api("POST", "/api/asr/list/url", { url });
      const uin = $("#asr-list-url"); if (uin) delete uin.dataset.saved;   // take the server's value
      reflectAsr(s);
      toast(url ? "Callsign list: URL saved" : "Callsign list: default URL", "ok");
    } catch (err) { toast("Callsign list URL: " + err.message, "err"); }
  };
  $("#asr-list-url-save")?.addEventListener("click", () => listUrlSet(($("#asr-list-url")?.value || "").trim()));
  $("#asr-list-url")?.addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); listUrlSet(e.target.value.trim()); }
  });
  $("#asr-list-url-reset")?.addEventListener("click", () => listUrlSet(""));
  const listBtn = $("#asr-list-load");
  if (listBtn) listBtn.addEventListener("click", async () => {
    const src = asrListSrc(asrRegion), url = $("#asr-list-hint")?.dataset.url || "";
    const uin = $("#asr-list-url");
    if (uin && uin.value.trim() !== (uin.dataset.saved || "")) {
      toast("Callsign list: save the changed URL first (or press Default)", "err");
      return;
    }
    if (!await confirmDialog("Load the current callsign list from the " + src.who + "?\n\n"
        + (url ? url + "\n\n" : "")
        + src.size[0].toUpperCase() + src.size.slice(1) + ", takes " + src.time
        + ". The present list stays in use until the new one is ready; a notice follows when it is done.",
        { title: "CALLSIGN LIST", okText: "LOAD", cancelText: "CANCEL" })) return;
    try {
      reflectAsr(await api("POST", "/api/asr/list/load"));
      toast("Callsign list: loading", "ok");
    } catch (err) { toast("Callsign list: " + err.message, "err"); }
  });
  const tgl = $("#set-asr-callsign");
  if (tgl) tgl.addEventListener("change", async e => {
    const on = e.target.checked;
    try {
      reflectAsr(await api("POST", "/api/asr/config", { enabled: on }));
      toast(on ? "Callsign detect on" : "Callsign detect off", on ? "ok" : "");
    } catch (err) {
      e.target.checked = !on;                         // revert on failure
      toast("Callsign detect: " + err.message, "err");
    }
  });
  connectCallsignWS();
}

// ---- squelch mute: blank an interferer until it stops keying ---------------
// Client-side on purpose: it silences what YOU hear, while the S-meter, the raw
// recorder and the callsign ASR keep seeing the signal.
// One place that knows every reason the RX may be silent. Adding a further mute
// source anywhere else means adding it here, not at each call site.
function rxApplyMute() {
  const a = $("#rx-audio");
  if (a) a.muted = permMuted || sqMuted || selcallMuted || micTestActive;
}
// DROP: blanks the transmission in progress, releases itself on the busy edge
function sqSetMute(on) {
  sqMuted = on;
  sqQuietSince = Date.now();
  const b = $("#sq-mute");
  if (b) { b.classList.toggle("armed", on); b.setAttribute("aria-pressed", String(on)); }
  rxApplyMute();
}
// Second release path, for a carrier that never drops: a repeater keeps BUSY
// asserted for its whole over (and its tail), so the falling edge alone would
// leave the audio muted long after anyone stopped talking. Watch the AF level
// instead — measured on the Pi, so muting the browser side does not blind it —
// and release once it has stayed at the noise floor for SQ_QUIET_MS.
// "Quiet" cannot be a fixed number of dBFS. On a flat, un-squelched data feed
// the gap between two overs is not silence but the quieted noise of a carrier
// that is still up: measured on this station, a three-second speaker change
// sat at -37 dBFS while the old threshold waited for -55, so DROP never
// released by itself. What separates speech from a pause is not the absolute
// level but the distance to the floor the signal keeps returning to — about
// 18 dB on that recording. So the floor is tracked (a low percentile of the
// last half minute) and a pause is anything close to it. The absolute rule
// stays as well, for a feed that really does fall silent.
const SQ_SPEECH_DB = -55;            // below this is silence on any feed
const SQ_FLOOR_MARGIN_DB = 8;        // within this of the floor = a pause
const SQ_QUIET_MS = 3000;
const SQ_FLOOR_N = 150;              // ~30 s of history at the 200 ms poll
let sqQuietSince = 0, sqLev = [], sqFloor = null;
function sqFloorTrack(db) {
  if (db == null || !isFinite(db)) return;
  sqLev.push(db);
  if (sqLev.length > SQ_FLOOR_N) sqLev.shift();
  if (sqLev.length < 10) return;                  // too early to judge
  const s = [...sqLev].sort((a, b) => a - b);
  // the 5th percentile, not the 10th: nearer the true floor, which keeps the
  // margin honest if the window happens to hold little but speech
  sqFloor = s[Math.floor(s.length * 0.05)];
}
// One definition of "a pause in speech", for everything that has to let go at
// one: DROP below, and the talk timer with the voice-match mark further down.
// Two rules for it would mean two different silences, and the mark would still
// be standing on a card long after the silence that lifted DROP.
function sqIsQuiet(db) {
  if (db == null || !isFinite(db)) return false;
  return db <= SQ_SPEECH_DB
      || (sqFloor != null && db <= sqFloor + SQ_FLOOR_MARGIN_DB);
}
function sqQuietCheck(db) {
  sqFloorTrack(db);                               // keep tracking while un-muted
  if (!sqMuted) return;
  const now = Date.now();
  if (!sqIsQuiet(db)) { sqQuietSince = now; return; }
  if (now - sqQuietSince >= SQ_QUIET_MS) { sqSetMute(false); threeToneChime(); }
}
// MUTE: plain, permanent — stays until it is pressed again
function permSetMute(on) {
  permMuted = on;
  const b = $("#rx-mute");
  if (b) {
    b.classList.toggle("armed", on);
    b.setAttribute("aria-pressed", String(on));
    (b.querySelector(".pm-lbl") || b).textContent = on ? "MUTED" : "MUTE";   // only the label: the icon stays
  }
  rxApplyMute();
}
$("#rx-mute")?.addEventListener("click", () => {
  permSetMute(!permMuted);
  threeToneChime(permMuted);          // muting = descending, release = ascending
});
// three-tone chime on release — generated in the browser (WebAudio), so it is
// never mixed into the radio audio and cannot end up transmitted
let chimeCtx = null;
// down=true plays the triad in reverse, so muting and un-muting are told apart
// by ear without looking at the button
function threeToneChime(down = false) {
  try {
    chimeCtx = chimeCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (chimeCtx.state === "suspended") chimeCtx.resume();
    const t0 = chimeCtx.currentTime + 0.02;
    const notes = [659.3, 880.0, 1174.7];               // e5 · a5 · d6
    (down ? [...notes].reverse() : notes).forEach((f, i) => {
      const o = chimeCtx.createOscillator(), g = chimeCtx.createGain();
      o.type = "sine"; o.frequency.value = f;
      const t = t0 + i * 0.11;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.16, t + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.10);
      o.connect(g).connect(chimeCtx.destination);
      o.start(t); o.stop(t + 0.12);
    });
  } catch { /* no WebAudio -> silent release */ }
}
// Called from render() on every status push. The mute is lifted on the FALLING
// EDGE of the audio band's busy signal — the interferer actually stopping — not
// merely because the channel happens to be quiet: arming while nothing is being
// received would otherwise unmute again on the very next status update.
let sqPrevBusy = false;
function sqMuteCheck(st) {
  if (!st || !st.bands) return;
  const ab = st.audio_band ?? st.control_band;
  const band = st.bands.find(b => b.band === ab);
  const busy = !!(band && band.squelch_open);
  if (sqMuted && sqPrevBusy && !busy) { sqSetMute(false); threeToneChime(); }
  overEdge(busy);                      // card timer rides the same signal
  sqPrevBusy = busy;                   // tracked even while not muted, so arming
}                                      // mid-transmission already sees the edge

// ---- over timer -----------------------------------------------------------
// How long the station transmitted, taken from the audio band's BUSY signal.
// Timed from the RISING edge, not from the moment the callsign was recognised:
// recognition only happens once the call has been spoken, several seconds into
// the over. The card that is currently marked carries the reading.
//
// The total belongs to the CARD, not to the clock: every card keeps its own
// figure in data-dur-ms, and the running clock only adds to it. Switching focus
// or stopping and starting again therefore never discards what was timed — the
// count simply continues where that card left off.
let overAcc = 0;                     // ms already counted for overCard
let overStart = 0;                   // start of the running stretch, 0 = stopped
let overBusy = false, overCard = null;
// The clock runs exactly while overStart is set — one condition, so a focus
// switch can stop it even though the carrier is still up.
function overRunning() { return overStart !== 0; }
function overElapsed() {
  return overAcc + (overStart ? Date.now() - overStart : 0);
}
function overStop() {                // fold the running stretch into the total
  if (!overStart) return;            // not running -> leave the card untouched
  overAcc += Date.now() - overStart;
  overStart = 0;
  overSave();
}
// The clock face is inline SVG, not a glyph: the self-hosted fonts carry no
// ⏱/⌚, and a missing glyph would show as a blank box or nothing at all.
const CLOCK_SVG =
  '<svg class="ac-clk" viewBox="0 0 24 24" fill="none" stroke="currentColor"'
  + ' stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"'
  + ' aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
const durSet = (card, ms) => {
  const v = card?.querySelector(".ac-dv");
  if (v) v.textContent = overFmt(ms);
};
function overSave() {                // persist the total on the card itself
  if (!overCard) return;
  overCard.dataset.durMs = String(Math.round(overAcc));
  durSet(overCard, overAcc);
  overCard.querySelector(".ac-dur")?.classList.remove("live");
  overTimerStore(overCard.dataset.call, overAcc);
  overTotalPaint();
}

// ---- talk times across a reload -------------------------------------------
// The cards themselves come back from the Pi's history after a reload, but the
// times lived only in the DOM and came back as zero. They are kept per callsign
// in the browser, like the moderator flag — the count belongs to whoever is
// listening, and the backend does not run the clock.
//
// Entries carry the time they were written and are dropped after TIMER_MAX_AGE:
// talk time is a property of a ROUND, not of a station for ever, so yesterday's
// figures must not quietly add themselves to tonight's.
const TIMER_KEY = "tmv71.asrTimers";
const TIMER_MAX_AGE = 12 * 3600 * 1000;
let overTimers = {};
try {
  const raw = JSON.parse(localStorage.getItem(TIMER_KEY) || "{}");
  const now = Date.now();
  for (const [call, e] of Object.entries(raw)) {
    if (e && now - (e.ts || 0) < TIMER_MAX_AGE) overTimers[call] = e;
  }
} catch {}
function overTimerSave() {
  try { localStorage.setItem(TIMER_KEY, JSON.stringify(overTimers)); } catch {}
}
function overTimerStore(call, ms) {
  if (!call) return;
  overTimers[call] = { ms: Math.round(ms), ts: Date.now() };
  overTimerSave();
}
const overTimerGet = call => Math.round(overTimers[call]?.ms || 0);
function overTimerDrop(call) {
  if (call && delete overTimers[call]) overTimerSave();
}
function overTimerClear() {
  overTimers = {};
  overTimerSave();
}
// Sum of every card's talk time. The focused card's stored value is stale while
// its clock runs, so that one is taken live instead of from the dataset.
function overTotalPaint() {
  const el = $("#asr-total");
  if (!el) return;
  let sum = 0;
  document.querySelectorAll("#asr-log .asr-card").forEach(c => {
    if (isMod(c)) return;                      // moderator counts nowhere
    sum += (c === overCard) ? overElapsed() : (Number(c.dataset.durMs) || 0);
  });
  el.textContent = "Σ " + overFmt(sum);
  const rt = $(".rail-total");         // the same total, in the left rail's foot
  if (rt) rt.textContent = el.textContent;
}
// Point the clock at another card: bank what the old one had, then pick up that
// card's own total so a start continues it instead of restarting at zero.
// The focused card is gone (deleted, or the tray was cleared): drop the running
// stretch on the floor rather than banking it into a detached element.
function overForget() {
  overStart = 0; overAcc = 0; overCard = null;
  asrModSync();
}
// A card picked by hand outranks the voice recognition — always. The pin is
// released when the over ends (3 s pause, or the next carrier), so the correction
// applies to the over it was made in and normal operation resumes afterwards.
// A callsign actually HEARD still moves the mark: that is evidence, not a guess.
let overPin = false;
// The manual pick corrects ONE over, so it needs a way back: clicking the held
// card again releases it, a callsign actually heard releases it (evidence ends
// a correction), and the start of the next over releases it. The card keeps its
// mark either way — released only means the voice may move it again.
function overUnpin() {
  if (!overPin) return;
  overPin = false;
  document.querySelectorAll("#asr-log .asr-card.pinned")
    .forEach(c => c.classList.remove("pinned"));
}
// A hand-picked card is a label for the voice on air. Sent to the backend,
// which files it against the over that is running (or the one that just ended).
// Only worth a request while the recognition is actually listening.
function overTeach(card) {
  const call = card?.dataset.call;
  if (!call || !spkOn) return;
  api("POST", "/api/asr/mark", { call }).catch(() => {});
}
function overSetPin(card) {
  overUnpin();
  overPin = true;
  card?.classList.add("pinned");
}
// Letting go of a hand-picked card deliberately: the hold, the red "current"
// ring and the talk timer all belong to that pick, so all three go — a card
// that still counted time while looking like no card at all would be exactly
// the invisible state this button exists to avoid. The time counted so far is
// banked on the card first; releasing must not lose it.
function overRelease(card) {
  overUnpin();
  card.classList.remove("marked", "byvoice");
  asrRailSync(card);               // same for a card let go by hand
  if (overCard === card) {
    overStop();                  // fold the running stretch into the card
    overCard = null;
    overAcc = 0;
    asrModSync();                // no focused card -> MOD has nothing to act on
  }
}
// A voice assignment undone by hand. Two reasons, two outcomes: the profile
// matched the wrong station, so it goes (no undo — it relearns from the next
// labelled overs); or the profile is fine and the mark only stuck to the
// previous speaker because the pause between two overs was too short — then
// the card is let go and the profile stays.
let overVoiceSkip = "";      // call whose voice match is ignored until this over ends
async function overVoiceReject(card) {
  const call = card.dataset.call;
  // asked first: the profile is gone for good, and a slip on a green card has
  // already cost net control its voice once
  const ok = await confirmDialog(
    `${callDisp(call)} is marked by its voice.\n\n`
    + `RELEASE ONLY takes the mark off and keeps the profile — for a mark that `
    + `stayed on the previous speaker because the pause was too short.\n\n`
    + `DELETE also removes the voice profile`
    + (card.dataset.vprof ? ` (${card.dataset.vprof} overs)` : "")
    + ` — for a wrong match; it learns again from scratch.`,
    { title: "Voice match", okText: "DELETE", altText: "RELEASE ONLY", danger: true });
  if (!ok) return;
  if (ok === "alt") {
    overRelease(card);
    if (overSpeaker === card) overSpeaker = null;
    overVoiceSkip = call;        // or the next check of this over marks it again
    toast(`${callDisp(call)} released — profile kept`);
    return;
  }
  overRelease(card);
  if (overSpeaker === card) overSpeaker = null;
  try {
    reflectSpk(await api("DELETE", "/api/asr/speaker/" + encodeURIComponent(call)));
    toast(`Wrong voice match — profile ${callDisp(call)} deleted`);
  } catch (err) { toast("Voice profile: " + err.message, "err"); }
}
// Exactly one card carries the "current" mark, and the copy in the rail has to
// carry it too. Setting it by hand used to stop at the panel: the only thing
// that ever synced the rail was the running clock (overPaint), and clicking a
// card while no carrier is up leaves the clock stopped — so the mark moved in
// the panel and the margin went on showing the previous station. Moving the
// mark therefore goes through here, and the WHOLE rail is synced rather than
// the new card alone: the card that loses the mark needs it just as much.
function asrMoveMark(card, byVoice = false) {
  const box = $("#asr-log");
  box?.querySelectorAll(".asr-card.marked").forEach(c => c.classList.remove("marked"));
  box?.querySelectorAll(".asr-card.byvoice").forEach(c => c.classList.remove("byvoice"));
  if (card) {
    card.classList.add("marked");
    if (byVoice) card.classList.add("byvoice");   // mark WHY this card is current
  }
  asrRailSync();
}
function overFocus(card, byVoice = false) {
  if (byVoice && overPin) return;
  if (overCard === card) return;
  const ran = overRunning();
  // The over has been running with no card on it (the mark is released when an
  // over ends, so every over starts that way until someone is identified).
  // That stretch is somebody's talk time: the speaker's, if the over has one
  // and this card is only being announced; otherwise this card's own — the
  // station said its call late, the over was still its from the start.
  const orphan = (!overCard && ran) ? overStart : 0;
  overStop();                        // bank what the old card had
  overCard = card;
  overAcc = Number(card?.dataset.durMs) || 0;
  let from = Date.now();
  const announced = overSpeaker && overSpeaker !== card && overSpeaker.isConnected;
  if (orphan && card) {
    if (announced) overCredit(overSpeaker, from - orphan);
    else from = orphan;
  } else if (card && overLate && from - overLate.at < OVER_LATE_MS) {
    // the recogniser commits a call a moment AFTER the over ended: that over
    // ran without a card to the end, and its time is handed out here
    overCredit(announced ? overSpeaker : card, overLate.ms);
    if (!announced) overAcc = Number(card.dataset.durMs) || 0;
  }
  overLate = null;
  // The clock has to follow the mark while the over is still on air. Without
  // this it stopped at the very moment the callsign was recognised and stayed
  // stopped: overStop() clears overStart, and the only thing that sets it again
  // is the RISING edge of BUSY — which is long past by then.
  if (card && (ran || overBusy)) overStart = from;
  asrModSync();                      // MOD in the head reflects the focused card
}
// an over that ended with no card on it: how long it ran, and when it ended
let overLate = null;
const OVER_LATE_MS = 4000;
// add talk time to a card that is not the focused one
function overCredit(card, ms) {
  if (!card || !(ms > 0)) return;
  const total = (Number(card.dataset.durMs) || 0) + ms;
  card.dataset.durMs = String(Math.round(total));
  durSet(card, total);
  overTimerStore(card.dataset.call, total);
  asrRailSync(card);
  overTotalPaint();
}
// Through a repeater BUSY stays up for the whole round, so the falling edge that
// would end an over never comes: the clock keeps counting the dead carrier onto
// whichever card was marked, and the next station's over is credited to the
// previous one. Three seconds without speech — literally the same silence that
// releases DROP, by the same rule — end it instead.
//
// It used to be its own rule, and that rule was the absolute one: anything
// above -55 dBFS counted as speech. On this station's flat, un-squelched feed
// that is never reached — the gap between two overs is not silence but the
// quieted noise of a carrier that is still up, measured at -37 dBFS — so the
// mark and the clock stayed on the previous station for the whole round, even
// though DROP (which tracks the floor the signal returns to) had long let go.
// Both now ask sqIsQuiet(), so they end at the same moment, on the same pause.
const OVER_QUIET_MS = SQ_QUIET_MS;
let overQuietSince = 0;
// Who is TALKING in this over, as opposed to which card carries the mark. The
// two part when a call is announced: the net control says "DC2FK, bitte", the
// recogniser hears DC2FK and moves the mark there — but DC2FK has not spoken
// yet. Ending the over on the pause used to drop that mark, so the station that
// was just called came on the air unmarked. A card marked by a call HEARD from
// somebody else is therefore carried across the pause as the next speaker.
//   - an over that starts on a carried mark belongs to that card;
//   - one that starts unmarked belongs to the net control if a card is flagged
//     MOD (in a moderated round, the unannounced over is the moderator's), and
//     otherwise to the first call heard in it ("hier DG9RE" names the speaker);
//   - a voice match or a hand pick names the speaker outright.
// A station that only gives its own call therefore still lets go at the pause.
let overSpeaker = null;
let overIdled = false;               // the last over ended on a pause
function overModCard() {
  return [...document.querySelectorAll("#asr-log .asr-card")].find(isMod) || null;
}
function overBegin() {
  overSpeaker = overCard || overModCard();
}
function overQuietCheck(db) {
  const now = Date.now();
  // Timed from the last sample that still had speech in it, exactly as DROP
  // times its own release — so the two let go on the same poll, and the three
  // seconds are not counted from a moment that was already silent.
  if (!sqIsQuiet(db)) {
    overQuietSince = now;
    if (overIdled) {                 // speech after the pause: the next over
      overIdled = false;
      overBegin();
      // the clock runs from the first word again — on the card carried across
      // the pause, or on nobody yet (overFocus hands that stretch out later)
      if (overBusy && !overRunning()) { overStart = now; overPaint(); }
    }
    return;
  }
  if (!overQuietSince) { overQuietSince = now; return; }
  if (now - overQuietSince < OVER_QUIET_MS) return;
  const began = overQuietSince;
  overQuietSince = 0;
  overIdled = true;
  overIdle(began);
}
function overIdle(quietStart) {
  // Only the repeater case: a carrier that drops is handled in overEdge().
  if (!overBusy || !overRunning()) return;
  if (!overCard) {                 // nobody identified yet: keep it for a late call
    overLate = { ms: Math.max(0, quietStart - overStart), at: Date.now() };
    overStart = 0;
    return;
  }
  // The clock stops as of the START of the pause, not now — three seconds of
  // silence are nobody's talk time.
  overAcc += Math.max(0, quietStart - overStart);
  overStart = 0;
  overSave();
  overLetGo();
}
// The over is over (3 s pause, or BUSY fell): the pick and the mark go with it.
function overLetGo() {
  overUnpin();
  overVoiceSkip = "";              // the over is done: the voice may mark it again
  if (!overCard) return;
  // Announced by somebody else: keep the mark for the station that was called.
  // The clock stays stopped until speech resumes or the next carrier comes up.
  if (overSpeaker && overCard !== overSpeaker) { asrRailSync(overCard); return; }
  overCard.classList.remove("marked", "byvoice");
  // The copy in the margin has to let go with it. Nothing syncs a card again
  // once it is no longer the focused one (overPaint only writes while the clock
  // runs), so without this the rail would keep showing the ring and the voice
  // mark on a station that has finished.
  asrRailSync(overCard);
  overCard = null;
  overAcc = 0;
  asrModSync();
}

function overEdge(busy) {
  if (busy && !overBusy) {                           // carrier up -> clock runs
    overUnpin();                                     // a new over: the pick is done
    overStart = Date.now();
    overIdled = false;
    overBegin();
  }
  else if (!busy && overBusy) {                      // carrier gone: over ends
    if (!overCard && overStart) overLate = { ms: Date.now() - overStart, at: Date.now() };
    overStop();
    overLetGo();     // used to stay as "last heard" — and looked like on the air
  }
  overBusy = busy;
  overPaint();
}
// Always hh:mm:ss — a format that changes length (7s -> 12s -> 1:23) resizes the
// button on almost every tick; with tabular figures this one never moves.
function overFmt(ms) {
  const t = Math.max(0, Math.round(ms / 1000));
  const p2 = n => String(n).padStart(2, "0");
  return `${p2(Math.floor(t / 3600))}:${p2(Math.floor(t / 60) % 60)}:${p2(t % 60)}`;
}
function overPaint() {
  // Only a RUNNING clock writes to a card. Otherwise switching the focus would
  // stamp a stale reading over the duration the newly picked card already has.
  if (!overRunning() || !overCard) return;
  const el = overCard.querySelector(".ac-dur");
  if (!el) return;
  const ms = overElapsed();
  durSet(overCard, ms);
  el.classList.add("live");
  asrRailSync(overCard);            // one card moved, not the whole log
  // The RUNNING value has to be persisted too. It used to be painted only as
  // text while data-dur-ms and the store kept the last BANKED figure — so a
  // card whose clock was still going showed minutes and came back from a reload
  // at zero, because nothing had ever banked it. The dataset is updated every
  // tick (free), the browser store at most every few seconds, which bounds what
  // a reload can cost to TIMER_SAVE_MS.
  overCard.dataset.durMs = String(Math.round(ms));
  const now = Date.now();
  if (now - overSaveTs >= TIMER_SAVE_MS) {
    overSaveTs = now;
    overTimerStore(overCard.dataset.call, ms);
  }
  overTotalPaint();
}
const TIMER_SAVE_MS = 5000;
let overSaveTs = 0;
// The status push only arrives on a change, so the running value needs its own
// tick; it costs nothing once the clock is stopped.
setInterval(() => { if (overRunning()) overPaint(); }, 500);

// ---- talk-time evaluation -------------------------------------------------
// STATS in the panel head opens a ranking of every card in the tray by
// accumulated talk time. The focused card's stored value is stale while its
// clock runs, so that one is read live — the same rule overTotalPaint() uses.
function overStatsRows() {
  const rows = [];
  document.querySelectorAll("#asr-log .asr-card").forEach(c => {
    rows.push({
      call: c.dataset.call || c.querySelector(".ac-call")?.textContent || "",
      name: c.querySelector(".ac-name")?.textContent || "",
      ms: (c === overCard) ? overElapsed() : (Number(c.dataset.durMs) || 0),
      mod: isMod(c),
    });
  });
  // longest over first; ties (typically the untimed cards) fall back to the
  // call, which keeps the tail of the list still instead of in tray order
  rows.sort((a, b) => b.ms - a.ms || a.call.localeCompare(b.call));
  return rows;
}

function overStatsPaint() {
  const body = $("#asr-stats-rows");
  if (!body) return;
  const rows = overStatsRows();
  // the moderator keeps its own row, but below the ranking and out of every
  // figure: it neither sets the bar scale nor adds to the sum
  const rank = rows.filter(r => !r.mod);
  const mods = rows.filter(r => r.mod);
  const max = rank.length ? rank[0].ms : 0;
  const total = rank.reduce((s, r) => s + r.ms, 0);
  const empty = $("#asr-stats-empty");
  if (empty) empty.hidden = rows.length > 0;
  // an empty tray would otherwise leave a bare column header standing
  const tab = $("#asr-stats-dlg .stats-tab");
  if (tab) tab.hidden = rows.length === 0;
  body.textContent = "";
  const td = (cls, txt) => {
    const c = document.createElement("td");
    c.className = cls;
    c.textContent = txt;
    return c;
  };
  const addRow = (r, pos) => {
    const tr = document.createElement("tr");
    if (r.mod) tr.className = "st-mod";
    else if (!r.ms) tr.className = "st-zero";        // heard, but never timed
    const bar = document.createElement("td");
    bar.className = "st-bar";
    if (r.mod) {
      bar.className = "st-bar st-note";
      bar.textContent = "not counted";
    } else {
      // The bar is scaled against the LONGEST over, not against the sum: with
      // one dominant station every other bar would collapse to a sliver.
      const fill = document.createElement("i");
      fill.style.width = (max > 0 ? (r.ms / max) * 100 : 0).toFixed(1) + "%";
      bar.appendChild(fill);
    }
    tr.append(td("st-n", pos), td("st-call", callDisp(r.call)),
              td("st-name", r.name), bar, td("st-t", overFmt(r.ms)));
    body.appendChild(tr);
  };
  rank.forEach((r, i) => addRow(r, i + 1));
  mods.forEach(r => addRow(r, "M"));
  const sum = $("#asr-stats-sum"); if (sum) sum.textContent = overFmt(total);
  const cnt = $("#asr-stats-cnt");
  if (cnt) cnt.textContent = (rank.length === 1 ? "1 station" : rank.length + " stations")
    + (mods.length ? " · " + mods.length + " net control" : "");
}

let statsTimer = 0;
const statsKey = ev => {
  if (ev.key === "Escape") { ev.preventDefault(); overStatsClose(); }
};
function overStatsOpen() {
  const m = $("#asr-stats-dlg");
  if (!m) return;
  overStatsPaint();
  m.classList.add("open");
  // keep the list ticking while the carrier is up, so the dialog can stay open
  // through an over instead of having to be reopened for a current figure
  clearInterval(statsTimer);
  statsTimer = setInterval(() => { if (overRunning()) overStatsPaint(); }, 1000);
  document.addEventListener("keydown", statsKey);
  $("#asr-stats-close")?.focus();
}
function overStatsClose() {
  $("#asr-stats-dlg")?.classList.remove("open");
  clearInterval(statsTimer);
  statsTimer = 0;
  document.removeEventListener("keydown", statsKey);
}
$("#asr-stats")?.addEventListener("click", overStatsOpen);
$("#asr-stats-close")?.addEventListener("click", overStatsClose);
$("#asr-stats-dlg")?.addEventListener("mousedown", ev => {
  if (ev.target.id === "asr-stats-dlg") overStatsClose();
});
// plain-text copy of the ranking, for pasting into a net log or a mail
$("#asr-stats-copy")?.addEventListener("click", async () => {
  const rows = overStatsRows();
  if (!rows.length) { toast("No contacts to copy", "err"); return; }
  const line = (pos, r, tail = "") =>
    `${String(pos).padStart(2)}. ${r.call.padEnd(8)} ${overFmt(r.ms)}`
    + (r.name ? "  " + r.name : "") + tail;
  const rank = rows.filter(r => !r.mod);
  const txt = rank.map((r, i) => line(i + 1, r)).join("\n")
    + "\n" + " ".repeat(13)            // line the sum up under the times
    + overFmt(rank.reduce((s, r) => s + r.ms, 0)) + "  (total)"
    + rows.filter(r => r.mod)
        .map(r => "\n" + line("M", r, "  (net control, not counted)")).join("");
  try {
    await navigator.clipboard.writeText(txt);
    toast("Evaluation copied", "ok");
  } catch { toast("Clipboard not available", "err"); }
});


// Every state change is confirmed by the chime — switching on, switching off by
// hand, and the automatic release (sqMuteCheck). The click doubles as the user
// gesture browsers require before an AudioContext may start.
$("#sq-mute")?.addEventListener("click", () => {
  sqSetMute(!sqMuted);
  threeToneChime(sqMuted);            // muting = descending, release = ascending
});

// Learned voices, shown on the button they belong to; blank at zero, so an
// unused feature does not put a bare "0" into the panel head. Every message that
// changes the profile set carries the new count, because a status push only
// happens on a mode change and the number would otherwise stand still.
function spkCountPaint(n) {
  const vn = $("#asr-spk-n");
  if (vn) vn.textContent = n ? String(n) : "";
  const rn = $(".rail-vn");            // the same figure in the right rail's foot
  if (rn) rn.textContent = n ? String(n) : "";
  const st = $("#spk-profiles");
  if (st) st.textContent = n ?? 0;
}

// The learned voices, listed in their own dialog with the number of overs each
// profile rests on — and the segmenter's own tally underneath, because "why has it
// learned only one voice?" is the first question the bare count raises. Most
// overs carry no callsign at all, and only an over that does can be filed.
// Jammers have no callsign: each is a numbered profile (JAMMER-n) with an
// optional nickname, how many overs taught it, how often it was dropped and
// when last. Renamed in place: click the name (or ✎), Enter saves, Esc cancels.
function spkJamPaint(k) {
  const box = $("#spk-jam-list"); if (!box) return;
  box.textContent = "";
  const list = k.jammer_info || [];
  const del = (key, btn) => async () => {
    btn.disabled = true;
    try { reflectSpk(await api("DELETE", "/api/asr/speaker/" + encodeURIComponent(key))); }
    catch (err) { btn.disabled = false; toast("Jammer: " + err.message, "err"); }
  };
  for (const j of list) {
    const row = document.createElement("div");
    row.className = "spk-row spk-jammer";
    const nm = document.createElement("b");
    nm.textContent = j.name || callDisp(j.key);
    nm.title = j.name ? `${j.key} — click to rename` : "Click to give it a name";
    const info = document.createElement("span");
    const last = j.last ? new Date(j.last * 1000).toLocaleString([], { dateStyle: "short", timeStyle: "short" }) : "";
    info.textContent = `${j.n} over${j.n === 1 ? "" : "s"} · ${j.drops} drop${j.drops === 1 ? "" : "s"}`
      + (last ? ` · last ${last}` : "");
    const edit = document.createElement("button");
    edit.type = "button"; edit.className = "spk-x spk-edit"; edit.textContent = "✎";
    edit.title = "Rename";
    const startEdit = () => {
      const inp = document.createElement("input");
      inp.className = "spk-name-in"; inp.maxLength = 24; inp.value = j.name || "";
      inp.placeholder = j.key;
      nm.replaceWith(inp); inp.focus(); inp.select();
      let done = false;
      const finish = async save => {
        if (done) return; done = true;
        if (!save) { inp.replaceWith(nm); return; }
        try { reflectSpk(await api("PATCH", "/api/asr/speaker/" + encodeURIComponent(j.key)
                                   + "/name", { name: inp.value })); }
        catch (err) { toast("Rename: " + err.message, "err"); inp.replaceWith(nm); }
      };
      inp.addEventListener("keydown", e => {
        if (e.key === "Enter") { e.preventDefault(); finish(true); }
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(false); }
      });
      inp.addEventListener("blur", () => finish(true));
    };
    nm.addEventListener("click", startEdit);
    edit.addEventListener("click", startEdit);
    const off = document.createElement("button");
    off.type = "button"; off.className = "spk-jam on"; off.textContent = "JAM";
    off.title = "Clear the jammer flag — the voice moves to VOICES and is no longer dropped";
    off.addEventListener("click", async () => {
      off.disabled = true;
      try { reflectSpk(await api("POST", "/api/asr/speaker/" + encodeURIComponent(j.key)
                                 + "/jammer", { on: false })); }
      catch (err) { off.disabled = false; toast("Jammer flag: " + err.message, "err"); }
    });
    const x = document.createElement("button");
    x.type = "button"; x.className = "spk-x"; x.textContent = "✕";
    x.title = "Forget this jammer";
    x.addEventListener("click", del(j.key, x));
    row.append(nm, info, edit, off, x);
    box.appendChild(row);
  }
  if (!list.length) {
    const e = document.createElement("div");
    e.className = "spk-row spk-empty";
    e.textContent = "no jammer learned yet — press JAMMER while one speaks";
    box.appendChild(e);
  }
}
let spkLast = null;          // last profile state painted (for CLEAR ALL's count)
function spkListPaint(k) {
  spkLast = k;
  spkJamPaint(k);
  const box = $("#spk-list");
  if (box) {
    box.textContent = "";
    const jamSet = new Set(k.jammers || []);
    const vinfo = new Map((k.voices || []).map(v => [v.call, v]));
    const when = t => t ? new Date(t * 1000).toLocaleString([], { dateStyle: "short", timeStyle: "short" }) : "";
    for (const [call, n] of (k.calls || [])) {
      if (jamSet.has(call)) continue;          // listed under JAMMERS
      const v = vinfo.get(call) || {};
      const row = document.createElement("div");
      row.className = "spk-row";
      const c = document.createElement("b"); c.textContent = callDisp(call);
      const o = document.createElement("span");
      o.className = "spk-info";
      const l1 = document.createElement("span");
      l1.className = "spk-l1";
      l1.textContent = (n === 1 ? "1 over" : n + " overs")
        + (v.name ? " · " + v.name + (v.city ? ", " + v.city : "") : "");
      const l2 = document.createElement("span");
      l2.className = "spk-l2";
      const first = when(v.first), last = when(v.ts);
      l2.textContent = [
        first && first !== last ? "since " + first : "",
        last ? "learned " + last : "",
        v.near ? `closest ${callDisp(v.near)} ${Number(v.near_score).toFixed(2)}` : "",
      ].filter(Boolean).join(" · ");
      // a close neighbour is what gets two voices confused
      l2.classList.toggle("near", Number(v.near_score) >= 0.75);
      l2.title = v.near ? `Most similar profile: ${v.near} (cosine ${v.near_score}). `
        + "Above ~0.75 the two are easily confused." : "";
      o.append(l1, l2);
      // jammer flag: auto-DROP listens for the flagged voices
      const isJam = (k.jammers || []).includes(call);
      row.classList.toggle("spk-jammer", isJam);
      const j = document.createElement("button");
      j.type = "button"; j.className = "spk-jam" + (isJam ? " on" : ""); j.textContent = "JAM";
      j.setAttribute("aria-pressed", String(isJam));
      j.title = isJam ? "Flagged as a jammer — click to clear" : "Flag this voice as a jammer (auto-DROP)";
      j.addEventListener("click", async () => {
        j.disabled = true;
        try { reflectSpk(await api("POST", "/api/asr/speaker/"
                                   + encodeURIComponent(call) + "/jammer", { on: !isJam })); }
        catch (err) { j.disabled = false; toast("Jammer flag: " + err.message, "err"); }
      });
      const x = document.createElement("button");
      x.type = "button"; x.className = "spk-x"; x.textContent = "✕";
      x.title = "Discard the voice profile of " + call;
      x.addEventListener("click", async () => {
        x.disabled = true;
        try { reflectSpk(await api("DELETE", "/api/asr/speaker/"
                                   + encodeURIComponent(call))); }
        catch (err) { x.disabled = false; toast("Voice profile: " + err.message, "err"); }
      });
      row.append(c, o, j, x);
      box.appendChild(row);
    }
    if (!(k.calls || []).length) {
      const e = document.createElement("div");
      e.className = "spk-row spk-empty";
      e.textContent = "no voice learned yet";
      box.appendChild(e);
    }
  }
  spkSearch();
  const seg = $("#spk-seg"), g = k.seg;
  if (seg && g) {
    // What was learned, and what was deliberately not: an over is only filed
    // under a callsign when that call is the speaker's own by the look of it
    // (see the enrolment rule), so the skipped counts are the interesting ones.
    const learned = (g.enrol || 0) + (g.order || 0);
    seg.textContent = g.overs
      ? `overs: ${g.overs} · learned ${learned} (by order ${g.order || 0})`
        + ` · skipped: too short ${g.short}, brief ${g.brief || 0},`
        + ` early mention ${g.early || 0}, two callsigns ${g.multi},`
        + ` unlisted ${g.void || 0}`
        + ` · refused: voice of a known station ${g.known || 0},`
        + ` unlike its profile ${g.foreign || 0}, net control ${(g.modvoice || 0) + (g.mod || 0)},`
        + ` repeater call ${g.relay || 0}, no browser connected ${g.unwatched || 0} · profiles started over ${g.restart || 0}`
        + ` · without a callsign ${g.nocall} · of those matched ${g.accept}`
        + ` · during the over: ${g.live || 0} checked, ${g.liveok || 0} matched`
      : "no overs evaluated yet";
  }
}

function reflectSpk(k) {
  const jd = $("#set-jam-drop");
  if (jd) { jd.checked = !!k.jam_drop; jd.disabled = !k.available; }
  const jt = $("#jam-threshold");
  if (jt && k.jam_threshold != null && document.activeElement !== jt) {
    jt.value = k.jam_threshold; jamThrUi(k.jam_threshold);
  }
  const sel = $("#set-spk-mode");
  if (sel) {
    sel.value = !k.enabled ? "off" : (k.act ? "act" : "observe");
    sel.disabled = !k.available;
  }
  spkCountPaint(k.profiles);        // panel button + the figure in Settings
  const rv = $(".rail-voice");         // the lamp in the right rail's foot
  if (rv) {
    rv.classList.toggle("on", !!k.enabled);
    rv.title = !k.available ? "Voice ID: speaker model missing"
      : !k.enabled ? "Voice ID off"
      : k.act ? `Voice ID is assigning (${k.profiles} profiles)`
              : `Voice ID is observing only (${k.profiles} profiles)`;
  }
  spkListPaint(k);
  // the panel button switches the recognition on and off; WHICH stage it runs
  // in stays with the selector in Settings, so one click here never silently
  // promotes "observe" to "assign"
  const b = $("#asr-voice");
  if (b) {
    b.disabled = !k.available;
    b.classList.toggle("on", !!k.enabled);
    b.classList.toggle("act", !!(k.enabled && k.act));
    b.setAttribute("aria-pressed", k.enabled ? "true" : "false");
    b.title = !k.available ? "Voice ID: speaker model missing on the Pi"
      : !k.enabled ? "Voice ID off — switch on"
      : k.act ? `Voice ID is assigning (${k.profiles} profiles) — switch off`
              : `Voice ID is observing only (${k.profiles} profiles) — switch off`;
  }
  const ab = $("#asr-assign");
  if (ab) {
    ab.disabled = !k.available;
    ab.classList.toggle("act", !!(k.enabled && k.act));
    ab.setAttribute("aria-pressed", k.enabled && k.act ? "true" : "false");
    ab.title = !k.available ? "Voice ID: speaker model missing on the Pi"
      : k.act ? "Assigning: a recognised voice moves the mark and the talk timer — switch off"
              : "Observing only: switch on to let a recognised voice move the mark and the talk timer";
  }
  spkOn = !!k.enabled;
  spkAct = !!k.act;
}
let spkOn = false, spkAct = false;
// PROFILES sits next to STATS: same panel, same kind of dialog. It is opened
// rarely, so it fetches the current state each time rather than relying on
// whatever the last status push happened to carry.
const spkKey = ev => {
  if (ev.key === "Escape") { ev.preventDefault(); spkDlgClose(); }
};
// filter both lists; the field survives a repaint, since every push rebuilds the
// rows. A zero may be typed as 0 or as the slashed one the list shows.
function spkSearch() {
  const q = ($("#spk-search")?.value || "").trim().toUpperCase().replace(/Ø/g, "0");
  ["#spk-jam-list", "#spk-list"].forEach(sel => {
    const box = $(sel);
    if (!box) return;
    box.querySelector(".spk-nohit")?.remove();
    const rows = [...box.querySelectorAll(".spk-row:not(.spk-empty)")];
    rows.forEach(r => {
      const t = ((r.querySelector("b")?.textContent || "") + " "
                 + (r.querySelector(".spk-l1")?.textContent || "")).toUpperCase().replace(/Ø/g, "0");
      r.hidden = !!q && !t.includes(q);
    });
    if (q && rows.length && rows.every(r => r.hidden)) {
      const e = document.createElement("div");
      e.className = "spk-row spk-empty spk-nohit";
      e.textContent = "no match";
      box.appendChild(e);
    }
  });
}
$("#spk-search")?.addEventListener("input", spkSearch);
async function spkDlgOpen() {
  const m = $("#asr-spk-dlg");
  if (!m) return;
  const sf = $("#spk-search"); if (sf) sf.value = "";
  try { reflectSpk(await api("GET", "/api/asr/speaker")); }
  catch (err) { toast("Stimmprofile: " + err.message, "err"); return; }
  m.classList.add("open");
  document.addEventListener("keydown", spkKey);
  $("#asr-spk-close")?.focus();
}
function spkDlgClose() {
  $("#asr-spk-dlg")?.classList.remove("open");
  document.removeEventListener("keydown", spkKey);
}
$("#asr-profiles")?.addEventListener("click", spkDlgOpen);
// JAMMER: label the over in progress (or the one just ended) as a jammer
$("#asr-jammer")?.addEventListener("click", async () => {
  try {
    const r = await api("POST", "/api/asr/jammer");
    // "previous": filed already, the enrol push brings the toast with the name;
    // "current": filed when the over ends
    if (r.learned === "current") toast("This over is learned as a jammer when it ends", "ok");
    else if (!r.learned) toast("Nothing to learn — Voice ID off, or no over in the last 12 s", "err");
  } catch (err) { toast("Jammer: " + err.message, "err"); }
});
function jamThrUi(v) {
  const el = $("#jam-threshold-val"); if (el) el.textContent = Number(v).toFixed(2);
  const sl = $("#jam-threshold");
  if (sl) sl.style.setProperty("--gpct", ((v - sl.min) / (sl.max - sl.min) * 100) + "%");
}
$("#set-jam-drop")?.addEventListener("change", async e => {
  const on = e.target.checked;
  try {
    reflectAsr(await api("POST", "/api/asr/speaker", on ? { enabled: true, jam_drop: true } : { jam_drop: false }));
    toast(on ? "Auto-DROP on jammers on" : "Auto-DROP on jammers off", on ? "ok" : "");
  } catch (err) { e.target.checked = !on; toast("Auto-DROP: " + err.message, "err"); }
});
$("#jam-threshold")?.addEventListener("input", e => jamThrUi(e.target.value));
$("#jam-threshold")?.addEventListener("change", async e => {
  try { reflectAsr(await api("POST", "/api/asr/speaker", { jam_threshold: Number(e.target.value) })); }
  catch (err) { toast("Jammer threshold: " + err.message, "err"); }
});
$("#asr-spk-close")?.addEventListener("click", spkDlgClose);
$("#spk-clear")?.addEventListener("click", async () => {
  const jam = new Set(spkLast?.jammers || []);
  const n = (spkLast?.calls || []).filter(([c]) => !jam.has(c)).length;
  if (!n) { toast("No voices learned", "ok"); return; }
  const ok = await confirmDialog(
    `Discard all ${n} learned voices? The jammer profiles stay;`
    + " the Pi keeps the previous file as speakers.json.bak.",
    { title: "CLEAR ALL", okText: "DELETE", cancelText: "CANCEL", danger: true });
  if (!ok) return;
  try {
    const r = await api("DELETE", "/api/asr/speaker");
    reflectSpk(r);
    toast(`${r.removed} voice profiles discarded`, "ok");
  } catch (err) { toast("Voice profiles: " + err.message, "err"); }
});
$("#asr-spk-dlg")?.addEventListener("mousedown", ev => {
  if (ev.target.id === "asr-spk-dlg") spkDlgClose();
});

// The second stage, next to the switch that enables recognition at all.
// Turning it on also turns recognition on: a stage that acts on nothing would
// be a dead switch, and the settings selector reads the same way.
$("#asr-assign")?.addEventListener("click", async () => {
  const want = !spkAct;
  try {
    reflectAsr(await api("POST", "/api/asr/speaker",
                         want ? { enabled: true, act: true } : { act: false }));
    toast(want ? "Voice ID: assigning" : "Voice ID: observing only", want ? "ok" : "");
  } catch (err) { toast("Voice ID: " + err.message, "err"); }
});

$("#asr-voice")?.addEventListener("click", async () => {
  try {
    reflectAsr(await api("POST", "/api/asr/speaker", { enabled: !spkOn }));
    toast(spkOn ? "Voice ID on" : "Voice ID off", spkOn ? "ok" : "");
  } catch (err) { toast("Voice ID: " + err.message, "err"); }
});

// ---- speaker recognition (voice) ------------------------------------------
// The backend embeds every over and either files it under the callsign the ASR
// heard (enrolment, free) or matches it against the profiles. Stage 1 only
// reports what it would have decided; stage 2 moves the mark and the timer.
function asrVoice(m) {
  // The backend's "over" ends on a 0.6 s pause — a breath, for a listener. A
  // hand pick therefore no longer lets go here: it is released with the mark,
  // on the 3 s pause or the next carrier (overIdle / overEdge), so the white
  // hold and the red ring go together instead of one after the other.
  if (m.event === "start") return;
  if (m.event === "jam") {
    // auto-DROP: a flagged jammer is speaking — the same DROP as the button,
    // released by the same pause / busy-edge rules
    if (!sqMuted) sqSetMute(true);
    const who = m.name || callDisp(m.call);
    toast(`Auto-DROP: ${who} (${Number(m.score).toFixed(2)})`, "err");
    voiceLast = `Auto-DROP: ${who} ${Number(m.score).toFixed(2)}`
      + (m.other ? ` (best regular ${callDisp(m.other)} ${Number(m.other_score).toFixed(2)})` : "");
    voicePaint();
    return;
  }
  if (m.event === "enrol" && m.jammer) {
    spkCountPaint(m.profiles);
    toast(m.new ? `New jammer learned: ${m.name || m.call}`
                : `Jammer ${m.name || m.call}: ${m.n} overs learned`, "ok");
    api("GET", "/api/asr/speaker").then(reflectSpk).catch(() => {});
    return;
  }
  if (m.event === "enrol") {
    spkCountPaint(m.profiles);
    // the list in Settings shows per-call counts, which the message does not
    // carry — refresh it from the source instead of guessing
    api("GET", "/api/asr/speaker").then(reflectSpk).catch(() => {});
    const card = asrCards.get(m.call);
    if (card) {
      card.dataset.vprof = m.n;                            // overs behind the profile
      asrVoiceNote(card, `Voice profile: ${m.n} over${m.n === 1 ? "" : "s"}`);
    }
    return;
  }
  if (m.event !== "match") return;
  const card = m.call ? asrCards.get(m.call) : null;
  const line = !m.call ? "Voice: no profile"
    : `Voice: ${callDisp(m.call)} ${m.score.toFixed(2)}`
      + (m.second ? ` (ahead of ${callDisp(m.second)}, margin ${m.margin.toFixed(2)})` : "")
      + (m.accept ? (m.act ? " — assigned" : m.final ? " — after the over" : " — would assign") : " — not certain enough");
  // Stage 1 annotates and stops there, so the decision can be compared with what
  // actually happened before anything is allowed to act on it.
  if (card) asrVoiceNote(card, line);
  voiceLast = line;
  voicePaint();
  // A card picked by hand outranks the voice: while the pin holds, the mark is
  // not moved either, so what is highlighted and what the timer counts on can
  // never drift apart.
  if (!m.accept || !m.act || !card || overPin) return;
  if (m.call === overVoiceSkip) return;          // just released by hand, this over
  overSpeaker = card;                            // the voice says who is talking
  asrMoveMark(card, true);
  overFocus(card, true);                         // no-op while a manual pin holds
  overPaint();
}
// the last decision, shown above the card tray so stage 1 is visible without
// hovering every card
let voiceLast = "";
function voicePaint() {
  const el = $("#asr-voice-note");
  if (el) el.textContent = voiceLast;
}
// The tooltip keeps ONE line per kind — the profile size and the latest match —
// replaced on every update. (It used to append, and the old German prefixes it
// tried to cut no longer matched, so every over added another line.)
function asrVoiceNote(card, line) {
  if (line.startsWith("Voice profile")) card.dataset.vpline = line;
  else card.dataset.vmline = line;
  if (asrTip && asrTip.dataset.for === card.dataset.call) asrTipShow(card);
}

// ---- ASR contact cards (debug panel under band scan) ----------------------
// Every recognised contact becomes one index card, newest first. A call heard
// again does NOT add a second card: the existing one is refreshed, moved back to
// the front, flashed and marked. The raw recogniser detail (confidence, signal,
// band, what Vosk actually heard, the rejected N-best candidates) lives in the
// hover tooltip so the card itself stays readable.
const asrCards = new Map();                          // callsign -> card element

// ---- moderator flag -------------------------------------------------------
// Net control holds the frequency for most of a round, so counting its overs
// would swamp the ranking. A flagged card keeps its own timer running and
// visible, it is only left out of the sums. The flag lives in localStorage
// rather than on the server: it belongs to whoever is watching this round, and
// it has to survive the history rebuild after a reload, which recreates every
// card object from scratch.
const MOD_KEY = "tmv71.asrMods";
let asrMods = new Set();
try { asrMods = new Set(JSON.parse(localStorage.getItem(MOD_KEY) || "[]")); } catch {}
const isMod = card => card?.dataset.mod === "1";
const asrModSave = () => {
  try { localStorage.setItem(MOD_KEY, JSON.stringify([...asrMods])); } catch {}
  asrModPush();
};
// the Pi needs the list too: no voice is learned for a contact flagged MOD
function asrModPush() {
  api("POST", "/api/asr/mods", { calls: [...asrMods] }).catch(() => {});
}
function asrSetMod(card, on) {
  if (!card) return;
  const call = card.dataset.call || "";
  card.classList.toggle("mod", on);
  card.dataset.mod = on ? "1" : "";
  const had = asrMods.has(call);
  if (on) asrMods.add(call); else asrMods.delete(call);
  if (had !== on) asrModSave();      // building a card must not rewrite the list
  asrModSync();
  asrRailSync(card);                 // the copy in the rail wears the colour too
  overTotalPaint();
  if (statsTimer) overStatsPaint();          // ranking is open -> reshuffle now
}
// MOD in the panel head acts on the card the talk timer is pointed at — the one
// clicked last, or the station currently being heard. Keeping the button out of
// the card leaves the tight bottom row (time · duration · count · log) alone.
function asrModSync() {
  const b = $("#asr-mod");
  if (!b) return;
  const call = overCard?.dataset.call || "";
  const on = isMod(overCard);
  b.disabled = !overCard;
  b.classList.toggle("on", on);
  b.setAttribute("aria-pressed", on ? "true" : "false");
  b.title = !call ? "Click a card, then mark it as net control"
    : on ? call + " is net control — talk time not counted, voice learned from hand picks only (click to undo)"
         : call + " — mark as net control: talk time not counted, voice learned from hand picks only";
}
$("#asr-mod")?.addEventListener("click", () => {
  if (!overCard) return;
  const on = !isMod(overCard);
  asrSetMod(overCard, on);
  if (on) asrModCheck(overCard.dataset.call);
});
// Flagging net control checks the voice profiles at once: one that sounds like
// it was almost certainly learned from its announcements ("DK1FAM, bitte") and
// keeps stealing its matches. Offered for deletion, never deleted unasked.
async function asrModCheck(call) {
  if (!call || !spkOn) return;
  let r;
  try { r = await api("GET", "/api/asr/speaker/" + encodeURIComponent(call) + "/near"); }
  catch { return; }
  if (!r.known) { toast(`MOD ${callDisp(call)}: no voice profile yet — click its card while it speaks`); return; }
  if (!r.near.length) { toast(`MOD ${callDisp(call)}: no profile sounds like it`); return; }
  const list = r.near.map(n => `${callDisp(n.call)} ${n.score.toFixed(2)}`).join(", ");
  const ok = await confirmDialog(
    `These profiles sound like net control ${callDisp(call)} and probably hold its `
    + `announcements: ${list}. Delete them? They learn again when the stations speak.`,
    { title: "Profiles like MOD", okText: "DELETE", danger: true });
  if (!ok) return;
  for (const n of r.near) {
    try { reflectSpk(await api("DELETE", "/api/asr/speaker/" + encodeURIComponent(n.call))); }
    catch (err) { toast("Voice profile: " + err.message, "err"); return; }
  }
  toast(`Deleted ${r.near.length} profile${r.near.length === 1 ? "" : "s"} like MOD ${callDisp(call)}`);
}

// Avatar: derived from the CALLSIGN, which is what tells two contacts apart.
// The letters after the region digit are the distinguishing part (DL7AF -> AF),
// and the hue is a stable hash of the whole call, so a station always looks the
// same across sessions without storing anything.
function asrAvatar(call) {
  const suffix = (call.match(/\d(\w+)$/) || [, call.slice(-2)])[1];
  let h = 0;
  for (let i = 0; i < call.length; i++) h = (h * 31 + call.charCodeAt(i)) >>> 0;
  return { text: suffix.slice(0, 2), hue: h % 360 };
}

// Licence classes, in the order they are held: Germany issues A/E/N, the USA
// Novice, Technician, General, Advanced and Extra. The boxes carry the code and
// the lit one names itself in its tooltip; Tech Plus (P) is a Technician.
const KLASS_SETS = {de: ["A", "E", "N"], us: ["N", "T", "G", "A", "E"]};
const KLASS_NAMES = {
  de: {A: "Class A", E: "Class E", N: "Class N (trainee)"},
  us: {N: "Novice", T: "Technician", P: "Technician Plus", G: "General",
       A: "Advanced", E: "Amateur Extra"},
};
let asrRegion = "de";                                 // as the backend reports it
const klassList = () => KLASS_SETS[asrRegion] || KLASS_SETS.de;
function asrSetKlass(card, klass) {
  let on = (klass || "").toUpperCase();
  if (asrRegion === "us" && on === "P") on = "T";     // Tech Plus lights T
  const names = KLASS_NAMES[asrRegion] || {};
  const box = card.querySelector(".ac-klass");
  if (box) box.title = (klass && names[klass.toUpperCase()]) || "Licence class";
  card.querySelectorAll(".ac-klass .ack").forEach(
    el => el.classList.toggle("on", el.textContent === on));
}

// The class boxes belong to the region, so a switch has to reach the cards
// that are already on screen — they would otherwise keep Germany's A/E/N.
function asrCardsRebuildKlass() {
  document.querySelectorAll(".asr-card").forEach(card => {
    const box = card.querySelector(".ac-klass");
    if (!box) return;
    const lit = box.querySelector(".ack.on");
    const was = lit ? lit.textContent : "";
    box.textContent = "";
    for (const k of klassList()) {
      const i = document.createElement("i");
      i.className = "ack"; i.textContent = k;
      box.appendChild(i);
    }
    asrSetKlass(card, was);
  });
}

function asrCardBuild(e) {
  const card = document.createElement("div");
  card.className = "asr-card";
  card.dataset.call = e.call;      // real value: .ac-call is slashed for display
  const av = asrAvatar(e.call);
  const mk = (tag, cls, txt) => {
    const n = document.createElement(tag); n.className = cls;
    if (txt != null) n.textContent = txt;
    return n;
  };
  const avatar = mk("span", "ac-avatar", av.text);
  card.style.setProperty("--ac-hue", av.hue);        // avatar AND card tint
  const head = mk("div", "ac-head");
  const callEl = mk("span", "ac-call", callDisp(e.call));
  callEl.title = "Correct the callsign";
  callEl.addEventListener("click", ev => { ev.stopPropagation(); asrEditCall(card); });
  head.append(avatar, callEl);
  // every licence class of the region is shown; the holder's own one is lit
  const kl = mk("span", "ac-klass");
  for (const k of klassList()) kl.appendChild(mk("i", "ack", k));
  head.appendChild(kl);
  card.appendChild(head);
  asrSetKlass(card, e.klass);
  card.appendChild(mk("div", "ac-name", e.name || ""));
  card.appendChild(mk("div", "ac-city", townLine(e)));
  const foot = mk("div", "ac-foot");
  // the duration doubles as the start/stop control for this card's talk timer —
  // a separate glyph button would clash with the ▶ that logs to Wavelog
  const dur = mk("button", "ac-dur");
  dur.innerHTML = CLOCK_SVG + '<span class="ac-dv">00:00:00</span>';
  dur.type = "button";
  dur.title = "Start / stop this station's talk timer";
  dur.addEventListener("click", ev => {
    ev.stopPropagation();
    overSetPin(card);                // starting a timer by hand is a manual pick
    overSpeaker = card;
    overTeach(card);
    overFocus(card);
    if (overRunning()) overStop();
    else overStart = Date.now();     // resumes this card's own total
    overPaint();
  });
  foot.append(mk("span", "ac-time"), dur);
  card.appendChild(foot);
  // log this contact to Wavelog — same path as the title-bar LOG button, but
  // with the name from the BNetzA list pre-filled
  const log = mk("button", "ac-log", "▶");
  log.type = "button";
  log.title = "Log the QSO with " + e.call + " to Wavelog";
  log.setAttribute("aria-label", "Log QSO with " + e.call + "");
  log.addEventListener("click", async ev => {
    ev.stopPropagation();
    if (log.disabled) return;
    log.disabled = true;
    const ok = await logCallDirect(e.call, e.name || "", e.city || "",
                                   addressLine(e), e.state || "");
    log.disabled = false;
    card.classList.toggle("logged", !!ok);           // marks it as already logged
  });
  // bottom row: time … [count] [log]; .ac-count carries margin-left:auto,
  // so it and the button that follows it are pushed to the right edge
  foot.append(mk("span", "ac-count"), log);
  asrSetMod(card, asrMods.has(e.call));              // restore a remembered flag
  const kept = overTimerGet(e.call);                 // ...and the talk time
  if (kept) { card.dataset.durMs = String(kept); durSet(card, kept); }
  // remove a misrecognised contact — server-side, so it cannot come back from
  // the history when the panel is reopened
  // clicking the card itself moves the "current" mark — and with it the over
  // timer — onto this contact, for when the wrong one is marked or the ASR
  // attributed the over to the previous station
  card.addEventListener("click", () => {
    // a second click on the held card lets go of it again
    if (overPin && card.classList.contains("pinned")) { overRelease(card); return; }
    // a card the VOICE put the mark on, clicked: the match was wrong. Let go of
    // it and delete that profile — it would only pull the next over again.
    if (card.classList.contains("byvoice")) { overVoiceReject(card); return; }
    // the pin first, the mark second: the mark is what syncs the margin, and the
    // hold ring belongs to the same pick, so it has to be on the card by then
    overSetPin(card);           // hand-picked: the voice must not move it again
    overSpeaker = card;         // ...and it is the one talking, not one called
    asrMoveMark(card);
    overTeach(card);            // ...and it teaches the voice recognition
    overFocus(card);            // deliberately no repaint — see overPaint()
  });
  const del = mk("button", "ac-del", "✕");
  del.type = "button";
  del.title = "Misrecognised — remove the card";
  del.setAttribute("aria-label", "Remove card " + e.call + "");
  del.addEventListener("click", ev => {
    ev.stopPropagation();
    asrDropCall(e.call);
  });
  card.appendChild(del);
  return card;
}

// Correct a wrongly recognised callsign in place. The card keeps its talk time,
// its repeat count and its position; the backend renames it in the log for every
// client AND moves the voice profile, so a mis-heard call does not leave a
// voiceprint behind under a name that never existed.
function asrEditCall(card) {
  const el = card.querySelector(".ac-call");
  if (!el || el.querySelector("input")) return;
  const old = card.dataset.call || "";
  const inp = document.createElement("input");
  inp.className = "ac-edit";
  inp.type = "text";
  inp.value = old;
  inp.maxLength = 12;
  inp.spellcheck = false;
  let done = false;
  const close = () => { if (!done) { done = true; el.textContent = callDisp(old); } };
  const commit = async () => {
    const nu = inp.value.trim();
    done = true;
    el.textContent = callDisp(nu.length >= 3 ? nu : old);
    if (nu.length < 3 || nu === old) { el.textContent = callDisp(old); return; }
    try {
      // the "asrrename" broadcast that follows updates this card like any other
      await api("PATCH", "/api/asr/log/" + encodeURIComponent(old), { call: nu });
    } catch (err) {
      el.textContent = callDisp(old);
      toast("Callsign: " + err.message, "err");
    }
  };
  inp.addEventListener("input", () => {
    inp.value = inp.value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  });
  inp.addEventListener("click", ev => ev.stopPropagation());
  inp.addEventListener("keydown", ev => {
    ev.stopPropagation();
    if (ev.key === "Enter") { ev.preventDefault(); commit(); }
    else if (ev.key === "Escape") { ev.preventDefault(); close(); }
  });
  inp.addEventListener("blur", close);          // clicking away cancels, never renames
  el.textContent = "";
  el.appendChild(inp);
  inp.focus();
  inp.select();
}

// Apply a rename that came back from the backend (this client or another one).
function asrRenameCard(m) {
  const card = asrCards.get(m.old);
  if (!card) return;
  asrCards.delete(m.old);
  const twin = asrCards.get(m.new);
  if (twin && twin !== card) {
    // the corrected call already has a card: fold this one into it rather than
    // leaving two cards for one station
    if (overCard === card) overStop();      // bank the running stretch FIRST,
                                            // or it would go down with the card
    twin.dataset.durMs = String((Number(twin.dataset.durMs) || 0)
                              + (Number(card.dataset.durMs) || 0));
    twin.dataset.count = String((Number(twin.dataset.count) || 0)
                              + (Number(card.dataset.count) || 0));
    const cnt = twin.querySelector(".ac-count");
    if (cnt) cnt.textContent = Number(twin.dataset.count) > 1
      ? "×" + twin.dataset.count : "";
    if (overCard === card) { overCard = null; overFocus(twin); }
    durSet(twin, Number(twin.dataset.durMs) || 0);
    overTimerDrop(m.old);                    // the merged time lives under the
    overTimerStore(m.new, Number(twin.dataset.durMs) || 0);   // corrected call
    card.remove();
    asrTipHide(); asrFillSlots(); overTotalPaint();
    return;
  }
  card.dataset.call = m.new;
  const av = asrAvatar(m.new);
  card.style.setProperty("--ac-hue", av.hue);
  const avEl = card.querySelector(".ac-avatar"); if (avEl) avEl.textContent = av.text;
  const cEl = card.querySelector(".ac-call"); if (cEl) cEl.textContent = callDisp(m.new);
  const nEl = card.querySelector(".ac-name"); if (nEl) nEl.textContent = m.name || "";
  const tEl = card.querySelector(".ac-city"); if (tEl) tEl.textContent = townLine(m);
  asrSetKlass(card, m.klass);
  asrCards.set(m.new, card);
  if (asrMods.delete(m.old)) { asrMods.add(m.new); asrModSave(); }   // flag follows
  const t = overTimerGet(m.old);                                    // time too
  if (t) { overTimerDrop(m.old); overTimerStore(m.new, t); }
  asrModSync();
}

// the hover tooltip is a single shared, fixed-positioned node: inside the
// scrolling card grid an absolutely positioned one would be clipped
let asrTip = null;
function asrTipShow(card) {
  const d = card.dataset;
  const txt = [d.dbg, d.vpline, d.vmline].filter(Boolean).join("\n");
  if (!txt) return;
  if (!asrTip) {
    asrTip = document.createElement("div");
    asrTip.className = "asr-tip";
    document.body.appendChild(asrTip);
  }
  asrTip.textContent = txt;
  asrTip.dataset.for = card.dataset.call || "";   // so a live note can refresh it
  asrTip.hidden = false;
  const r = card.getBoundingClientRect(), t = asrTip.getBoundingClientRect();
  let top = r.top - t.height - 8;
  if (top < 4) top = r.bottom + 8;                   // no room above -> below
  asrTip.style.top = top + "px";
  asrTip.style.left =
    Math.max(4, Math.min(innerWidth - t.width - 4, r.left + r.width / 2 - t.width / 2)) + "px";
}
function asrTipHide() { if (asrTip) asrTip.hidden = true; }

function asrCardDebug(e) {
  if (e.manual) return "entered by hand";
  const bits = [];
  if (e.conf != null) bits.push("confidence " + Number(e.conf).toFixed(2));
  if (e.s) bits.push("Signal " + e.s);
  if (e.band) bits.push("Band " + e.band);
  const head = bits.join("  ·  ");
  const more = [];
  if (e.text) more.push("heard: «" + e.text + "»");
  if (e.nbest && e.nbest.length) more.push("N-Best: " + e.nbest.join(" "));
  if (e.line && /⟵/.test(e.line)) more.push("corrected: " + e.line.trim());
  return [head, ...more].filter(Boolean).join("\n");
}

// Top up the tray with empty slots so it always reads as a card rack: fill the
// visible area, and always complete the last row. Slots are plain grid items, so
// they need no alignment maths -- unlike a background raster.
function asrFillSlots() {
  const box = $("#asr-log");
  if (!box) return;
  const cs = getComputedStyle(box);
  const px = v => parseFloat(cs.getPropertyValue(v)) || 0;
  const w = px("--ac-w"), h = px("--ac-h"), gap = px("--ac-gap");
  if (!w || !h) return;
  const inner = box.clientWidth - px("padding-left") - px("padding-right");
  const cols = Math.max(1, Math.floor((inner + gap) / (w + gap)));
  const rows = Math.max(1, Math.ceil((box.clientHeight + gap) / (h + gap)));
  const cards = box.querySelectorAll(".asr-card").length;
  // enough to fill the view, but never leave a half-finished row
  const want = Math.max(cols * rows, Math.ceil(cards / cols) * cols);
  const slots = box.querySelectorAll(".asr-slot");
  let have = slots.length;
  for (let i = have; i < want - cards; i++) {
    const s = document.createElement("div");
    s.className = "asr-slot";
    s.setAttribute("aria-hidden", "true");
    box.appendChild(s);                              // slots always trail the cards
  }
  for (let i = have - 1; i >= want - cards; i--) slots[i].remove();
  box.classList.toggle("no-cards", cards === 0);
  overTotalPaint();                  // cards added, dropped or cleared
  asrRailBuild();                    // ...and so do the copies in the margins
}
// ---- card mirrors in the margins ------------------------------------------
// A copy of the contact cards beside the console, so the stations heard stay in
// view while the panel itself is scrolled away: the newest on the left rail, the
// next ones on the right. The cards are cloned rather than rebuilt — one source
// of truth for how a card looks — and every click is routed to the original
// card, which is the one source of truth for what a card DOES. Cloning does not
// copy event listeners, so without that routing the copies would be dead.
const RAIL_MAX = 10;                    // cards per rail, if the height allows
function railFits(rail) {
  const body = rail?.querySelector(".rail-body");
  if (!body) return 0;
  const h = body.clientHeight;
  const card = 84, gap = 8;
  return Math.max(0, Math.min(RAIL_MAX, Math.floor((h + gap) / (card + gap))));
}
function asrRailBuild() {
  const l = $("#asr-rail-l"), r = $("#asr-rail-r");
  // NOT offsetParent: that is null for every position:fixed element, so the
  // check would have refused to build the rails at any width.
  if (!l || !r || getComputedStyle(l).display === "none") return;
  const cards = [...document.querySelectorAll("#asr-log .asr-card")];
  let at = 0;
  for (const rail of [l, r]) {
    const body = rail.querySelector(".rail-body");
    const n = railFits(rail);
    body.textContent = "";
    for (let i = 0; i < n; i++) {
      const src = cards[at + i];
      if (src) {
        const c = src.cloneNode(true);
        c.classList.remove("flash");
        body.appendChild(c);
      } else {
        const slot = document.createElement("div");
        slot.className = "asr-slot";                // reserve the space, darkened
        // numbered across both rails, so an empty place says which one it is
        slot.dataset.n = String(at + i + 1);
        body.appendChild(slot);
      }
    }
    at += n;
  }
  // the total, not what fits: the point is to show when cards are out of sight
  $$(".rail-n").forEach(e => e.textContent = cards.length ? String(cards.length) : "");
  asrRailSync();
}
// the parts that change without the card set changing: talk time and state
// `one` = the single card that changed (the running clock, twice a second).
// Without it this walked every card and every copy in the document on each
// tick — work that grows with the log and competes with whatever else wants
// the main thread, the HackRF graph included. A full pass still happens when
// the rails are rebuilt or a card is added, where it is actually needed.
function asrRailSync(one) {
  if (one) {
    const copy = asrRailCopy(one);
    if (copy) asrRailCopyOne(one, copy);
    return;
  }
  const cards = document.querySelectorAll("#asr-log .asr-card");
  const copies = document.querySelectorAll(".rail-body .asr-card");
  for (let i = 0; i < copies.length; i++) {
    if (cards[i]) asrRailCopyOne(cards[i], copies[i]);
  }
}

// the copy of one card, found by its callsign rather than by counting nodes
function asrRailCopy(src) {
  const call = src.dataset.call;
  if (!call) return null;
  return document.querySelector(`.rail-body .asr-card[data-call="${CSS.escape(call)}"]`);
}

function asrRailCopyOne(src, c) {
  if (!c || c.querySelector(".ac-edit")) return;      // leave an open editor be
  if (c.className !== src.className) c.className = src.className.replace(" flash", "");
  const a = c.querySelector(".ac-dv"), b = src.querySelector(".ac-dv");
  if (a && b && a.textContent !== b.textContent) a.textContent = b.textContent;
  const ca = c.querySelector(".ac-count"), cb = src.querySelector(".ac-count");
  if (ca && cb && ca.textContent !== cb.textContent) ca.textContent = cb.textContent;
}
// Fold both rails together: they are one display split over two columns, and
// leaving one open while the other is shut looks like a fault, not a choice.
const RAIL_KEY = "tmv71.railFolded";
function railFoldPaint() {
  const folded = $("#asr-rail-l")?.classList.contains("folded");
  const b = $(".rail-x");              // one handle, on the left rail
  if (!b) return;
  // the arrow points the way the rails will move: out to the margins, or back
  b.textContent = folded ? "◀" : "▶";
  b.title = folded ? "Show the contact columns" : "Hide the contact columns";
}
function railFold(on) {
  $$(".asr-rail").forEach(r => r.classList.toggle("folded", on));
  try { localStorage.setItem(RAIL_KEY, on ? "1" : "0"); } catch {}
  railFoldPaint();
  // While folded the rail is 38 px tall, so nothing could be measured; rebuild
  // once the box has grown back, not before.
  if (!on) setTimeout(asrRailBuild, 210);
}
// Folded unless this browser has asked for them: the columns are an extra, and
// an extra should not claim the margins of a window it was never invited into.
let railStart = "1";
try { railStart = localStorage.getItem(RAIL_KEY) ?? "1"; } catch {}
if (railStart !== "0") railFold(true);
railFoldPaint();
// the state lives on the rail, not on the button — which since the move sits in
// the title bar and has no rail to ask
$$(".rail-x").forEach(b => b.addEventListener("click",
  () => railFold(!$("#asr-rail-l")?.classList.contains("folded"))));
// Every action on a copy is performed BY the original: clicking the original's
// own button runs the handler that is already there, so delete, log, timer and
// focus behave identically in both places and exist only once in the code.
function asrRailAction(ev) {
  const copy = ev.target.closest(".rail-body .asr-card");
  if (!copy) return;
  const card = asrCards.get(copy.dataset.call);
  if (!card) return;
  for (const sel of [".ac-del", ".ac-log", ".ac-dur", ".ac-mod"]) {
    if (ev.target.closest(sel)) {
      ev.stopPropagation();
      card.querySelector(sel)?.click();
      asrRailSync();
      return;
    }
  }
  if (ev.target.closest(".ac-call")) {   // correct the callsign right here
    ev.stopPropagation();
    asrEditCall(copy);
    return;
  }
  card.click();                          // mark / hold, exactly as in the panel
  asrRailSync();
}
$$(".rail-body").forEach(b => {
  b.addEventListener("click", asrRailAction);
  // the hover detail is bound per card in the panel; for the copies one
  // delegated pair does it
  b.addEventListener("mouseover", ev => {
    const c = ev.target.closest(".asr-card");
    if (c) asrTipShow(c);
  });
  b.addEventListener("mouseout", ev => {
    if (!ev.relatedTarget?.closest?.(".asr-card")) asrTipHide();
  });
});
addEventListener("resize", asrRailBuild);

addEventListener("resize", asrFillSlots);
// the debug panel starts collapsed (clientHeight 0), so a plain resize listener
// would never see it open: observe the tray itself
try { new ResizeObserver(asrFillSlots).observe($("#asr-log")); } catch {}
asrFillSlots();

// Delete a card. The backend drops the call from its log ring buffer and pushes
// an "asrdrop" to every client, so all open panels lose it at once; asrCardDrop
// does the local removal (also used when another client deletes it).
function asrCardDrop(call) {
  const card = asrCards.get(call);
  if (!card) return;
  asrCards.delete(call);
  card.remove();
  if (asrMods.delete(call)) asrModSave();      // the flag goes with the card
  overTimerDrop(call);                         // and so does its talk time
  if (overCard === card) overForget();         // do not keep timing a dead card
  asrTipHide();
  asrFillSlots();
}
async function asrDropCall(call) {
  asrCardDrop(call);                                 // remove at once, no wait
  try { await api("DELETE", "/api/asr/log/" + encodeURIComponent(call)); }
  catch (err) { toast("Card: " + err.message, "err"); }
}

function asrLog(e, fresh = true) {
  const box = $("#asr-log");
  // only real contacts become cards: "shown" is a first sighting, "muted" the
  // same call inside the de-dupe window. held/VOID and status lines are skipped.
  if (!box || !e || !e.call || (e.event !== "shown" && e.event !== "muted")) return;

  let card = asrCards.get(e.call);
  const isNew = !card;
  if (isNew) {
    card = asrCardBuild(e);
    card.dataset.count = "0";
    asrCards.set(e.call, card);
    card.addEventListener("mouseenter", () => asrTipShow(card));
    card.addEventListener("mouseleave", asrTipHide);
  } else if (e.name && !card.querySelector(".ac-name").textContent) {
    card.querySelector(".ac-name").textContent = e.name;      // late list data
    card.querySelector(".ac-city").textContent = townLine(e);
  }
  if (e.klass) asrSetKlass(card, e.klass);
  const n = Number(card.dataset.count) + 1;
  card.dataset.count = String(n);
  card.querySelector(".ac-time").textContent = e.time || "";
  const cnt = card.querySelector(".ac-count");
  cnt.textContent = n > 1 ? "×" + n : "";              // repeat marker
  card.dataset.dbg = asrCardDebug(e);
  card.title = "";                                     // custom tooltip only

  // Only a first sighting takes the front slot. A repeat stays where it is --
  // moving it would reshuffle the tray under the reader's eyes on every over.
  if (isNew) box.insertBefore(card, box.firstChild);
  if (fresh) {
    overUnpin();               // a heard callsign supersedes a hand-picked card
    if (!overSpeaker) overSpeaker = card;              // "hier DG9RE" — see overBegin
    asrMoveMark(card);                                 // exactly one current card
    card.classList.remove("flash");
    void card.offsetWidth;                             // restart the animation
    card.classList.add("flash");
    overFocus(card);                                   // this over's duration
    overPaint();
    if (box.scrollTop < 24) box.scrollTop = 0;
  }
  while (box.childElementCount > 120) {                // drop the oldest card
    const last = box.lastElementChild;
    asrCards.forEach((c, k) => { if (c === last) asrCards.delete(k); });
    box.removeChild(last);
  }
  if (fresh) asrFillSlots();       // history tops up once, after the whole batch
}
// Manual entry, for when the recognition misses a call: goes to the backend so
// the card is created by the same broadcast as a recognised one — it lands in
// the history, reaches every client and can be deleted like any other.
const asrManual = $("#asr-manual");
// a callsign is upper-case letters and digits only — filter while typing rather
// than rejecting on submit, so the field can never hold something unusable
asrManual?.addEventListener("input", () => {
  const clean = asrManual.value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (clean !== asrManual.value) {
    const pos = asrManual.selectionStart;
    asrManual.value = clean;
    asrManual.setSelectionRange(pos, pos);          // keep the caret put
  }
});
async function asrManualAdd() {
  const call = (asrManual?.value || "").trim();
  if (call.length < 3) { asrManual?.focus(); return; }
  asrManual.value = "";
  try {
    const r = await api("POST", "/api/asr/log", { call });
    // say whether the BNetzA list knew the call: a card without name and town
    // otherwise looks like the lookup failed rather than "not a German call"
    toast(r.known ? `Card ${r.call} created`
                  : `Card ${r.call} created — not in the callsign list`,
          r.known ? "ok" : "");
  } catch (err) { toast("Card: " + err.message, "err"); }
}
asrManual?.addEventListener("keydown", ev => { if (ev.key === "Enter") asrManualAdd(); });
$("#asr-manual-add")?.addEventListener("click", asrManualAdd);

// CLEAR ALL empties the log on the Pi as well. Clearing only the view left the
// history in the ring buffer, so the next reload brought every card back — and
// the talk times, which live in the browser, were gone for good. Asking first,
// because this now takes the cards away from every open client at once.
$("#asr-log-clear")?.addEventListener("click", async () => {
  const n = asrCards.size;
  if (!n) return;
  const ok = await confirmDialog(
    `Remove all ${n} contact cards — on the Pi and in other browsers too?`
    + " The talk times are lost with them; the learned voices stay.",
    { title: "CLEAR ALL", okText: "DELETE", cancelText: "CANCEL", danger: true });
  if (!ok) return;
  asrClearView();
  try { await api("DELETE", "/api/asr/log"); }
  catch (err) { toast("Delete: " + err.message, "err"); }
});
// the local half of a clear — also runs when another client clears the log
function asrClearView() {
  const box = $("#asr-log"); if (box) box.textContent = "";
  asrCards.clear(); asrTipHide(); overForget(); asrFillSlots();
  overTimerClear();
  voiceLast = ""; voicePaint();
}

function connectCallsignWS() {
  let ws;
  try { ws = new WebSocket(wsUrl("/ws/callsign")); } catch { return; }
  ws.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.t === "status") { reflectAsr(m); return; }
    if (m.t === "asrloghist" && asrMods.size) asrModPush();   // (re)connected
    if (m.t === "asrlog") {
      asrLog(m);
      // A repeat inside the 90 s de-dupe window ("muted") and a call entered by
      // hand come without a "callsign" message, so the title is set from here.
      if (m.call && (m.event === "muted" || m.manual)) showRxCall(m);
      return;
    }
    if (m.t === "asrdrop" && m.call) {
      asrCardDrop(m.call);
      if ($("#rx-call")?.dataset.call === m.call) clearRxCall();
      if (m.profiles != null) spkCountPaint(m.profiles);
      return;
    }
    if (m.t === "asrvoice") { asrVoice(m); return; }
    if (m.t === "asrclear") { asrClearView(); clearRxCall(); return; }
    if (m.t === "asrrename" && m.old) {
      asrRenameCard(m);
      if ($("#rx-call")?.dataset.call === m.old) showRxCall({ ...m, call: m.new, valid: true });
      if (m.profiles != null) spkCountPaint(m.profiles);
      return;
    }
    if (m.t === "asrloghist") {
      const box = $("#asr-log");
      // This also arrives on every RECONNECT, in the middle of an over. The
      // cards are rebuilt from scratch, so whatever pointed at the old objects
      // (mark, clock, speaker, hold) is carried over by callsign below.
      const was = {
        card: overCard?.dataset.call, speaker: overSpeaker?.dataset.call,
        voice: !!overCard?.classList.contains("byvoice"),
        pinned: document.querySelector("#asr-log .asr-card.pinned")?.dataset.call,
      };
      if (box) box.textContent = "";
      asrCards.clear();                              // rebuild the card set
      // history arrives oldest-first; each entry is inserted at the front, so
      // the newest ends up on top and repeat counts add up on the way
      (m.lines || []).forEach(l => asrLog(l, false));
      // nothing is marked after a reload: the newest card of the history is
      // only the last station HEARD, not one on the air now, and marking it
      // pointed the clock at a station that had long finished. The next
      // sighting, voice match or click sets the mark as usual.
      const again = was.card ? asrCards.get(was.card) : null;
      overSpeaker = (was.speaker && asrCards.get(was.speaker)) || null;
      if (again) {
        // same station, new card object: the clock keeps running untouched
        overCard = again;
        asrMoveMark(again, was.voice);
        asrModSync();
        if (overPin && was.pinned === was.card) again.classList.add("pinned");
        else overUnpin();
      } else {
        overPin = false;                 // the held card is gone with the rest
        asrMoveMark(null);
        if (overCard) overForget();      // its card no longer exists
      }
      asrFillSlots();
      return;
    }
    if (m.t === "callsign" && m.call) {
      showRxCall(m);
      // callsign toast stays longer (7 s) than normal toasts so it can be read
      const det = callDetails(m);
      toast(m.valid === false ? `📻 ${m.call} · VOID (not in list)`
                              : `📻 ${m.call}${det ? " · " + det : ""}`,
            m.valid === false ? "err" : "ok", 7000);
    }
  };
  ws.onclose = () => setTimeout(connectCallsignWS, 2500);
  ws.onerror = () => { try { ws.close(); } catch {} };
}

// ---- raw RX audio recorder (WAV download, e.g. for ASR training) ----------
let recBlobUrl = null;
function reflectRec(a) {
  if (!a) return;
  const btn = $("#rec-toggle"), t = $("#rec-time");
  const play = $("#rec-play"), dl = $("#rec-dl");
  const on = !!a.recording, secs = Number(a.rec_seconds) || 0;
  const mb = (Number(a.rec_bytes) || 0) / 1048576;
  if (btn) { btn.classList.toggle("on", on); btn.textContent = on ? "■ STOP" : "● REC"; }
  if (t) t.textContent = secs.toFixed(1) + "s · " + mb.toFixed(1) + " MB";
  const has = secs > 0;
  if (play) play.disabled = !has;
  if (dl) dl.disabled = !has;
}

async function recFetchBlob() {
  const r = await fetch("/api/audio/record.wav?t=" + Date.now());
  if (!r.ok) throw new Error("HTTP " + r.status);
  return await r.blob();
}

function bindRecorder() {
  const btn = $("#rec-toggle");
  if (!btn) return;
  btn.addEventListener("click", async () => {
    const on = !btn.classList.contains("on");
    try { reflectRec(await api("POST", "/api/audio/record", { on })); }
    catch (e) { toast("Record: " + e.message, "err"); }
  });
  const au = $("#rec-audio"), play = $("#rec-play"), ptime = $("#rec-playtime");
  if (au && play) {
    const fmt = s => { s = Math.max(0, Math.floor(s || 0)); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };
    // ▶ toggles to ■ while playing; a live time readout shows only during playback
    const update = () => {
      const playing = !au.paused && !au.ended;
      play.textContent = playing ? "■" : "▶";
      if (ptime) {
        ptime.hidden = !playing;
        if (playing) ptime.textContent = fmt(au.currentTime) + " / " +
          fmt(isFinite(au.duration) ? au.duration : 0);
      }
    };
    au.addEventListener("play", update);
    au.addEventListener("pause", update);
    au.addEventListener("ended", update);
    au.addEventListener("timeupdate", update);
  }
  play?.addEventListener("click", async () => {
    if (!au.paused) { au.pause(); au.currentTime = 0; return; }   // playing -> stop
    try {
      const b = await recFetchBlob();
      if (b.size < 64) { toast("Nothing recorded yet", "err"); return; }
      if (recBlobUrl) URL.revokeObjectURL(recBlobUrl);
      recBlobUrl = URL.createObjectURL(b);
      au.src = recBlobUrl; au.play();
    } catch (e) { toast("Play: " + e.message, "err"); }
  });
  $("#rec-dl")?.addEventListener("click", async () => {
    try {
      const b = await recFetchBlob();
      if (b.size < 64) { toast("Nothing recorded yet", "err"); return; }
      const url = URL.createObjectURL(b);
      const a = document.createElement("a");
      a.href = url;
      // stamp the moment of download — the buffer is a sliding window that ends
      // "now", so this is the recording's end, and it keeps successive downloads
      // from overwriting each other in the download folder
      const d = new Date(), p2 = n => String(n).padStart(2, "0");
      a.download = `tmv71-rx-${d.getFullYear()}-${p2(d.getMonth() + 1)}-`
                 + `${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}`
                 + `${p2(d.getSeconds())}.wav`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (e) { toast("Download: " + e.message, "err"); }
  });
}

// ---- logbook (Wavelog) ----------------------------------------------------
const logEsc = s => String(s ?? "").replace(/[&<>"]/g,
  c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
let logStationWanted = "";   // station id to preselect once profiles load
let lastLookup = null;       // cached lookup result {call, ...} for the log form

function renderLogRecent(data) {
  const onl = $("#log-online");
  if (onl) {
    onl.hidden = !data.enabled;            // only relevant once Wavelog is set up
    onl.classList.toggle("on", !!data.online);
    onl.title = data.online ? "Wavelog connected" : "Wavelog not reachable";
    const t = onl.querySelector(".log-online-txt");
    if (t) t.textContent = data.online ? "ONLINE" : "OFFLINE";
  }
  const sEl = $("#log-stats");
  if (sEl) {
    const s = data.stats || {};
    // Wavelog's statistics keys vary by version (e.g. Today / month_qsos /
    // year_qsos / total_qsos) — map the known dashboard counters, else show raw
    const pick = (...ks) => { for (const k of ks) if (s[k] != null) return s[k]; return null; };
    let entries = [
      ["Today", pick("Today", "today_qsos", "todays_qsos", "today")],
      ["Month", pick("Month", "month_qsos", "months_qsos")],
      ["Year", pick("Year", "year_qsos", "years_qsos")],
      ["Total", pick("Total", "total_qsos", "total")],
    ].filter(([, v]) => v != null);
    if (!entries.length)
      entries = Object.entries(s).filter(([, v]) => v != null && typeof v !== "object");
    const parts = entries.map(([l, v]) => `${logEsc(l)} <b>${logEsc(v)}</b>`);
    sEl.innerHTML = parts.join(" &nbsp;·&nbsp; ");
    sEl.hidden = !parts.length;
  }
  const r = data.recent || [];
  const clr = $("#log-clear"); if (clr) clr.hidden = !r.length;
  // most recent QSO, shown in the panel title bar
  const lastEl = $("#log-last");
  if (lastEl) {
    if (r.length) {
      const e = r[0];
      const ok = e.targets && Object.values(e.targets).some(Boolean);
      // no band here — it makes the title row wrap; only stat · call · name
      lastEl.innerHTML = `<span class="ll-stat ${ok ? "ok" : "err"}">${ok ? "✓" : "✕"}</span>` +
        `<span class="ll-call">${logEsc(e.call)}</span>` +
        (e.name ? `<span class="ll-meta">${logEsc(e.name)}</span>` : "");
      lastEl.hidden = false;
    } else { lastEl.innerHTML = ""; lastEl.hidden = true; }
  }
  const list = $("#log-recent"); if (!list) return;
  if (logSearchActive()) return;       // the list shows search hits right now
  if (!r.length) { list.innerHTML = '<p class="log-empty">No logged QSOs yet.</p>'; return; }
  list.innerHTML = r.map(e => {
    const t = String(e.ts || "").replace("T", " ").slice(5, 16);   // MM-DD HH:MM
    const ok = e.targets && Object.values(e.targets).some(Boolean);
    const meta = [e.band, e.mode, e.freq_mhz ? `${e.freq_mhz} MHz` : ""]
      .filter(Boolean).join(" · ");
    const extra = [e.gridsquare, e.qth, e.email, e.comment].filter(Boolean).join(" · ");
    return `<div class="log-item">` +
      `<span class="li-when"><span class="li-dt">${logEsc(t)}</span>${meta ? " · " + logEsc(meta) : ""}</span>` +
      `<span class="li-extra" title="${logEsc(extra)}">${logEsc(extra)}</span>` +
      `<span class="li-name">${logEsc(e.name || "")}</span>` +
      `<span class="li-call">${logEsc(e.call)}</span>` +
      `<span class="li-stat ${ok ? "ok" : "err"}" title="${ok ? "logged" : "failed"}">${ok ? "✓" : "✕"}</span>` +
      `<button type="button" class="li-del" data-ts="${logEsc(e.ts || "")}" title="Delete this entry" aria-label="Delete">✕</button>` +
      `</div>`;
  }).join("");
}

// ---- logbook search ---------------------------------------------------------
// Typing in SEARCH LOG swaps the RECENT list for the QSOs in the whole Wavelog
// log whose callsign contains the text; clearing it brings RECENT back. The Pi
// keeps the log in memory (first search ~1 s, then instant).
// the same filter as the backend, so "D-" is one character here as well
// a callsign or a name (or part of either): blanks kept, a name has them
const logSearchQ = () => ($("#log-search")?.value || "").trim().replace(/\s+/g, " ");
const logSearchActive = () => logSearchQ().replace(/[^\p{L}\p{N}]/gu, "").length >= 2;
let logSearchT = 0, logSearchSeq = 0;
function logSearchInput() {
  clearTimeout(logSearchT);
  logSearchSeq++;          // every keystroke outdates the answers still on the way
  const title = $("#log-list-title");
  if (!logSearchActive()) {
    if (title) title.textContent = "RECENT";
    loadLogRecent();
    return;
  }
  logSearchT = setTimeout(logSearchRun, 300);
}
async function logSearchRun() {
  const q = logSearchQ();
  const seq = logSearchSeq;
  const list = $("#log-recent"), title = $("#log-list-title");
  if (title) title.textContent = "LOG …";
  let r;
  try { r = await api("GET", "/api/log/search?q=" + encodeURIComponent(q)); }
  catch (e) {
    if (seq !== logSearchSeq || !logSearchActive()) return;
    if (title) title.textContent = "LOG";
    if (list) list.innerHTML = `<p class="log-empty">Search failed: ${logEsc(e.message)}</p>`;
    return;
  }
  if (seq !== logSearchSeq || !logSearchActive()) return;   // typed on meanwhile
  if (title) title.textContent = `LOG · ${r.total} QSO${r.total === 1 ? "" : "s"}`
    + (r.total > r.qsos.length ? ` (newest ${r.qsos.length})` : "")
    + (r.stale ? " · cached log" : "");
  if (!list) return;
  if (!r.qsos.length) {
    list.innerHTML = `<p class="log-empty">No QSO with “${logEsc(r.q)}” in ${r.log_size} logged.</p>`;
    return;
  }
  list.innerHTML = r.qsos.map(e => {
    const d = e.date || "", t = e.time || "";
    const when = d.length === 8 ? `${d.slice(2, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)} ${t.slice(0, 2)}:${t.slice(2, 4)}` : d;
    const meta = [e.band, e.submode || e.mode, e.freq ? `${e.freq} MHz` : ""].filter(Boolean).join(" · ");
    const extra = [e.qth, e.gridsquare, e.rst_s && `${e.rst_s}/${e.rst_r || ""}`, e.comment]
      .filter(Boolean).join(" · ");
    return `<div class="log-item">` +
      `<span class="li-when"><span class="li-dt">${logEsc(when)}</span>${meta ? " · " + logEsc(meta) : ""}</span>` +
      `<span class="li-extra" title="${logEsc(extra)}">${logEsc(extra)}</span>` +
      `<span class="li-name">${logEsc(e.name || "")}</span>` +
      `<span class="li-call">${logEsc(e.call)}</span>` +
      `</div>`;
  }).join("");
  list.scrollTop = 0;
}

async function loadLogRecent() {
  try { renderLogRecent(await api("GET", "/api/log/recent")); } catch {}
}

async function deleteLogEntry(ts) {
  if (!ts) return;
  try { await api("POST", "/api/log/recent/delete", { ts }); loadLogRecent(); }
  catch (e) { toast("Delete: " + e.message, "err"); }
}

async function clearLogRecent() {
  if (!await confirmDialog("Clear the recent list? (does not delete the QSOs in Wavelog)",
        { title: "Clear recent", okText: "CLEAR", danger: true })) return;
  try { await api("POST", "/api/log/recent/clear"); loadLogRecent(); }
  catch (e) { toast("Clear: " + e.message, "err"); }
}

async function logLookup() {
  const inp = $("#log-call"); if (!inp) return;
  const call = inp.value.trim().toUpperCase();
  if (!call) { toast("Enter a callsign", "err"); return; }
  inp.value = call;
  try {
    const r = await api("POST", "/api/log/lookup", { callsign: call });
    lastLookup = { ...r, call };          // cache for the QSO we're about to log
    if (r.name && !$("#log-name").value.trim()) $("#log-name").value = r.name;
    if (r.gridsquare && !$("#log-grid").value.trim()) $("#log-grid").value = r.gridsquare;
    if (r.qth && !$("#log-qth").value.trim()) $("#log-qth").value = r.qth;
    const bits = [r.name, r.gridsquare, r.qth, r.country, r.email, r.dxcc]
      .filter(Boolean).join(" · ");
    toast(bits ? `${call}: ${bits}${r.worked_before ? " · worked before" : ""}`
               : `${call}: no data`, bits ? "ok" : "");
  } catch (e) { toast("Lookup: " + e.message, "err"); }
}

async function logQso() {
  const call = $("#log-call").value.trim().toUpperCase();
  if (!call) { toast("Enter a callsign", "err"); return; }
  const btn = $("#log-save"); btn.disabled = true;
  let ok = false;                       // reported back so callers can reflect it
  try {
    // no automatic QRZ lookup on logging — use details only if the operator
    // explicitly ran the QRZ LOOKUP button for this callsign beforehand.
    const lk = (lastLookup && lastLookup.call === call) ? lastLookup : {};
    const r = await api("POST", "/api/log/qso", {
      callsign: call,
      name: $("#log-name").value.trim() || lk.name || "",
      rst_sent: $("#log-rst-s").value.trim() || "59",
      rst_rcvd: $("#log-rst-r").value.trim() || "59",
      gridsquare: $("#log-grid").value.trim() || lk.gridsquare || "",
      comment: $("#log-comment").value.trim(),
      qth: $("#log-qth").value.trim() || lk.qth || "",
      address: $("#log-address")?.value.trim() || "",
      state: $("#log-state")?.value.trim().toUpperCase() || "",
      email: lk.email || "", country: lk.country || "",
    });
    if (r.ok) {
      ok = true;
      toast(`Logged ${call}`, "ok");
      lastLookup = null;
      ["#log-call", "#log-name", "#log-grid", "#log-qth", "#log-address",
       "#log-state", "#log-comment"]
        .forEach(s => ($(s).value = ""));
      $("#log-rst-s").value = "59"; $("#log-rst-r").value = "59";
    } else {
      const msg = Object.values(r.targets || {}).map(t => t.message).filter(Boolean).join("; ");
      toast("Log failed: " + (msg || "unknown"), "err");
    }
    loadLogRecent();
  } catch (e) { toast("Log: " + e.message, "err"); }
  finally { btn.disabled = false; }
  return ok;
}

function logStatus(sel, msg, kind) {
  const e = $(sel); if (!e) return;
  e.textContent = msg; e.className = kind || "";
}

async function loadLogConfig() {
  try {
    const c = await api("GET", "/api/log/config");
    $("#log-wl-url").value = c.wavelog_url || "";
    $("#log-wl-key").value = c.wavelog_key || "";
    logStationWanted = c.wavelog_station_id || "";
    $("#log-qrz-user").value = c.qrz_username || "";
    $("#log-qrz-pass").value = c.qrz_password || "";
    $("#log-qrz-key").value = c.qrz_api_key || "";
    logStatus("#log-wl-status", c.wavelog_enabled ? "configured" : "not configured",
              c.wavelog_enabled ? "ok" : "");
    logStatus("#log-qrz-status", c.qrz_enabled ? "configured" : "not configured",
              c.qrz_enabled ? "ok" : "");
    if (c.wavelog_url && c.wavelog_key) loadLogStations();
  } catch (e) { toast("Logging config: " + e.message, "err"); }
}

async function loadLogStations() {
  const sel = $("#log-wl-station"); if (!sel) return;
  try {
    const { stations } = await api("GET", "/api/log/stations");
    sel.innerHTML = '<option value="">—</option>' + (stations || []).map(s =>
      `<option value="${logEsc(s.id)}">${logEsc(s.id)} · ${logEsc(s.callsign || s.name || "")}</option>`).join("");
    sel.value = logStationWanted || "";
  } catch {}
}

async function saveLogConfig(silent) {
  const body = {
    wavelog_url: $("#log-wl-url").value.trim(),
    wavelog_key: $("#log-wl-key").value.trim(),
    wavelog_station_id: $("#log-wl-station").value,
    qrz_username: $("#log-qrz-user").value.trim(),
    qrz_password: $("#log-qrz-pass").value,
    qrz_api_key: $("#log-qrz-key").value.trim(),
  };
  try {
    const c = await api("POST", "/api/log/config", body);
    if (!silent) toast("Logging settings saved", "ok");
    logStatus("#log-wl-status", c.wavelog_enabled ? "configured" : "not configured",
              c.wavelog_enabled ? "ok" : "");
    loadLogRecent();
    return c;
  } catch (e) { if (!silent) toast("Save: " + e.message, "err"); }
}

// test a provider connection with the values currently in the form
async function testProvider(endpoint, statusSel, onOk) {
  logStatus(statusSel, "testing…", "");
  await saveLogConfig(true);
  try {
    const r = await api("POST", endpoint);
    logStatus(statusSel, r.message || (r.ok ? "ok" : "failed"), r.ok ? "ok" : "err");
    if (r.ok && onOk) onOk();
  } catch (e) { logStatus(statusSel, e.message, "err"); }
}

const testLog = () => testProvider("/api/log/test", "#log-wl-status", loadLogStations);
const testQrz = () => testProvider("/api/log/qrz/test", "#log-qrz-status");

function bindLogbook() {
  $("#log-lookup")?.addEventListener("click", logLookup);
  $("#log-save")?.addEventListener("click", logQso);
  const call = $("#log-call");
  call?.addEventListener("change", () => { call.value = call.value.trim().toUpperCase(); });
  // no auto QRZ lookup on blur — QRZ is only queried via the QRZ LOOKUP button
  call?.addEventListener("keydown", e => { if (e.key === "Enter") logQso(); });
  $("#log-recent")?.addEventListener("click", e => {
    const btn = e.target.closest(".li-del");
    if (btn) deleteLogEntry(btn.dataset.ts);
  });
  $("#log-clear")?.addEventListener("click", clearLogRecent);
  $("#log-search")?.addEventListener("input", logSearchInput);
  $("#log-search")?.addEventListener("keydown", e => {
    if (e.key === "Escape") { e.target.value = ""; logSearchInput(); }
  });
  // up/down buttons scroll the recent list (touch decks where direct scroll is
  // awkward); step ~80% of the visible height so rows aren't skipped
  const recList = $("#log-recent");
  const recStep = dir => recList?.scrollBy({ top: dir * recList.clientHeight * 0.8, behavior: "smooth" });
  $("#log-recent-up")?.addEventListener("click", () => recStep(-1));
  $("#log-recent-dn")?.addEventListener("click", () => recStep(1));
  $("#log-wl-test")?.addEventListener("click", testLog);
  $("#log-qrz-test")?.addEventListener("click", testQrz);
  $("#log-wl-reload")?.addEventListener("click", () => { saveLogConfig(true).then(loadLogStations); });
  $("#log-save-cfg")?.addEventListener("click", () => saveLogConfig(false));
  loadLogRecent();
}

// ---- boot -----------------------------------------------------------------
bindTheme();
applyPanelVisibility();   // before the deck is wired: it skips hidden panels
bindPanelDeck();
bindHeaderHide();
bindRadioHint();
bindDigi();
bindSelcall();
bindCallsign();
bindRecorder();
lockLandscape();
bindWakeLock();
bindQuickKeys();
bindScan();
bindPanels();
bindHackRF();
bindControls();
bindMemory();
bindEditor();
bindAudio();
updatePttEnabled();   // PTT/PTT-LOCK start disabled until audio is connected
loadAudioDevices();
bindVfoParams();
bindSettings();
bindLogbook();
bindPower();
renderCallsign();
syncCallsign();
refreshLogo();
refreshPower();
setInterval(refreshPower, 2500);
connectWS();
buildSpinner(0);
buildSpinner(1);
buildSmeter(0);
buildSmeter(1);
// hide the splash once the first status round-trips (with a min display time),
// and a hard fallback so it never gets stuck if the backend is unreachable
api("GET", "/api/status").then(render).catch(() => {})
  .finally(() => setTimeout(hideLaunch, 700));
setTimeout(hideLaunch, 4000);
api("GET", "/api/version").then(v => {
  if (v?.version) $("#foot-version").textContent = v.version;
  if (v?.repo) $("#src-link").href = v.repo;
  if (v?.built) { const d = $("#foot-date"); d.textContent = "built " + v.built; d.hidden = false; }
  fillEnv();
}).catch(() => {});

// Footer info page (last deck slide): app + browser/environment details.
function fillEnv() {
  const el = $("#foot-env"); if (!el) return;
  const n = navigator;
  const dm = matchMedia("(display-mode: standalone)").matches ||
             matchMedia("(display-mode: fullscreen)").matches ? "installed (PWA)" : "browser tab";
  const rows = [
    ["App version", $("#foot-version")?.textContent || "—"],
    ["Backend", apiBase() || location.origin],
    ["Mode", dm],
    ["Secure context", window.isSecureContext ? "yes" : "no"],
    ["Online", n.onLine ? "yes" : "no"],
    ["Browser", n.userAgent],
    ["Platform", n.platform || "—"],
    ["Language", n.language || "—"],
    ["CPU cores", n.hardwareConcurrency || "—"],
    ["Viewport", `${innerWidth}×${innerHeight} @ ${devicePixelRatio || 1}x`],
    ["Screen", `${screen.width}×${screen.height}`],
    ["Orientation", screen.orientation?.type || "—"],
    ["Wake Lock", ("wakeLock" in n) ? (wakeLock ? "held" : "supported") : "unsupported"],
  ];
  el.innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${logEsc(v)}</dd>`).join("");
}
fillEnv();
window.addEventListener("resize", fillEnv);
window.addEventListener("online", fillEnv);
window.addEventListener("offline", fillEnv);
screen.orientation?.addEventListener?.("change", fillEnv);
sizeLevelGraph();
window.addEventListener("resize", sizeLevelGraph);
refreshAudio();
// Adaptive audio poll. 200 ms keeps the VU meters responsive, but that cadence
// is only worth its DOM churn while someone is actually watching a live meter:
// pause entirely on a hidden tab, and back off to 1 s when no audio is running
// (nothing but static LEDs changes then). Re-armed on visibilitychange so the
// meters are live again the moment the tab comes back.
const AUDIO_POLL_FAST = 200, AUDIO_POLL_IDLE = 1000;
let audioPollIv = null, audioPollMs = 0;
function audioPollRate() {
  if (document.hidden) return 0;
  return audioConnected() ? AUDIO_POLL_FAST : AUDIO_POLL_IDLE;
}
function armAudioPoll() {
  const ms = audioPollRate();
  if (ms === audioPollMs) return;                 // cadence unchanged -> keep timer
  if (audioPollIv != null) { clearInterval(audioPollIv); audioPollIv = null; }
  audioPollMs = ms;
  if (ms) audioPollIv = setInterval(() => { refreshAudio(); armAudioPoll(); }, ms);
}
armAudioPoll();
document.addEventListener("visibilitychange", () => {
  armAudioPoll();
  if (!document.hidden) refreshAudio();            // refresh at once on return
});
tickClock(); setInterval(tickClock, 1000);

// ---- opt-in main-thread diagnostics ----------------------------------------
// A graph that jumps a couple of times a second is the main thread being busy
// somewhere else. Guessing which handler it is wastes more time than measuring
// it, so this measures: in the browser console run
//   localStorage.setItem("tmv71.perf", "1")
// and reload. Two logs follow: every task that blocks longer than 50 ms (where
// the browser supports it — Chromium does, Safari does not), and every gap
// between animation frames longer than 100 ms, which is the stutter as the eye
// sees it. Turn it off again with removeItem. Nothing runs unless asked.
try {
  if (localStorage.getItem("tmv71.perf") === "1") {
    if (window.PerformanceObserver) {
      try {
        new PerformanceObserver(l => l.getEntries().forEach(e =>
          console.log(`[perf] long task ${Math.round(e.duration)} ms`,
                      e.attribution?.[0]?.containerName || e.name || ""))
        ).observe({ entryTypes: ["longtask"] });
      } catch { /* longtask unsupported (Safari/Firefox) — the frame gaps below still tell */ }
    }
    let perfPrev = performance.now(), perfWorst = 0, perfN = 0;
    const perfTick = () => {
      const now = performance.now(), gap = now - perfPrev;
      perfPrev = now;
      if (gap > 100) { perfN++; if (gap > perfWorst) perfWorst = gap; console.log(`[perf] frame gap ${Math.round(gap)} ms`); }
      requestAnimationFrame(perfTick);
    };
    requestAnimationFrame(perfTick);
    setInterval(() => { if (perfN) { console.log(`[perf] ${perfN} gaps > 100 ms in the last 10 s, worst ${Math.round(perfWorst)} ms`); perfN = 0; perfWorst = 0; } }, 10000);
    console.log("[perf] main-thread logging on — localStorage.removeItem('tmv71.perf') to stop");
  }
} catch { /* private mode: no storage, no diagnostics, no harm */ }

// Persistent audio: auto-reconnect if it was on last session. RX playback may
// need a user gesture (autoplay policy) — resume it on the first tap.
// ---------------------------------------------------------------- audio spectrum
// Under the level graph: Web Audio analysers on the received WebRTC stream and
// on the own microphone (drawn while transmitting or in MIC TEST), 0–4 kHz,
// with a decaying peak hold on RX. Analysis only — nothing goes to the speakers.
const SPEC_HZ = 4000, SPEC_DB = [-100, -25], SPEC_PEAK_DECAY = 0.8;   // decay per frame (~30 fps)
const spec = { ctx: null, rx: null, mic: null, nodes: [], raf: 0, last: 0, buf: null, peak: null,
  peakOn: (() => { try { return localStorage.getItem("tmv71.specPeak") !== "0"; } catch { return true; } })() };
function specStart() {
  try {
    spec.ctx = spec.ctx || new (window.AudioContext || window.webkitAudioContext)();
    spec.ctx.resume().catch(() => {});
  } catch { spec.ctx = null; }
}
// audio may auto-connect on load (no user gesture yet): the context then waits
// for the first touch/click anywhere to start
document.addEventListener("pointerdown", () => { if (spec.ctx && spec.ctx.state !== "running") spec.ctx.resume().catch(() => {}); });
function specAttach(which, stream) {
  if (!spec.ctx || !stream) return;
  try {
    const src = spec.ctx.createMediaStreamSource(stream), an = spec.ctx.createAnalyser();
    an.fftSize = 4096; an.smoothingTimeConstant = 0.6;
    an.minDecibels = SPEC_DB[0]; an.maxDecibels = SPEC_DB[1];
    src.connect(an);
    spec.nodes.push(src);
    spec[which] = an;
    const h = $("#spec-hint"); if (h) h.hidden = true;
    if (!spec.raf) spec.raf = requestAnimationFrame(specDraw);
  } catch { /* no Web Audio: the graph stays empty */ }
}
function specStop() {
  for (const n of spec.nodes) { try { n.disconnect(); } catch {} }
  spec.nodes = []; spec.rx = spec.mic = null; spec.peak = null;
  cancelAnimationFrame(spec.raf); spec.raf = 0;
  const cv = $("#spec-graph"); if (cv) cv.getContext("2d").clearRect(0, 0, cv.width, cv.height);
  const h = $("#spec-hint"); if (h) h.hidden = false;
}
function showSpecPeak() {
  const b = $("#lg-peak"); if (!b) return;
  b.classList.toggle("off", !spec.peakOn);
  b.setAttribute("aria-pressed", String(spec.peakOn));
}
if ($("#lg-peak")) $("#lg-peak").onclick = () => {
  spec.peakOn = !spec.peakOn; spec.peak = null;
  try { localStorage.setItem("tmv71.specPeak", spec.peakOn ? "1" : "0"); } catch {}
  showSpecPeak();
};
showSpecPeak();
function specDraw(t) {
  spec.raf = requestAnimationFrame(specDraw);
  if (t - spec.last < 33 || document.hidden || uiCovered()) return;   // ~30 fps; paused behind a dialog
  spec.last = t;
  const cv = $("#spec-graph"); if (!cv) return;
  const dpr = window.devicePixelRatio || 1, r = cv.getBoundingClientRect();
  const w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
  if (!w || !h) return;                                            // panel collapsed / hidden
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  const ctx = cv.getContext("2d");
  ctx.clearRect(0, 0, w, h);
  ctx.strokeStyle = "rgba(127,140,150,0.15)"; ctx.lineWidth = dpr;
  for (let k = 1; k < 4; k++) {                                    // 1, 2, 3 kHz
    const x = Math.round(k / 4 * w) + 0.5;
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
  }
  const light = document.body.classList.contains("theme-light");
  {                                                                // 1750 Hz tone call, dashed
    const x = Math.round(1750 / SPEC_HZ * w) + 0.5;
    ctx.save();
    ctx.setLineDash([4 * dpr, 4 * dpr]);
    ctx.strokeStyle = light ? "rgba(60,70,80,0.55)" : "rgba(200,210,220,0.45)";
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    ctx.restore();
  }
  const micOn = txActive || micTestActive;
  for (const [an, col, fill] of [[spec.rx, "#8b7ad6", "rgba(139,122,214,0.22)"], [micOn ? spec.mic : null, "#cf6159", null]]) {
    if (!an) continue;
    const n = an.frequencyBinCount, top = Math.min(n, Math.ceil(SPEC_HZ / (spec.ctx.sampleRate / 2) * n));
    if (!spec.buf || spec.buf.length !== n) spec.buf = new Uint8Array(n);
    an.getByteFrequencyData(spec.buf);
    const cols = Math.ceil(w / dpr), isRx = an === spec.rx;
    if (isRx && spec.peakOn && (!spec.peak || spec.peak.length !== cols)) spec.peak = new Float32Array(cols);
    const pk = isRx && spec.peakOn ? spec.peak : null;
    ctx.beginPath();
    for (let x = 0, c = 0; x < w; x += dpr, c++) {                 // per pixel column: peak of its bins
      const b0 = Math.floor(x / w * top), b1 = Math.max(b0 + 1, Math.floor((x + dpr) / w * top));
      let v = 0;
      for (let b = b0; b < b1; b++) if (spec.buf[b] > v) v = spec.buf[b];
      if (pk) pk[c] = Math.max(v, pk[c] - SPEC_PEAK_DECAY);
      const y = h - v / 255 * h;
      if (x) ctx.lineTo(x, y); else ctx.moveTo(x, y);
    }
    ctx.strokeStyle = col; ctx.lineWidth = 1.4 * dpr; ctx.stroke();
    if (fill) { ctx.lineTo(w, h); ctx.lineTo(0, h); ctx.closePath(); ctx.fillStyle = fill; ctx.fill(); }
    if (pk) {
      ctx.beginPath();
      for (let c = 0; c < pk.length; c++) {
        const x = c * dpr, y = h - pk[c] / 255 * h;
        if (c) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      }
      ctx.strokeStyle = light ? "#b86a00" : "#ffcf6a"; ctx.lineWidth = dpr; ctx.stroke();
    }
  }
}

if (localStorage.getItem("tmv71.audioOn") === "1") {
  audioConnect();
  // RX playback may need a user gesture (autoplay policy) — resume on first tap
  const kick = () => { const a = $("#rx-audio"); if (a) a.play().catch(() => {}); window.removeEventListener("pointerdown", kick); };
  window.addEventListener("pointerdown", kick, { once: true });
}

// decorative aircraft-panel corner screws (one set of four per panel)
function addPanelScrews() {
  document.querySelectorAll(".band, .ptt-zone, .audio, .scan-zone, .hackrf-zone, .selcall-zone, .digi-zone, .log-zone, .debug-zone").forEach(p => {
    if (p.querySelector(".screw")) return;
    ["tl", "tr", "bl", "br"].forEach(pos => {
      const s = document.createElement("span");
      s.className = "screw screw-" + pos;
      p.appendChild(s);
    });
  });
}
addPanelScrews();

