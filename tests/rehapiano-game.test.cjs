const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

// The transport/DOM are simulated; geometry, snapping, sensor filtering and game code are real.
async function setup(envText = 'REHAPIANO_MOVEMENT_RANGE=1', settings = {}) {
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
        get firstChild() { return this.children[0] || null; }
        get childNodes() { return this.children; }
        get textContent() { return (this._textContent || '') + this.children.map(child => child.textContent).join(''); }
        set textContent(value) {
            while (this.children.length) this.removeChild(this.children[0]);
            this._textContent = String(value);
        }
        removeChild(child) {
            this.children.splice(this.children.indexOf(child), 1);
            child.parentNode = null;
            const unregister = node => {
                if (elements.get(node.id) === node) elements.delete(node.id);
                node.children.forEach(unregister);
            };
            unregister(child);
        }
        addEventListener(name, callback) { (this.listeners[name] ||= []).push(callback); }
        fire(name) { for (const callback of this.listeners[name] || []) callback({}); }
    }
    for (const id of ['game', 'rehapiano-status', 'rehapiano-calibration', 'rehapiano-hand',
        'rehapiano-progress', 'rehapiano-selection', 'watch', 'game-difficulty', 'game-only-motion',
        'game-settings-description', 'generate', 'select', 'set', 'hint', 'sol',
        'loadParagraph', 'chooseParagraph', 'gameParagraph', 'motion-result',
        'motion-result-cards', 'motion-result-message']) new Element(id);
    const sockets = [];
    class Socket {
        constructor(url) { this.url = url; sockets.push(this); }
        close() { this.onclose(); }
    }
    const context = vm.createContext({
        console, WebSocket: Socket, performance: { now: () => now },
        fetch: async url => {
            if (url === '.env') return { ok: envText !== null, text: async () => envText };
            if (url === 'motionWeights.json') {
                if (settings.motionModelError) throw new Error('Missing motion model');
                if (settings.motionModelResponse) return settings.motionModelResponse;
                return { ok: true, json: async () => JSON.parse(fs.readFileSync(path.join(__dirname, '../Code/motionWeights.json'))) };
            }
            return { ok: true, json: async () => ({}) };
        },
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
            createElement: () => new Element(),
            createElementNS: () => new Element(),
            getElementsByClassName: name => {
                const all = new Set();
                const visit = element => { all.add(element); element.children.forEach(visit); };
                [...elements.values()].forEach(visit);
                return [...all].filter(e => (e.attributes.class || '').split(' ').includes(name));
            }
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
        'script.js', 'imuController.js', 'rehapianoInput.js', 'motionScore.js', 'rehapiano.js', 'motionScoreUI.js']) {
        vm.runInContext(fs.readFileSync(path.join(__dirname, '../Code', file), 'utf8'), context, { filename: file });
    }
    context.generating = false;
    context.resetPieces();
    context.generated = [context.squareTangram];
    context.chosen = 0;
    context.rotations = context.translations = 0;
    context.gameDifficulty = settings.difficulty || 'hard';
    context.onlyMotion = settings.onlyMotion || false;
    context.prepareGameSettings();
    context.addTangramPieces();
    context.renderMotionHints();
    elements.get('game').style.display = 'block';
    for (const callback of listeners.get('load')) await callback();
    sockets[0].onopen();
    context.dispatchEvent(new context.CustomEvent('tangram-start'));
    const send = (time, grip, imu = {}, metadata = {}) => {
        advance(time);
        sockets.at(-1).onmessage({ data: JSON.stringify({ kind: 'sample', ...metadata,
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
    function doubleTap(time, imu = {}) {
        send(time, true, imu); send(time + 50, false, imu);
        send(time + 100, true, imu); send(time + 150, false, imu);
    }
    function pointAt(time, location) {
        const left = elements.get('rehapiano-hand').value === 'left';
        const tiltFor = position => {
            const tilt = Math.cbrt(Math.abs(position)) * 25;
            return Math.sign(position) * (tilt + Math.sqrt(tilt * tilt + 4 * tilt * 3)) / 2 * 16;
        };
        const pose = { quatW: undefined, quatX: undefined, quatY: undefined, quatZ: undefined,
            roll: tiltFor((location.toFloatX() - 45) / 45 * (left ? 1 : -1)),
            pitch: tiltFor((location.toFloatY() - 30) / 30 * (left ? -1 : 1)) };
        for (let t = time - 40; t < time; t++) send(t, false, pose);
        return pose;
    }
    return { context, elements, sockets, send, calibrate, doubleTap, pointAt, intervals,
        advance, frames };
}

test.skip('TODO: sensor input moves real Tangram polygons, rotates 45 degrees and flips only parallelogram', async () => {
    const { context: c, elements, send, calibrate, pointAt } = await setup();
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
    const parallelogramPose = pointAt(7000, c.gameOutline[6].center());
    send(7000, true, parallelogramPose); send(7250, true, parallelogramPose);
    assert.match(elements.get('rehapiano-selection').textContent, /7 \/ 7/);
    for (let t = 7270; t < 7590; t += 20) send(t, true, { ...parallelogramPose, gyroX: 200, gyroY: -200 });
    assert.notEqual(c.gameOutline[6].tanType, type);
    send(7590, false, parallelogramPose);
    assert.equal(c.currentTan, -1);
});

function recordScoreMovements(send, metadata = {}, startTime = 1600) {
    for (let i = 0; i <= 675; i++) {
        const time = startTime + i * 8, phase = (i * 8) % 1800;
        const grip = phase < 1400;
        const speed = grip ? 5 + 90 * Math.exp(-.5 * ((phase / 1400 - .5) / .18) ** 2) *
            (1 + .3 * Math.sin(2 * Math.PI * 7 * phase / 1000)) : 0;
        send(time, grip, { gyroX: speed }, metadata);
    }
}

async function finishForScore(context) {
    const ready = new Promise(resolve => context.addEventListener('motion-score-ready', event => resolve(event.detail)));
    context.sendGame = () => {};
    for (let i = 0; i < 7; i++) {
        context.gameOutline[i] = context.generated[context.chosen].tans[i].dup();
        context.updateTanPiece(i);
    }
    context.checkSolved();
    return ready;
}

test('victory shows the recorded hand score, and Reset/Solution discard old results', async () => {
    for (const hand of ['left', 'right']) {
        const { context: c, elements, send, calibrate } = await setup(undefined, { difficulty: 'easy', onlyMotion: true });
        if (hand === 'right') {
            elements.get('rehapiano-hand').value = hand;
            elements.get('rehapiano-hand').fire('change');
        }
        calibrate();
        assert.equal(elements.get('motion-result').hidden, true);
        recordScoreMovements(send, { hand });
        const { results } = await finishForScore(c);
        assert.equal(results.length, 1);
        assert.equal(results[0].hand, hand);
        assert.equal(results[0].status, 'scored');
        assert.equal(results[0].episodes, 3);
        const panel = elements.get('motion-result'), cards = elements.get('motion-result-cards');
        assert.equal(panel.hidden, false);
        assert.equal(panel.attributes['aria-busy'], 'false');
        assert.equal(cards.children.length, 1);
        assert.match(cards.textContent, new RegExp(hand === 'left' ? 'Left hand' : 'Right hand'));
        assert.ok(cards.textContent.includes(results[0].score.toFixed(1) + ' / 100'));
        c.checkSolved();
        assert.equal(cards.children.length, 1, 'duplicate completion checks cannot append results');
        c.restartPuzzle();
        assert.equal(panel.hidden, true);
        assert.equal(cards.children.length, 0);
        c.setToSol();
        assert.equal(panel.hidden, true, 'showing the solution is not an assessed victory');
    }
});

test('victory without glove data or with too few movements explains why no score is available', async () => {
    const noGlove = await setup();
    const none = await finishForScore(noGlove.context);
    assert.equal(none.results.length, 0);
    assert.match(noGlove.elements.get('motion-result-message').textContent, /No glove movements/);
    assert.equal(noGlove.elements.get('motion-result-cards').children.length, 0);
    const partial = await setup();
    partial.calibrate();
    for (let t = 1600; t <= 2700; t += 8) partial.send(t, t < 2500, { gyroX: 20 + 10 * Math.sin(t / 50) });
    const scored = await finishForScore(partial.context);
    assert.equal(scored.results[0].status, 'insufficient');
    assert.match(partial.elements.get('motion-result-cards').textContent, /Not enough data/);
    assert.doesNotMatch(partial.elements.get('motion-result-cards').textContent, /0\.0 \/ 100/);
});

test('changing hands within one game gives separate scores and excludes recalibration', async () => {
    const { context: c, elements, calibrate, send } = await setup(undefined, { difficulty: 'easy' });
    calibrate();
    recordScoreMovements(send, { hand: 'left' });
    elements.get('rehapiano-hand').value = 'right';
    elements.get('rehapiano-hand').fire('change');
    calibrate(8000);
    recordScoreMovements(send, { hand: 'right' }, 9600);
    const { results } = await finishForScore(c);
    assert.equal(results.length, 2);
    assert.ok(results.every(result => result.status === 'scored' && result.episodes === 3));
    const cards = elements.get('motion-result-cards');
    assert.equal(cards.children.length, 2);
    assert.match(cards.textContent, /Left hand/);
    assert.match(cards.textContent, /Right hand/);
});

test('a missing model cannot break victory or fabricate a score', async () => {
    const { context: c, elements, calibrate, send } = await setup(undefined, { motionModelError: true });
    calibrate(); recordScoreMovements(send);
    await finishForScore(c);
    assert.equal(c.gameSolved, true);
    assert.match(elements.get('motion-result-message').textContent, /unavailable/);
    assert.equal(elements.get('motion-result-cards').children.length, 0);
});

test('a slow model load cannot render a completed attempt into the next attempt', async () => {
    let resolveModel;
    const response = new Promise(resolve => { resolveModel = resolve; });
    const { context: c, elements, calibrate, send } = await setup(undefined, { motionModelResponse: response });
    calibrate(); recordScoreMovements(send);
    c.sendGame = () => {};
    c.gameOutline = c.generated[0].tans.map(piece => piece.dup());
    c.checkSolved();
    assert.equal(elements.get('motion-result').hidden, false);
    c.restartPuzzle();
    resolveModel({ ok: true, json: async () => JSON.parse(fs.readFileSync(path.join(__dirname, '../Code/motionWeights.json'))) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(elements.get('motion-result').hidden, true);
    assert.equal(elements.get('motion-result-cards').children.length, 0);
});

test('only the selected hand contributes samples, and source timestamps survive delivery bursts', async () => {
    const { context: c, elements, send, calibrate } = await setup();
    calibrate();
    let accepted = 0;
    c.addEventListener('tangram-motion-sample', () => accepted++);
    send(1500, true, { gyroX: 100 }, { hand: 'right' });
    assert.equal(accepted, 0, 'the other glove cannot enter this hand model or control the game');
    for (let i = 0; i <= 675; i++) {
        const phase = (i * 8) % 1800, grip = phase < 1400;
        const speed = grip ? 20 + 15 * Math.sin(i / 10) : 0;
        send(1600, grip, { gyroX: speed }, { hand: 'left', sys_mono: 16000 + i / 125 });
    }
    const result = await finishForScore(c);
    assert.equal(result.results[0].status, 'scored');
    assert.equal(result.results[0].episodes, 3);
    assert.equal(elements.get('motion-result').hidden, false);
});

test('difficulty presets preplace and lock the remaining pieces while preserving exact solution checks', async () => {
    for (const [difficulty, count] of [['easy', 3], ['medium', 5], ['hard', 7]]) {
        const { context: c, elements } = await setup(undefined, { difficulty });
        assert.equal(c.movableTans.length, count);
        assert.equal(c.gameOutline.length, 7);
        const target = c.generated[0].tans.map(piece => piece.toSVG());
        assert.notEqual(c.checkSolved(), true);
        for (let i = 0; i < 7; i++) {
            const movable = c.isTanMovable(i);
            assert.equal(elements.get('piece' + i).attributes['data-locked'], String(!movable));
            if (movable) continue;
            assert.equal(c.gameOutline[i].toSVG(), target[i]);
            assert.equal(c.snapped[i], true);
            assert.notEqual(c.gameOutline[i], c.generated[0].tans[i], 'preplaced pieces are copies');
            c.selectTan({ currentTarget: elements.get('piece' + i) });
            c.rotateTan({ currentTarget: elements.get('piece' + i) });
            assert.equal(c.currentTan, -1);
            assert.equal(c.gameOutline[i].toSVG(), target[i]);
        }
        if (difficulty === 'easy') {
            c.flipParallelogram();
            assert.equal(c.gameOutline[6].toSVG(), target[6]);
        }
        for (const i of c.movableTans) {
            c.gameOutline[i] = c.generated[0].tans[i].dup();
            c.updateTanPiece(i);
        }
        c.sendGame = () => {};
        c.checkSolved();
        assert.equal(c.gameSolved, true, difficulty + ' accepts the completed puzzle');
        assert.deepEqual(c.generated[0].tans.map(piece => piece.toSVG()), target, 'solution data stays intact');
    }
});

test.skip('TODO: cursor-based glove picking cannot select preplaced pieces on easy and medium', async () => {
    for (const difficulty of ['easy', 'medium']) {
        const { context: c, elements, calibrate, pointAt, send } = await setup(undefined, { difficulty });
        calibrate();
        const lockedIndex = difficulty === 'easy' ? 6 : 3;
        const locked = c.gameOutline[lockedIndex].toSVG();
        const pose = pointAt(1500, c.gameOutline[lockedIndex].center());
        send(1500, true, pose); send(1750, true, pose); send(1800, false, pose);
        assert.equal(c.translations, 0, 'a grip on the fixed silhouette cannot grab a piece');
        assert.equal(c.gameOutline[lockedIndex].toSVG(), locked);
        for (let step = 0; step < c.movableTans.length; step++) {
            const index = c.movableTans[step];
            const time = 2000 + step * 500;
            const targetPose = pointAt(time, c.gameOutline[index].center());
            send(time, true, targetPose); send(time + 250, true, targetPose);
            assert.match(elements.get('rehapiano-selection').textContent, new RegExp('Selected piece: ' + (index + 1) + ' '));
            send(time + 300, false, targetPose);
        }
    }
});

test.skip('TODO: double squeezes leave selection and geometry unchanged; a cursor hold selects the pointed piece', async () => {
    for (const difficulty of ['easy', 'medium', 'hard']) {
        const { context: c, elements, calibrate, pointAt, send, doubleTap } = await setup(undefined, { difficulty });
        calibrate();
        const index = c.movableTans.at(-1);
        const pose = pointAt(2000, c.gameOutline[index].center());
        const selected = elements.get('rehapiano-selection').textContent;
        const before = c.gameOutline.map(piece => piece.toSVG());
        doubleTap(2000, pose);
        doubleTap(2400, pose);
        assert.equal(elements.get('rehapiano-selection').textContent, selected);
        assert.deepEqual(c.gameOutline.map(piece => piece.toSVG()), before);
        assert.equal(c.translations, 0);
        assert.equal(c.rotations, 0);
        send(3000, true, pose); send(3250, true, pose);
        assert.match(elements.get('rehapiano-selection').textContent, new RegExp('Selected piece: ' + (index + 1) + ' '));
        assert.equal(c.translations, 1);
        send(3300, false, pose);
        const newSelected = elements.get('rehapiano-selection').textContent;
        const after = c.gameOutline.map(piece => piece.toSVG());
        doubleTap(3500, pose);
        assert.equal(elements.get('rehapiano-selection').textContent, newSelected);
        assert.deepEqual(c.gameOutline.map(piece => piece.toSVG()), after);
        assert.equal(c.translations, 1);
    }
});

test('only motion reveals every numbered target for all difficulties without consuming hints', async () => {
    for (const difficulty of ['easy', 'medium', 'hard']) {
        const { context: c, elements, calibrate, pointAt, send } = await setup(undefined, { difficulty, onlyMotion: true });
        assert.equal(elements.get('hint').disabled, true);
        assert.equal(c.numHints, 0);
        c.hint();
        assert.equal(c.numHints, 0);
        for (let i = 0; i < 7; i++) {
            assert.equal(elements.get('motion-target-' + i).attributes.points, c.generated[0].tans[i].toSVG());
            assert.equal(elements.get('motion-target-label-' + i).textContent, String(i + 1));
            assert.equal(elements.get('motion-guides').attributes['pointer-events'], 'none');
            assert.equal(elements.has('motion-piece-' + i), c.isTanMovable(i));
        }
        calibrate();
        const label = elements.get('motion-piece-0');
        const before = label.attributes.x;
        const pose = pointAt(1500, c.gameOutline[0].center());
        send(1500, true, pose); send(1750, true, pose);
        for (let t = 1800; t <= 2100; t += 20) send(t, true);
        send(2150, false);
        assert.notEqual(label.attributes.x, before, 'the number follows a piece moved by the glove');
        assert.equal(Number(label.attributes.x), c.gameOutline[0].center().toFloatX());
        assert.equal(Number(label.attributes.y), c.gameOutline[0].center().toFloatY());
        assert.equal(c.gameSolved, false, 'showing all guides does not solve the puzzle');
    }
});

test('settings changes and Reset rebuild the same puzzle, preserve motion guides and cancel held input', async () => {
    const { context: c, elements, calibrate, pointAt, send, advance, frames } = await setup();
    // Exercise the actual page listeners with generation/transport stubbed out.
    c.SVGRect = function () {};
    c.Worker = function () {};
    c.addLoading = c.startGenerator = c.changeTangramVisibility = () => {};
    c.onload();
    calibrate();
    const target = c.generated[0];
    const pose = pointAt(1500, c.gameOutline[0].center());
    send(1500, true, pose); send(1750, true, pose);
    for (let t = 1800; t <= 2000; t += 20) send(t, true, { ...pose, gyroZ: 60 });
    assert.ok(frames.size > 0);
    elements.get('game-difficulty').value = 'easy';
    elements.get('game-difficulty').fire('change');
    assert.equal(c.generated[0], target);
    assert.equal(c.movableTans.length, 3);
    assert.equal(c.translations, 0);
    assert.equal(frames.size, 0);
    const reset = c.gameOutline.map(piece => piece.toSVG());
    send(2050, true, { ...pose, gyroZ: 100 });
    advance(2200);
    assert.deepEqual(c.gameOutline.map(piece => piece.toSVG()), reset, 'held input cannot affect the new attempt');
    elements.get('game-only-motion').checked = true;
    elements.get('game-only-motion').fire('change');
    assert.equal(elements.get('motion-guides').children.length, 14);
    elements.get('set').fire('click');
    assert.equal(c.gameDifficulty, 'easy');
    assert.equal(c.onlyMotion, true);
    assert.equal(elements.get('motion-guides').children.length, 14);
    assert.equal(elements.get('game').children.filter(child => child.id === 'motion-guides').length, 1);
    assert.equal(elements.get('game').children.filter(child => child.id === 'piece0').length, 1);
    elements.get('game-only-motion').checked = false;
    elements.get('game-only-motion').fire('change');
    assert.equal(elements.has('motion-guides'), false);
    assert.equal(elements.get('hint').disabled, false);
    for (let i = 0; i < 4; i++) c.hint();
    assert.equal(c.numHints, 3, 'easy offers only the three movable-piece hints');
    elements.get('game-difficulty').value = 'medium';
    elements.get('game-difficulty').fire('change');
    assert.equal(c.movableTans.length, 5);
    assert.equal(c.numHints, 0);
    elements.get('game-difficulty').value = 'hard';
    elements.get('game-difficulty').fire('change');
    assert.equal(c.movableTans.length, 7);
    assert.ok(c.gameOutline.every((piece, i) => elements.get('piece' + i).attributes['data-locked'] === 'false'));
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

test.skip('TODO: stale samples stop a move; disconnect and hand change require calibration again', async () => {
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

test.skip('TODO: a long gap between samples does not complete calibration', async () => {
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

test('gravity-calibrated cursor and dragging retain their axes in portrait, landscape and upside down for either hand', async () => {
    function rotation(axis, degrees) {
        const half = degrees * Math.PI / 360;
        return { w: Math.cos(half), x: axis === 'x' ? Math.sin(half) : 0,
            y: axis === 'y' ? Math.sin(half) : 0, z: axis === 'z' ? Math.sin(half) : 0 };
    }
    function product(a, b) {
        return { w: a.w*b.w-a.x*b.x-a.y*b.y-a.z*b.z,
            x: a.w*b.x+a.x*b.w+a.y*b.z-a.z*b.y,
            y: a.w*b.y-a.x*b.z+a.y*b.w+a.z*b.x,
            z: a.w*b.z+a.x*b.y-a.y*b.x+a.z*b.w };
    }
    const portrait = rotation('y', 90);
    for (const left of [true, false]) {
        let reference;
        for (const roll of [0, 90, -90, 180]) {
            const { context: c, elements, send } = await setup();
            if (!left) {
                elements.get('rehapiano-hand').value = 'right';
                elements.get('rehapiano-hand').fire('change');
            }
            let telemetry;
            c.addEventListener('imu-sample', event => { telemetry = event.detail; });
            function sendPose(time, grip, axis = 'x', tilt = 0, phoneRoll = roll) {
                const q = product(product(portrait, rotation(axis, tilt)), rotation('z', phoneRoll));
                send(time, grip, { quatW: q.w, quatX: q.x, quatY: q.y, quatZ: q.z,
                    gravX: 9.81*2*(q.x*q.z-q.w*q.y), gravY: 9.81*2*(q.y*q.z+q.w*q.x),
                    gravZ: 9.81*(1-2*(q.x*q.x+q.y*q.y)) });
            }
            // Start in portrait, then turn the released hand like a phone.
            for (const t of [0, 500, 1000, 1400]) sendPose(t, true, 'x', 0, 0);
            sendPose(1450, false);
            assert.match(elements.get('rehapiano-progress').textContent, /Calibrated/);
            assert.ok(Number.isFinite(telemetry.imu.gravX));
            const neutral = cursorCoordinates(elements);
            assert.ok(Math.abs(neutral.x-45) < 1e-8 && Math.abs(neutral.y-30) < 1e-8,
                'turning the hand itself does not move the cursor');
            const center = new c.Point(new c.IntAdjoinSqrt2(45, 0), new c.IntAdjoinSqrt2(30, 0));
            c.gameOutline[0].anchor.add(center.dup().subtract(c.gameOutline[0].center()));
            c.updateTanPiece(0);
            const start = c.gameOutline[0].anchor.dup();
            sendPose(1500, true); sendPose(1750, true);
            for (let t = 1800; t <= 2400; t += 20) sendPose(t, true, 'x', 12);
            const horizontal = cursorCoordinates(elements);
            const horizontalDelta = c.gameOutline[0].anchor.dup().subtract(start);
            for (let t = 2420; t <= 3000; t += 20) sendPose(t, true);
            for (let t = 3020; t <= 3620; t += 20) sendPose(t, true, 'y', 12);
            const vertical = cursorCoordinates(elements);
            const verticalDelta = c.gameOutline[0].anchor.dup().subtract(start);
            assert.ok(Math.abs(horizontal.x-45) > 5 && Math.abs(horizontal.y-30) < 1e-8);
            assert.ok(Math.abs(vertical.y-30) > 3 && Math.abs(vertical.x-45) < 0.01);
            assert.equal(Math.sign(horizontalDelta.toFloatX()), 1,
                'gravity-aligned rightward motion must move right for either hand');
            assert.equal(Math.sign(verticalDelta.toFloatY()), 1,
                'gravity-aligned downward motion must move down for either hand');
            if (!reference) reference = { horizontal, vertical };
            for (const axis of ['x', 'y']) {
                assert.ok(Math.abs(horizontal[axis]-reference.horizontal[axis]) < 1e-8);
                assert.ok(Math.abs(vertical[axis]-reference.vertical[axis]) < 1e-8);
            }
            assert.equal(c.translations, 1, 'one held grip moves both axes without re-grabbing');
            sendPose(3640, false, 'y', 12);
        }
    }
});

test('the SVG cursor follows slow sub-threshold tilts without a visible step', async () => {
    for (const left of [true, false]) {
        const { elements, send, calibrate } = await setup();
        if (!left) {
            elements.get('rehapiano-hand').value = 'right';
            elements.get('rehapiano-hand').fire('change');
        }
        calibrate();
        let previous = cursorCoordinates(elements);
        let maxStep = 0;
        const positions = new Set();
        for (let i = 0; i <= 200; i++) {
            const angle = i / 2000;
            send(1500 + i * 8, false, { quatW: Math.cos(angle / 2), quatX: Math.sin(angle / 2) });
            const current = cursorCoordinates(elements);
            maxStep = Math.max(maxStep, Math.abs(current.x - previous.x));
            positions.add(current.x);
            if (i === 50) assert.ok(Math.abs(current.x - 45) > 0.1, 'small tilt already moves the cursor');
            previous = current;
        }
        assert.ok(maxStep < 0.1, 'no visible position jump around the old 0.05 cutoff');
        assert.ok(positions.size > 190, 'coordinates keep their fractional precision');
    }
});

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

test('slow rotation locks translation while showing intermediate frames and settles to exact geometry', async () => {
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
    for (let t = 1740; t <= 2740; t += 20) send(t, true, { ...pose, gyroZ: t <= 1840 ? 30 : 15 });
    assert.ok(c.gameOutline[0].anchor.distance(anchor) < 1e-8, 'translation is locked during rotation');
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

test.skip('TODO: negative wrist rotation wraps orientation correctly; reset cancels pending animation frames', async () => {
    const { context: c, elements, send, calibrate, advance, frames } = await setup();
    calibrate();
    const orientation = c.gameOutline[0].orientation;
    send(1500, true, { gyroZ: -30 });
    for (let t = 1520; t <= 4500; t += 20) send(t, true, { gyroZ: t <= 1600 ? -30 : -15 });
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
    send(5140, true, { gyroZ: 30 });
    for (let t = 5160; t <= 5600; t += 20) send(t, true, { gyroZ: 30 });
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

test('rotation at the board edge keeps its center fixed throughout preview and settling', async () => {
    const { context: c, elements, send, calibrate, pointAt, advance } = await setup();
    calibrate();
    const pose = pointAt(1500, c.gameOutline[0].center());
    send(1500, true, pose); send(1750, true, pose);
    const edgePose = { ...pose, roll: 400 };
    for (let t = 1770; t <= 2170; t += 20) send(t, true, edgePose);
    const center = c.gameOutline[0].center();
    edgePose.gyroZ = 30;
    for (let t = 2190; t <= 4170; t += 20) {
        send(t, true, edgePose);
        assert.ok(c.gameOutline[0].center().distance(center) < 1e-8);
    }
    for (let t = 4190; t <= 4930; t += 20) {
        send(t, true, { ...edgePose, gyroZ: 0 });
        assert.ok(c.gameOutline[0].center().distance(center) < 1e-8);
    }
    advance(4950);
    assert.ok(c.gameOutline[0].center().distance(center) < 1e-8);
    assert.equal(elements.get('piece0').attributes.points, c.gameOutline[0].toSVG());
    send(4970, true, { ...edgePose, gyroZ: 0 });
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

test('both axes remain fixed during wrist rotation and settling, then dragging resumes without a jump', async () => {
    for (const [left, direction] of [[true, -1], [true, 1], [false, -1], [false, 1]]) {
        const { context: c, send, calibrate } = await setup();
        const piece = c.gameOutline[0];
        const center = new c.Point(new c.IntAdjoinSqrt2(45, 0), new c.IntAdjoinSqrt2(30, 0));
        piece.anchor.add(center.dup().subtract(piece.center()));
        c.updateTanPiece(0);
        if (!left) {
            const hand = c.document.getElementById('rehapiano-hand');
            hand.value = 'right';
            hand.fire('change');
        }
        calibrate();
        send(1500, true); send(1720, true);
        const cursor = c.document.getElementById('rehapiano-cursor').attributes.transform;
        const pose = { quatW: Math.cos(0.1), quatX: Math.sin(0.1) / Math.sqrt(2),
            quatY: Math.sin(0.1) / Math.sqrt(2), gyroZ: direction * 30 };
        for (let t = 1740; t <= 2740; t += 20) {
            send(t, true, pose);
            assert.ok(piece.center().distance(center) < 1e-8, 'hand tilt cannot translate a rotating piece');
            assert.equal(c.document.getElementById('rehapiano-cursor').attributes.transform, cursor,
                'hand tilt cannot translate the cursor during a rotating gesture');
        }
        for (let t = 2760; t <= 3500; t += 20) {
            send(t, true, { ...pose, gyroZ: 0 });
            assert.ok(piece.center().distance(center) < 1e-8, 'pause and settling keep the same center');
            assert.equal(c.document.getElementById('rehapiano-cursor').attributes.transform, cursor);
        }
        for (let t = 3520; t <= 3720; t += 20) send(t, true, { ...pose, gyroZ: 0 });
        assert.ok(piece.center().distance(center) < 0.001, 'resuming discards tilt accumulated during rotation');
        for (let t = 3740; t <= 4140; t += 20) send(t, true);
        assert.ok(Math.abs(piece.center().toFloatX() - center.toFloatX()) > 1);
        assert.ok(Math.abs(piece.center().toFloatY() - center.toFloatY()) > 1);
        assert.equal(c.translations, 1, 'resuming keeps the original drag');
    }
});

test('real polygons and the cursor move along X/Y while a grabbed hand tilts with gyro noise', async () => {
    for (const left of [true, false]) {
        for (const quaternion of [true, false]) {
            const { context: c, elements, send, calibrate } = await setup();
            const piece = c.gameOutline[0];
            const center = new c.Point(new c.IntAdjoinSqrt2(45, 0), new c.IntAdjoinSqrt2(30, 0));
            piece.anchor.add(center.dup().subtract(piece.center()));
            c.updateTanPiece(0);
            if (!left) {
                elements.get('rehapiano-hand').value = 'right';
                elements.get('rehapiano-hand').fire('change');
            }
            calibrate();
            const orientation = piece.orientation;
            send(1500, true); send(1720, true);
            const cursor = cursorCoordinates(elements);
            const pose = quaternion
                ? { quatW: Math.cos(0.1), quatX: Math.sin(0.1) / Math.sqrt(2), quatY: Math.sin(0.1) / Math.sqrt(2) }
                : { quatW: undefined, quatX: undefined, quatY: undefined, quatZ: undefined, pitch: 200, roll: 200 };
            for (let t = 1740; t <= 2740; t += 20) {
                send(t, true, { ...pose, gyroX: 35, gyroY: 25, gyroZ: t % 40 ? 12 : -19 });
            }
            const movedCursor = cursorCoordinates(elements);
            assert.ok(Math.abs(piece.center().toFloatX() - center.toFloatX()) > 1);
            assert.ok(Math.abs(piece.center().toFloatY() - center.toFloatY()) > 1);
            assert.ok(Math.abs(movedCursor.x - cursor.x) > 1);
            assert.ok(Math.abs(movedCursor.y - cursor.y) > 1);
            assert.equal(piece.orientation, orientation);
            assert.equal(c.rotations, 0, 'tilt and noise do not cause a rotation');
            send(2760, false, pose);
            assert.equal(piece.orientation, orientation, 'release cannot commit accumulated noise');
        }
    }
});

test.skip('TODO: releasing a rotating grip keeps the cursor fixed through the settling animation', async () => {
    const { context: c, elements, send, calibrate, advance } = await setup();
    calibrate();
    send(1500, true);
    const cursor = elements.get('rehapiano-cursor').attributes.transform;
    for (let t = 1520; t <= 2520; t += 20) send(t, true, { gyroZ: 30 });
    send(2540, false, { quatW: Math.cos(0.1), quatX: Math.sin(0.1) });
    assert.equal(elements.get('rehapiano-cursor').attributes.transform, cursor);
    send(2560, false, { quatW: Math.cos(0.2), quatX: Math.sin(0.2) });
    assert.equal(elements.get('rehapiano-cursor').attributes.transform, cursor);
    advance(2800);
    assert.equal(elements.get('piece0').attributes.points, c.gameOutline[0].toSVG());
});

test.skip('TODO: live-stream gyro values in degrees per second commit a real wrist turn in either direction', async () => {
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

test('right-hand cursor and dragging follow all four directions with quaternion and legacy Euler input', async () => {
    for (const quaternion of [true, false]) {
        for (const [axis, direction] of [['x', -1], ['x', 1], ['y', -1], ['y', 1]]) {
            const { context: c, elements, send, calibrate } = await setup();
            const center = new c.Point(new c.IntAdjoinSqrt2(45, 0), new c.IntAdjoinSqrt2(30, 0));
            c.gameOutline[0].anchor.add(center.dup().subtract(c.gameOutline[0].center()));
            c.updateTanPiece(0);
            elements.get('rehapiano-hand').value = 'right';
            elements.get('rehapiano-hand').fire('change');
            calibrate();
            // Quaternion control already uses the screen frame. Only the
            // legacy Euler path still needs a device-axis mounting correction.
            const sensorTilt = quaternion || axis === 'y' ? direction : -direction;
            const pose = quaternion
                ? { quatW: Math.cos(0.1), quatX: axis === 'x' ? sensorTilt * Math.sin(0.1) : 0,
                    quatY: axis === 'y' ? sensorTilt * Math.sin(0.1) : 0 }
                : { quatW: undefined, quatX: undefined, quatY: undefined, quatZ: undefined,
                    roll: axis === 'x' ? sensorTilt * 160 : 0, pitch: axis === 'y' ? sensorTilt * 160 : 0 };
            for (let t = 1500; t <= 1900; t += 20) send(t, false, pose);
            assert.equal(Math.sign(cursorCoordinates(elements)[axis] - (axis === 'x' ? 45 : 30)), direction);
            for (let t = 1920; t <= 2300; t += 20) send(t, false);
            const anchor = c.gameOutline[0].anchor.dup();
            send(2320, true); send(2540, true);
            for (let t = 2560; t <= 3000; t += 20) send(t, true, pose);
            const delta = c.gameOutline[0].anchor.dup().subtract(anchor);
            assert.equal(Math.sign(axis === 'x' ? delta.toFloatX() : delta.toFloatY()), direction);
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
