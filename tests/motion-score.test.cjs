const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../Code/motionScore.js');
const reference = require('./fixtures/motion-score-reference.json');
const artifact = require('../Code/motionWeights.json');

function syntheticTrack(hand = 'left') {
    const spec = reference.track.spec;
    return { hand, samples: Array.from({ length: spec.count }, (_, i) => {
        const phase = i % spec.cycle_samples;
        const pressed = phase < spec.grip_samples && phase !== 60 && phase !== 61;
        const speed = (3 + 90 * Math.exp(-.5 * ((phase / 169 - .5) / .18) ** 2)) *
            (1 + .3 * Math.sin(2 * Math.PI * 7 * i / 125 + .3));
        return { t: 16000 + i / 125 + spec.jitter_s * Math.sin(i * .7), g: [speed, speed * .2, -speed * .1],
            adc: Array(5).fill(pressed ? (i % 2 ? -2100 : 2100) : 0) };
    }) };
}

test('SPARC and Welch match Python reference profiles, including non-power-of-two lengths', () => {
    for (const { spec, features } of reference.cases) {
        const gyro = Array.from({ length: spec.count }, (_, i) => {
            const unit = i / (spec.count - 1), time = i / 125;
            const speed = (3 + 90 * Math.exp(-.5 * ((unit - .5) / .18) ** 2)) *
                (1 + spec.ripple * Math.sin(2 * Math.PI * spec.frequency_hz * time + spec.phase));
            return [speed, speed * .2, -speed * .1];
        });
        const actual = core.episodeFeatures(gyro, reference.settings);
        for (const name of core.FEATURES) assert.ok(Math.abs(actual[name] - features[name]) < 1e-9, `${spec.count}: ${name}`);
        const rotated = gyro.map(([x, y, z]) => [-y * 3, x * 3, z * 3]);
        const changed = core.episodeFeatures(rotated, reference.settings);
        for (const name of core.FEATURES) assert.ok(Math.abs(changed[name] - actual[name]) < 1e-9);
    }
});

test('grip segmentation, resampling and median features agree with the Python recording pipeline', () => {
    const result = core.scoreTracks([syntheticTrack()], artifact, 'easy')[0];
    assert.equal(result.status, 'scored');
    assert.equal(result.episodes, reference.track.episodes);
    for (const name of core.FEATURES) assert.ok(Math.abs(result.features[name] - reference.track.features[name]) < 1e-6, name);
    assert.ok(result.score > 0 && result.score < 100);
});

test('each hand uses its own saved weights and normalization', () => {
    const results = core.scoreTracks([syntheticTrack('left'), syntheticTrack('right')], artifact, 'medium');
    assert.equal(results.length, 2);
    for (const row of results) {
        const model = artifact.models[row.hand];
        const logit = model.intercept + model.feature_names.reduce((sum, name, i) =>
            sum + model.coefficients[i] * (row.features[name] - model.mean[i]) / model.scale[i], 0);
        assert.ok(Math.abs(row.score - 100 / (1 + Math.exp(-logit))) < 1e-12);
        assert.equal(row.outsideTrainingDifficulty, row.hand === 'left');
    }
    assert.notEqual(results[0].score, results[1].score);
});

test('too few movements, low sample rate and stationary data never produce a numeric score', () => {
    const short = syntheticTrack(); short.samples = short.samples.slice(0, 240);
    assert.equal(core.scoreTracks([short], artifact, 'easy')[0].status, 'insufficient');
    const lowRate = syntheticTrack(); lowRate.samples.forEach((row, i) => { row.t = i / 50; });
    const low = core.scoreTracks([lowRate], artifact, 'easy')[0];
    assert.equal(low.status, 'insufficient');
    assert.equal(low.rejected.low_sample_rate, 1);
    const stationary = syntheticTrack(); stationary.samples.forEach(row => { row.g = [0, 0, 0]; });
    const still = core.scoreTracks([stationary], artifact, 'easy')[0];
    assert.equal(still.status, 'insufficient');
    assert.equal('score' in still, false);
});

test('sample gaps crossing an episode boundary are excluded', () => {
    const track = syntheticTrack();
    track.samples = track.samples.filter((row, i) => {
        const phase = i % 240;
        return phase < 10 || phase > 50; // gap straddles the 200 ms trimmed start
    });
    const row = core.scoreTracks([track], artifact, 'easy')[0];
    assert.equal(row.status, 'insufficient');
    assert.equal(row.rejected.sample_gap, 3);
});

test('collector excludes inactive, incomplete and duplicate samples and separates hands/clocks', () => {
    const collector = new core.Collector();
    const event = { hand: 'left', time: 1, clock: 'sys_mono', device: 'a',
        sample: { adc: [0, 2100, 2100, 2100, 2100, 2100], imu: { gyroX: 10, gyroY: 2, gyroZ: 0 } } };
    assert.equal(collector.add(event), false);
    collector.start();
    assert.equal(collector.add({ ...event, sample: { ...event.sample, imu: { gyroX: 1 } } }), false);
    assert.equal(collector.add(event), true);
    assert.equal(collector.add(event), false);
    collector.add({ ...event, time: 2 });
    collector.add({ ...event, hand: 'right' });
    collector.interrupt();
    collector.add({ ...event, time: 3 });
    collector.add({ ...event, time: 4, clock: 'arrival' });
    const tracks = collector.finish();
    assert.equal(tracks.length, 4);
    assert.equal(tracks[0].samples.length, 2);
    assert.equal(collector.add({ ...event, time: 5 }), false);
    collector.start();
    assert.equal(collector.tracks.length, 0);
    assert.equal(tracks.length, 4, 'a new attempt cannot mutate a completed snapshot');
});

test('invalid model configuration fails safely, including nonfinite resampling frequency', () => {
    for (const mutate of [m => { m.settings.sampling_hz = Infinity; }, m => { m.models.right.scale[0] = 0; },
        m => { m.settings.sparc_padding_level = 100; }, m => { delete m.models.left; }]) {
        const model = JSON.parse(JSON.stringify(artifact)); mutate(model);
        assert.throws(() => core.validateModel(model));
    }
    assert.equal(core.validateModel(artifact), artifact);
});
