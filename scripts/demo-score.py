#!/usr/bin/env python3
"""Render the soundtrack for rexweb's README walkthrough.

Original French house: a swung bass riff trades phrases with sampled disco
chords. The camera marks set the breaks, filter moves and final downbeat.

The FM-1 emulator (fm1-live 0.6) records every instrument on Xfer Records'
SHRUB v1.59. Use the build with factory presets. The 909 and SOLINA play
their parts live; bass notes and keyboard voicings are recorded once, then
cut to the groove. Only the short transition noises are synthesised here.
SHRUB is freeware (all rights reserved). Keep the firmware local.

    python3 scripts/demo-score.py --marks marks.json --speed 1.5 --out score.wav
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
import pathlib
import subprocess
import tempfile

import numpy as np
from scipy import signal
from scipy.io import wavfile
from scipy.ndimage import maximum_filter1d

SR = 48000
EMU_SR = 44118  # fm1-live audio.raw sample rate
DEFAULT_EMU = os.environ.get("FM1_EMU", "/persistent/tools/fm1/fm1-live")
DEFAULT_PRESET_FWSC = os.environ.get("SHRUB_PRESETS_FWSC", "/persistent/tools/fm1/SHRUB-presets.fwsc")

DRUM_LEVEL = {"kick": 0.26, "perc": 0.105, "hats": 0.05}

# MIDI program N selects slot N+1. FUNKMOGUE includes a lower octave.
PROGRAMS = {"bass": 6, "pluck": 65, "saw": 84}  # 007 FUNKMOGUE, 066 DYK PYK, 085 SUPERSAW
PAD_PROGRAM = 97  # 098 SOLINA
# SHRUB's drum machine on MIDI channel 10 (GM map). The panel script opens the DRUMS
# page (hold SEQ, press HOME) and loads the 909 kit (hold SEL, turn PRESETS twice from
# CLASSIC); the encoder numbering is fm1-live 0.6's.
DRUM_BOOT = 8.0
DRUM_SETUP = ["5600:SEQ", "5650:HOME", "5750:HOME^", "5800:SEQ^", "6300:SEL", "6800:e6:+2", "7300:SEL^"]
DRUM_NOTE = {"kick": 36, "snare": 38, "clap": 39, "chat": 42, "ohat": 46, "rim": 37}
DRUM_STEM = {"kick": "kick", "snare": "perc", "clap": "perc", "rim": "perc", "tom": "perc",
             "chat": "hats", "ohat": "hats"}
RNG = np.random.default_rng(7)

# ---------------------------------------------------------------- harmony
# Root (sounding MIDI pitch), two voicings to cut between. The top notes
# of the cuts carry the tune. D minor borrows the F natural from A minor.
VOICINGS = {
    "Dmaj9": (38, (54, 57, 61, 64), (54, 57, 61)),
    "C#m7":  (37, (52, 56, 59, 64), (52, 56, 59)),
    "Bm9":   (35, (50, 54, 57, 61), (50, 54, 57, 59)),
    "E9sus": (40, (50, 54, 57, 62), (50, 54, 57)),
    "E13":   (40, (50, 56, 61, 64), (50, 56, 61)),
    "Amaj9": (33, (56, 59, 61, 64), (52, 56, 59, 61)),
    "F#m9":  (30, (52, 57, 61, 64), (52, 56, 57, 61)),
    "Dm6":   (38, (53, 57, 59, 64), (53, 57, 59, 62)),
}
# The last bar may change chord halfway through.
VERSE = ("Dmaj9", "C#m7", "Bm9", "E9sus/E13")
LIFT = ("Amaj9", "F#m9", "Bm9", "Dm6/E13")
TURN = ("Amaj9", "C#m7", "Dmaj9", "Dm6")

# Bass: sixteenth, sounding note, gate in sixteenths, accent. Let the low
# note on the "a" of two run across the kick on three. The second bar of
# each pair answers with a falling figure and a rest under the long chop.
BASS = {
    "Dmaj9": [(0, 38, 2.42, 1), (3, 50, .59, .82), (5, 45, .90, .69), (7, 38, 2.20, .98),
              (10, 50, .70, .91), (12, 45, 1.30, .67), (15, 38, .56, .64)],
    "C#m7":  [(0, 37, 1.70, 1), (3, 49, .72, .87), (5, 47, 1.48, .81), (7, 44, .54, .67),
              (9, 37, 2.15, .95), (13, 44, .62, .60), (14, 37, .82, .84), (15, 36, .55, .63)],
    "Bm9":   [(0, 35, 2.42, 1), (3, 47, .60, .85), (5, 42, .94, .73), (7, 35, 2.28, .96),
              (10, 47, .68, .87), (12, 45, 1.28, .72), (15, 42, .61, .65)],
    "E9sus": [(0, 40, 1.78, 1), (3, 47, .68, .76), (5, 50, 1.26, .83), (7, 47, .57, .72)],
    "E13":   [(9, 40, 1.88, 1), (12, 35, .63, .76), (14, 40, 1.25, .92)],
    "Amaj9": [(0, 33, 2.7, 1), (3, 45, .67, .89), (5, 40, .80, .71), (7, 33, 2.47, 1),
              (10, 45, .65, .93), (12, 44, 1.35, .78), (14, 40, .89, .64)],
    "F#m9":  [(0, 30, 1.83, 1), (3, 42, .66, .90), (5, 40, 1.30, .74), (7, 37, .61, .71),
              (9, 30, 2.18, 1), (13, 37, .59, .64), (14, 33, 1.22, .82)],
    "Dm6":   [(0, 38, 2.89, 1), (3, 45, .65, .71), (5, 50, 1.41, .87), (7, 45, .58, .63),
              (9, 38, 2.60, .97), (13, 41, .60, .67), (14, 40, 1.27, .88)],
}

# Sampler pads: sixteenth, voicing, gate, accent. Short alternate cuts
# are the muted upstrokes. Each phrase has a different second half.
CUTS = (
    [(2, 1, 2.55, 1), (6, 2, .70, .84), (9, 2, .39, .32), (11, 1, 2.33, .92), (14, 2, .86, .79)],
    [(2, 1, 1.03, .92), (4, 2, .46, .32), (6, 2, .77, .87), (8, 2, 1.28, .73), (11, 1, 3.04, 1)],
    [(2, 1, 2.55, 1), (6, 2, .70, .84), (9, 2, .39, .32), (11, 1, 1.28, .93), (14, 2, .75, .77)],
    [(2, 1, 1.48, .92), (6, 2, .80, .79), (8, 2, 1.45, .95), (11, 1, 1.97, 1)],
)


# ---------------------------------------------------------------- SHRUB
def render_shrub(notes, out_wav, emu, fwsc, length, program=None, setup=(),
                 boot=3.0, channel=1, release_all=False):
    """Play (t, note, len, vel) through SHRUB; return float32 stereo at SR.

    program: a factory preset; setup: panel events
    (absolute ms) before the music starts at `boot` seconds; release_all: also send All
    Notes Off when notes end (SOLINA holds its notes through note-offs)."""
    ch = channel - 1
    ev = ["200:pot:1000", *setup]
    if program is not None:
        ev.append(f"{int((boot - 0.9) * 1000)}:mc{ch:x}{program:02x}")
    for t, note, ln, vel in sorted(notes):
        on = int(round((boot + t) * 1000))
        off = max(on + 20, int(round((boot + t + ln) * 1000)))
        ev.append(f"{on}:m9{ch:x}{note:02x}{int(np.clip(vel, 1, 127)):02x}")
        ev.append(f"{off}:m8{ch:x}{note:02x}00")
        if release_all:
            ev.append(f"{off}:mb{ch:x}7b00")
    shot = int((boot + length + 0.5) * 1000)
    with tempfile.TemporaryDirectory(prefix="fm1-stem-") as tmp:
        os.makedirs(os.path.join(tmp, "work"))
        keys = os.path.join(tmp, "keys.txt")
        pathlib.Path(keys).write_text(",".join(ev), encoding="utf-8")
        res = subprocess.run(
            [emu, "--fwsc", fwsc, "--shot", str(shot), "--record", "-", "--lcd-only"],
            cwd=tmp,
            env={**os.environ, "FM1_BENCH_KEYS": "@" + keys, "TMPDIR": tmp},
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        raw = os.path.join(tmp, "work", "audio.raw")
        if not os.path.exists(raw) or os.path.getsize(raw) == 0:
            raise RuntimeError(f"fm1-live produced no audio: {res.stderr[-1200:]}")
        subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-f", "s16le", "-ar", str(EMU_SR), "-ac", "2",
             "-ss", f"{boot:.3f}", "-i", raw, "-af", f"aresample={SR}", "-c:a", "pcm_f32le",
             str(out_wav)],
            check=True,
        )
    sr, data = wavfile.read(out_wav)
    assert sr == SR
    return data.astype(np.float32)


def onset_latency(x, times, lo=-0.02, hi=0.15, count=48):
    """Median seconds from scheduled note times to the onsets in stem x (spectral flux peaks)."""
    _, t, z = signal.stft(x.mean(axis=1), SR, nperseg=512, noverlap=512 - 64)
    flux = np.maximum(0.0, np.diff(np.log(np.abs(z) + 1e-6), axis=1)).sum(axis=0)
    t = t[1:]
    offsets = []
    for when in sorted(set(times))[:count]:
        m = (t > when + lo) & (t < when + hi)
        if m.sum() > 2 and flux[m].max() > 0:
            offsets.append(t[m][np.argmax(flux[m])] - when)
    return float(np.median(offsets)) if offsets else None


def sample_part(events, program, path, args):
    """Record each bass pitch or chord once on SHRUB, then chop that take.

    Use a full-strength strike for the attack, including the muted upstrokes.
    Cutting the sound rather than shortening MIDI gates keeps the release and
    onboard effects out of the rests. No sample files are distributed.
    """
    takes = {}
    for _, notes, length, _ in events:
        takes[notes] = max(takes.get(notes, 0), length)
    record = []
    starts = {}
    cursor = .2
    for notes, length in takes.items():
        starts[notes] = cursor
        # Rake from low to high, a few milliseconds per string.
        for i, pitch in enumerate(notes):
            record.append((cursor + i * .004, pitch, length + .04 - i * .004, 110))
        cursor += length + .65
    tape = render_shrub(record, path, args.emu, args.preset_fwsc, cursor,
                        program=program, boot=7.5, release_all=True)
    # Align to the transient (not the peak of the envelope).
    latency = onset_latency(tape, starts.values(), lo=0, hi=.03) or .006
    samples = {}
    for notes, start in starts.items():
        i = round((start + latency - .002) * SR)
        sound = tape[i:i + round(takes[notes] * SR)]
        attack = sound[:round(.09 * SR)]
        rms = np.sqrt(np.mean(attack ** 2))
        if rms < .001:
            raise RuntimeError(f"Silent SHRUB slot {program + 1}, notes {notes}")
        samples[notes] = sound / rms
    return samples


def chop(events, samples, n, bass=False):
    out = np.zeros((n, 2), np.float32)
    for when, notes, length, level in events:
        sound = samples[notes][:round(length * SR)].copy()
        t = np.arange(len(sound)) / SR
        env = np.minimum(1, t / .002)
        fade = min(length * .38, .021 if bass else .038)
        env *= np.minimum(1, (length - t) / fade)
        if not bass:
            env *= .51 + .49 * np.exp(-t / .091)
        sound *= env[:, None]
        place(out, when, sound, level)
    return out


# ---------------------------------------------------------------- DSP helpers
def bq(kind, f, q=0.707):
    """RBJ biquad coefficients (b, a) at SR."""
    w = 2 * np.pi * min(max(f, 10.0), SR * 0.45) / SR
    c, s = np.cos(w), np.sin(w)
    al = s / (2 * q)
    if kind == "lp":
        b = [(1 - c) / 2, 1 - c, (1 - c) / 2]
    elif kind == "hp":
        b = [(1 + c) / 2, -(1 + c), (1 + c) / 2]
    else:  # constant 0 dB peak band-pass
        b = [al, 0.0, -al]
    a = [1 + al, -2 * c, 1 - al]
    return np.array(b) / a[0], np.array(a) / a[0]


def filt(x, kind, f, q=0.707):
    b, a = bq(kind, f, q)
    return signal.lfilter(b, a, x, axis=0).astype(np.float32)


def tv_filter(x, kind, freq_at, q=0.707, block=128):
    """Time-varying biquad: freq_at(t_seconds) sets the cutoff per block."""
    mono = x.ndim == 1
    xs = x[:, None] if mono else x
    y = np.zeros_like(xs)
    zi = np.zeros((xs.shape[1], 2))
    for i in range(0, len(xs), block):
        b, a = bq(kind, float(freq_at((i + block / 2) / SR)), q)
        for ch in range(xs.shape[1]):
            y[i:i + block, ch], zi[ch] = signal.lfilter(b, a, xs[i:i + block, ch], zi=zi[ch])
    return y[:, 0] if mono else y


def curve(points):
    """Piecewise-linear automation through (t, value) points (values in log space)."""
    pts = sorted(points)
    ts = np.array([p[0] for p in pts])
    vs = np.log(np.array([p[1] for p in pts]))
    return lambda t: float(np.exp(np.interp(t, ts, vs)))


def noise(n, rng=RNG):
    return rng.standard_normal(n).astype(np.float32)


def place(buf, t, x, gain=1.0, pan=0.0):
    i = int(round(t * SR))
    if i >= len(buf) or i + len(x) <= 0:
        return
    if x.ndim == 1:
        x = np.stack([x * np.sqrt(0.5 - pan / 2) * 1.414, x * np.sqrt(0.5 + pan / 2) * 1.414], 1)
    j0 = max(0, -i)
    j1 = min(len(x), len(buf) - i)
    buf[i + j0:i + j1] += x[j0:j1] * gain


def rms_norm(x, target):
    act = np.abs(x).mean(axis=1) > 1e-4
    if not act.any():
        return x
    return x * (target / (np.sqrt((x[act] ** 2).mean()) + 1e-9))


def reverb(x, seconds=1.6, decay=0.42, hp=300.0, lp=7000.0, seed=3):
    rng = np.random.default_rng(seed)
    n = int(seconds * SR)
    t = np.arange(n) / SR
    ir = np.stack([rng.standard_normal(n), rng.standard_normal(n)], 1) * np.exp(-t / decay)[:, None]
    ir[: int(0.012 * SR)] = 0.0  # pre-delay
    ir = filt(filt(ir, "hp", hp), "lp", lp)
    ir /= np.sqrt((ir ** 2).sum(axis=0))
    wet = np.stack([signal.fftconvolve(x[:, c], ir[:, c])[: len(x)] for c in range(2)], 1)
    return wet.astype(np.float32)


def pingpong(x, delay, fb=0.42, repeats=5, lp=3500.0):
    out = np.zeros_like(x)
    d = int(delay * SR)
    src = filt(x.mean(axis=1), "lp", lp)
    for k in range(1, repeats + 1):
        g = fb ** k
        ch = (k + 1) % 2
        if k * d < len(x):
            out[k * d:, ch] += src[: len(x) - k * d] * g
    return out


# ---------------------------------------------------------------- FX (synthesised)
def riser(dur, f0=400.0, f1=7000.0):
    n = int(dur * SR)
    x = np.stack([noise(n), noise(n)], 1)
    y = tv_filter(x, "bp", curve([(0, f0), (dur, f1)]), q=2.2)
    ramp = (np.arange(n) / max(1, n - 1)) ** 2.2
    return (y * ramp[:, None] * 2.2).astype(np.float32)


def swoosh(dur=0.55):
    n = int(dur * SR)
    x = np.stack([noise(n), noise(n)], 1)
    y = tv_filter(x, "bp", curve([(0, 700), (dur * 0.55, 4200), (dur, 1600)]), q=1.6)
    e = np.sin(np.pi * np.arange(n) / n) ** 1.6
    return (y * e[:, None] * 1.6).astype(np.float32)


# ---------------------------------------------------------------- loudness
def lufs(x):
    b1 = [1.53512485958697, -2.69169618940638, 1.19839281085285]
    a1 = [1.0, -1.69065929318241, 0.73248077421585]
    b2, a2 = [1.0, -2.0, 1.0], [1.0, -1.99004745483398, 0.99007225036621]
    k = signal.lfilter(b2, a2, signal.lfilter(b1, a1, x, axis=0), axis=0)
    blk, hop = int(0.4 * SR), int(0.1 * SR)
    ms = np.array([(k[i:i + blk] ** 2).mean(axis=0).sum() for i in range(0, len(k) - blk, hop)])
    l = -0.691 + 10 * np.log10(ms + 1e-12)
    g = ms[l > -70]
    if not len(g):
        return -70.0
    rel = -0.691 + 10 * np.log10(g.mean()) - 10
    g = ms[(l > -70) & (l > rel)]
    return float(-0.691 + 10 * np.log10(g.mean()))


def true_peak(x):
    return float(np.abs(signal.resample_poly(x, 4, 1, axis=0)).max())


def limit(x, ceiling):
    peak = maximum_filter1d(np.abs(x).max(axis=1), size=int(0.006 * SR))
    g = np.minimum(1.0, ceiling / (peak + 1e-9))
    g = signal.lfilter([0.02], [1, -0.98], g - 1.0) + 1.0  # smooth recovery
    g = np.minimum(g, np.minimum(1.0, ceiling / (peak + 1e-9)))
    return (x * g[:, None]).astype(np.float32)


# ---------------------------------------------------------------- arrangement
class Grid:
    def __init__(self, t0, bar, swing=0.56):
        self.t0, self.bar, self.s16 = t0, bar, bar / 16
        self.swing = swing

    def t(self, b, pos=0.0):
        sw = (self.swing - 0.5) * 2 * self.s16 if int(pos) % 2 == 1 and pos == int(pos) else 0.0
        return self.t0 + b * self.bar + pos * self.s16 + sw


def build(duration, marks):
    t0 = marks.get("hero-step-cad", 1.3)
    outro = marks.get("outro", duration - 3.0)
    span = outro - t0
    # Fit whole four-bar phrases between the first scene and the outro.
    nbars = max(8, 4 * round(span / 8.0))
    bar = span / nbars
    g = Grid(t0, bar)
    bpm = 240.0 / bar

    def at_bar(name, default):
        return int(round((marks[name] - t0) / bar)) if name in marks else default

    final = nbars
    tree = at_bar("file-tree-and-syntax", 8)
    themes = max(tree + 1, at_bar("themes", tree + 4))
    zoom = max(themes + 1, at_bar("zoom", themes + 4))
    swap = max(zoom + 1, at_bar("swap-and-drag", zoom + 1))
    three = max(swap + 1, at_bar("threejs-live-reload", swap + 6))
    take = min(final - 2, max(three + 1, at_bar("takeover", three + 3)))
    reclaim = min(final - 1, max(take + 1, at_bar("cam-reclaimed", final - 1)))
    sections = dict(hero=0, tree=tree, themes=themes, zoom=zoom, swap=swap, three=three,
                    take=take, reclaim=reclaim, final=final)

    # Restart the chops on the drop in the drag scene. Reserve the last
    # two beats of the zoom for the drum pickup.
    parts = {k: [] for k in ("bass", "cuts", "pad")}
    drums, kicks, fx = [], [], []

    def kit(when, kind, velocity, note=None):
        drums.append((when, kind, velocity, note))
        if kind == "kick":
            kicks.append(when)

    def strings(t, chord, length, velocity):
        for note in VOICINGS[chord][1]:
            parts["pad"].append((t, note, length, velocity))

    if t0 > 0.3:
        strings(0.01, "E9sus", t0 - .10, 76)
        fx.append((0.0, "riser", t0))
        for pos, velocity in ((-6, .76), (-3, .46), (-2, .96)):
            if g.t(0, pos) > 0:
                kit(g.t(0, pos), "ohat" if pos == -6 else "clap", velocity)
        parts["cuts"].append((g.t(0, -2), VOICINGS["E13"][1], g.s16 * 1.55, .86))

    for b in range(final):
        # Bass and harmony move as one, independent of the drum fills.
        if b >= reclaim:
            changes, i = VERSE, (b - final) % 4
        elif b >= take:
            # Back-time the borrowed minor chord to lead into the drum fill.
            changes, i = TURN, (b - reclaim) % 4
        elif b >= swap:
            changes = VERSE if b < swap + 4 else LIFT
            i = (b - swap) % 4
        elif b >= themes:
            changes, i = TURN, (b - themes) % 4
        elif b >= tree:
            changes, i = LIFT, (b - tree) % 4
        else:
            changes, i = VERSE, b % 4
        pair = changes[i].split("/")
        first, second = pair[0], pair[-1]
        if b == final - 1:
            first, second = "E9sus", "E13"
        lift = changes != VERSE
        stop = b == swap - 1
        breakdown = take <= b < reclaim
        fill = b == reclaim - 1 or stop
        thin = b < 2 or zoom <= b < swap or breakdown

        # Pocket: kick on the grid, claps a little behind, swung ghost hats
        # against straight open hats. Leave holes instead of a 16th-note wash.
        if not breakdown and not stop:
            for pos in (0, 4, 8, 12):
                if pos != 12 or b + 1 not in (tree, take, final):
                    kit(g.t(b, pos), "kick", 1)
        elif fill:
            kit(g.t(b), "kick", 1)
        for pos in (4, 12):
            if not (fill and pos == 12) and (b != take or pos == 12):
                kit(g.t(b, pos) + .012, "clap", .67 if breakdown else .95)
        for pos in (2, 6, 10, 14):
            if fill and pos >= 8:
                break
            kit(g.t(b, pos) + .004, "chat" if breakdown else "ohat", .78 if pos in (2, 10) else .62)
        if not thin:
            for pos, vel in ((1, .19), (3, .38), (5, .26), (9, .16), (11, .42), (15, .28)):
                kit(g.t(b, pos) + .006, "chat", vel)
            if i in (1, 3):
                kit(g.t(b, 7) + .008, "rim", .36)
        if fill:
            for pos, vel in ((8, .70), (10, .45), (11, .56), (12, .76), (13, .86), (14, 1)):
                kit(g.t(b, pos), "snare", vel)
            fx.append((g.t(b), "riser", bar * .94))
        elif b + 1 in (tree, themes, take, final):
            for pos, note in ((12, 50), (14, 47), (15, 45)):
                kit(g.t(b, pos), "tom", .73, note)

        if not stop and not breakdown:
            for chord, start in ((first, 0), (second, 8)):
                for pos, pitch, gate, level in BASS[chord]:
                    if start <= pos < start + 8:
                        # Thumb behind the kick; octave pops just ahead of the claps.
                        offset = .010 if pos % 4 == 0 else -.006
                        parts["bass"].append((g.t(b, pos) + offset, (pitch + 12,), gate * g.s16, level))
        elif not fill:
            parts["bass"].append((g.t(b), (VOICINGS[first][0] + 12,), 5.2 * g.s16, .69))

        if breakdown or stop:
            chops = [(0, 1, 5.6, .94), (6, 2, .92, .62)]
            if not fill:
                chops.append((10, 1, 4.65, .88))
        else:
            chops = CUTS[i]
            if lift and i == 0:
                # Open out to a sustained major ninth after the suspended E.
                chops = [(0, 1, 5.47, 1), (6, 2, .82, .81), (11, 1, 3.22, .96)]
        for pos, inv, gate, level in chops:
            chord = first if pos < 8 else second
            t = g.t(b, pos) + (.009 if pos % 2 == 0 else .002)
            parts["cuts"].append((t, VOICINGS[chord][inv], gate * g.s16, level))
        if b >= themes or 4 <= b < tree:
            if first == second:
                strings(g.t(b), first, bar * .94, 78)
            else:
                strings(g.t(b), first, bar * .45, 80)
                strings(g.t(b, 8), second, bar * .46, 85)

    for name, tt in marks.items():
        if name.startswith("cam-"):
            fx.append((max(0.0, tt - .16), "swoosh", .42))

    tf = g.t(final)
    tail = duration - tf
    kit(tf, "kick", 1)
    kit(tf, "ohat", .95)
    kit(tf + .012, "clap", .82)
    parts["bass"].append((tf, (45,), min(.76, tail * .55), 1))
    parts["cuts"].append((tf, VOICINGS["Amaj9"][1], min(.80, tail * .55), 1))
    strings(tf, "Amaj9", tail * .73, 92)

    # Low-pass the entire sampled chord bus, not each note. Let the filter
    # open on the first orbit, close on the zoom and snap back on the drop.
    automation = {
        "cuts": curve([
            (0., 440), (g.t(0), 960), (g.t(4), 4500), (g.t(tree), 2700),
            (g.t(themes), 5200), (g.t(zoom), 4000), (g.t(swap, -5), 450),
            (g.t(swap), 5700), (g.t(three), 3900), (g.t(take), 4900),
            (g.t(take, 4), 700), (g.t(reclaim, -2), 1700), (g.t(reclaim), 5700),
            (tf, 4800), (duration, 1200),
        ]),
        "pad": curve([(0., 1300), (g.t(4), 2400), (g.t(themes), 3400),
                      (g.t(take), 2800), (g.t(reclaim), 3500), (duration, 1600)]),
    }
    return dict(parts=parts, drums=drums, fx=fx, kicks=kicks,
                automation=automation, grid=g, bpm=bpm, sections=sections)


# ---------------------------------------------------------------- mix
def sidechain(n, kicks, depth, release):
    gcurve = np.ones(n, np.float32)
    m = int(release * SR)
    shape = 1 - depth * (1 - np.linspace(0, 1, m)) ** 2
    for t in kicks:
        i = int(round(t * SR))
        if 0 <= i < n:
            k = min(m, n - i)
            gcurve[i:i + k] = np.minimum(gcurve[i:i + k], shape[:k])
    return gcurve[:, None]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--marks", required=True, help="marks.json from scripts/demo-video.ts")
    ap.add_argument("--speed", type=float, default=1.5, help="video playback speed")
    ap.add_argument("--out", required=True, help="output WAV path")
    ap.add_argument("--emu", default=DEFAULT_EMU)
    ap.add_argument("--preset-fwsc", default=DEFAULT_PRESET_FWSC,
                    help="SHRUB package with factory presets and the 909 kit")
    args = ap.parse_args()

    meta = json.loads(pathlib.Path(args.marks).read_text(encoding="utf-8"))
    duration = float(meta["rawDuration"]) / args.speed
    marks = {m["name"]: float(m["rawS"]) / args.speed for m in meta.get("marks", [])}
    score = build(duration, marks)
    n = int(round(duration * SR))
    g = score["grid"]

    drum_parts = {"kick": [], "perc": [], "hats": []}
    for t, kind, vel, note in score["drums"]:
        midi_vel = int(np.clip(round(35 + 92 * vel), 1, 127))
        drum_parts[DRUM_STEM[kind]].append((t, note or DRUM_NOTE[kind], 0.1, midi_vel))

    with tempfile.TemporaryDirectory(prefix="rexweb-score-") as tmp:
        def render(part):
            path = pathlib.Path(tmp) / f"{part}.wav"
            if part in PROGRAMS:
                events = score["parts"]["bass" if part == "bass" else "cuts"]
                return sample_part(events, PROGRAMS[part], path, args)
            if part == "pad":
                return render_shrub(score["parts"]["pad"], path, args.emu, args.preset_fwsc,
                                    duration + 1, program=PAD_PROGRAM, boot=7.5, release_all=True)
            return render_shrub(drum_parts[part], path, args.emu, args.preset_fwsc,
                                duration + 1, setup=DRUM_SETUP, boot=DRUM_BOOT, channel=10)

        names = [*drum_parts, "pad", *PROGRAMS]
        with ThreadPoolExecutor(max_workers=4) as pool:
            raw = dict(zip(names, pool.map(render, names)))

    lat = onset_latency(raw["kick"], score["kicks"]) or .003
    if not 0 <= lat < .05:
        raise RuntimeError(f"Unexpected SHRUB kick timing: {lat:.3f}s")
    start = round(lat * SR)
    stems = {p: raw[p][start:start + n] for p in (*drum_parts, "pad")}
    for name in PROGRAMS:
        events = score["parts"]["bass" if name == "bass" else "cuts"]
        stems[name] = chop(events, raw[name], n, bass=name == "bass")
    if os.environ.get("DEMO_SCORE_STEMS"):
        stem_dir = pathlib.Path(os.environ["DEMO_SCORE_STEMS"])
        stem_dir.mkdir(parents=True, exist_ok=True)
        for k, v in stems.items():
            wavfile.write(stem_dir / f"{k}.wav", SR, v)

    # Centre the bass. Filter the pluck and softer saw layer together
    # so the chords move like a single loop.
    bass = stems["bass"].mean(axis=1, keepdims=True)
    bass = filt(filt(bass, "hp", 32), "lp", 2800)
    bass = rms_norm(np.tanh(bass * .72), .157)
    pluck = stems["pluck"] * np.array([1.13, .87], np.float32)
    saw = stems["saw"] * np.array([.78, 1.22], np.float32)
    cuts = np.tanh((pluck + saw * .69) * .49)
    cuts = tv_filter(filt(cuts, "hp", 164), "lp", score["automation"]["cuts"], q=.86)
    cuts = rms_norm(cuts, .138)
    pad = rms_norm(tv_filter(filt(stems["pad"], "hp", 180), "lp", score["automation"]["pad"]), .044)

    # Drums (SHRUB 909 kit stems) and FX
    kick_bus = rms_norm(filt(stems["kick"], "hp", 30), DRUM_LEVEL["kick"])
    clap_bus = rms_norm(stems["perc"], DRUM_LEVEL["perc"])
    drum_bus = rms_norm(filt(stems["hats"], "hp", 3000), DRUM_LEVEL["hats"])
    drum_bus = drum_bus * np.array([[0.85, 1.15]], np.float32)  # hats a touch right
    fx_bus = np.zeros((n, 2), np.float32)
    for t, kind, arg in score["fx"]:
        if kind == "riser":
            place(fx_bus, t, riser(arg), 0.033)
        elif kind == "swoosh":
            place(fx_bus, t, swoosh(arg), 0.019)

    beat = g.bar / 4
    pump = sidechain(n, score["kicks"], .81, beat * .95)
    pocket = sidechain(n, score["kicks"], .48, beat * .53)
    music = bass * pocket + (cuts + pad) * pump
    send = cuts * .18 + pad * .22 + clap_bus * .31
    wet = reverb(send, seconds=1.28, decay=.32, lp=5300) * pump
    echo = pingpong(cuts, delay=3 * g.s16, fb=.32, repeats=3, lp=2200) * .31 * pump
    mix = kick_bus + clap_bus + drum_bus + music + wet * .5 + echo + fx_bus
    if os.environ.get("DEMO_SCORE_DEBUG"):
        for name, x in (("kick", kick_bus), ("clap", clap_bus), ("hats", drum_bus),
                        ("bass", bass), ("cuts", cuts), ("pad", pad),
                        ("reverb", wet), ("echo", echo), ("fx", fx_bus)):
            print(f"  {name:7s} {20 * np.log10(np.sqrt((x ** 2).mean()) + 1e-9):6.1f} dB rms")
    mix = filt(mix, "hp", 28)

    # Glue: gentle RMS compression, then saturation
    env = np.sqrt(signal.lfilter([0.0015], [1, -0.9985], (mix ** 2).mean(axis=1)) + 1e-9)
    thr = 0.12
    gr = np.where(env > thr, (thr / env) ** (1 - 1 / 2.2), 1.0).astype(np.float32)
    mix = mix * gr[:, None]
    mix = np.tanh(mix * 1.2) / 1.2

    # Fades: short in, musical tail out
    fi, fo = int(0.05 * SR), int(min(1.4, duration * 0.05) * SR)
    mix[:fi] *= np.linspace(0, 1, fi)[:, None]
    mix[-fo:] *= (0.5 * (1 + np.cos(np.linspace(0, np.pi, fo))))[:, None]

    # Master to about -14.5 LUFS with true peak at or below -3 dBTP (headroom for AAC)
    target, ceiling = -14.5, 10 ** (-3.4 / 20)
    for _ in range(4):
        mix *= 10 ** ((target - lufs(mix)) / 20)
        mix = limit(mix, ceiling)
        tp = true_peak(mix)
        if tp > 10 ** (-3.0 / 20):
            mix *= 10 ** (-3.0 / 20) / tp
    mix = mix.astype(np.float32)

    out = pathlib.Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    wavfile.write(out, SR, mix)
    s = score["sections"]
    print(f"Score: {duration:.1f}s at {score['bpm']:.1f} BPM, kick latency {lat * 1000:.0f} ms, "
          f"{lufs(mix):.1f} LUFS, true peak {20 * np.log10(true_peak(mix)):.1f} dBTP; "
          f"bars {s} -> {out}")


if __name__ == "__main__":
    main()
