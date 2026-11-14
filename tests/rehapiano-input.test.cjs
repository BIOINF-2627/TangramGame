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

function axisQuaternion(axis, degrees) {
    const half = degrees * Math.PI / 360;
    return { w: Math.cos(half), x: axis === 'x' ? Math.sin(half) : 0,
        y: axis === 'y' ? Math.sin(half) : 0, z: axis === 'z' ? Math.sin(half) : 0 };
}
function multiplyQuaternion(a, b) {
    return { w: a.w*b.w-a.x*b.x-a.y*b.y-a.z*b.z,
        x: a.w*b.x+a.x*b.w+a.y*b.z-a.z*b.y,
        y: a.w*b.y-a.x*b.z+a.y*b.w+a.z*b.x,
        z: a.w*b.z+a.x*b.y-a.y*b.x+a.z*b.w };
}
function gravityFor(q, scale = 9.81) {
    // Device-frame +Z world gravity, computed from the rotation matrix.
    return [2*(q.x*q.z-q.w*q.y), 2*(q.y*q.z+q.w*q.x),
        1-2*(q.x*q.x+q.y*q.y)].map(value => value * scale);
}
function quaternionIMU(q, scale = 9.81) {
    const [gravX, gravY, gravZ] = gravityFor(q, scale);
    return { quatW: q.w, quatX: q.x, quatY: q.y, quatZ: q.z, gravX, gravY, gravZ };
}

