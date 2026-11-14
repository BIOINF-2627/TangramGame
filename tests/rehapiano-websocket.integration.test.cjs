const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');

const context = vm.createContext({ performance });
context.window = context;
for (const file of ['imuController.js', 'rehapianoInput.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../Code', file), 'utf8'), context);
}

function textFrame(value) {
    const body = Buffer.from(JSON.stringify(value));
    if (body.length < 126) return Buffer.concat([Buffer.from([0x81, body.length]), body]);
    const header = Buffer.alloc(4);
    header[0] = 0x81; header[1] = 126; header.writeUInt16BE(body.length, 2);
    return Buffer.concat([header, body]);
}

test('RehaPiano accepts a live WebSocket sample stream and turns a sustained grip into a grab', async t => {
    const server = http.createServer();
    let peer;
    server.on('upgrade', (request, socket) => {
        const key = request.headers['sec-websocket-key'];
        const accept = require('node:crypto').createHash('sha1')
            .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
        peer = socket;
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        if (peer && !peer.destroyed) peer.destroy();
        await new Promise(resolve => server.close(resolve));
    });

    const calls = [];
    const controller = new context.SingleIMUController();
    controller.precisionScale = 1;
    const actions = Object.fromEntries(['cursor', 'begin', 'move', 'rotate', 'flip', 'finish']
        .map(name => [name, value => { calls.push({ name, value }); return true; }]));
    const input = new context.RehaPianoInput(controller, actions, {
        TENSOMETER_RAW_THRESHOLD: 2000, TENSOMETER_NORM_THRESHOLD: 12,
        TENSOMETER_SENSITIVITY: 1, USE_LEFT_HAND: true
    });
    const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`);
    t.after(() => socket.close());

    await new Promise((resolve, reject) => {
        socket.addEventListener('open', resolve, { once: true });
        socket.addEventListener('error', reject, { once: true });
    });
    const grip = { kind: 'sample', adc: [0, 2100, 2100, 2100, 2100, 2100],
        imu: { quatW: 1, quatX: 0, quatY: 0, quatZ: 0, gyroX: 0, gyroY: 0, gyroZ: 0 } };
    const release = { ...grip, adc: [0, 0, 0, 0, 0, 0] };
    const received = new Promise((resolve, reject) => {
        let time = 0;
        socket.addEventListener('message', event => {
            try {
                const sample = context.RehaPianoInput.parse(JSON.parse(event.data));
                assert.ok(sample, 'the wire JSON passes the production RehaPiano parser');
                input.update(sample, time, true);
                time += 125;
                if (calls.some(call => call.name === 'begin')) resolve();
            } catch (error) { reject(error); }
        });
    });
    peer.write(textFrame(release));
    peer.write(textFrame(grip));
    peer.write(textFrame(grip));
    peer.write(textFrame(grip));
    await received;
    assert.equal(calls.filter(call => call.name === 'begin').length, 1);
    assert.ok(calls.some(call => call.name === 'cursor'));
});
