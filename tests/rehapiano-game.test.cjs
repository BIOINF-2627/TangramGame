const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

// The transport/DOM are simulated; geometry, snapping, sensor filtering and game code are real.
async function setup(envText = 'REHAPIANO_MOVEMENT_RANGE=1') {
    const elements = new Map(), listeners = new Map(), intervals = [], frames = new Map();
    let nextFrame = 1;
    let now = 0;
    function advance(time) {
        while (true) {
            const due = [...frames].filter(([, frame]) => frame.time <= time)
                .sort((a, b) => a[1].time - b[1].time)[0];
            if (!due) break;
            frames.delete(due[0]);
            now = due[1].time;
            due[1].callback(now);
        }
        now = time;
    }
    class Element {
        constructor(id) {
            this.id = id;
            this.style = {};
            this.dataset = {};
            this.attributes = {};
            this.children = [];
            this.listeners = {};
            this.textContent = '';
            if (id) elements.set(id, this);
        }
        setAttribute(name, value) {
            this.attributes[name] = String(value);
            if (name === 'id') { this.id = value; elements.set(value, this); }
        }
        setAttributeNS(ns, name, value) { this.setAttribute(name, value); }
        appendChild(child) {
            if (child.parentNode) {
                const siblings = child.parentNode.children;
                siblings.splice(siblings.indexOf(child), 1);
            }
            this.children.push(child); child.parentNode = this;
        }
        addEventListener(name, callback) { (this.listeners[name] ||= []).push(callback); }
        fire(name) { for (const callback of this.listeners[name] || []) callback({}); }
    }
    for (const id of ['game', 'rehapiano-status', 'rehapiano-calibration', 'rehapiano-hand',
        'rehapiano-progress', 'rehapiano-selection', 'watch']) new Element(id);
    const sockets = [];
    class Socket {
        constructor(url) { this.url = url; sockets.push(this); }
        close() { this.onclose(); }
    }
    const context = vm.createContext({
        console, WebSocket: Socket, performance: { now: () => now },
        fetch: async url => url === '.env'
            ? { ok: envText !== null, text: async () => envText }
            : { ok: true, json: async () => ({}) },
        setTimeout: () => 1, clearTimeout() {}, setInterval: callback => intervals.push(callback),
        requestAnimationFrame: callback => {
            const id = nextFrame++;
            frames.set(id, { callback, time: now + 16 });
            return id;
        },
        cancelAnimationFrame: id => frames.delete(id),
        CustomEvent: class { constructor(type, options = {}) { this.type = type; this.detail = options.detail; } },
        document: {
            getElementById: id => elements.get(id) || null,
            createElementNS: () => new Element(),
            getElementsByClassName: name => [...elements.values()].filter(e => e.attributes.class === name)
        }
    });
    context.window = context;
    context.addEventListener = (name, callback) => {
        if (!listeners.has(name)) listeners.set(name, []);
        listeners.get(name).push(callback);
    };
    context.dispatchEvent = event => {
        for (const callback of listeners.get(event.type) || []) callback(event);
    };
    for (const file of ['helpers.js', 'intadjoinsqrt2.js', 'point.js', 'lineSegement.js',
        'directions.js', 'tan.js', 'evaluation.js', 'tangram.js', 'exampleTangrams.js',
        'script.js', 'imuController.js', 'rehapianoInput.js', 'rehapiano.js']) {
        vm.runInContext(fs.readFileSync(path.join(__dirname, '../Code', file), 'utf8'), context, { filename: file });
    }
    context.generating = false;
    context.resetPieces();
    context.generated = [context.squareTangram];
    context.chosen = 0;
    context.rotations = context.translations = 0;
    context.addTangramPieces();
    elements.get('game').style.display = 'block';
    for (const callback of listeners.get('load')) await callback();
    sockets[0].onopen();
    const send = (time, grip, imu = {}) => {
        advance(time);
        sockets.at(-1).onmessage({ data: JSON.stringify({ kind: 'sample',
            adc: [0, ...Array(5).fill(grip ? 2100 : 0)],
            imu: { quatW: 1, quatX: 0, quatY: 0, quatZ: 0, gyroX: 0, gyroY: 0, gyroZ: 0, ...imu } }) });
    };
    function calibrate(offset = 0) {
        send(offset, true);
        send(offset + 500, true);
        send(offset + 1000, true);
        send(offset + 1400, true);
        assert.match(elements.get('rehapiano-progress').textContent, /Calibrated/);
        send(offset + 1450, false);
    }
    function doubleTap(time) {
        send(time, true); send(time + 50, false);
        send(time + 100, true); send(time + 150, false);
    }
    function pointAt(time, location) {
        const left = elements.get('rehapiano-hand').value === 'left';
        const pose = { quatW: undefined, quatX: undefined, quatY: undefined, quatZ: undefined,
            roll: Math.cbrt((location.toFloatX() - 45) / 45 * (left ? 1 : -1)) * 25 * 16,
            pitch: Math.cbrt((location.toFloatY() - 30) / 30 * (left ? -1 : 1)) * 25 * 16 };
        for (let t = time - 40; t < time; t++) send(t, false, pose);
        return pose;
    }
    return { context, elements, sockets, send, calibrate, doubleTap, pointAt, intervals,
        advance, frames };
}