function setup(left = true, overrides = {}) {
    const calls = [];
    const controller = new SingleIMUController();
    controller.resetPosition();
    const actions = Object.fromEntries(['next', 'begin', 'move', 'rotate', 'flip', 'finish'].map(name =>
        [name, value => { calls.push({ name, value }); return true; }]));
    const input = new RehaPianoInput(controller, actions, { ...config, USE_LEFT_HAND: left, ...overrides });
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

test('gravity telemetry survives parsing and unusable optional gravity preserves valid orientation samples', () => {
    const q = axisQuaternion('y', 90);
    const parsed = RehaPianoInput.parse(sample(false, quaternionIMU(q)));
    assert.ok(parsed.imu.gravX < -9.8);
    assert.equal(parsed.imu.gravY, 0);
    assert.ok(Math.abs(parsed.imu.gravZ) < 1e-10);
    for (const gravity of [{ gravX: 0, gravY: 0, gravZ: 0 }, { gravX: 1 },
        { gravX: NaN, gravY: 0, gravZ: 1 }, { gravX: Infinity, gravY: 0, gravZ: 1 }]) {
        assert.ok(RehaPianoInput.parse(sample(false, { ...quaternionIMU(q),
            gravX: undefined, gravY: undefined, gravZ: undefined, ...gravity })));
    }
});

test('portrait, both landscapes and upside-down calibration preserve the same physical movement axes', () => {
    const portrait = axisQuaternion('y', 90); // gravity along device -X, as in recorded glove data
    for (const axis of ['x', 'y']) {
        for (const direction of [-1, 1]) {
            let reference;
            for (const calibrationRoll of [0, 90, -90, 180]) {
                for (const currentRoll of [0, 90, -90, 180]) {
                    const neutral = multiplyQuaternion(portrait, axisQuaternion('z', calibrationRoll));
                    const pose = multiplyQuaternion(multiplyQuaternion(portrait, axisQuaternion(axis, direction * 20)),
                        axisQuaternion('z', currentRoll));
                    const controller = new SingleIMUController();
                    controller.precisionScale = 1;
                    controller.calibrateNeutral(neutral, gravityFor(neutral));
                    let out;
                    for (let i = 0; i < 100; i++) out = controller.update(sample(false, quaternionIMU(pose)), 0.02);
                    const point = out.posNorm;
                    if (!reference) reference = point;
                    assert.ok(Math.abs(point.x-reference.x) < 1e-10, 'horizontal direction is independent of phone-like turn');
                    assert.ok(Math.abs(point.y-reference.y) < 1e-10, 'vertical direction is independent of phone-like turn');
                    assert.ok(Math.abs(point[axis]) > 0.2, 'useful sensitivity is preserved');
                    assert.ok(Math.abs(point[axis === 'x' ? 'y' : 'x']) < 1e-10, 'a single-axis tilt does not leak into the other axis');
                    assert.equal(Math.sign(point[axis]), axis === 'x' ? direction : -direction);
                }
            }
        }
    }
});

test('turning the glove gradually through a full revolution does not move an already tilted cursor', () => {
    const controller = new SingleIMUController();
    controller.precisionScale = 1;
    const neutral = axisQuaternion('y', 90);
    controller.calibrateNeutral(neutral, gravityFor(neutral));
    const tilted = multiplyQuaternion(neutral,
        multiplyQuaternion(axisQuaternion('x', 12), axisQuaternion('y', -15)));
    let reference;
    for (let i = 0; i < 100; i++) reference = controller.update(sample(false, quaternionIMU(tilted)), 0.02).posNorm;
    for (let angle = 0; angle <= 360; angle++) {
        const pose = multiplyQuaternion(tilted, axisQuaternion('z', angle));
        const point = controller.update(sample(false, quaternionIMU(pose)), 0.02).posNorm;
        assert.ok(Math.abs(point.x-reference.x) < 1e-10);
        assert.ok(Math.abs(point.y-reference.y) < 1e-10);
    }
});

test('gravity units, missing vectors, quaternion sign and face-up calibration stay well behaved', () => {
    const neutral = axisQuaternion('y', 90);
    const pose = multiplyQuaternion(neutral, axisQuaternion('x', 15));
    let reference;
    for (const gravity of [gravityFor(neutral), gravityFor(neutral, 981), undefined,
        [0, 0, 0], [NaN, 0, 0], [1]]) {
        const controller = new SingleIMUController();
        controller.precisionScale = 1;
        controller.calibrateNeutral(neutral, gravity);
        let point;
        for (let i = 0; i < 100; i++) point = controller.update(sample(false, quaternionIMU(pose)), 0.02).posNorm;
        if (!reference) reference = point;
        assert.ok(Math.abs(point.x-reference.x) < 1e-10);
        assert.ok(Math.abs(point.y-reference.y) < 1e-10);
        const negated = Object.fromEntries(Object.entries(pose).map(([key, value]) => [key, -value]));
        const equivalent = controller.update(sample(false, quaternionIMU(negated)), 0.02).posNorm;
        assert.ok(Math.abs(equivalent.x-point.x) < 1e-10);
        assert.ok(Math.abs(equivalent.y-point.y) < 1e-10);
    }
    for (const tiny of [-1e-8, 0, 1e-8]) {
        const controller = new SingleIMUController();
        controller.calibrateNeutral(axisQuaternion('z', 0), [tiny, -tiny, 9.81]);
        const point = controller.update(sample(false, quaternionIMU(axisQuaternion('x', 0))), 0.02).posNorm;
        assert.ok(Number.isFinite(point.x) && Number.isFinite(point.y));
        assert.ok(Math.abs(point.x) < 1e-10 && Math.abs(point.y) < 1e-10);
    }
});

test('small tilts respond continuously on either side of the old cutoff in both sensor formats', () => {
    for (const quaternion of [true, false]) {
        for (const axis of ['x', 'y']) {
            for (const sign of [-1, 1]) {
                function settled(value) {
                    const controller = new SingleIMUController();
                    controller.precisionScale = 1;
                    const imu = quaternion
                        ? { quatW: Math.cos(Math.asin(value) / 2),
                            quatX: axis === 'x' ? Math.sin(Math.asin(value) / 2) : 0,
                            quatY: axis === 'y' ? Math.sin(Math.asin(value) / 2) : 0, quatZ: 0 }
                        : axis === 'x' ? { roll: value * 16 } : { pitch: value * 16 };
                    let out;
                    for (let i = 0; i < 150; i++) out = controller.update(sample(false, imu), 0.008);
                    return out.posNorm[axis];
                }
                const threshold = quaternion ? 0.05 : 3;
                const below = settled(sign * (threshold - 0.000001));
                const above = settled(sign * (threshold + 0.000001));
                assert.ok(Math.abs(below) > 0, 'small deliberate motion is not rounded to zero');
                assert.ok(Math.abs(above - below) < 0.00001, 'crossing the noise threshold cannot jump');
            }
        }
    }
});

test('a slow tilt ramp has no discrete steps and still suppresses tiny neutral noise', () => {
    const controller = new SingleIMUController();
    controller.precisionScale = 1;
    let previous = 0, maxStep = 0;
    for (let i = 0; i <= 200; i++) {
        const angle = i / 2000;
        const out = controller.update(sample(false, { quatW: Math.cos(angle / 2),
            quatX: Math.sin(angle / 2), quatY: 0, quatZ: 0 }), 0.008);
        assert.ok(out.posNorm.x >= previous, 'a smooth one-way tilt stays monotonic');
        maxStep = Math.max(maxStep, Math.abs(out.posNorm.x - previous) * 45);
        previous = out.posNorm.x;
    }
    assert.ok(maxStep < 0.1, 'no full-sized step when the tilt crosses the old threshold');
    assert.ok(previous * 45 > 3, 'smoothing preserves useful movement');
    const resting = new SingleIMUController();
    resting.precisionScale = 1;
    for (let i = 0; i < 200; i++) {
        const angle = (i % 2 ? 1 : -1) * 0.0002;
        const out = resting.update(sample(false, { quatW: Math.cos(angle / 2),
            quatX: Math.sin(angle / 2), quatY: 0, quatZ: 0 }), 0.008);
        assert.ok(Math.abs(out.posNorm.x * 45) < 0.001, 'tiny noise stays visually negligible');
    }
});

test('requires release after reset and ignores two short grips without switching pieces', () => {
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
    assert.deepEqual(calls, []);
});

test('short grips with a pause and partial finger presses do not select or grab pieces', () => {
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

test('slow and fast wrist turns accumulate the same angle while translation is locked', () => {
    const angles = [];
    for (const [speed, duration] of [[30, 1500], [60, 750]]) {
        const { input, calls } = setup();
        input.update(sample(false), 0, true);
        input.update(sample(true), 20, true);
        input.update(sample(true, { gyroZ: speed, pitch: 160 }), 240, true);
        const movesBeforeRotation = calls.filter(c => c.name === 'move').length;
        for (let elapsed = 20; elapsed < duration; elapsed += 20) {
            input.update(sample(true, { gyroZ: speed, pitch: 160 }), 240 + elapsed, true);
        }
        input.update(sample(true, { gyroZ: speed, pitch: 160 }), 240 + duration, true);
        const rotations = calls.filter(c => c.name === 'rotate');
        assert.ok(rotations.length > 10);
        assert.ok(rotations.some(c => c.value > 1 && c.value < 22.5), 'preview includes intermediate angles');
        angles.push(rotations.at(-1).value);
        assert.ok(Math.abs(rotations.at(-1).value - 45) < 1);
        assert.equal(calls.filter(c => c.name === 'begin').length, 1);
        assert.equal(calls.filter(c => c.name === 'move').length, movesBeforeRotation);
        input.update(sample(false), 260 + duration, true);
        assert.equal(calls.filter(c => c.name === 'finish').length, 1);
    }
    assert.ok(Math.abs(angles[0] - angles[1]) < 1);
});

test('both wrist directions work; deliberate flips do not block translation', () => {
    const { input, calls } = setup();
    input.update(sample(false), 0, true);
    input.update(sample(true), 20, true);
    for (let now = 40; now < 300; now += 20) input.update(sample(true, { gyroZ: -40 }), now, true);
    assert.ok(calls.filter(c => c.name === 'rotate').at(-1).value < -5);
    for (let now = 300; now < 600; now += 20) input.update(sample(true, { gyroX: 200, gyroY: -200 }), now, true);
    assert.equal(calls.filter(c => c.name === 'flip').length, 1);
    for (let now = 600; now < 1200; now += 20) input.update(sample(true), now, true);
    assert.ok(calls.filter(c => c.name === 'move').some(c => c.value), 'translation continues after a flip');
});

test('a turn returning to zero unlocks movement after the wrist pause', () => {
    const { input, calls } = setup();
    input.update(sample(false), 0, true);
    input.update(sample(true, { gyroZ: 40 }), 20, true);
    input.update(sample(true, { gyroZ: 40 }), 120, true);
    input.update(sample(true), 220, true);
    input.update(sample(true, { gyroZ: -40 }), 320, true);
    input.update(sample(true, { gyroZ: -40 }), 370, true);
    input.update(sample(true), 470, true);
    // Exactly zero accumulated angle must not leave the movement lock stuck.
    assert.equal(input.rotationDegrees, 0);
    input.update(sample(true), 1180, true);
    const moves = calls.filter(c => c.name === 'move').length;
    input.update(sample(true, { pitch: 160 }), 1200, true);
    assert.equal(calls.filter(c => c.name === 'move').length, moves + 1);
});

test('flip requires an accumulated diagonal gesture and the return movement does not undo it', () => {
    const { input, calls } = setup();
    input.update(sample(false), 0, true);
    input.update(sample(true), 20, true);
    for (let now = 40; now <= 620; now += 20) {
        input.update(sample(true, { gyroX: 100, gyroY: -100 }), now, true);
    }
    assert.equal(calls.filter(c => c.name === 'flip').length, 1);
    for (let now = 640; now <= 1100; now += 20) input.update(sample(true), now, true);
    for (let now = 1120; now <= 1920; now += 20) {
        input.update(sample(true, { gyroX: -100, gyroY: 100 }), now, true);
    }
    assert.equal(calls.filter(c => c.name === 'flip').length, 1, 'return gesture cannot undo the flip');
    input.update(sample(false), 1940, true);
    input.update(sample(true), 1960, true);
    for (let now = 1980; now <= 2560; now += 20) {
        input.update(sample(true, { gyroX: -100, gyroY: 100 }), now, true);
    }
    assert.equal(calls.filter(c => c.name === 'flip').length, 2, 'a new grip allows the opposite gesture');
});

test('brief spikes, perpendicular motion, idle-separated bends and an active twist do not flip', () => {
    for (const pattern of ['spike', 'perpendicular', 'separated', 'twist']) {
        const { input, calls } = setup();
        input.update(sample(false), 0, true);
        input.update(sample(true), 20, true);
        for (let now = 40; now <= 2020; now += 20) {
            let imu = {};
            if (pattern === 'spike' && now === 260) imu = { gyroX: 500, gyroY: -500 };
            if (pattern === 'perpendicular') imu = { gyroX: 100, gyroY: 100 };
            if (pattern === 'separated' && now % 800 < 200) imu = { gyroX: 100, gyroY: -100 };
            if (pattern === 'twist') imu = now < 1020
                ? { gyroZ: 60 } : { gyroX: 100, gyroY: -100, gyroZ: 60 };
            input.update(sample(true, imu), now, true);
        }
        assert.equal(calls.filter(c => c.name === 'flip').length, 0, pattern);
    }
});

test('gyro noise and unpressed wrist movement cannot accumulate a pending rotation', () => {
    const { input, calls } = setup();
    input.update(sample(false), 0, true);
    for (let now = 20; now <= 1000; now += 20) input.update(sample(false, { gyroZ: 100 }), now, true);
    input.update(sample(true, { gyroZ: 0.5 }), 1020, true);
    for (let now = 1040; now <= 3000; now += 20) input.update(sample(true, { gyroZ: 0.5 }), now, true);
    assert.equal(calls.filter(c => c.name === 'rotate').length, 0);
    input.cancel();
    input.update(sample(false), 3020, true);
    input.update(sample(true), 3040, true);
    input.update(sample(true), 3300, true);
    assert.equal(calls.filter(c => c.name === 'rotate').length, 0);
});

test('grabbing and tilting with sustained Z noise keeps both translation axes available', () => {
    for (const left of [true, false]) {
        for (const noise of [3, -12, 19]) {
            const { input, calls } = setup(left);
            const cursors = [];
            input.actions.cursor = position => cursors.push(position);
            input.update(sample(false), 0, true);
            input.update(sample(true), 20, true);
            for (let t = 40; t <= 2000; t += 20) {
                input.update(sample(true, { pitch: 160, roll: 160, gyroZ: noise }), t, true);
            }
            assert.equal(calls.filter(c => c.name === 'rotate').length, 0);
            const moves = calls.filter(c => c.name === 'move');
            assert.ok(moves.length > 50, 'noise cannot lock dragging');
            assert.ok(Math.abs(moves.at(-1).value.x) > 0.01);
            assert.ok(Math.abs(moves.at(-1).value.y) > 0.01);
            assert.ok(Math.abs(cursors.at(-1).x) > 0.01);
            assert.ok(Math.abs(cursors.at(-1).y) > 0.01);
            input.update(sample(false), 2020, true);
            assert.equal(calls.filter(c => c.name === 'rotate').length, 0, 'release cannot commit noise');
        }
    }
});

test('brief Z spikes, direction changes and dominant X/Y tilt cannot trigger a rotation', () => {
    for (const pattern of ['spike', 'alternating', 'tilt']) {
        const { input, calls } = setup();
        input.update(sample(false), 0, true);
        input.update(sample(true), 20, true);
        for (let t = 40; t <= 1200; t += 20) {
            const imu = { pitch: 160, roll: 160 };
            if (pattern === 'spike') imu.gyroZ = t === 300 ? 150 : 0;
            if (pattern === 'alternating') imu.gyroZ = t <= 500 ? (t % 40 === 0 ? 40 : -40) : 0;
            if (pattern === 'tilt') Object.assign(imu, { gyroX: 40, gyroY: 30, gyroZ: 30 });
            input.update(sample(true, imu), t, true);
        }
        assert.equal(calls.filter(c => c.name === 'rotate').length, 0, pattern);
        assert.equal(calls.at(-1).name, 'move', 'translation resumes after an unconfirmed gesture');
    }
});

test('rotation start threshold and confirmation time are configurable', () => {
    const { input, calls } = setup(true, { ROTATION_START_DPS: 40, ROTATION_CONFIRM_MS: 120 });
    input.update(sample(false), 0, true);
    input.update(sample(true), 20, true);
    for (let t = 40; t <= 300; t += 20) input.update(sample(true, { gyroZ: 30 }), t, true);
    assert.equal(calls.filter(c => c.name === 'rotate').length, 0);
    for (let t = 320; t <= 420; t += 20) input.update(sample(true, { gyroZ: 45 }), t, true);
    assert.equal(calls.filter(c => c.name === 'rotate').length, 0, 'confirmation is still pending');
    input.update(sample(true, { gyroZ: 45 }), 440, true);
    assert.ok(calls.filter(c => c.name === 'rotate').length > 0);
});

test('rotation integrates elapsed time across different sample rates and includes the release sample', () => {
    for (const interval of [20, 100, 500]) {
        const { input, calls } = setup();
        input.update(sample(false), 0, true);
        input.update(sample(true, { gyroZ: 30 }), 20, true);
        for (let elapsed = interval; elapsed < 1500; elapsed += interval) {
            input.update(sample(true, { gyroZ: 30 }), 20 + elapsed, true);
        }
        input.update(sample(false, { gyroZ: 30 }), 1520, true);
        assert.ok(Math.abs(calls.filter(c => c.name === 'rotate').at(-1).value - 45) < 1e-8);
        assert.equal(calls.filter(c => c.name === 'finish').length, 1);
    }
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

test('finger thresholds are inclusive by channel rule and sensitivity is applied consistently', () => {
    const { input } = setup(true, { TENSOMETER_RAW_THRESHOLD: 2000,
        TENSOMETER_NORM_THRESHOLD: 12, TENSOMETER_SENSITIVITY: 2 });
    const make = values => ({ adc: [0, ...values], imu: { pitch: 0, roll: 0 } });
    assert.equal(input.allPressed(make([769, -769, 769, -769, 769])), true);
    assert.equal(input.allPressed(make([768, 769, 769, 769, 769])), false);
});

test('invalid rotation settings fall back safely and stop threshold cannot exceed start threshold', () => {
    const { input } = setup(true, { ROTATION_START_DPS: -1, ROTATION_STOP_DPS: 99,
        ROTATION_CONFIRM_MS: Infinity, ROTATION_DOMINANCE: 0 });
    assert.deepEqual(JSON.parse(JSON.stringify(input.rotationConfig)), {
        ROTATION_START_DPS: 20, ROTATION_STOP_DPS: 20,
        ROTATION_CONFIRM_MS: 80, ROTATION_DOMINANCE: 1.5
    });
});
