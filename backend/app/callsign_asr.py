"""Off-air callsign recognition: grammar-constrained Vosk ASR on the RX audio.

German amateur callsigns are read out in the international phonetic alphabet with
German digits — "Delta Lima null Sierra Hotel" = DL0SH. We restrict Vosk's
vocabulary to exactly that word set (a grammar), which keeps recognition reliable
on noisy FM voice where free dictation would be useless. Recognised words are
mapped back to letters/digits and valid German callsigns (prefix D, i.e. DA–DR)
are pulled out of the resulting string.

The model (vosk-model-small-de-0.15) is imported lazily so the dependency is only
required when the feature is switched on.
"""
from __future__ import annotations

import json
import logging
import math
import os
import re
from typing import List, Tuple

import numpy as np

log = logging.getLogger("tmv71.asr")
READINGS_LOGGED = 8        # competing readings of one call written to the log at most

# --- regions ---------------------------------------------------------------
# One country's air differs from another's in three places: the model, the words
# operators spell with, and what a callsign may look like. They are kept
# together here so adding a country is one entry, not a hunt through the file.
#
# DE: phonetic word -> letter/digit. Where the small German model lacks the
# canonical spelling we use an in-vocabulary alternate that sounds the same:
# foxtrot→foxtrott, xray→x, quebec→québec, juliett→julia/julius. All entries
# verified present in the model's lexicon (grammar build reports zero
# out-of-vocabulary words). ITU/NATO alphabet only (plus German digits): the
# German Buchstabiertafel and the short letter names were dropped, their short,
# homophone-prone words (es/er, single vowels …) caused most false matches.
_DE_WORDS = {
    "alpha": "A", "alfa": "A", "bravo": "B", "charlie": "C", "delta": "D",
    "echo": "E", "foxtrott": "F", "fox": "F", "golf": "G", "hotel": "H",
    "india": "I", "julia": "J", "julius": "J", "kilo": "K", "lima": "L",
    "mike": "M", "november": "N", "oscar": "O", "papa": "P", "québec": "Q",
    "romeo": "R", "sierra": "S", "tango": "T", "uniform": "U", "victor": "V",
    "viktor": "V", "whiskey": "W", "whisky": "W", "x": "X", "yankee": "Y",
    "zulu": "Z",
    # "X-ray" is spoken as two syllables; give the "-ray" tail a home so it isn't
    # mis-heard as another letter or swallowing the next word. It maps to X and is
    # merged into a preceding "x" in _extract (so "x ray" = one X, not XX).
    "ray": "X",
    # digits (spoken German). "zwo" for 2 is not a quirk, it is how operators say
    # it on the air — the word exists to keep "zwei" and "drei" apart on a noisy
    # channel. It is in the model's lexicon; without it here the grammar swallowed
    # it as [unk] and the digit was simply lost from the callsign.
    "null": "0", "eins": "1", "zwei": "2", "zwo": "2", "drei": "3", "vier": "4",
    "fünf": "5", "sechs": "6", "sieben": "7", "acht": "8", "neun": "9",
}
# US: the same alphabet in the English model's spellings. It has "juliet" and
# "juliette" but not "juliett", and no "x-ray"/"xray" — so X keeps the same
# two-syllable treatment as in German. "niner" is the American "zwo": a digit
# given its own word so it cannot be lost against another one.
_US_WORDS = {
    "alpha": "A", "alfa": "A", "bravo": "B", "charlie": "C", "delta": "D",
    "echo": "E", "foxtrot": "F", "fox": "F", "golf": "G", "hotel": "H",
    "india": "I", "juliet": "J", "juliette": "J", "kilo": "K", "lima": "L",
    "mike": "M", "november": "N", "oscar": "O", "papa": "P", "quebec": "Q",
    "romeo": "R", "sierra": "S", "tango": "T", "uniform": "U", "victor": "V",
    "whiskey": "W", "whisky": "W", "x": "X", "ray": "X", "yankee": "Y",
    "zulu": "Z",
    "zero": "0", "one": "1", "two": "2", "three": "3", "four": "4",
    "five": "5", "six": "6", "seven": "7", "eight": "8", "nine": "9",
    "niner": "9",
}

