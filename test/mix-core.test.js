const test = require('node:test');
const assert = require('node:assert');
const C = require('../mix-core');

const analysis = (bpm, camelot = '8A', extra = {}) => ({
  v: 1, bpm, bpmConfidence: 0.8, camelot, key: 'A minor', beatOffset: 0.25,
  beats: Array.from({ length: 300 }, (_, i) => 0.25 + (i * 60) / bpm),
  introEnd: 8, outroStart: 180, ...extra
});

test('preset and bar settings are normalized', () => {
  const rise = C.normalizeSettings({ preset: 'rise', bars: 0, bpmMatch: false });
  assert.strictEqual(rise.preset, 'rise');
  assert.strictEqual(rise.bars, 2);
  assert.strictEqual(rise.bpmMatch, false);
  const fallback = C.normalizeSettings({ preset: 'nope', bars: 100 });
  assert.strictEqual(fallback.preset, 'auto');
  assert.strictEqual(fallback.bars, 16);
  assert.strictEqual(fallback.bpmMatch, true);
  assert.strictEqual(fallback.curve, 'equal');
  assert.strictEqual(C.normalizeSettings({ curve: 'smooth' }).curve, 'smooth');
  assert.strictEqual(C.normalizeSettings({ curve: 'nope' }).curve, 'equal');
  assert.strictEqual(C.normalizeSettings(null).bars, 4);
  assert.deepStrictEqual(C.BARS, [2, 4, 8, 16]);
  const custom = C.normalizeSettings({ eq: { outLow: 99, inHigh: 3 }, filter: 150 });
  assert.strictEqual(custom.eq.outLow, 18);
  assert.strictEqual(custom.eq.inHigh, 3);
  assert.strictEqual(custom.filter, 100);
  const cues = C.normalizeSettings({ entry: 8.25, exit: 190.5 });
  assert.strictEqual(cues.entry, 8.25);
  assert.strictEqual(cues.exit, 190.5);
});

test('a manual outgoing cue moves the window without stretching it to the song end', () => {
  const a = analysis(128);
  const plan = C.planTransition({
    fromAnalysis: a,
    toAnalysis: analysis(126, '8A'),
    settings: { bars: 8, exit: 190 },
    end: 200
  });
  assert.ok(plan);
  // 8 bars at 128 BPM is 15 s; the window is clamped to fit before the song end.
  assert.strictEqual(plan.point, 185);
  assert.strictEqual(plan.duration, 15);
  assert.strictEqual(plan.tailEnd, 200);
  assert.strictEqual(plan.exit, 190);

  const early = C.planTransition({ fromAnalysis: a, end: 200, settings: { bars: 4, exit: 100 } });
  assert.strictEqual(early.point, 100);
  assert.strictEqual(early.duration, 7.5);
  assert.strictEqual(early.tailEnd, 107.5);
  assert.ok(early.tailEnd < 200, 'the outgoing song does not have to finish');

  const late = C.planTransition({ fromAnalysis: a, end: 200, settings: { exit: 199 } });
  assert.strictEqual(late.point, 192.5);
  assert.strictEqual(late.duration, 7.5);
  assert.strictEqual(late.tailEnd, 200);
});

test('Camelot neighbours are compatible, opposite-side keys are not', () => {
  assert.ok(C.keyCompatible('8A', '8A'));
  assert.ok(C.keyCompatible('8A', '8B'));
  assert.ok(C.keyCompatible('8A', '9A'));
  assert.ok(C.keyCompatible('8A', '7A'));
  assert.ok(!C.keyCompatible('8A', '9B'));
  assert.ok(!C.keyCompatible('', '8A'));
});

test('equal-power fades and EQ/filter curves have sane endpoints', () => {
  assert.strictEqual(C.volumeCurve(0, 'out'), 1);
  assert.ok(Math.abs(C.volumeCurve(1, 'out')) < 1e-9);
  assert.strictEqual(C.volumeCurve(0, 'in'), 0);
  assert.strictEqual(C.volumeCurve(1, 'in'), 1);
  assert.strictEqual(C.eqAt([0, -12], 0.5), -6);
  assert.strictEqual(C.filterAt([20000, 380], 0), 20000);
  assert.strictEqual(C.filterAt([20000, 380], 1), 380);
});