test('sensor input moves real Tangram polygons, rotates 45 degrees and flips only parallelogram', async () => {
    const { context: c, elements, send, calibrate, doubleTap, pointAt } = await setup();
    calibrate();
    assert.match(elements.get('rehapiano-selection').textContent, /1 \/ 7/);
    const before = c.gameOutline[0].anchor.toFloatX();
    const pose = pointAt(1500, c.gameOutline[0].center());
    send(1500, true, pose);
    send(1750, true, pose);
    const angle = -Math.PI / 12;
    for (let t = 1800; t <= 2200; t += 20) send(t, true, { quatW: Math.cos(angle), quatX: Math.sin(angle) });
    assert.ok(Math.abs(c.gameOutline[0].anchor.toFloatX() - before) > 1);
    send(2250, false);
    assert.equal(c.currentTan, -1);
    assert.equal(c.translations, 1);
    assert.equal(elements.get('piece0').attributes.points, c.gameOutline[0].toSVG());
    assert.equal(elements.get('rehapiano-cursor').attributes.display, 'block');
    assert.equal(elements.get('rehapiano-cursor').attributes['pointer-events'], 'none');
    const orientation = c.gameOutline[0].orientation;
    send(2300, true);
    for (let t = 2320; t <= 3400; t += 20) send(t, true, { gyroZ: 40 });
    assert.equal(c.gameOutline[0].orientation, orientation, 'exact geometry waits for release');
    assert.notEqual(elements.get('piece0').attributes.points, c.gameOutline[0].toSVG());
    send(3420, false);
    assert.equal(c.gameOutline[0].orientation, (orientation + 1) % 8);
    assert.equal(c.rotations, 1);
    for (let t = 3440; t < 3600; t += 20) send(t, false);
    const type = c.gameOutline[6].tanType;
    send(3600, true);
    for (let t = 3620; t < 3900; t += 20) send(t, true, { gyroX: 200, gyroY: -200 });
    assert.equal(c.gameOutline[6].tanType, type, 'flip cannot affect an unselected parallelogram');
    send(3900, false);
    for (let t = 3920; t < 4900; t += 20) send(t, false);
    for (let i = 0; i < 6; i++) doubleTap(5000 + i * 300);
    assert.match(elements.get('rehapiano-selection').textContent, /7 \/ 7/);
    send(7000, true);
    for (let t = 7020; t < 7300; t += 20) send(t, true, { gyroX: 200, gyroY: -200 });
    assert.notEqual(c.gameOutline[6].tanType, type);
    send(7300, false);
    assert.equal(c.currentTan, -1);
});

test('release snaps to the exact target and solution/reset disable pending sensor movement', async () => {
    const { context: c, send, calibrate, elements, pointAt } = await setup();
    calibrate();
    c.gameOutline[0] = c.generated[0].tans[0].dup();
    c.gameOutline[0].anchor.x.add(new c.IntAdjoinSqrt2(0.1, 0));
    c.updateTanPiece(0);
    const pose = pointAt(1500, c.gameOutline[0].center());
    send(1500, true, pose); send(1750, true, pose); send(1800, false, pose);
    assert.ok(c.gameOutline[0].anchor.eq(c.generated[0].tans[0].anchor));
    assert.equal(c.snapped[0], true);
    send(1900, true); send(2150, true);
    c.resetPieces();
    const reset = c.gameOutline[0].toSVG();
    send(2500, true, { quatW: 0.9, quatX: 0.4 });
    assert.equal(c.gameOutline[0].toSVG(), reset, 'reset requires a release');
    send(2550, false);
    c.setToSol();
    const solution = c.gameOutline[0].toSVG();
    send(2600, true); send(2900, true, { quatW: 0.9, quatX: 0.4 });
    assert.equal(c.gameOutline[0].toSVG(), solution);
    assert.equal(c.gameSolved, true);
    assert.equal(elements.get('piece0').attributes.points, solution);
});

