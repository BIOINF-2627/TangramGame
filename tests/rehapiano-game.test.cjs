const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

// The transport/DOM are simulated; geometry, snapping, sensor filtering and game code are real.
async function setup() {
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
        appendChild(child) { this.children.push(child); child.parentNode = this; }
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
        fetch: async () => ({ ok: true, json: async () => ({}) }),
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
    return { context, elements, sockets, send, calibrate, doubleTap, intervals,
        advance: time => { now = time; } };
}

test('sensor input moves real Tangram polygons, rotates 45 degrees and flips only parallelogram', async () => {
    const { context: c, elements, send, calibrate, doubleTap } = await setup();
    calibrate();
    assert.match(elements.get('rehapiano-selection').textContent, /1 \/ 7/);
    const before = c.gameOutline[0].anchor.toFloatX();
    send(1500, true);
    send(1750, true);
    const angle = -Math.PI / 12;
    for (let t = 1800; t <= 2200; t += 20) send(t, true, { quatW: Math.cos(angle), quatX: Math.sin(angle) });
    assert.ok(Math.abs(c.gameOutline[0].anchor.toFloatX() - before) > 1);
    send(2250, false);
    assert.equal(c.currentTan, -1);
    assert.equal(c.translations, 1);
    assert.equal(elements.get('piece0').attributes.points, c.gameOutline[0].toSVG());
    assert.equal(elements.has('rehapiano-cursor'), false);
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
    const { context: c, send, calibrate, elements } = await setup();
    calibrate();
    c.gameOutline[0] = c.generated[0].tans[0].dup();
    c.gameOutline[0].anchor.x.add(new c.IntAdjoinSqrt2(0.1, 0));
    c.updateTanPiece(0);
    send(1500, true); send(1750, true); send(1800, false);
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
    const { context: c, send, calibrate, elements, intervals, advance, sockets } = await setup();
    calibrate();
    send(1500, true); send(1750, true);
    advance(3000);
    intervals[0]();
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
