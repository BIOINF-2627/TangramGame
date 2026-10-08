/* Connect the original RehaPiano sensor protocol to Tangram's geometry and snapping. */
(function () {
    "use strict";
    const defaults = { WEBSOCKET_URL: "ws://127.0.0.1:5555/ws",
        TENSOMETER_RAW_THRESHOLD: 2000, TENSOMETER_NORM_THRESHOLD: 12, USE_LEFT_HAND: true,
        MOVEMENT_RANGE: 1 };

    window.addEventListener("load", async function () {
        const status = document.getElementById("rehapiano-status");
        const calibration = document.getElementById("rehapiano-calibration");
        const hand = document.getElementById("rehapiano-hand");
        const progress = document.getElementById("rehapiano-progress");
        const selection = document.getElementById("rehapiano-selection");
        let config = { ...defaults };
        try {
            const response = await fetch("configuration.json", { cache: "no-cache" });
            if (response.ok) config = { ...config, ...await response.json() };
        } catch (error) { console.warn("RehaPiano: using default configuration", error); }
        try {
            const response = await fetch(".env", { cache: "no-cache" });
            if (response.ok) {
                for (const line of (await response.text()).split(/\r?\n/)) {
                    const match = line.match(/^\s*(?:export\s+)?REHAPIANO_MOVEMENT_RANGE\s*=\s*(?:"([^"]*)"|'([^']*)'|([^#]*))\s*(?:#.*)?$/);
                    if (match) config.MOVEMENT_RANGE = Number(match[1] ?? match[2] ?? match[3]);
                }
            }
        } catch (error) { /* A missing .env keeps the default range. */ }
        if (!Number.isFinite(config.MOVEMENT_RANGE) || config.MOVEMENT_RANGE <= 0) {
            config.MOVEMENT_RANGE = defaults.MOVEMENT_RANGE;
        }
        let controller, input, socket, reconnectTimer;
        let connected = false, calibrated = false, calibrating = true;
        let calibrationStart = null, lastSampleAt = null, eulerNeutral = null;
        let active = 0, startPosition = null, startAnchor = null;
        let suspended = false;

        const point = (x, y) => new Point(new IntAdjoinSqrt2(x, 0), new IntAdjoinSqrt2(y, 0));
        const playing = () => document.getElementById("game").style.display === "block" &&
            !gameSolved && document.getElementById("piece0") !== null;
        const cursorPoint = position => point(45 + position.x * 45, 30 + position.y * 30);

        function hideCursor() {
            const cursor = document.getElementById("rehapiano-cursor");
            if (cursor) cursor.setAttribute("display", "none");
        }

        function updateCursor(position, grip) {
            let cursor = document.getElementById("rehapiano-cursor");
            if (!cursor) {
                cursor = document.createElementNS("http://www.w3.org/2000/svg", "g");
                cursor.setAttribute("id", "rehapiano-cursor");
                cursor.setAttribute("pointer-events", "none");
                cursor.setAttribute("aria-hidden", "true");
                const ring = document.createElementNS("http://www.w3.org/2000/svg", "circle");
                ring.setAttribute("r", "0.9");
                ring.setAttribute("fill", "white");
                ring.setAttribute("fill-opacity", "0.7");
                ring.setAttribute("stroke-width", "0.25");
                cursor.appendChild(ring);
                const cross = document.createElementNS("http://www.w3.org/2000/svg", "path");
                cross.setAttribute("d", "M -1.4 0 H 1.4 M 0 -1.4 V 1.4");
                cross.setAttribute("stroke-width", "0.2");
                cursor.appendChild(cross);
            }
            const location = cursorPoint(position);
            cursor.setAttribute("transform", "translate(" + location.toFloatX() + " " + location.toFloatY() + ")");
            cursor.setAttribute("stroke", grip ? "#FF9900" : "#17647d");
            cursor.setAttribute("display", "block");
            // Keep the cursor above pieces and hints, including after a new puzzle.
            document.getElementById("game").appendChild(cursor);
        }

        function highlight() {
            if (!playing() || !calibrated || calibrating) hideCursor();
            for (let i = 0; i < 7; i++) {
                const piece = document.getElementById("piece" + i);
                if (piece) piece.setAttribute("stroke", i === active && calibrated && !calibrating ? "#17647d" : "#E9E9E9");
            }
            selection.textContent = playing() && calibrated ? "Selected piece: " + (active + 1) + " / 7" : "";
        }

        function finish() {
            startPosition = null;
            startAnchor = null;
            if (!playing()) return;
            // Reuse exact snapping and victory checks; do not synthesize mouse clicks.
            currentTan = active;
            snapped[active] = false;
            snapToClosePoints();
            updateTanPiece(active);
            currentTan = -1;
            checkSolved();
            highlight();
        }

        const actions = {
            cursor: updateCursor,
            hideCursor,
            next() { active = (active + 1) % 7; highlight(); },
            begin(position) {
                const location = cursorPoint(position);
                let hit = -1;
                // Later polygons are drawn on top; test their actual shape, including edges.
                for (let i = 6; i >= 0; i--) {
                    if (containsPoint(gameOutline[i].getPoints(), location) !== -1) {
                        hit = i;
                        break;
                    }
                }
                if (hit === -1) return false;
                active = hit;
                startPosition = position;
                startAnchor = gameOutline[active].anchor.dup();
                translations++;
                highlight();
                return true;
            },
            move(position) {
                const piece = gameOutline[active];
                const delta = point((position.x - startPosition.x) * 45, (position.y - startPosition.y) * 30);
                piece.anchor = startAnchor.dup().add(delta);
                // Keep the entire polygon in the SVG's 90 x 60 play area.
                const points = piece.getPoints();
                const xs = points.map(p => p.toFloatX()), ys = points.map(p => p.toFloatY());
                const dx = Math.max(0, -Math.min(...xs)) + Math.min(0, 90 - Math.max(...xs));
                const dy = Math.max(0, -Math.min(...ys)) + Math.min(0, 60 - Math.max(...ys));
                piece.anchor.add(point(dx, dy));
                updateTanPiece(active);
            },
            rotate() {
                const piece = gameOutline[active], center = piece.center();
                piece.orientation = (piece.orientation + 1) % numOrientations;
                piece.anchor.subtract(center).rotate(45).add(center);
                rotations++;
                updateTanPiece(active);
                return true;
            },
            flip() {
                const piece = gameOutline[active];
                if (piece.tanType !== 4 && piece.tanType !== 5) return false;
                flipParallelogram();
                return true;
            },
            finish
        };

        function requestCalibration() {
            if (input) input.reset();
            controller = new window.SingleIMUController();
            controller.tiltClamp *= config.MOVEMENT_RANGE;
            controller.maxTiltDeg *= config.MOVEMENT_RANGE;
            // Pressing fingers must not change the cursor's position for the same hand tilt.
            controller.precisionScale = 1;
            controller.resetPosition();
            input = new window.RehaPianoInput(controller, actions, config);
            calibrated = false;
            calibrating = true;
            eulerNeutral = null;
            calibrationStart = null;
            progress.textContent = "Hold your hand in a neutral position and squeeze all five fingers for 1.3 seconds.";
            highlight();
        }

        function connectionState(value) {
            connected = value;
            status.textContent = value ? "RehaPiano connected" : "RehaPiano disconnected — mouse controls available";
            status.dataset.connected = String(value);
            calibration.disabled = !value;
            window.__wsConnected = value;
            window.dispatchEvent(new CustomEvent("ws-connection-change", { detail: { connected: value } }));
            if (!value) {
                lastSampleAt = null;
                requestCalibration();
            }
        }

        function receive(event) {
            let sample;
            try { sample = window.RehaPianoInput.parse(JSON.parse(event.data)); }
            catch (error) { return; }
            if (!sample) return;
            const now = performance.now();
            // A gap can end between watchdog ticks; it must not count as a continuous grip.
            if (lastSampleAt !== null && now - lastSampleAt > 1000) {
                input.cancel();
                calibrationStart = null;
            }
            lastSampleAt = now;
            window.dispatchEvent(new CustomEvent("imu-sample", { detail: sample }));
            if (calibrating) {
                if (input.allPressed(sample)) {
                    if (calibrationStart === null) calibrationStart = now;
                    const elapsed = now - calibrationStart;
                    progress.textContent = "Calibration: " + Math.min(100, Math.floor(elapsed / 13)) + "%";
                    if (elapsed >= 1300) {
                        const imu = sample.imu;
                        if (imu.quatW !== undefined) controller.calibrateNeutral({ w: imu.quatW, x: imu.quatX, y: imu.quatY, z: imu.quatZ });
                        else eulerNeutral = { pitch: imu.pitch, roll: imu.roll };
                        calibrated = true;
                        calibrating = false;
                        input.reset();
                        progress.textContent = "Calibrated. Release your fingers to start.";
                        highlight();
                    }
                } else {
                    calibrationStart = null;
                    progress.textContent = "Hold your hand in a neutral position and squeeze all five fingers for 1.3 seconds.";
                }
                return;
            }
            if (eulerNeutral) sample.imu = { ...sample.imu,
                pitch: sample.imu.pitch - eulerNeutral.pitch, roll: sample.imu.roll - eulerNeutral.roll };
            input.update(sample, now, calibrated && playing() && currentTan === -1);
            progress.textContent = input.waitForRelease ? "Calibrated. Release your fingers to start." : "Calibrated.";
        }

        function connect() {
            if (suspended || !config.WEBSOCKET_URL) return;
            let ws;
            try { ws = new WebSocket(config.WEBSOCKET_URL); }
            catch (error) {
                status.textContent = "Invalid RehaPiano WebSocket URL in configuration.json";
                return;
            }
            socket = ws;
            ws.onopen = () => { if (socket === ws) connectionState(true); };
            ws.onmessage = event => { if (socket === ws && !suspended) receive(event); };
            ws.onerror = () => ws.close();
            ws.onclose = () => {
                if (socket !== ws) return;
                connectionState(false);
                if (!suspended) reconnectTimer = setTimeout(connect, 2000);
            };
        }

        hand.value = config.USE_LEFT_HAND ? "left" : "right";
        hand.addEventListener("change", () => {
            config.USE_LEFT_HAND = hand.value === "left";
            requestCalibration();
        });
        calibration.addEventListener("click", requestCalibration);
        window.addEventListener("tangram-reset", () => {
            // Reset/new puzzle must not finish a move against the replacement geometry.
            startPosition = startAnchor = null;
            input.moving = input.transformed = false;
            input.reset();
            active = 0;
            highlight();
        });
        window.addEventListener("tangram-start", highlight);
        document.getElementById("game").addEventListener("mousedown", () => input.cancel(), true);
        document.getElementById("game").addEventListener("touchstart", () => input.cancel(), { capture: true, passive: true });
        window.addEventListener("pagehide", () => {
            suspended = true;
            clearTimeout(reconnectTimer);
            if (socket) socket.close();
        });
        window.addEventListener("pageshow", () => {
            if (suspended) { suspended = false; connect(); }
        });
        setInterval(() => {
            if (connected && lastSampleAt !== null && performance.now() - lastSampleAt > 1000) {
                input.cancel();
                calibrationStart = null;
                lastSampleAt = null;
                progress.textContent = "No sensor data. Release your fingers before continuing.";
            }
        }, 250);
        connectionState(false);
        connect();
    });
})();