test('stale samples stop a move; disconnect and hand change require calibration again', async () => {
    const { context: c, send, calibrate, elements, intervals, advance, sockets, pointAt } = await setup();
    calibrate();
    const pose = pointAt(1500, c.gameOutline[0].center());
    send(1500, true, pose); send(1750, true, pose);
    assert.equal(c.translations, 1);
    advance(3000);
    intervals[0]();
    assert.equal(elements.get('rehapiano-cursor').attributes.display, 'none');
    const stopped = c.gameOutline[0].toSVG();
    send(3050, true, { quatW: 0.9, quatX: 0.4 });
    assert.equal(c.gameOutline[0].toSVG(), stopped);
    assert.match(elements.get('rehapiano-progress').textContent, /Release your fingers/);
    sockets[0].onclose();
    assert.equal(elements.get('rehapiano-calibration').disabled, true);
    assert.equal(elements.get('rehapiano-status').dataset.connected, 'false');
    sockets[0].onopen();
    send(3100, false);
    assert.equal(elements.get('rehapiano-selection').textContent, '');
    calibrate(3200);
    elements.get('rehapiano-hand').value = 'right';
    elements.get('rehapiano-hand').fire('change');
    assert.equal(elements.get('rehapiano-selection').textContent, '');
    assert.match(elements.get('rehapiano-progress').textContent, /neutral/);
});

test('a long gap between samples does not complete calibration', async () => {
    const { send, elements } = await setup();
    send(0, true);
    send(1500, true);
    assert.equal(elements.get('rehapiano-progress').textContent, 'Calibration: 0%');
    assert.equal(elements.get('rehapiano-selection').textContent, '');
    send(2000, true); send(2500, true); send(2900, true);
    assert.match(elements.get('rehapiano-progress').textContent, /Calibrated/);
});

test('open fingers move only the cursor; a grip drags the piece under it and release leaves it in place', async () => {
    const { context: c, elements, send, calibrate, pointAt } = await setup();
    calibrate();
    const before = c.gameOutline.map(piece => piece.toSVG());
    const cursor = elements.get('rehapiano-cursor');
    const neutral = cursor.attributes.transform;
    const pose = pointAt(1500, c.gameOutline[3].center());
    assert.notEqual(cursor.attributes.transform, neutral);
    assert.deepEqual(c.gameOutline.map(piece => piece.toSVG()), before);
    assert.equal(c.translations, 0);
    assert.equal(cursor.attributes.stroke, '#17647d');
    const grabAnchor = c.gameOutline[3].anchor.dup();

    send(1500, true, pose);
    send(1750, true, pose);
    assert.match(elements.get('rehapiano-selection').textContent, /4 \/ 7/);
    assert.equal(c.translations, 1);
    assert.equal(cursor.attributes.stroke, '#FF9900');
    assert.ok(c.gameOutline[3].anchor.distance(grabAnchor) < 0.1,
        'squeezing at a steady tilt must not make the cursor or piece jump');
    for (let t = 1800; t <= 2200; t += 20) send(t, true);
    assert.notEqual(c.gameOutline[3].toSVG(), before[3]);
    for (const i of [0, 1, 2, 4, 5, 6]) assert.equal(c.gameOutline[i].toSVG(), before[i]);
    send(2250, false);
    const released = c.gameOutline.map(piece => piece.toSVG());
    pointAt(2400, c.gameOutline[1].center());
    assert.deepEqual(c.gameOutline.map(piece => piece.toSVG()), released);
    assert.equal(elements.get('game').children.at(-1), cursor);
    assert.equal(elements.get('game').children.filter(child => child === cursor).length, 1);
});