test('presets differ in EQ/filter shape but all crossfade the volume', () => {
  const fade = C.curvesForPreset('fade');
  const rise = C.curvesForPreset('rise');
  const blend = C.curvesForPreset('blend');
  assert.deepStrictEqual(fade.out.volume, [1, 0]);
  assert.deepStrictEqual(fade.out.lp, [20000, 20000]);
  assert.deepStrictEqual(rise.out.lp, [20000, 380]);
  assert.deepStrictEqual(rise.in.hp, [2400, 20]);
  assert.deepStrictEqual(blend.out.low, [0, -12]);
  assert.deepStrictEqual(blend.in.low, [-12, 0]);
});

test('custom EQ and filter adjustments reshape a preset', () => {
  const fade = C.curvesForPreset('fade', { eq: { outLow: 9, inHigh: 4 }, filter: 100 });
  assert.deepStrictEqual(fade.out.low, [0, -9]);
  assert.deepStrictEqual(fade.in.high, [-4, 0]);
  assert.strictEqual(fade.out.lp[0], 20000);
  assert.ok(fade.out.lp[1] >= 380 && fade.out.lp[1] <= 420);
  assert.ok(fade.in.hp[0] >= 1900 && fade.in.hp[0] <= 2100);
  // zero means "use the preset shape", not "flatten the preset"
  const clean = C.curvesForPreset('rise', { filter: 0 });
  assert.deepStrictEqual(clean.out.lp, [20000, 380]);
  assert.deepStrictEqual(clean.in.hp, [2400, 20]);
  const blend = C.curvesForPreset('blend', { eq: { outLow: 0, outMid: 0, outHigh: 0, inLow: 0, inMid: 0, inHigh: 0 } });
  assert.deepStrictEqual(blend.out.low, [0, -12]);
  assert.deepStrictEqual(blend.in.low, [-12, 0]);
});

test('auto chooses Blend for compatible keys and Rise when the tempo jumps', () => {
  assert.strictEqual(C.choosePreset(analysis(128, '8A'), analysis(126, '9A')), 'blend');
  assert.strictEqual(C.choosePreset(analysis(128, '8A'), analysis(128, '9B')), 'rise');
  assert.strictEqual(C.choosePreset(null, analysis(128)), 'fade');
});

test('bar duration follows the outgoing tempo', () => {
  assert.strictEqual(C.transitionDuration(analysis(120), 8), 16);
  assert.strictEqual(C.transitionDuration(analysis(128), 8), 15);
  assert.strictEqual(C.transitionDuration(null, 8), 16);
  assert.strictEqual(C.transitionDuration(analysis(128), 4), 7.5);
  assert.strictEqual(C.transitionDuration(analysis(128), 16), 30);
  assert.strictEqual(C.transitionDuration(analysis(100), 16), 38.4);
  assert.strictEqual(C.transitionDuration(analysis(128), 1), 3.75); // snapped to 2 bars
});

test('the hand-off lands on a beat before the end', () => {
  const a = analysis(128);
  const end = 200;
  const plan = C.planTransition({ fromAnalysis: a, toAnalysis: analysis(126, '8A'), settings: { bars: 8, preset: 'auto' }, end });
  assert.ok(plan);
  assert.ok(['fade', 'rise', 'blend'].includes(plan.preset)); // chosen by auto
  assert.ok(plan.point < end - 14 && plan.point > end - 16.1);
  const period = 60 / 128;
  const beatIndex = Math.round((plan.point - 0.25) / period);
  assert.ok(Math.abs(plan.point - (0.25 + beatIndex * period)) < 0.002, `point ${plan.point} is not on the grid`);
  assert.ok(Math.abs(plan.duration - C.transitionDuration(a, 8)) < 0.002);
  assert.ok(Math.abs(plan.tailEnd - (plan.point + plan.duration)) < 0.002);
  assert.ok(plan.tailEnd <= end + 0.002);
  assert.ok(Math.abs(plan.wallDuration - plan.duration) < 0.002);
  assert.strictEqual(plan.curve, 'equal');
  assert.ok(plan.curves.out && plan.curves.in);
  const fast = C.planTransition({ fromAnalysis: a, toAnalysis: analysis(126, '8A'), settings: { bars: 8 }, end, playbackRate: 2 });
  assert.ok(Math.abs(fast.wallDuration - fast.duration / 2) < 0.002);
});

