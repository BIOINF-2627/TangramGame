const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { test, expect } = require('@playwright/test');

function textFrame(value) {
    const body = Buffer.from(JSON.stringify(value));
    if (body.length < 126) return Buffer.concat([Buffer.from([0x81, body.length]), body]);
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(body.length, 2);
    return Buffer.concat([header, body]);
}

async function startSensorServer() {
    const server = http.createServer();
    let socket;
    let resolveConnected;
    const connected = new Promise(resolve => { resolveConnected = resolve; });

    server.on('upgrade', (request, client) => {
        const accept = crypto.createHash('sha1')
            .update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
            .digest('base64');
        client.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
        socket = client;
        resolveConnected();
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
        url: `ws://127.0.0.1:${server.address().port}/ws`,
        connected,
        send(sample) {
            if (!socket || socket.destroyed) throw new Error('RehaPiano browser has not connected');
            socket.write(textFrame(sample));
        },
        async close() {
            if (socket && !socket.destroyed) socket.destroy();
            await new Promise(resolve => server.close(resolve));
        }
    };
}

function quaternionForBoardPoint(x, y) {
    const clamp = value => Math.max(-0.8, Math.min(0.8, value));
    const targetX = clamp((x - 45) / 45);
    const targetY = clamp(-(y - 30) / 30);
    const upX = Math.atanh(targetX) * 0.8 / 1.35;
    const upY = Math.atanh(targetY) * 0.8 / 1.35;
    const normalX = -upY;
    const normalY = -upX;
    const normalZ = Math.sqrt(Math.max(0, 1 - normalX ** 2 - normalY ** 2));
    const w = Math.sqrt((1 + normalZ) / 2);
    return { quatW: w, quatX: -normalY / (2 * w), quatY: normalX / (2 * w), quatZ: 0 };
}

test('RehaPiano stream calibrates, moves its cursor and drags a piece without page errors', async ({ page }) => {
    const sensor = await startSensorServer();
    const pageErrors = [];
    const configuration = JSON.parse(fs.readFileSync(path.join(__dirname, '../Code/configuration.json'), 'utf8'));
    configuration.WEBSOCKET_URL = sensor.url;
    page.on('pageerror', error => pageErrors.push(error.message));

    try {
        await page.addInitScript(() => {
            // Keep E2E fast and deterministic while preserving the real UI and sensor pipeline.
            const examples = () => [squareTangram, swanTangram, catTangram, birdTangram, mountainTangram, arrowTangram];
            window.Worker = class {
                postMessage() {
                    queueMicrotask(() => {
                        this.onmessage({ data: 'Worker started!' });
                        for (const tangram of examples()) this.onmessage({ data: JSON.stringify(tangram.tans) });
                        this.onmessage({ data: 'Generating done!' });
                    });
                }
                terminate() {}
            };
        });
        await page.route('**/*', route => {
            const requestUrl = route.request().url();
            if (requestUrl.endsWith('/configuration.json')) {
                return route.fulfill({ contentType: 'application/json', body: JSON.stringify(configuration) });
            }
            if (!requestUrl.startsWith('http://127.0.0.1:8090/')) return route.abort();
            return route.continue();
        });

        await page.goto('/');
        await expect(page.locator('#first0 path').first()).toBeAttached();
        await page.locator('#arrowGroup ellipse').click();
        await page.locator('.tangram').first().click();
        await expect(page.locator('#game')).toHaveCSS('display', 'block');
        await expect(page.locator('#rehapiano-status')).toHaveText('RehaPiano connected');
        await sensor.connected;

        await page.getByLabel('Difficulty').selectOption('easy');
        await expect(page.locator('#game-settings-description')).toContainText('Easy');
        await page.getByLabel('Only motion').check();
        await expect(page.locator('#motion-guides')).toBeAttached();
        await expect(page.locator('#hint')).toBeDisabled();

        const sendSample = (grip, imu = {}) => sensor.send({
            kind: 'sample',
            adc: [0, ...Array(5).fill(grip ? 2100 : 0)],
            imu: { quatW: 1, quatX: 0, quatY: 0, quatZ: 0,
                gyroX: 0, gyroY: 0, gyroZ: 0, ...imu }
        });

        for (let i = 0; i <= 28; i++) {
            sendSample(true);
            await page.waitForTimeout(50);
        }
        await expect(page.locator('#rehapiano-progress')).toContainText('Calibrated');

        sendSample(false);
        await expect(page.locator('#rehapiano-cursor')).toHaveAttribute('display', 'block');

        const piece = page.locator('#piece0');
        const initialPoints = await piece.getAttribute('points');
        const coordinates = initialPoints.match(/-?\d+(?:\.\d+)?/g).map(Number);
        const pieceCenter = { x: 0, y: 0 };
        for (let i = 0; i < coordinates.length; i += 2) {
            pieceCenter.x += coordinates[i] / (coordinates.length / 2);
            pieceCenter.y += coordinates[i + 1] / (coordinates.length / 2);
        }

        const gripPose = quaternionForBoardPoint(pieceCenter.x, pieceCenter.y);
        for (let i = 0; i < 18; i++) {
            sendSample(false, gripPose);
            await page.waitForTimeout(20);
        }
        for (let i = 0; i < 7; i++) {
            sendSample(true, gripPose);
            await page.waitForTimeout(50);
        }

        const movedPose = quaternionForBoardPoint(pieceCenter.x + 5, pieceCenter.y + 3);
        for (let i = 0; i < 8; i++) {
            sendSample(true, movedPose);
            await page.waitForTimeout(30);
        }

        await expect.poll(() => piece.getAttribute('points')).not.toBe(initialPoints);
        expect(pageErrors).toEqual([]);
    } finally {
        await sensor.close();
    }
});