test('a grip beginning on empty space cannot grab a piece when the cursor passes over it', async () => {
    const { context: c, send, calibrate } = await setup();
    calibrate();
    const before = c.gameOutline.map(piece => piece.toSVG());
    send(1500, true); send(1750, true);
    const center = c.gameOutline[3].center();
    const pose = { quatW: undefined, quatX: undefined, quatY: undefined, quatZ: undefined,
        roll: Math.cbrt((center.toFloatX() - 45) / 45) * 400,
        pitch: Math.cbrt((30 - center.toFloatY()) / 30) * 400 };
    for (let t = 1800; t <= 2400; t += 20) send(t, true, pose);
    send(2450, false, pose);
    assert.equal(c.translations, 0);
    assert.deepEqual(c.gameOutline.map(piece => piece.toSVG()), before);
});

test('overlapping polygons grab the top piece and resets hide the cursor until fingers are released', async () => {
    const { context: c, elements, send, calibrate } = await setup();
    const center = new c.Point(new c.IntAdjoinSqrt2(45, 0), new c.IntAdjoinSqrt2(30, 0));
    for (const i of [0, 6]) {
        c.gameOutline[i].anchor.add(center.dup().subtract(c.gameOutline[i].center()));
        c.updateTanPiece(i);
    }
    calibrate();
    const before = c.gameOutline[0].toSVG();
    send(1500, true); send(1750, true);
    assert.match(elements.get('rehapiano-selection').textContent, /7 \/ 7/);
    for (let t = 1800; t <= 2200; t += 20) send(t, true, { quatW: Math.cos(0.2), quatX: Math.sin(0.2) });
    assert.equal(c.gameOutline[0].toSVG(), before);
    c.resetPieces();
    assert.equal(elements.get('rehapiano-cursor').attributes.display, 'none');
    send(2250, true);
    assert.equal(elements.get('rehapiano-cursor').attributes.display, 'none');
    send(2300, false);
    assert.equal(elements.get('rehapiano-cursor').attributes.display, 'block');
    c.setToSol();
    assert.equal(elements.get('rehapiano-cursor').attributes.display, 'none');
});

function cursorCoordinates(elements) {
    const transform = elements.get('rehapiano-cursor').attributes.transform;
    const match = transform.match(/^translate\((\S+) (\S+)\)$/);
    return { x: Number(match[1]), y: Number(match[2]) };
}

test('the env range controls both sensor formats without changing sensitivity when fingers press', async () => {
    const poses = [
        { quatW: Math.cos(0.2), quatX: Math.sin(0.2) / Math.sqrt(2), quatY: Math.sin(0.2) / Math.sqrt(2) },
        { quatW: undefined, quatX: undefined, quatY: undefined, quatZ: undefined, pitch: 160, roll: 160 }
    ];
    for (const pose of poses) {
        const distances = [];
        for (const range of [0.5, 1, 2]) {
            const { elements, send, calibrate } = await setup(`REHAPIANO_MOVEMENT_RANGE=${range}`);
            calibrate();
            for (let t = 1500; t <= 3500; t += 20) send(t, false, pose);
            const open = cursorCoordinates(elements);
            for (let t = 3520; t <= 5520; t += 20) send(t, true, pose);
            const pressed = cursorCoordinates(elements);
            assert.ok(Math.abs(pressed.x - open.x) < 0.001);
            assert.ok(Math.abs(pressed.y - open.y) < 0.001);
            distances.push({ x: Math.abs(open.x - 45), y: Math.abs(open.y - 30) });
        }
        for (const axis of ['x', 'y']) {
            assert.ok(distances[0][axis] > distances[1][axis], 'smaller range needs less hand tilt');
            assert.ok(distances[1][axis] > distances[2][axis], 'larger range needs more hand tilt');
        }
    }
});

test('missing or invalid env ranges preserve defaults, and quoted values with comments load', async () => {
    const pose = { quatW: Math.cos(0.2), quatX: Math.sin(0.2) };
    async function position(envText) {
        const { elements, send, calibrate } = await setup(envText);
        calibrate();
        for (let t = 1500; t <= 1900; t += 20) send(t, false, pose);
        return cursorCoordinates(elements);
    }
    const baseline = await position('REHAPIANO_MOVEMENT_RANGE=1');
    for (const envText of [null, '', '# REHAPIANO_MOVEMENT_RANGE=2',
        'REHAPIANO_MOVEMENT_RANGE=', 'REHAPIANO_MOVEMENT_RANGE=0',
        'REHAPIANO_MOVEMENT_RANGE=-1', 'REHAPIANO_MOVEMENT_RANGE=Infinity',
        'REHAPIANO_MOVEMENT_RANGE=not-a-number']) {
        assert.deepEqual(await position(envText), baseline, String(envText));
    }
    assert.deepEqual(await position('REHAPIANO_MOVEMENT_RANGE=0.5'),
        await position('  export REHAPIANO_MOVEMENT_RANGE="0.5" # smaller range\r\n'));
});