# German amateur callsign, restricted to the BNetzA allocation blocks. Always
# 5–6 characters (never 4): D + prefix-block + a 2..3-letter suffix. Valid blocks:
#   DA 0,1,2,4-8    DB-DD 0-9    DF-DO 0-9    DK/DL/DM 0-9
#   DP 0,1,2,8      DR 1-6       (no DE, DI, DQ; no DA3/DA9)
# Pinning the exact blocks kills a large class of ASR false matches (e.g. DE*/DI*,
# DA3, DP7, DR9) and the too-short 4-char reads.
_DE_CALL = r"D(?:A[0-24-8]|[BCDFGHJKLMNO][0-9]|P[0-28]|R[1-6])[A-Z]{2,3}"
# US callsign: prefix K, N, W or A + second letter A-L, then a region digit and a
# one- to three-letter suffix. A single-letter prefix needs two suffix letters
# here (K1AB, not K1A): 1x1 calls are special-event only and temporary, while
# allowing four-character reads would hand noise a whole class of false matches.
# Two-letter prefixes keep the 1-letter suffix, because 2x1 calls (AA1A, KB2C)
# are held by a great many operators.
_US_CALL = r"(?:(?:[KNW][A-Z]|A[A-L])[0-9][A-Z]{1,3}|[KNW][0-9][A-Z]{2,3})"


class Region:
    """A country's model, spelling words and callsign shape, in one place."""

    def __init__(self, code: str, model: str, words: dict, call: str,
                 classes: dict):
        self.code = code
        self.model = model                  # default model directory name
        self.words = words
        # our word list plus "[unk]" so anything else in the transmission
        # (rag-chew, reports) is absorbed instead of forced onto a phonetic word.
        # ensure_ascii=False keeps "fünf"/"québec" as real UTF-8 (Vosk needs it).
        self.grammar = json.dumps(list(words) + ["[unk]"], ensure_ascii=False)
        self.call_re = re.compile(call)
        self.classes = classes              # licence class code -> label
        self.lead = ""                      # the letter every call starts with, if there is one (see LEAD_MIN)


REGIONS = {
    "de": Region("de", "vosk-model-small-de-0.15", _DE_WORDS, _DE_CALL,
                 {"A": "A", "E": "E", "N": "N"}),
    "us": Region("us", "vosk-model-small-en-us-0.15", _US_WORDS, _US_CALL,
                 {"N": "Novice", "T": "Technician", "P": "Tech Plus",
                  "G": "General", "A": "Advanced", "E": "Extra"}),
}
DEFAULT_REGION = "de"


def region(code: str = "") -> Region:
    return REGIONS.get((code or DEFAULT_REGION).lower(), REGIONS[DEFAULT_REGION])


# Kept for callers that predate the region split (and for tests): the German
# tables under their old names.
WORD_MAP = _DE_WORDS
REGIONS["de"].lead = "D"
GRAMMAR = REGIONS["de"].grammar
CALL_RE = REGIONS["de"].call_re

# A callsign is spelled as one contiguous group. Recognised letters carry no word
# boundary, so a call read out twice ("DN6YI DN6YI") would run together into
# DN6YIDN6YI and match wrongly. Split on a speech gap between words instead.
# Kept generous: splitting a slowly spelled call mid-way loses its last letters,
# whereas two calls running together are resolved by _tile() anyway.
GROUP_GAP_S = 0.9
# Word boundaries differ a little between the alternatives of one utterance: a word counts
# as inside the time of a call when its middle lies within it, give or take this much.
SPAN_SLACK_S = 0.05
# Two readings compete for the same stretch of an utterance when they overlap by more than this.
SPAN_OVERLAP_S = 0.2
# A six-character call replaces its assigned five-character beginning only when at least this
# share of the alternatives heard the sixth letter.
SIXTH_LETTER_MIN = 0.5
# The first word of an over is often lost while the squelch opens: "hotel sieben bravo golf" for
# DH7BG. Where every call starts with the same letter (D in Germany), a group that is an assigned
# call but for that letter is taken as that call. The guessed letter halves its confidence, and
# below this confidence it is not taken: a rare misreading that happens to fit the list stays out.
LEAD_MIN = 0.25