test('a song too short for the overlap has no plan', () => {
  assert.strictEqual(C.planTransition({ fromAnalysis: analysis(120), end: 2 }), null);
  assert.strictEqual(C.planTransition({ fromAnalysis: analysis(120), end: 5, settings: { bars: 8 } }), null);
});

test('entry points and tempo matching stay inside safe limits', () => {
  const a = analysis(128);
  const entry = C.entryPoint(a);
  const period = 60 / 128;
  assert.ok(entry >= 8);
  assert.ok(entry < 8 + period * 4 + 0.01);
  assert.strictEqual(C.matchedRate({ bpm: 120 }, { bpm: 128 }, 1), 0.9375);
  assert.strictEqual(C.matchedRate({ bpm: 128 }, { bpm: 120 }, 1), 1.0667);
  assert.strictEqual(C.matchedRate({ bpm: 0 }, { bpm: 120 }, 1.1), 1.1);
  // Half/double-time detections are normalized before matching.
  assert.strictEqual(C.matchedRate({ bpm: 128 }, { bpm: 64 }, 1), 1);
  assert.strictEqual(C.matchedRate({ bpm: 64 }, { bpm: 128 }, 1), 1);
});

test('custom presets inherit a built-in shape and advanced modes are explicit', () => {
  const custom = C.normalizeSettings({ preset: 'custom', basePreset: 'rise', eqMode: 'custom', filterMode: 'off' });
  assert.strictEqual(custom.preset, 'custom');
  assert.strictEqual(custom.basePreset, 'rise');
  assert.strictEqual(custom.eqMode, 'custom');
  assert.strictEqual(custom.filterMode, 'off');
  const legacy = C.normalizeSettings({ preset: 'fade', eq: { outLow: 6 }, filter: 25 });
  assert.strictEqual(legacy.eqMode, 'custom');
  assert.strictEqual(legacy.filterMode, 'sweep');
  assert.strictEqual(C.hasCustomOverride(legacy), true);
  assert.strictEqual(C.hasCustomOverride({ preset: 'blend' }), false);
});

test('center bass swap uses a staged low-band curve', () => {
  const swap = C.curvesForPreset('fade', { eqMode: 'bass-swap', eq: { outLow: 9, inLow: 6 } });
  assert.deepStrictEqual(swap.out.low, [0, -9, -9]);
  assert.deepStrictEqual(swap.in.low, [-6, -6, 0]);
  const off = C.curvesForPreset('blend', { eqMode: 'off', filterMode: 'off' });
  assert.deepStrictEqual(off.out.low, [0, 0]);
  assert.deepStrictEqual(off.in.high, [0, 0]);
  assert.deepStrictEqual(off.out.lp, [20000, 20000]);
});