test('slow rotation shows intermediate animation frames while dragging and settles to exact geometry', async () => {
    const { context: c, elements, send, calibrate, advance, frames } = await setup();
    const center = new c.Point(new c.IntAdjoinSqrt2(45, 0), new c.IntAdjoinSqrt2(30, 0));
    c.gameOutline[0].anchor.add(center.dup().subtract(c.gameOutline[0].center()));
    c.updateTanPiece(0);
    calibrate();
    const orientation = c.gameOutline[0].orientation;
    const others = c.gameOutline.slice(1).map(piece => piece.toSVG());
    send(1500, true); send(1720, true);
    const anchor = c.gameOutline[0].anchor.dup();
    const pose = { quatW: Math.cos(-0.1), quatX: Math.sin(-0.1), gyroZ: 15 };
    for (let t = 1740; t <= 2740; t += 20) send(t, true, pose);
    assert.ok(c.gameOutline[0].anchor.distance(anchor) > 1, 'translation remains active during rotation');
    assert.equal(c.gameOutline[0].orientation, orientation);
    const first = elements.get('piece0').attributes.points;
    advance(2756);
    const second = elements.get('piece0').attributes.points;
    advance(2772);
    const third = elements.get('piece0').attributes.points;
    assert.notEqual(first, second, 'animation advances between sensor samples');
    assert.notEqual(second, third);
    assert.notEqual(third, c.gameOutline[0].toSVG(), 'intermediate preview does not snap prematurely');
    for (let t = 2780; t <= 4740; t += 20) send(t, true, pose);
    assert.deepEqual(c.gameOutline.slice(1).map(piece => piece.toSVG()), others);
    send(4760, false);
    assert.equal(c.gameOutline[0].orientation, (orientation + 1) % 8);
    assert.equal(c.rotations, 1);
    assert.equal(c.translations, 1);
    advance(5400);
    assert.equal(elements.get('piece0').attributes.points, c.gameOutline[0].toSVG());
    assert.equal(frames.size, 0, 'settled animations stop requesting frames');
});

test('negative wrist rotation wraps orientation correctly; reset cancels pending animation frames', async () => {
    const { context: c, elements, send, calibrate, advance, frames } = await setup();
    calibrate();
    const orientation = c.gameOutline[0].orientation;
    send(1500, true, { gyroZ: -15 });
    for (let t = 1520; t <= 4500; t += 20) send(t, true, { gyroZ: -15 });
    send(4520, false);
    assert.equal(c.gameOutline[0].orientation, (orientation + 7) % 8);
    assert.ok(frames.size > 0);
    advance(4540);
    c.resetPieces();
    const reset = c.gameOutline[0].toSVG();
    c.updateTanPiece(0);
    advance(5100);
    assert.equal(elements.get('piece0').attributes.points, reset);
    assert.equal(frames.size, 0);
    send(5120, false);
    send(5140, true, { gyroZ: 15 });
    for (let t = 5160; t <= 5600; t += 20) send(t, true, { gyroZ: 15 });
    assert.ok(frames.size > 0);
    c.setToSol();
    const solution = c.gameOutline[0].toSVG();
    advance(6100);
    assert.equal(elements.get('piece0').attributes.points, solution);
    assert.equal(frames.size, 0);
});

test('flipping while dragging survives subsequent movement updates', async () => {
    const { context: c, send, calibrate, pointAt } = await setup();
    calibrate();
    const pose = pointAt(1500, c.gameOutline[6].center());
    send(1500, true, pose); send(1750, true, pose);
    const type = c.gameOutline[6].tanType;
    for (let t = 1770; t <= 2070; t += 20) send(t, true, { ...pose, gyroX: 200, gyroY: -200 });
    assert.notEqual(c.gameOutline[6].tanType, type);
    const flipped = c.gameOutline[6].anchor.dup();
    for (let t = 2090; t <= 2490; t += 20) send(t, true, pose);
    assert.ok(c.gameOutline[6].anchor.distance(flipped) < 0.1, 'flip cannot revert its anchor offset');
    for (let t = 2510; t <= 2810; t += 20) send(t, true, { ...pose, roll: pose.roll * 0.8 });
    assert.ok(c.gameOutline[6].anchor.distance(flipped) > 1);
    send(2830, false);
    assert.equal(c.currentTan, -1);
});

