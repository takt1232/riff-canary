// Canary Mix transition planning: presets, bar-based durations, beat-aligned exit points and the
// volume/EQ/filter curves the audio engine schedules. No DOM and no Web Audio here: app.js/audio-engine.js
// use it, test/mix-core.test.js runs it in Node.
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.CanaryMixCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VERSION = 1;
  const DEFAULT_BARS = 4;
  const BARS = [2, 4, 8, 16];
  const PRESETS = ['auto', 'fade', 'rise', 'blend', 'custom'];
  const BUILTIN_PRESETS = ['fade', 'rise', 'blend'];
  const VOLUME_PRESETS = [
    { id: 'custom', label: 'Custom' },
    { id: 'smooth-crossfade', label: 'Smooth crossfade' },
    { id: 'overlap', label: 'Overlap' },
    { id: 'fade-in-fade-out', label: 'Fade in fade out' },
    { id: 'cut-in-fade-out', label: 'Cut in fade out' },
    { id: 'fade-in-cut-out', label: 'Fade in cut out' },
    { id: 'center-cut', label: 'Center cut' },
    { id: 'crossfade', label: 'Crossfade' },
    { id: 'fade-in-fast-out', label: 'Fade in fast out' }
  ];
  const VOLUME_PRESET_IDS = VOLUME_PRESETS.map((preset) => preset.id);
  const CUSTOM_STEPS = [0, 0.25, 0.5, 0.75, 1];
  const EQ_MODES = ['auto', 'bass-swap', 'off', 'custom'];
  const FILTER_MODES = ['auto', 'sweep', 'off'];
  const CURVES = ['equal', 'linear', 'smooth'];
  const NEUTRAL = { volume: [1, 1], low: [0, 0], mid: [0, 0], high: [0, 0], hp: [20, 20], lp: [20000, 20000] };

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const round = (v, places = 2) => {
    const m = Math.pow(10, places);
    return Math.round((Number(v) || 0) * m) / m;
  };
  const finite = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

  // This phase exposes 2/4/8/16 bars only. Older 32-bar (or 1-bar) settings snap to the nearest one.
  function cleanBars(value) {
    const n = Math.round(finite(value, DEFAULT_BARS));
    return BARS.reduce((best, bars) => (Math.abs(bars - n) < Math.abs(best - n) ? bars : best), DEFAULT_BARS);
  }

  function volumePresetId(value, legacyCurve) {
    if (VOLUME_PRESET_IDS.includes(value)) return value;
    if (value === 'cut') return 'center-cut';
    if (legacyCurve === 'smooth') return 'smooth-crossfade';
    if (legacyCurve === 'linear') return 'fade-in-fade-out';
    return 'overlap';
  }

  function volumePresetLabel(value) {
    const id = volumePresetId(value);
    const preset = VOLUME_PRESETS.find((row) => row.id === id);
    return preset ? preset.label : 'Overlap';
  }

  const smoothstep = (x) => {
    const p = clamp(Number(x) || 0, 0, 1);
    return p * p * (3 - 2 * p);
  };

  function builtinGain(id, kind, p) {
    const x = clamp(Number(p) || 0, 0, 1);
    switch (id) {
      case 'smooth-crossfade':
        return kind === 'out' ? 1 - smoothstep(x) : smoothstep(x);
      case 'crossfade':
        return kind === 'out' ? Math.cos((x * Math.PI) / 2) : Math.sin((x * Math.PI) / 2);
      case 'fade-in-fade-out':
        return kind === 'out' ? 1 - x : x;
      case 'cut-in-fade-out':
        return kind === 'out' ? 1 - smoothstep(x) : 1;
      case 'fade-in-cut-out':
        return kind === 'out' ? (x < 0.75 ? 1 : 0) : smoothstep(x);
      case 'center-cut':
        return kind === 'out' ? (x < 0.5 ? 1 : 0) : (x < 0.5 ? 0 : 1);
      case 'fade-in-fast-out':
        return kind === 'out' ? 1 - smoothstep(clamp(x / 0.3, 0, 1)) : smoothstep(x);
      case 'overlap':
      default: {
        const t = smoothstep(clamp((x - 0.3) / 0.6, 0, 1));
        return kind === 'out' ? 1 - t : t;
      }
    }
  }

  function defaultVolumeCustom(fallback = 'overlap') {
    const id = volumePresetId(fallback);
    return {
      out: CUSTOM_STEPS.map((at) => round(builtinGain(id, 'out', at), 3)),
      in: CUSTOM_STEPS.map((at) => round(builtinGain(id, 'in', at), 3))
    };
  }

  function normalizeVolumeCustom(value, fallback = 'overlap') {
    const base = defaultVolumeCustom(fallback);
    const clean = (arr, defaults) => CUSTOM_STEPS.map((_, i) => {
      const candidate = Array.isArray(arr) ? arr[i] : null;
      return round(clamp(finite(candidate, defaults[i]), 0, 1), 3);
    });
    return {
      out: clean(value && value.out, base.out),
      in: clean(value && value.in, base.in)
    };
  }

  function customGain(custom, kind, p) {
    const gains = custom && Array.isArray(custom[kind]) ? custom[kind] : null;
    if (!gains || !gains.length) return builtinGain('overlap', kind, p);
    const x = clamp(Number(p) || 0, 0, 1);
    for (let i = 1; i < CUSTOM_STEPS.length; i++) {
      const at = CUSTOM_STEPS[i];
      if (x <= at) {
        const prevAt = CUSTOM_STEPS[i - 1];
        const t = at === prevAt ? 0 : (x - prevAt) / (at - prevAt);
        return clamp(finite(gains[i - 1]) + (finite(gains[i]) - finite(gains[i - 1])) * t, 0, 1);
      }
    }
    return clamp(finite(gains[gains.length - 1]), 0, 1);
  }

  function volumeGain(id, kind, p, custom) {
    const preset = volumePresetId(id);
    if (preset === 'custom') return customGain(custom, kind, p);
    return builtinGain(preset, kind, p);
  }

  function sampleGainPoints(id, kind, count = 33) {
    const points = [];
    for (let i = 0; i < count; i++) {
      const at = i / (count - 1);
      points.push({ at: round(at, 4), gain: round(builtinGain(id, kind, at), 4) });
    }
    return points;
  }

  function volumeCurvePoints(id, custom) {
    const preset = volumePresetId(id);
    if (preset === 'custom') {
      const normalized = normalizeVolumeCustom(custom, 'overlap');
      return {
        out: CUSTOM_STEPS.map((at, i) => ({ at, gain: normalized.out[i] })),
        in: CUSTOM_STEPS.map((at, i) => ({ at, gain: normalized.in[i] }))
      };
    }
    if (preset === 'center-cut') {
      return {
        out: [{ at: 0, gain: 1 }, { at: 0.5, gain: 1 }, { at: 0.5, gain: 0 }, { at: 1, gain: 0 }],
        in: [{ at: 0, gain: 0 }, { at: 0.5, gain: 0 }, { at: 0.5, gain: 1 }, { at: 1, gain: 1 }]
      };
    }
    if (preset === 'cut-in-fade-out') {
      return {
        out: sampleGainPoints(preset, 'out'),
        in: [{ at: 0, gain: 1 }, { at: 1, gain: 1 }]
      };
    }
    if (preset === 'fade-in-cut-out') {
      return {
        out: [{ at: 0, gain: 1 }, { at: 0.75, gain: 1 }, { at: 0.75, gain: 0 }, { at: 1, gain: 0 }],
        in: sampleGainPoints(preset, 'in')
      };
    }
    return {
      out: sampleGainPoints(preset, 'out'),
      in: sampleGainPoints(preset, 'in')
    };
  }

  function presetName(value) {
    return PRESETS.includes(value) ? value : 'auto';
  }

  function builtinName(value) {
    return BUILTIN_PRESETS.includes(value) ? value : 'fade';
  }

  function hasEqValues(eq) {
    const e = eq && typeof eq === 'object' ? eq : {};
    return ['outLow', 'outMid', 'outHigh', 'inLow', 'inMid', 'inHigh']
      .some((key) => e[key] != null && Number(e[key]) > 0);
  }

  function normalizeSettings(settings) {
    const s = settings && typeof settings === 'object' ? settings : {};
    const eq = s.eq && typeof s.eq === 'object' ? s.eq : {};
    const cleanDb = (v) => (v == null ? null : round(clamp(finite(v), 0, 18), 1));
    const cleanTime = (v) => (v == null || v === '' ? null : (Number.isFinite(Number(v)) && Number(v) >= 0 ? round(Number(v), 3) : null));
    const preset = presetName(s.preset);
    const filter = s.filter == null ? 0 : round(clamp(finite(s.filter), 0, 100), 0);
    const hasEq = hasEqValues(eq);
    const eqMode = EQ_MODES.includes(s.eqMode) && !(s.eqMode === 'auto' && hasEq)
      ? s.eqMode
      : (hasEq ? 'custom' : 'auto');
    const filterMode = FILTER_MODES.includes(s.filterMode) && !(s.filterMode === 'auto' && filter > 0)
      ? s.filterMode
      : (filter > 0 ? 'sweep' : 'auto');
    const volume = volumePresetId(s.volume, s.curve);
    return {
      preset,
      // Custom inherits the shape of the preset it was edited from.
      basePreset: BUILTIN_PRESETS.includes(preset)
        ? preset
        : (BUILTIN_PRESETS.includes(s.basePreset) ? s.basePreset : 'fade'),
      volume,
      volumeCustom: normalizeVolumeCustom(s.volumeCustom, volume),
      bars: cleanBars(s.bars),
      bpmMatch: s.bpmMatch !== false,
      curve: CURVES.includes(s.curve) ? s.curve : 'equal',
      eqMode,
      filterMode,
      eq: {
        outLow: cleanDb(eq.outLow),
        outMid: cleanDb(eq.outMid),
        outHigh: cleanDb(eq.outHigh),
        inLow: cleanDb(eq.inLow),
        inMid: cleanDb(eq.inMid),
        inHigh: cleanDb(eq.inHigh)
      },
      filter,
      entry: cleanTime(s.entry),
      exit: cleanTime(s.exit)
    };
  }

  function camelotParts(value) {
    const match = /^(\d{1,2})([AB])$/i.exec(String(value || '').trim());
    if (!match) return null;
    const number = Number(match[1]);
    if (!(number >= 1 && number <= 12)) return null;
    return { number, letter: match[2].toUpperCase() };
  }

  // Harmonically compatible: the same number (relative major/minor) or a neighbour on the same side.
  function keyCompatible(a, b) {
    const x = camelotParts(a);
    const y = camelotParts(b);
    if (!x || !y) return false;
    if (x.number === y.number) return true;
    if (x.letter !== y.letter) return false;
    const distance = Math.abs(x.number - y.number);
    return distance === 1 || distance === 11;
  }

  function volumeCurve(p, kind = 'out') {
    const x = clamp(Number(p) || 0, 0, 1);
    return kind === 'in' ? Math.sin((x * Math.PI) / 2) : Math.cos((x * Math.PI) / 2);
  }

  function eqAt(range, p) {
    return round(finite(range && range[0]) + (finite(range && range[1]) - finite(range && range[0])) * clamp(Number(p) || 0, 0, 1), 2);
  }

  // Filter sweeps sound linear in octaves, not in Hz.
  function filterAt(range, p) {
    const from = clamp(finite(range && range[0], 20), 20, 20000);
    const to = clamp(finite(range && range[1], 20000), 20, 20000);
    const x = clamp(Number(p) || 0, 0, 1);
    return round(from * Math.pow(to / from, x), 1);
  }

  function applySweep(curves, amount) {
    const x = clamp(finite(amount), 0, 100) / 100;
    const lpEnd = 20000 * Math.pow(0.02, x); // 20 kHz -> 400 Hz
    const hpStart = 20 * Math.pow(100, x);   // 20 Hz -> 2 kHz
    curves.out.lp = [20000, round(lpEnd, 1)];
    curves.in.hp = [round(hpStart, 1), 20];
  }

  function curvesForPreset(preset, adjustments) {
    const name = builtinName(preset);
    let curves;
    if (name === 'rise') {
      curves = {
        out: { ...NEUTRAL, volume: [1, 0], lp: [20000, 380] },
        in: { ...NEUTRAL, volume: [0, 1], hp: [2400, 20] }
      };
    } else if (name === 'blend') {
      curves = {
        out: { ...NEUTRAL, volume: [1, 0], low: [0, -12], mid: [0, -2] },
        in: { ...NEUTRAL, volume: [0, 1], low: [-12, 0], mid: [-2, 0] }
      };
    } else {
      curves = {
        out: { ...NEUTRAL, volume: [1, 0] },
        in: { ...NEUTRAL, volume: [0, 1] }
      };
    }

    const a = adjustments && typeof adjustments === 'object' ? adjustments : {};
    const eq = a.eq && typeof a.eq === 'object' ? a.eq : {};
    const hasEq = hasEqValues(eq);
    const eqMode = EQ_MODES.includes(a.eqMode) && !(a.eqMode === 'auto' && hasEq)
      ? a.eqMode
      : (hasEq ? 'custom' : 'auto');
    const cut = (v) => -clamp(finite(v), 0, 18);
    const volumeId = volumePresetId(a.volume, a.curve);
    const volumePoints = volumeCurvePoints(volumeId, a.volumeCustom);
    curves.out.volumePoints = volumePoints.out;
    curves.in.volumePoints = volumePoints.in;

    if (eqMode === 'off') {
      curves.out.low = [0, 0];
      curves.out.mid = [0, 0];
      curves.out.high = [0, 0];
      curves.in.low = [0, 0];
      curves.in.mid = [0, 0];
      curves.in.high = [0, 0];
    } else if (eqMode === 'bass-swap') {
      // Outgoing bass leaves over the first half; incoming bass returns over the second half.
      const outCut = Number(eq.outLow) > 0 ? Number(eq.outLow) : 12;
      const inCut = Number(eq.inLow) > 0 ? Number(eq.inLow) : 12;
      curves.out.low = [0, -outCut, -outCut];
      curves.in.low = [-inCut, -inCut, 0];
    } else if (eqMode === 'custom') {
      curves.out.low = [0, cut(eq.outLow)];
      curves.out.mid = [0, cut(eq.outMid)];
      curves.out.high = [0, cut(eq.outHigh)];
      curves.in.low = [cut(eq.inLow), 0];
      curves.in.mid = [cut(eq.inMid), 0];
      curves.in.high = [cut(eq.inHigh), 0];
    }

    const hasFilter = Number(a.filter) > 0;
    const filterMode = FILTER_MODES.includes(a.filterMode) && !(a.filterMode === 'auto' && hasFilter)
      ? a.filterMode
      : (hasFilter ? 'sweep' : 'auto');
    if (filterMode === 'off') {
      curves.out.lp = [20000, 20000];
      curves.in.hp = [20, 20];
    } else if (filterMode === 'sweep') {
      applySweep(curves, Number(a.filter) > 0 ? Number(a.filter) : 60);
    }
    return curves;
  }

  function choosePreset(fromAnalysis, toAnalysis) {
    if (!fromAnalysis || !toAnalysis || fromAnalysis.fallback || toAnalysis.fallback) return 'fade';
    const a = fromAnalysis.camelot;
    const b = toAnalysis.camelot;
    if (a && b) return keyCompatible(a, b) ? 'blend' : 'rise';
    const fromBpm = finite(fromAnalysis.bpm);
    const toBpm = finite(toAnalysis.bpm);
    if (fromBpm > 0 && toBpm > 0) {
      const ratio = toBpm / fromBpm;
      if (ratio < 0.94 || ratio > 1.06) return 'rise';
    }
    return 'blend';
  }

  // The preset a Custom transition is built on: Auto freezes whatever Auto would pick now.
  function resolvePreset(settings, fromAnalysis, toAnalysis) {
    const s = normalizeSettings(settings);
    if (s.preset === 'custom') return s.basePreset;
    if (s.preset === 'auto') return choosePreset(fromAnalysis, toAnalysis);
    return s.preset;
  }

  function hasCustomOverride(settings) {
    const s = normalizeSettings(settings);
    if (s.preset === 'custom') return true;
    if (s.volume !== 'overlap') return true;
    if (s.eqMode !== 'auto') return true;
    if (s.filterMode !== 'auto') return true;
    return false;
  }

  function beatGrid(analysis) {
    if (!analysis || analysis.fallback) return null;
    const bpm = finite(analysis.bpm);
    if (!(bpm > 0)) return null;
    const period = 60 / bpm;
    const offset = finite(analysis.beatOffset);
    if (Array.isArray(analysis.beats) && analysis.beats.length > 1) {
      return { bpm, period, offset, beats: analysis.beats };
    }
    return { bpm, period, offset, beats: null };
  }

  function nearestBeat(time, analysis, direction = 'nearest') {
    const grid = beatGrid(analysis);
    const t = finite(time);
    if (!grid) return round(t, 3);
    const period = grid.period;
    if (Array.isArray(grid.beats) && grid.beats.length) {
      const first = grid.beats[0];
      const last = grid.beats[grid.beats.length - 1];
      // A stored grid only covers the analyzed window; outside it, use the constant-tempo grid.
      if (t >= first - period * 0.5 && t <= last + period * 0.5) {
        let best = direction === 'before' ? first : direction === 'after' ? last : first;
        for (const beat of grid.beats) {
          if (direction === 'before' && beat > t + 0.001) break;
          if (direction === 'after' && beat < t - 0.001) continue;
          if (Math.abs(beat - t) < Math.abs(best - t)) best = beat;
        }
        return round(best, 3);
      }
    }
    const n = Math.round((t - grid.offset) / period);
    let beat = grid.offset + n * period;
    if (direction === 'before' && beat > t) beat -= period;
    if (direction === 'after' && beat < t) beat += period;
    return round(beat, 3);
  }

  // Align to a bar (four beats by default) rather than to a single beat.
  function nearestBar(time, analysis, beatsPerBar = 4, direction = 'nearest') {
    const grid = beatGrid(analysis);
    const t = finite(time);
    if (!grid) return round(t, 3);
    const step = grid.period * Math.max(1, Math.round(beatsPerBar) || 4);
    const offset = finite(analysis.beatOffset, grid.offset);
    const n = Math.round((t - offset) / step);
    let bar = offset + n * step;
    if (direction === 'before' && bar > t + 0.001) bar -= step;
    if (direction === 'after' && bar < t - 0.001) bar += step;
    return round(bar, 3);
  }

  function transitionDuration(fromAnalysis, bars = DEFAULT_BARS, playbackRate = 1, fallbackBpm = 120) {
    const bpm = finite(fromAnalysis && fromAnalysis.bpm, fallbackBpm) * (finite(playbackRate, 1) || 1);
    const safeBpm = bpm > 0 ? bpm : fallbackBpm;
    return round(clamp((60 / safeBpm) * 4 * cleanBars(bars), 2, 120), 2);
  }

  // end: the outgoing song's real/trim end. The selected outgoing window is [point, tailEnd].
  // Bars always define the window length; a manual cue only moves the window, it never stretches it
  // to the end of the song.
  function planTransition({ fromAnalysis, toAnalysis, settings, end, playbackRate = 1 } = {}) {
    const opts = normalizeSettings(settings);
    const endTime = finite(end);
    if (!(endTime > 2)) return null;
    const rate = Math.max(0.25, finite(playbackRate, 1) || 1);
    const chosen = opts.preset === 'auto' ? choosePreset(fromAnalysis, toAnalysis) : opts.preset;
    const base = opts.preset === 'custom' ? opts.basePreset : chosen;
    const curves = curvesForPreset(base, { ...opts, basePreset: base });
    let point;
    let duration;
    let tailEnd;

    const durationWanted = transitionDuration(fromAnalysis, opts.bars, rate);
    if (!(durationWanted > 0) || durationWanted > endTime - 0.5) return null;
    const maxStart = Math.max(0.25, round(endTime - durationWanted, 3));
    if (opts.exit != null && Number.isFinite(Number(opts.exit))) {
      // A manual outgoing cue moves the selection anywhere inside the song.
      point = round(clamp(Number(opts.exit), 0.25, maxStart), 3);
    } else {
      point = maxStart;
      // Default to the last bars, on a beat when the outgoing grid is known.
      if (fromAnalysis && !fromAnalysis.fallback && finite(fromAnalysis.bpm) > 0) {
        point = nearestBeat(maxStart, fromAnalysis, 'before');
        point = round(clamp(point, 0.25, maxStart), 3);
      }
    }
    duration = durationWanted;
    tailEnd = round(Math.min(endTime, point + duration), 3);
    duration = round(tailEnd - point, 3);
    if (!(duration >= 1.5)) return null;

    return {
      v: VERSION,
      preset: opts.preset === 'custom' ? 'custom' : chosen,
      basePreset: base,
      resolvedPreset: chosen,
      volume: opts.volume,
      volumeCustom: opts.volumeCustom,
      cut: false,
      eqMode: opts.eqMode,
      filterMode: opts.filterMode,
      bars: opts.bars,
      bpmMatch: opts.bpmMatch,
      curve: opts.curve,
      entry: opts.entry,
      exit: opts.exit,
      duration,
      // song seconds -> wall-clock seconds while the outgoing deck runs at playbackRate
      wallDuration: round(duration / rate, 3),
      point,
      tailEnd,
      end: endTime,
      curves,
      from: fromAnalysis || null,
      to: toAnalysis || null
    };
  }

  // The incoming song starts at its first usable beat, not in the middle of an intro hit.
  function entryPoint(analysis, fallback = 0) {
    if (!analysis || analysis.fallback) return round(fallback, 3);
    const grid = beatGrid(analysis);
    if (!grid) return round(fallback, 3);
    const introEnd = finite(analysis.introEnd);
    const candidate = introEnd > 0.5 ? introEnd : grid.offset;
    if (Number(analysis.bpmConfidence) >= 0.5) {
      return nearestBar(candidate, analysis, 4, 'after');
    }
    return nearestBeat(candidate, analysis, 'after');
  }

  // Normalize half/double-time detections into one usable range before matching tempos.
  function normalizeBpm(value) {
    let bpm = finite(value);
    if (!(bpm > 0)) return 0;
    while (bpm < 70) bpm *= 2;
    while (bpm > 180) bpm /= 2;
    return round(bpm, 2);
  }

  // A safe playback rate for the incoming deck when it should meet the outgoing tempo.
  function matchedRate(fromAnalysis, toAnalysis, baseRate = 1) {
    const fromBpm = normalizeBpm(fromAnalysis && fromAnalysis.bpm);
    const toBpm = normalizeBpm(toAnalysis && toAnalysis.bpm);
    const base = finite(baseRate, 1) || 1;
    if (!(fromBpm > 0) || !(toBpm > 0)) return base;
    const rate = base * (fromBpm / toBpm);
    // Never stretch a song so far that it turns into a different record.
    return round(clamp(rate, base * 0.92, base * 1.08), 4);
  }

  function describePreset(value) {
    switch (presetName(value)) {
      case 'rise': return 'Rise';
      case 'blend': return 'Blend';
      case 'fade': return 'Fade';
      case 'custom': return 'Custom';
      default: return 'Auto';
    }
  }

  // Everything the transition canvas needs, in one pure value. x is seconds relative to the hand-off:
  // the outgoing tail runs from 0 to `tail`, the incoming deck starts at 0.
  function transitionView({
    fromTrack, toTrack, fromAnalysis, toAnalysis, settings, end, playbackRate = 1,
    fromPeaks, toPeaks, preRoll, postRoll
  } = {}) {
    const opts = normalizeSettings(settings);
    const plan = planTransition({ fromAnalysis, toAnalysis, settings: opts, end, playbackRate });
    if (!plan) return null;
    // Playback uses a short standard fade when either song has no usable analysis; show the same thing.
    if (!fromAnalysis || !toAnalysis || fromAnalysis.fallback || toAnalysis.fallback) {
      const duration = Math.min(6, Math.max(2, plan.end / 4));
      plan.duration = duration;
      plan.wallDuration = duration;
      plan.point = Math.max(0, plan.end - duration);
      plan.tailEnd = plan.end;
      plan.cut = false;
      plan.fallback = true;
      plan.preset = 'fade';
      plan.curves = curvesForPreset('fade');
    }
    // Show the same entry the player will use when the cue is Auto.
    if (plan.entry == null) plan.entry = entryPoint(toAnalysis);

    const tail = plan.cut ? 0 : Math.max(0, plan.tailEnd - plan.point);
    const span = tail > 0 ? tail : 6;
    const pre = Math.max(1.5, Math.min(12, Number.isFinite(preRoll) ? preRoll : span));
    const post = Math.max(1.5, Math.min(12, Number.isFinite(postRoll) ? postRoll : span));
    const window = { start: -pre, end: tail + post, duration: pre + tail + post };

    const durationA = Math.max(1, Number(fromAnalysis && fromAnalysis.duration) || Number(fromTrack && fromTrack.duration) || 180);
    const durationB = Math.max(1, Number(toAnalysis && toAnalysis.duration) || Number(toTrack && toTrack.duration) || 180);
    const peaksA = Array.isArray(fromPeaks) && fromPeaks.length
      ? fromPeaks
      : (fromAnalysis && Array.isArray(fromAnalysis.peaks) ? fromAnalysis.peaks : []);
    const peaksB = Array.isArray(toPeaks) && toPeaks.length
      ? toPeaks
      : (toAnalysis && Array.isArray(toAnalysis.peaks) ? toAnalysis.peaks : []);

    const bars = [];
    const grid = beatGrid(fromAnalysis);
    if (grid) {
      const barLen = grid.period * 4;
      const offset = finite(fromAnalysis.beatOffset, grid.offset);
      const startAt = plan.point + window.start;
      let n = Math.ceil((startAt - offset) / barLen - 1e-6);
      let t = offset + n * barLen - plan.point;
      for (; t <= window.end + 0.001 && bars.length < 256; t += barLen) {
        const beats = [];
        for (let k = 0; k < 4; k++) {
          const beat = t + k * grid.period;
          if (beat >= window.start - 0.001 && beat <= window.end + 0.001) beats.push(round(beat, 3));
        }
        bars.push({ time: round(t, 3), beats });
      }
    }

    return {
      plan,
      settings: opts,
      tail,
      pre,
      post,
      window,
      from: {
        track: fromTrack || null,
        analysis: fromAnalysis || null,
        duration: durationA,
        peaks: peaksA,
        activeStart: -pre,
        activeEnd: tail,
        trackStart: plan.point - pre
      },
      to: {
        track: toTrack || null,
        analysis: toAnalysis || null,
        duration: durationB,
        peaks: peaksB,
        activeStart: 0,
        activeEnd: tail + post,
        trackStart: plan.entry != null ? Number(plan.entry) : 0
      },
      cues: { exit: 0, entry: 0, end: tail },
      bars,
      label: plan.cut ? 'Cut' : (plan.fallback ? 'Standard fade' : `${opts.bars} bars`),
      selection: {
        outgoing: { start: plan.point, end: plan.cut ? plan.point : plan.tailEnd },
        incoming: {
          start: plan.entry != null ? Number(plan.entry) : 0,
          end: (plan.entry != null ? Number(plan.entry) : 0) + tail
        }
      }
    };
  }

  return {
    VERSION,
    DEFAULT_BARS,
    BARS,
    PRESETS,
    BUILTIN_PRESETS,
    VOLUME_PRESETS,
    VOLUME_PRESET_IDS,
    CUSTOM_STEPS,
    EQ_MODES,
    FILTER_MODES,
    CURVES,
    NEUTRAL,
    cleanBars,
    volumePresetId,
    volumePresetLabel,
    defaultVolumeCustom,
    normalizeVolumeCustom,
    volumeCurvePoints,
    volumeGain,
    normalizeSettings,
    presetName,
    presetList: () => PRESETS.slice(),
    describePreset,
    hasEqValues,
    resolvePreset,
    hasCustomOverride,
    camelotParts,
    keyCompatible,
    volumeCurve,
    eqAt,
    filterAt,
    curvesForPreset,
    choosePreset,
    beatGrid,
    nearestBeat,
    nearestBar,
    transitionDuration,
    planTransition,
    entryPoint,
    normalizeBpm,
    matchedRate,
    transitionView
  };
});
