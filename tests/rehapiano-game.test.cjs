const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

// The transport/DOM are simulated; geometry, snapping, sensor filtering and game code are real.
async function setup(envText = 'REHAPIANO_MOVEMENT_RANGE=1') {
    const elements = new Map(), listeners = new Map(), intervals = [];
    let now = 0;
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
        now = time;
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
            roll: Math.cbrt((location.toFloatX() - 45) / 45) * 25 * 16,
            pitch: Math.cbrt((location.toFloatY() - 30) / 30 * (left ? -1 : 1)) * 25 * 16 };
        for (let t = time - 40; t < time; t++) send(t, false, pose);
        return pose;
    }
    return { context, elements, sockets, send, calibrate, doubleTap, pointAt, intervals,
        advance: time => { now = time; } };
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
    for (let t = 2320; t < 2600; t += 20) send(t, true, { gyroZ: 640 });
    assert.equal(c.gameOutline[0].orientation, (orientation + 1) % 8);
    assert.equal(c.rotations, 1);
    send(2600, false);
    for (let t = 2620; t < 3600; t += 20) send(t, false);
    const type = c.gameOutline[6].tanType;
    send(3600, true);
    for (let t = 3620; t < 3900; t += 20) send(t, true, { gyroX: 800 });
    assert.equal(c.gameOutline[6].tanType, type, 'flip cannot affect an unselected parallelogram');
    send(3900, false);
    for (let t = 3920; t < 4900; t += 20) send(t, false);
    for (let i = 0; i < 6; i++) doubleTap(5000 + i * 300);
    assert.match(elements.get('rehapiano-selection').textContent, /7 \/ 7/);
    send(7000, true);
    for (let t = 7020; t < 7300; t += 20) send(t, true, { gyroX: 800 });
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