test('a rotated polygon stays inside the play area while dragging to its edge', async () => {
    const { context: c, elements, send, calibrate, pointAt, advance } = await setup();
    calibrate();
    const pose = pointAt(1500, c.gameOutline[0].center());
    send(1500, true, pose); send(1750, true, pose);
    const edgePose = { ...pose, roll: 400, gyroZ: 15 };
    for (let t = 1770; t <= 3770; t += 20) {
        send(t, true, edgePose);
        const values = elements.get('piece0').attributes.points.trim().split(/[\s,]+/).map(Number);
        for (let i = 0; i < values.length; i += 2) {
            assert.ok(values[i] >= -1e-8 && values[i] <= 90 + 1e-8);
            assert.ok(values[i + 1] >= -1e-8 && values[i + 1] <= 60 + 1e-8);
        }
    }
    send(3790, false, edgePose);
    advance(4390);
    assert.equal(elements.get('piece0').attributes.points, c.gameOutline[0].toSVG());
    for (const p of c.gameOutline[0].getPoints()) {
        assert.ok(p.toFloatX() >= -1e-8 && p.toFloatX() <= 90 + 1e-8);
        assert.ok(p.toFloatY() >= -1e-8 && p.toFloatY() <= 60 + 1e-8);
    }
});

test('held R/E rotate through intermediate frames and smoothly settle to 45-degree geometry', async () => {
    for (const [key, direction] of [['r', 1], ['e', -1]]) {
        const { context: c, elements, calibrate, advance, frames } = await setup();
        calibrate();
        const orientation = c.gameOutline[0].orientation;
        const others = c.gameOutline.slice(1).map(piece => piece.toSVG());
        let prevented = false;
        c.dispatchEvent({ type: 'keydown', key, preventDefault() { prevented = true; } });
        advance(1562);
        const first = elements.get('piece0').attributes.points;
        advance(1578);
        assert.notEqual(elements.get('piece0').attributes.points, first, 'holding animates every frame');
        assert.equal(c.gameOutline[0].orientation, orientation, 'holding leaves exact geometry intact');
        advance(1658);
        c.dispatchEvent({ type: 'keyup', key });
        assert.equal(prevented, true);
        assert.equal(c.gameOutline[0].orientation, (orientation + direction + 8) % 8);
        assert.notEqual(elements.get('piece0').attributes.points, c.gameOutline[0].toSVG(), 'release animates the remaining angle');
        advance(1800);
        assert.equal(elements.get('piece0').attributes.points, c.gameOutline[0].toSVG());
        assert.equal(frames.size, 0);
        assert.equal(c.rotations, 1);
        assert.equal(c.translations, 0);
        assert.deepEqual(c.gameOutline.slice(1).map(piece => piece.toSVG()), others);
    }
});

test('a quick rotation tap completes one step; blur releases a held key and reset cancels it', async () => {
    const { context: c, elements, calibrate, advance, frames } = await setup();
    calibrate();
    const orientation = c.gameOutline[0].orientation;
    c.dispatchEvent({ type: 'keydown', key: 'E', preventDefault() {} });
    advance(1482);
    c.dispatchEvent({ type: 'keyup', key: 'E' });
    assert.equal(c.gameOutline[0].orientation, (orientation + 7) % 8);
    advance(1700);
    assert.equal(elements.get('piece0').attributes.points, c.gameOutline[0].toSVG());
    c.dispatchEvent({ type: 'keydown', key: 'r', preventDefault() {} });
    advance(1908);
    c.dispatchEvent({ type: 'blur' });
    advance(2100);
    assert.equal(c.gameOutline[0].orientation, orientation);
    assert.equal(frames.size, 0);
    c.dispatchEvent({ type: 'keydown', key: 'r', preventDefault() {} });
    advance(2148);
    c.resetPieces();
    const reset = c.gameOutline[0].toSVG();
    c.updateTanPiece(0);
    advance(2400);
    assert.equal(elements.get('piece0').attributes.points, reset);
    assert.equal(frames.size, 0);
});