# N-best rescoring: ask Vosk for this many alternative hypotheses per utterance
# and pick the best callsign across all of them (preferring an assigned one). The
# correct call is often not the top-1 text but is present in the alternatives.
N_ALTERNATIVES = 30
# The small models ship with a lattice beam of 2, which keeps only one or two readings of an
# utterance: the right one is then often not among the alternatives at all. 4 costs no
# measurable time on a Raspberry Pi 4 and lets the assigned-list rescue more calls.
LATTICE_BEAM = 4.0


def wide_model(model_dir: str) -> str:
    """A copy of the model's settings with the wider lattice beam, beside the model: a folder
    `<model>-wide` that links to the model's files and holds its own conf. The model itself is
    left as it was downloaded. Returns the model unchanged if that cannot be written."""
    src = os.path.abspath(model_dir)
    conf = os.path.join(src, "conf", "model.conf")
    try:
        text = open(conf, encoding="utf-8").read()
        wide = re.sub(r"(?m)^--lattice-beam=.*$", f"--lattice-beam={LATTICE_BEAM}", text)
        if wide == text:
            return model_dir
        dst = src + "-wide"
        os.makedirs(os.path.join(dst, "conf"), exist_ok=True)
        for name in os.listdir(src):
            link = os.path.join(dst, name)
            if name != "conf" and not os.path.lexists(link):
                os.symlink(os.path.join(src, name), link)
        for name in os.listdir(os.path.join(src, "conf")):
            body = wide if name == "model.conf" else open(os.path.join(src, "conf", name), encoding="utf-8").read()
            target = os.path.join(dst, "conf", name)
            if not os.path.exists(target) or open(target, encoding="utf-8").read() != body:
                with open(target, "w", encoding="utf-8") as f:
                    f.write(body)
        return dst
    except OSError:
        return model_dir

TARGET_SR = 16000
_DECIM = 3               # 48 kHz radio audio -> 16 kHz for Vosk


def _design_lowpass(cutoff: float, fs: int, ntaps: int) -> np.ndarray:
    """Windowed-sinc anti-alias filter for the 48→16 kHz decimation."""
    m = (ntaps - 1) / 2.0
    k = np.arange(ntaps) - m
    h = np.sinc(2.0 * cutoff / fs * k) * np.hamming(ntaps)
    return (h / h.sum()).astype(np.float32)


# Cut just below the 16 kHz Nyquist (8 kHz); speech energy is well inside this.
_LP = _design_lowpass(7000.0, 48000, 15)


def downsample_48_to_16(x: np.ndarray) -> np.ndarray:
    """48 kHz int16 mono -> 16 kHz float32 mono (anti-aliased, decimate by 3)."""
    return np.convolve(x.astype(np.float32), _LP, mode="same")[::_DECIM]


# --- ASR pre-filter: restore the spectral balance the acoustic model expects ---
# The flat 9600/discriminator output carries NO de-emphasis (so it is too bright/
# hissy vs. the natural speech Vosk was trained on) and passes CTCSS/sub-audio +
# DC. We therefore (1) de-emphasise 75 µs — the single biggest win — and (2)
# high-pass ~250 Hz to drop CTCSS/DC. Both are folded into one linear-phase FIR,
# applied with overlap-save so it stays continuous across the 0.12 s chunks.
DEEMPH_TAU_S = 75e-6
HP_CUTOFF_HZ = 250.0


def _deemph_kernel(fs: int, tau: float, ntaps: int = 24) -> np.ndarray:
    """6 dB/oct de-emphasis as a normalised exponential FIR (−3 dB at 1/2πτ)."""
    a = 1.0 - np.exp(-1.0 / (tau * fs))
    h = a * (1.0 - a) ** np.arange(ntaps)
    return (h / h.sum()).astype(np.float32)


def _highpass_kernel(fs: int, fc: float, ntaps: int = 221) -> np.ndarray:
    """Windowed-sinc low-pass, spectrally inverted to a high-pass (CTCSS/DC)."""
    m = (ntaps - 1) / 2.0
    lp = np.sinc(2.0 * fc / fs * (np.arange(ntaps) - m)) * np.hamming(ntaps)
    lp /= lp.sum()
    hp = -lp
    hp[int(m)] += 1.0                     # spectral inversion: δ − lowpass
    return hp.astype(np.float32)


# de-emphasis ⊛ high-pass, precomputed at 16 kHz
_ASR_FIR = np.convolve(_deemph_kernel(TARGET_SR, DEEMPH_TAU_S),
                       _highpass_kernel(TARGET_SR, HP_CUTOFF_HZ)).astype(np.float32)
