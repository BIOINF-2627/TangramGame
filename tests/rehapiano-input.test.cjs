const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const context = vm.createContext({ performance });
context.window = context;
for (const file of ['imuController.js', 'rehapianoInput.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../Code', file), 'utf8'), context);
}
const { SingleIMUController, RehaPianoInput } = context;
const config = { TENSOMETER_RAW_THRESHOLD: 2000, TENSOMETER_NORM_THRESHOLD: 12, USE_LEFT_HAND: true };
const sample = (grip, imu = {}) => ({ adc: [0, ...Array(5).fill(grip ? 2100 : 0)],
    imu: { pitch: 0, roll: 0, gyroX: 0, gyroY: 0, gyroZ: 0, ...imu } });

function setup(left = true) {
    const calls = [];
    const controller = new SingleIMUController();
    controller.resetPosition();
    const actions = Object.fromEntries(['next', 'begin', 'move', 'rotate', 'flip', 'finish'].map(name =>
        [name, value => { calls.push({ name, value }); return true; }]));
    const input = new RehaPianoInput(controller, actions, { ...config, USE_LEFT_HAND: left });
    return { input, calls, controller };
}

test('ignores malformed data and normalizes sensor quaternions', () => {
    assert.equal(RehaPianoInput.parse({ kind: 'sample', adc: [0], imu: {} }), null);
    assert.equal(RehaPianoInput.parse(sample(false, { pitch: Infinity })), null);
    assert.equal(RehaPianoInput.parse(sample(false, { quatW: 0, quatX: 0, quatY: 0, quatZ: 0 })), null);
    assert.equal(RehaPianoInput.parse(sample(false, { quatW: 1 })), null);
    assert.equal(RehaPianoInput.parse(sample(false, { quatW: 2, quatX: 0, quatY: 0, quatZ: 0 })).imu.quatW, 1);
});

test('calibration neutral quaternion maps to the center', () => {
    const controller = new SingleIMUController();
    const angle = Math.PI / 6;
    const q = { w: Math.cos(angle), x: Math.sin(angle), y: 0, z: 0 };
    controller.calibrateNeutral(q);
    const out = controller.update(sample(false, { quatW: q.w, quatX: q.x, quatY: 0, quatZ: 0 }), 0.02);
    assert.ok(Math.abs(out.posNorm.x) < 1e-8);
    assert.ok(Math.abs(out.posNorm.y) < 1e-8);
});

test('requires release after reset and uses two short grips to switch exactly once', () => {
    const { input, calls } = setup();
    input.update(sample(true), 0, true);
    input.update(sample(true), 250, true);
    assert.equal(calls.length, 0);
    input.update(sample(false), 300, true);
    input.update(sample(true), 400, true);
    input.update(sample(false), 500, true);
    assert.equal(calls.length, 0);
    input.update(sample(true), 600, true);
    input.update(sample(false), 700, true);
    assert.deepEqual(calls.map(c => c.name), ['next']);
});

test('expired double tap does not switch and partial finger presses do not grip', () => {
    const { input, calls } = setup();
    input.update(sample(false), 0, true);
    input.update({ ...sample(true), adc: [0, 0, 2100, 2100, 2100, 2100] }, 20, true);
    input.update(sample(false), 300, true);
    input.update(sample(true), 400, true);
    input.update(sample(false), 500, true);
    input.update(sample(true), 1700, true);
    input.update(sample(false), 1800, true);
    assert.equal(calls.length, 0);
});

test('hold moves, release finishes once, and changing hands reverses vertical movement', () => {
    for (const left of [true, false]) {
        const { input, calls } = setup(left);
        input.update(sample(false), 0, true);
        input.update(sample(true), 100, true);
        input.update(sample(true, { pitch: 400 }), 320, true);
        input.update(sample(true, { pitch: 400 }), 350, true);
        assert.equal(calls.filter(c => c.name === 'begin').length, 1);
        assert.equal(Math.sign(calls.find(c => c.name === 'move').value.y), left ? -1 : 1);
        input.update(sample(false), 400, true);
        input.update(sample(false), 450, true);
        assert.equal(calls.filter(c => c.name === 'finish').length, 1);
    }
});

test('gyro rotation fires once, locks movement, and requires release hysteresis', () => {
    const { input, calls } = setup();
    input.update(sample(false), 0, true);
    input.update(sample(true), 20, true);
    for (let now = 40; now < 1500; now += 20) input.update(sample(true, { gyroZ: 640 }), now, true);
    assert.equal(calls.filter(c => c.name === 'rotate').length, 1);
    assert.equal(calls.filter(c => c.name === 'begin').length, 0);
    for (let now = 1500; now < 2700; now += 20) input.update(sample(true), now, true);
    for (let now = 2700; now < 3000; now += 20) input.update(sample(true, { gyroZ: 640 }), now, true);
    assert.equal(calls.filter(c => c.name === 'rotate').length, 2);
});

test('return wrist rotation is ignored; flip takes precedence on its dominant axis', () => {
    const { input, calls } = setup();
    input.update(sample(false), 0, true);
    input.update(sample(true), 20, true);
    for (let now = 40; now < 300; now += 20) input.update(sample(true, { gyroZ: -640 }), now, true);
    assert.equal(calls.filter(c => c.name === 'rotate').length, 0);
    for (let now = 300; now < 600; now += 20) input.update(sample(true, { gyroX: 800 }), now, true);
    assert.equal(calls.filter(c => c.name === 'flip').length, 1);
});

test('lost connection or menu cancels a hold and requires fingers to be released', () => {
    const { input, calls } = setup();
    input.update(sample(false), 0, true);
    input.update(sample(true), 20, true);
    input.update(sample(true), 250, true);
    input.cancel();
    assert.equal(calls.filter(c => c.name === 'finish').length, 1);
    const count = calls.length;
    input.update(sample(true), 500, true);
    input.update(sample(true), 1000, false);
    input.update(sample(true), 1300, true);
    assert.equal(calls.length, count);
});