test('rotation keys ignore typing, shortcuts, repeats and an active sensor grip', async () => {
    const { context: c, calibrate, advance, send, frames } = await setup();
    calibrate();
    const before = c.gameOutline[0].toSVG();
    for (const extra of [{ target: { tagName: 'INPUT' } }, { target: { isContentEditable: true } },
        { ctrlKey: true }, { metaKey: true }, { altKey: true }, { repeat: true }]) {
        c.dispatchEvent({ type: 'keydown', key: 'r', preventDefault() { assert.fail('ignored key was handled'); }, ...extra });
    }
    advance(1500);
    send(1520, true);
    c.dispatchEvent({ type: 'keydown', key: 'r', preventDefault() { assert.fail('sensor grip was interrupted'); } });
    advance(1540);
    assert.equal(c.gameOutline[0].toSVG(), before);
    assert.equal(frames.size, 0);
});

test('keyboard rotation also settles smoothly without a connected or calibrated sensor', async () => {
    const { context: c, elements, sockets, advance, frames } = await setup();
    sockets[0].onclose();
    const orientation = c.gameOutline[0].orientation;
    c.dispatchEvent({ type: 'keydown', key: 'r', preventDefault() {} });
    advance(32);
    c.dispatchEvent({ type: 'keyup', key: 'r' });
    assert.equal(c.gameOutline[0].orientation, (orientation + 1) % 8);
    assert.notEqual(elements.get('piece0').attributes.points, c.gameOutline[0].toSVG());
    assert.ok(frames.size > 0, 'absence of calibration does not cancel keyboard settling');
    advance(300);
    assert.equal(elements.get('piece0').attributes.points, c.gameOutline[0].toSVG());
    assert.equal(frames.size, 0);
});

test('a wrist pause settles once and rotation can resume during the same drag', async () => {
    const { context: c, elements, send, calibrate, advance, frames } = await setup();
    const center = new c.Point(new c.IntAdjoinSqrt2(45, 0), new c.IntAdjoinSqrt2(30, 0));
    c.gameOutline[0].anchor.add(center.dup().subtract(c.gameOutline[0].center()));
    c.updateTanPiece(0);
    calibrate();
    const orientation = c.gameOutline[0].orientation;
    send(1500, true, { gyroZ: 45 });
    for (let t = 1520; t <= 2500; t += 20) send(t, true, { gyroZ: 45 });
    for (let t = 2520; t <= 3300; t += 20) send(t, true);
    assert.equal(c.gameOutline[0].orientation, (orientation + 1) % 8);
    assert.equal(c.rotations, 1);
    const committedAnchor = c.gameOutline[0].anchor.dup();
    for (let t = 3320; t <= 3700; t += 20) send(t, true);
    assert.ok(c.gameOutline[0].anchor.distance(committedAnchor) < 1e-8, 'dragging keeps the rotated anchor');
    assert.equal(c.rotations, 1, 'idle samples cannot repeat the commit');
    for (let t = 3720; t <= 4720; t += 20) send(t, true, { gyroZ: 45 });
    for (let t = 4740; t <= 5520; t += 20) send(t, true);
    assert.equal(c.gameOutline[0].orientation, (orientation + 2) % 8);
    send(5540, false);
    advance(5800);
    assert.equal(c.rotations, 2);
    assert.equal(c.translations, 1, 'pauses keep the same drag');
    assert.equal(elements.get('piece0').attributes.points, c.gameOutline[0].toSVG());
    assert.equal(frames.size, 0);
});

test('live-stream gyro values in degrees per second commit a real wrist turn in either direction', async () => {
    for (const direction of [1, -1]) {
        const { context: c, elements, send, calibrate, advance } = await setup();
        calibrate();
        const orientation = c.gameOutline[0].orientation;
        send(1500, true, { gyroZ: direction * 45 });
        for (let t = 1520; t <= 2500; t += 20) send(t, true, { gyroZ: direction * 45 });
        assert.notEqual(elements.get('piece0').attributes.points, c.gameOutline[0].toSVG());
        send(2520, false);
        assert.equal(c.gameOutline[0].orientation, (orientation + direction + 8) % 8,
            'a 45-degree physical wrist turn must not snap back to zero');
        advance(2800);
        assert.equal(elements.get('piece0').attributes.points, c.gameOutline[0].toSVG());
        assert.equal(c.rotations, 1);
    }
});