test('volume presets provide time-stamped gains and migrate old modes', () => {
  const overlap = C.volumeCurvePoints('overlap');
  assert.strictEqual(overlap.out[0].gain, 1);
  assert.strictEqual(overlap.out[overlap.out.length - 1].gain, 0);
  assert.strictEqual(overlap.in[0].gain, 0);
  assert.strictEqual(overlap.in[overlap.in.length - 1].gain, 1);

  for (const preset of C.VOLUME_PRESETS) {
    const points = C.volumeCurvePoints(preset.id, C.defaultVolumeCustom('overlap'));
    assert.strictEqual(points.out[0].gain, 1, `${preset.id} should start the outgoing at full volume`);
    assert.strictEqual(points.out[points.out.length - 1].gain, 0, `${preset.id} should end the outgoing at silence`);
    assert.strictEqual(
      points.in[0].gain,
      preset.id === 'cut-in-fade-out' ? 1 : 0,
      `${preset.id} should start the incoming at the expected level`
    );
    assert.strictEqual(points.in[points.in.length - 1].gain, 1, `${preset.id} should end the incoming at full volume`);
  }

  const center = C.volumeCurvePoints('center-cut');
  assert.ok(center.out.some((point) => point.at === 0.5 && point.gain === 0));
  assert.ok(center.in.some((point) => point.at === 0.5 && point.gain === 1));

  assert.strictEqual(C.volumePresetId('cut'), 'center-cut');
  assert.strictEqual(C.volumePresetId('overlap'), 'overlap');
  assert.strictEqual(C.volumePresetId('smooth-crossfade'), 'smooth-crossfade');
  assert.strictEqual(C.volumePresetLabel('center-cut'), 'Center cut');

  const custom = C.normalizeVolumeCustom({
    out: [1, 1, 0, 0, 0],
    in: [0, 0, 0, 1, 1]
  }, 'overlap');
  assert.deepStrictEqual(custom.out, [1, 1, 0, 0, 0]);
  const settings = C.normalizeSettings({ volume: 'custom', volumeCustom: custom });
  assert.strictEqual(settings.volume, 'custom');
  assert.deepStrictEqual(settings.volumeCustom.in, [0, 0, 0, 1, 1]);
});

test('the transition view shows the short standard fade used without analysis', () => {
  const view = C.transitionView({
    fromTrack: { title: 'A', duration: 200 },
    toTrack: { title: 'B', duration: 200 },
    fromAnalysis: null,
    toAnalysis: null,
    settings: { preset: 'blend', bars: 8 },
    end: 200
  });
  assert.ok(view);
  assert.strictEqual(view.plan.preset, 'fade');
  assert.ok(view.plan.duration >= 2 && view.plan.duration <= 6);
});

test('the transition view aligns both songs at the hand-off', () => {
  const a = analysis(128);
  const b = analysis(126, '8A', { introEnd: 6 });
  const view = C.transitionView({
    fromTrack: { title: 'A', duration: 200 },
    toTrack: { title: 'B', duration: 190 },
    fromAnalysis: a,
    toAnalysis: b,
    settings: { preset: 'blend', bars: 8 },
    end: 200
  });
  assert.ok(view);
  assert.strictEqual(view.from.trackStart, view.plan.point - view.pre);
  assert.strictEqual(view.from.activeStart, -view.pre);
  assert.strictEqual(view.to.activeStart, 0);
  assert.strictEqual(view.to.trackStart, view.plan.entry || 0);
  assert.ok(view.tail > 0);
  assert.strictEqual(view.tail, view.plan.duration);
  assert.deepStrictEqual(view.selection.outgoing, {
    start: view.plan.point,
    end: view.plan.tailEnd
  });
  assert.strictEqual(view.selection.incoming.start, view.plan.entry);
  assert.ok(Math.abs((view.selection.incoming.end - view.selection.incoming.start) - view.tail) < 0.002);
  assert.ok(view.bars.length > 0);
  assert.strictEqual(view.label, '8 bars');
  assert.ok(Array.isArray(view.from.peaks));
  assert.ok(Array.isArray(view.to.peaks));

  const early = C.transitionView({
    fromTrack: { title: 'A', duration: 200 },
    toTrack: { title: 'B', duration: 190 },
    fromAnalysis: a,
    toAnalysis: b,
    settings: { preset: 'blend', bars: 4, exit: 100 },
    end: 200
  });
  assert.ok(early);
  assert.strictEqual(early.plan.point, 100);
  assert.strictEqual(early.plan.tailEnd, 107.5);
  assert.ok(early.plan.tailEnd < 200, 'the outgoing selection does not reach the song end');
  assert.strictEqual(early.tail, 7.5);
  assert.deepStrictEqual(early.selection.outgoing, { start: 100, end: 107.5 });
});