# high-pass only, same length (unit impulse in place of the de-emphasis), for
# audio the radio has de-emphasised already: the speaker jack (dual sound card)
_ASR_FIR_HP = np.convolve(np.eye(1, len(_deemph_kernel(TARGET_SR, DEEMPH_TAU_S)),
                                 dtype=np.float32)[0],
                          _highpass_kernel(TARGET_SR, HP_CUTOFF_HZ)).astype(np.float32)


def normalize_call(call: str) -> str:
    """Upper-case, strip anything that isn't A–Z/0–9 (own-call comparison)."""
    return "".join(c for c in (call or "").upper() if c.isalnum())


class CallsignRecognizer:
    """Wraps a grammar-constrained Vosk recognizer and extracts callsigns.

    ``feed`` streams 48 kHz RX audio in; ``flush`` finalises the current
    utterance (call at end of an over). Both return ``[(callsign, confidence)]``.
    """

    def __init__(self, model_dir: str, own_call: str = "", min_conf: float = 0.55,
                 is_valid=None, region_code: str = DEFAULT_REGION):
        from vosk import Model, KaldiRecognizer, SetLogLevel  # lazy dependency
        SetLogLevel(-1)                       # silence per-frame + grammar logs
        self.region = region(region_code)
        self._model = Model(wide_model(model_dir))
        self._rec = KaldiRecognizer(self._model, TARGET_SR, self.region.grammar)
        self._rec.SetWords(True)              # per-word confidence for gating
        self._rec.SetMaxAlternatives(N_ALTERNATIVES)   # N-best for rescoring
        self.own = normalize_call(own_call)
        self.allow_own = False                # MIC TEST: report our own call too
        self.min_conf = min_conf
        self._is_valid = is_valid             # optional call->bool (assigned-list)
        self.last_text = ""                   # raw words of the last utterance (log)
        self.last_nbest: list = []            # last N-best callsign candidates (log)
        self.last_all: list = []              # every call of the last utterance, see _all_calls
        self._fir_hist = np.zeros(len(_ASR_FIR) - 1, dtype=np.float32)   # overlap-save
        self.deemph = True        # False: the audio is de-emphasised already (speaker jack)

    def set_own(self, own_call: str) -> None:
        self.own = normalize_call(own_call)

    def set_validator(self, is_valid) -> None:
        """Provide a callsign-validity predicate (assigned-list membership) so
        N-best rescoring can prefer a real callsign over a higher-ranked garbage
        hypothesis. Optional; without it, ranking falls back to confidence."""
        self._is_valid = is_valid

    def _tile(self, s: str):
        """Split `s` into back-to-back callsigns covering it completely, else None.

        Disambiguates a group spoken without a pause: greedy matching would read
        "DN6YIDN6YI" as DN6YID + leftovers, while the only tiling that consumes
        the whole run is DN6YI + DN6YI."""
        end = len(s)
        memo = {end: []}                       # position -> spans tiling s[pos:]

        def solve(i):
            if i in memo:
                return memo[i]
            res = None
            for k in (6, 5):                   # longest first; 5 = shortest legal
                if i + k <= end and self.region.call_re.fullmatch(s[i:i + k]):
                    rest = solve(i + k)
                    if rest is not None:
                        res = [(i, i + k)] + rest
                        break
            memo[i] = res                      # memoised -> linear, never blows up
            return res

        return solve(0)

    def _extract(self, result: dict) -> List[Tuple[str, float]]:
        """N-best rescoring: the single best callsign of this utterance for "who is on
        the air", our own left out. Each stretch of the utterance gives one call (see
        _chosen); of these an assigned (list-valid) one wins, then the one the
        alternatives agree on most."""
        alts = result.get("alternatives")
        if not alts:                              # no n-best (safety) -> single hyp
            alts = [result]
        self.last_all = [(c, conf) for c, conf, _v in self._chosen(alts, keep_own=True, tell=True)]
        # raw words of the top hypothesis (what Vosk actually heard) — for the log
        self.last_text = (alts[0].get("text") or "").strip()
        ranked = sorted(self._chosen(alts, keep_own=False), key=lambda c: (c[2], c[1]), reverse=True)
        self.last_nbest = [c for c, _conf, _v in ranked]
        return [ranked[0][:2]] if ranked else []

    def _chosen(self, alts: list, keep_own: bool, tell: bool = False) -> list:
        """One callsign per stretch of the utterance, in the order spoken, as
        (call, confidence, assigned).

        Every alternative may read a stretch differently. The readings that overlap
        in time compete: of the assigned ones the call the alternatives agree on most
        wins (see _agreement), so a rare reading far down the list no longer beats
        the common one just because it is assigned too. A sixth letter counts only if
        most alternatives heard it: "DL7AF tango" stays DL7AF although DL7AFL is
        assigned and one alternative read it. Without an assigned reading the most
        likely alternative's stands.

        With `tell` the competing readings of every stretch go to the log, each with
        its agreement, so a low confidence can be traced: which other readings took
        the rest. "*" marks an assigned call, "<" the one taken."""
        found: dict = {}                          # call -> [rank, confidence, start, end]
        for rank, alt in enumerate(alts):
            for call, conf, t0, t1 in self._spans_one(alt, keep_own):
                if call not in found:
                    agreed = self._agreement(alts, call, t0, t1)
                    found[call] = [rank, conf if agreed is None else agreed, t0, t1]
        for call, v in self._headless(alts, keep_own).items():
            found.setdefault(call, v)
        stretches: list = []                      # [start, end, {call: ...}]
        for call, v in sorted(found.items(), key=lambda kv: kv[1][2]):
            for st in stretches:
                if v[2] < st[1] - SPAN_OVERLAP_S and v[3] > st[0] + SPAN_OVERLAP_S:
                    st[0], st[1] = min(st[0], v[2]), max(st[1], v[3])
                    st[2][call] = v
                    break
            else:
                stretches.append([v[2], v[3], {call: v}])
        out: list = []
        for _t0, _t1, calls in stretches:
            ok = {c: v for c, v in calls.items() if self._is_valid and self._is_valid(c)}
            if ok:
                win = max(ok, key=lambda c: (ok[c][1], -ok[c][0]))
                longer = [c for c in ok if len(c) == len(win) + 1 and c.startswith(win)
                          and ok[c][1] >= SIXTH_LETTER_MIN]
                if longer:
                    win = max(longer, key=lambda c: ok[c][1])
                pick = (win, ok[win][1], True)
            else:
                win = min(calls, key=lambda c: calls[c][0])
                pick = (win, calls[win][1], False)
            if tell:
                order = sorted(calls, key=lambda c: (-calls[c][1], calls[c][0]))
                log.info("asr readings (%d alternatives): %s%s", len(alts),
                         ", ".join("%s%s %.2f%s" % (c, "*" if c in ok else "", calls[c][1], " <" if c == win else "")
                                   for c in order[:READINGS_LOGGED]),
                         " and %d more" % (len(order) - READINGS_LOGGED) if len(order) > READINGS_LOGGED else "")
            if not out or out[-1][0] != pick[0]:  # a call repeated in one breath counts once
                out.append(pick)
        return out

    @staticmethod
    def _shares(alts: list):
        """How likely each alternative is, as shares that add up to 1; None without scores.

        With alternatives switched on Vosk gives no confidence per word (every word
        would count as 1.0), only a score per alternative on a logarithmic scale.
        The shares these scores stand for match the word confidence Vosk reports
        without alternatives; _agreement turns them into the confidence of a call."""
        scores = [a.get("confidence") for a in alts]
        if not all(isinstance(x, (int, float)) for x in scores):
            return None
        top = max(scores)
        weights = [math.exp(x - top) for x in scores]
        total = sum(weights)
        return [w / total for w in weights]

    def _all_calls(self, alts: list) -> List[Tuple[str, float]]:
        """Every callsign of the utterance in the order spoken, our own included.

        _extract answers "who is on the air" with one call. A pager needs the other
        reading of the same words: "DJ0SH from DO1YM" names two stations, and the
        one being called is often our own."""
        return [(c, conf) for c, conf, _v in self._chosen(alts, keep_own=True)]

    def _extract_one(self, hyp: dict, keep_own: bool = False) -> List[Tuple[str, float]]:
        return [(call, avg) for call, avg, _t0, _t1 in self._spans_one(hyp, keep_own)]

    def _letters(self, hyp: dict) -> list:
        """(letter, confidence, start, end) for every word that maps to a letter/digit."""
        items = []
        for w in hyp.get("result") or []:
            word = w.get("word", "")
            ch = self.region.words.get(word)
            if not ch:
                continue
            # merge the "-ray" of "X-ray" into a preceding "x" -> one X (not XX)
            if word == "ray" and items and items[-1][0] == "X":
                continue
            items.append((ch, float(w.get("conf", 1.0)),
                          float(w.get("start", 0.0)), float(w.get("end", 0.0))))
        return items

    def _groups(self, hyp: dict) -> List[list]:
        """The letters of one hypothesis, grouped: a pause starts a new group (see GROUP_GAP_S)."""
        groups: List[list] = []
        for it in self._letters(hyp):
            if groups and it[2] - groups[-1][-1][3] <= GROUP_GAP_S:
                groups[-1].append(it)
            else:
                groups.append([it])
        return groups

    def _headless(self, alts: list, keep_own: bool) -> dict:
        """Assigned calls of which only the leading letter was not heard (see LEAD_MIN),
        as call -> [rank, confidence, start, end]."""
        found: dict = {}
        lead = self.region.lead
        if not lead or not self._is_valid:
            return found
        for rank, alt in enumerate(alts):
            for g in self._groups(alt):
                heard = "".join(i[0] for i in g)
                call = lead + heard
                if call in found or not self.region.call_re.fullmatch(call) or not self._is_valid(call):
                    continue
                if call == self.own and not self.allow_own and not keep_own:
                    continue
                agreed = self._agreement(alts, heard, g[0][2], g[-1][3])
                conf = (1.0 if agreed is None else agreed) / 2
                if conf >= LEAD_MIN:
                    found[call] = [rank, conf, g[0][2], g[-1][3]]
        return found

    def _spans_one(self, hyp: dict, keep_own: bool = False) -> list:
        """The calls of one hypothesis as (call, word confidence, start, end)."""
        groups = self._groups(hyp)
        out: list = []
        for g in groups:
            s = "".join(i[0] for i in g)
            confs = [i[1] for i in g]
            # a clean tiling of the whole group wins; else scan for calls in it
            spans = self._tile(s)
            if spans is None:
                spans = [(m.start(), m.end())
                         for m in self.region.call_re.finditer(s)]
            for a, b in spans:
                seg = confs[a:b]
                avg = sum(seg) / len(seg) if seg else 0.0
                call = s[a:b]
                if (call == self.own and not self.allow_own and not keep_own) or avg < self.min_conf:
                    continue
                out.append((call, avg, g[a][2], g[b - 1][3]))
        return out

    def _agreement(self, alts: list, call: str, t0: float, t1: float):
        """Confidence of a call spoken from t0 to t1: the share of the alternatives
        that read the same letters in that time, each weighted by how likely it is.
        A word an alternative heard before or after the call does not count against
        it. None without scores, then the word confidence stays."""
        shares = self._shares(alts)
        if shares is None:
            return None
        total = 0.0
        for share, alt in zip(shares, alts):
            said = "".join(ch for ch, _c, a, b in self._letters(alt)
                           if t0 - SPAN_SLACK_S <= (a + b) / 2 <= t1 + SPAN_SLACK_S)
            if said == call:
                total += share
        return total

    def _shape(self, x16: np.ndarray) -> np.ndarray:
        """De-emphasis + high-pass (overlap-save, continuous across chunks);
        high-pass only when the source is de-emphasised already."""
        buf = np.concatenate((self._fir_hist, x16))
        y = np.convolve(buf, _ASR_FIR if self.deemph else _ASR_FIR_HP, mode="valid")
        self._fir_hist = buf[-(len(_ASR_FIR) - 1):]
        return np.clip(y, -32768, 32767).astype(np.int16)

    def feed(self, pcm48: np.ndarray) -> List[Tuple[str, float]]:
        x16 = self._shape(downsample_48_to_16(pcm48))   # de-emphasis + high-pass
        if self._rec.AcceptWaveform(x16.tobytes()):
            return self._extract(json.loads(self._rec.Result()))
        return []

    def flush(self) -> List[Tuple[str, float]]:
        return self._extract(json.loads(self._rec.FinalResult()))