test('right-hand horizontal mapping is mirrored for both quaternion and Euler input and dragging', async () => {
    for (const quaternion of [true, false]) {
        for (const direction of [-1, 1]) {
            const { context: c, elements, send, calibrate } = await setup();
            const center = new c.Point(new c.IntAdjoinSqrt2(45, 0), new c.IntAdjoinSqrt2(30, 0));
            c.gameOutline[0].anchor.add(center.dup().subtract(c.gameOutline[0].center()));
            c.updateTanPiece(0);
            elements.get('rehapiano-hand').value = 'right';
            elements.get('rehapiano-hand').fire('change');
            calibrate();
            // Mirrored right-hand mounting reports positive tilt for a physical leftward move.
            const sensorTilt = -direction;
            const pose = quaternion
                ? { quatW: Math.cos(0.1), quatX: sensorTilt * Math.sin(0.1) }
                : { quatW: undefined, quatX: undefined, quatY: undefined, quatZ: undefined,
                    roll: sensorTilt * 160, pitch: 0 };
            for (let t = 1500; t <= 1900; t += 20) send(t, false, pose);
            assert.equal(Math.sign(cursorCoordinates(elements).x - 45), direction);
            for (let t = 1920; t <= 2300; t += 20) send(t, false);
            const anchor = c.gameOutline[0].anchor.dup();
            send(2320, true); send(2540, true);
            for (let t = 2560; t <= 3000; t += 20) send(t, true, pose);
            assert.equal(Math.sign(c.gameOutline[0].anchor.toFloatX() - anchor.toFloatX()), direction);
            send(3020, false, pose);
        }
    }
});

test('flip mirrors the parallelogram around its center, animates and survives the return gesture', async () => {
    const { context: c, elements, send, calibrate, advance, frames } = await setup();
    const center = new c.Point(new c.IntAdjoinSqrt2(45, 0), new c.IntAdjoinSqrt2(30, 0));
    const piece = c.gameOutline[6];
    piece.orientation = 3;
    piece.anchor.add(center.dup().subtract(piece.center()));
    c.updateTanPiece(6);
    const originalType = piece.tanType;
    const reflected = piece.getPoints().map(p => [90 - p.toFloatX(), p.toFloatY()]);
    calibrate();
    send(1500, true);
    for (let t = 1520; t <= 2120; t += 20) send(t, true, { gyroX: 100, gyroY: -100 });
    assert.notEqual(piece.tanType, originalType);
    assert.equal(piece.orientation, 5);
    assert.ok(piece.center().distance(center) < 1e-8);
    for (const [x, y] of reflected) {
        assert.ok(piece.getPoints().some(p => Math.abs(x - p.toFloatX()) < 1e-8 && Math.abs(y - p.toFloatY()) < 1e-8));
    }
    const firstFrame = elements.get('piece6').attributes.points;
    advance(2136);
    assert.notEqual(elements.get('piece6').attributes.points, firstFrame);
    assert.notEqual(elements.get('piece6').attributes.points, piece.toSVG(), 'mirror animation has intermediate poses');
    advance(2600);
    assert.equal(elements.get('piece6').attributes.points, piece.toSVG());
    for (let t = 2620; t <= 3420; t += 20) send(t, true, { gyroX: -100, gyroY: 100 });
    assert.notEqual(piece.tanType, originalType, 'returning the hand keeps the mirrored piece');
    send(3440, false);
    advance(3500);
    assert.equal(c.rotations, 0, 'a flip is separate from wrist rotation');
    assert.equal(c.translations, 1);
    assert.equal(frames.size, 0);
    send(3520, true);
    for (let t = 3540; t <= 4120; t += 20) send(t, true, { gyroX: -100, gyroY: 100 });
    assert.equal(piece.tanType, originalType, 'new grip can mirror it back');
    assert.ok(frames.size > 0);
    c.resetPieces();
    c.updateTanPiece(6);
    const reset = c.gameOutline[6].toSVG();
    advance(4700);
    assert.equal(elements.get('piece6').attributes.points, reset);
    assert.equal(frames.size, 0, 'reset cancels mirror animation');
});
