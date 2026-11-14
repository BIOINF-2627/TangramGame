/* Connect the original RehaPiano sensor protocol to Tangram's geometry and snapping. */
(function () {
    "use strict";
    const defaults = { WEBSOCKET_URL: "ws://127.0.0.1:5555/ws",
        TENSOMETER_RAW_THRESHOLD: 2000, TENSOMETER_NORM_THRESHOLD: 12,
        TENSOMETER_SENSITIVITY: 1, USE_LEFT_HAND: true,
        MOVEMENT_RANGE: 1 };
    // Rotation-only settings ported from the improved PentominoGame controller.
    const ROTATE_SPEED_DPS = 180, ROTATE_SETTLE_FACTOR = 2, ROTATE_TAP_MS = 150;
    const FLIP_ANIMATION_MS = 450;
    // The sensor stream can pause for about a second while its connection renews.
    const SAMPLE_TIMEOUT_MS = 2000;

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
        if (!Number.isFinite(config.TENSOMETER_SENSITIVITY) || config.TENSOMETER_SENSITIVITY <= 0) {
            config.TENSOMETER_SENSITIVITY = defaults.TENSOMETER_SENSITIVITY;
        }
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
        let calibrationSqueezeStart = null, lastCalibrationTap = null, calibrationNeedsRelease = false;
        let active = 0, startPosition = null, startAnchor = null;
        let lastPosition = null, rotationAngle = 0, displayedAngle = 0;
        let animationFrame = null, lastFrameAt = null;
        let rotationKey = null, rotationKeyStartedAt = null, rotationSettling = false;
        let flipStartedAt = null;
        let suspended = false;

        const point = (x, y) => new Point(new IntAdjoinSqrt2(x, 0), new IntAdjoinSqrt2(y, 0));
        const playing = () => document.getElementById("game").style.display === "block" &&
            !gameSolved && document.getElementById("piece0") !== null;
        const cursorPoint = position => point(45 + position.x * 45, 30 + position.y * 30);

        function hideCursor() {
            const cursor = document.getElementById("rehapiano-cursor");
            if (cursor) cursor.setAttribute("display", "none");
        }

        function renderRotation() {
            if (!playing()) return;
            if (flipStartedAt !== null) {
                // SVG equivalent of improved PentominoGame's 450 ms rotateY mirror animation.
                const progress = Math.min(1, Math.max(0, (performance.now() - flipStartedAt) / FLIP_ANIMATION_MS));
                const scaleX = -Math.cos(Math.PI * progress);
                const piece = gameOutline[active], center = piece.center();
                const points = piece.getPoints().map(p => {
                    p.subtract(center);
                    p.x.scale(scaleX);
                    return p.rotate(displayedAngle).add(center);
                });
                document.getElementById("piece" + active).setAttribute("points",
                    points.map(p => p.toFloatX() + ", " + p.toFloatY()).join(" ") + " ");
            } else if (Math.abs(displayedAngle) < 0.001) updateTanPiece(active);
            else updateTanPieceRotation(active, displayedAngle);
        }

        function clampPiece(angle = 0) {
            const piece = gameOutline[active], center = piece.center();
            const points = piece.getPoints().map(p => p.subtract(center).rotate(angle).add(center));
            const xs = points.map(p => p.toFloatX()), ys = points.map(p => p.toFloatY());
            const dx = Math.max(0, -Math.min(...xs)) + Math.min(0, 90 - Math.max(...xs));
            const dy = Math.max(0, -Math.min(...ys)) + Math.min(0, 60 - Math.max(...ys));
            piece.anchor.add(point(dx, dy));
        }

        function clearRotationPreview() {
            if (animationFrame !== null) cancelAnimationFrame(animationFrame);
            animationFrame = lastFrameAt = null;
            rotationKey = rotationKeyStartedAt = null;
            rotationSettling = false;
            flipStartedAt = null;
            rotationAngle = displayedAngle = 0;
            if (document.getElementById("piece" + active)) updateTanPiece(active);
        }

        function animateRotation(time) {
            animationFrame = null;
            if (!playing()) { clearRotationPreview(); return; }
            const elapsed = lastFrameAt === null ? 16 : Math.max(0, time - lastFrameAt);
            lastFrameAt = time;
            const dt = Math.min(0.05, elapsed / 1000);
            if (rotationKey !== null) {
                const direction = rotationKey === "r" ? 1 : -1;
                rotationAngle = Math.max(-270, Math.min(270, rotationAngle + direction * ROTATE_SPEED_DPS * dt));
                displayedAngle = rotationAngle;
            } else if (rotationSettling) {
                const difference = rotationAngle - displayedAngle;
                const step = ROTATE_SPEED_DPS * ROTATE_SETTLE_FACTOR * dt;
                displayedAngle += Math.sign(difference) * Math.min(Math.abs(difference), step);
            } else {
                displayedAngle += (rotationAngle - displayedAngle) * (1 - Math.exp(-elapsed / 45));
            }
            if (Math.abs(rotationAngle - displayedAngle) < 0.01) displayedAngle = rotationAngle;
            if (flipStartedAt !== null && time - flipStartedAt >= FLIP_ANIMATION_MS) flipStartedAt = null;
            renderRotation();
            if (rotationKey !== null || displayedAngle !== rotationAngle || flipStartedAt !== null) animationFrame = requestAnimationFrame(animateRotation);
            else { lastFrameAt = null; rotationSettling = false; }
        }

        function scheduleRotation() {
            if (animationFrame === null) animationFrame = requestAnimationFrame(animateRotation);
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
            if (!isTanMovable(active)) active = nextMovableTan(active);
            if (!playing()) clearRotationPreview();
            if (!playing() || !calibrated || calibrating) hideCursor();
            for (let i = 0; i < 7; i++) {
                const piece = document.getElementById("piece" + i);
                if (piece) piece.setAttribute("stroke", isTanMovable(i) && i === active && calibrated && !calibrating ? "#17647d" : "#E9E9E9");
            }
            selection.textContent = playing() && calibrated ? "Selected piece: " + (active + 1) +
                (movableTans.length === 7 ? " / 7" : " (" + (movableTans.indexOf(active) + 1) + " / " + movableTans.length + " movable)") : "";
            highlightMotionTarget(active);
        }

        function settleRotation() {
            if (!playing()) return;
            const piece = gameOutline[active], center = piece.center();
            const steps = Math.round(rotationAngle / 45);
            piece.orientation = ((piece.orientation + steps) % numOrientations + numOrientations) % numOrientations;
            piece.anchor.subtract(center).rotate(steps * 45).add(center);
            if (steps !== 0) rotations++;
            // Keep the same visible pose when committing exact 45-degree geometry.
            displayedAngle -= steps * 45;
            rotationAngle = 0;
            rotationSettling = true;
            renderRotation();
            scheduleRotation();
            // Rotation changes the anchor. Continue dragging from this committed pose.
            if (startAnchor) {
                startAnchor = piece.anchor.dup();
                startPosition = lastPosition;
            }
        }

        function finish() {
            startPosition = null;
            startAnchor = null;
            if (!playing()) return;
            settleRotation();
            // Reuse exact snapping and victory checks; do not synthesize mouse clicks.
            currentTan = active;
            snapped[active] = false;
            snapToClosePoints();
            renderRotation();
            scheduleRotation();
            currentTan = -1;
            checkSolved();
            highlight();
        }

        const actions = {
            cursor: updateCursor,
            hideCursor() { clearRotationPreview(); hideCursor(); },
            begin(position) {
                clearRotationPreview();
                const location = cursorPoint(position);
                let hit = -1;
                // Later polygons are drawn on top; test their actual shape, including edges.
                for (let i = 6; i >= 0; i--) {
                    if (!isTanMovable(i)) continue;
                    if (containsPoint(gameOutline[i].getPoints(), location) !== -1) {
                        hit = i;
                        break;
                    }
                }
                if (hit === -1) return false;
                active = hit;
                startPosition = position;
                lastPosition = position;
                startAnchor = gameOutline[active].anchor.dup();
                translations++;
                highlight();
                return true;
            },
            move(position) {
                lastPosition = position;
                const piece = gameOutline[active];
                const delta = point((position.x - startPosition.x) * 45, (position.y - startPosition.y) * 30);
                piece.anchor = startAnchor.dup().add(delta);
                clampPiece(displayedAngle);
                renderRotation();
            },
            rebaseMove(position) {
                lastPosition = startPosition = position;
                startAnchor = gameOutline[active].anchor.dup();
            },
            isRotationSettling() { return rotationSettling || displayedAngle !== rotationAngle; },
            rotate(angle) {
                // Do not interrupt the residual settling animation with repeated idle samples.
                if (angle === 0 && rotationSettling) return true;
                // Wrist rotation belongs to the piece under the cursor that was
                // successfully picked up by begin(); never rotate the default selection.
                if (!startAnchor || !playing()) return false;
                rotationSettling = false;
                rotationAngle = angle;
                scheduleRotation();
                return true;
            },
            flip() {
                const piece = gameOutline[active];
                if (piece.tanType !== 4 && piece.tanType !== 5) return false;
                // Defer victory checks until release, while the rotation preview is active.
                piece.anchor.add(FlipDirections[5 - piece.tanType][piece.orientation]);
                piece.tanType = piece.tanType === 4 ? 5 : 4;
                piece.orientation = piece.orientation === 0 ? 0 : 8 - piece.orientation;
                if (startAnchor) {
                    startAnchor = piece.anchor.dup();
                    startPosition = lastPosition;
                }
                flipStartedAt = performance.now();
                renderRotation();
                scheduleRotation();
                return true;
            },
            finish,
            settleRotation
        };

        function releaseKeyboardRotation() {
            if (rotationKey === null) return;
            // A quick tap rotates one Tangram step; a held key snaps to the nearest 45 degrees.
            if (performance.now() - rotationKeyStartedAt < ROTATE_TAP_MS && Math.round(rotationAngle / 45) === 0) {
                rotationAngle = rotationKey === "r" ? 45 : -45;
            }
            rotationKey = rotationKeyStartedAt = null;
            input.lastSample = null;
            finish();
        }

        window.addEventListener("keydown", event => {
            const key = event.key.toLowerCase();
            if ((key !== "r" && key !== "e") || event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
            if (event.target && (/^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName) || event.target.isContentEditable)) return;
            if (!playing() || currentTan !== -1 || input.gripping || rotationKey !== null || rotationSettling ||
                (connected && !calibrated)) return;
            event.preventDefault();
            input.cancel();
            rotationKey = key;
            rotationKeyStartedAt = lastFrameAt = performance.now();
            scheduleRotation();
        });
        window.addEventListener("keyup", event => {
            if (event.key.toLowerCase() === rotationKey) releaseKeyboardRotation();
        });
        window.addEventListener("blur", releaseKeyboardRotation);

        function requestCalibration() {
            window.dispatchEvent(new CustomEvent('tangram-motion-break'));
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
            calibrationSqueezeStart = lastCalibrationTap = null;
            calibrationNeedsRelease = false;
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
            let sample, raw;
            try { raw = JSON.parse(event.data); sample = window.RehaPianoInput.parse(raw); }
            catch (error) { return; }
            if (!sample) return;
            const selectedHand = config.USE_LEFT_HAND ? 'left' : 'right';
            if ((raw.hand === 'left' || raw.hand === 'right') && raw.hand !== selectedHand) return;
            const now = performance.now();
            const fingersPressed = input.allPressed(sample);
            if (!calibrating) {
                if (fingersPressed && calibrationSqueezeStart === null) calibrationSqueezeStart = now;
                if (!fingersPressed && calibrationSqueezeStart !== null) {
                    const duration = now - calibrationSqueezeStart;
                    calibrationSqueezeStart = null;
                    if (duration >= 50 && duration <= 500) {
                        if (lastCalibrationTap !== null && now - lastCalibrationTap <= 700) {
                            input.cancel();
                            calibrating = true;
                            calibrated = false;
                            calibrationNeedsRelease = true;
                            calibrationStart = null;
                            lastCalibrationTap = null;
                            progress.textContent = "Calibration mode: release your fingers, then hold all five for 1.3 seconds.";
                            highlight();
                        } else lastCalibrationTap = now;
                    }
                }
            }
            // A gap can end between watchdog ticks; it must not count as a continuous grip.
            if (lastSampleAt !== null && now - lastSampleAt > SAMPLE_TIMEOUT_MS) {
                window.dispatchEvent(new CustomEvent('tangram-motion-break'));
                input.cancel();
                calibrationStart = null;
            }
            lastSampleAt = now;
            window.dispatchEvent(new CustomEvent("imu-sample", { detail: sample }));
            if (calibrating) {
                if (calibrationNeedsRelease) {
                    if (!fingersPressed) {
                        calibrationNeedsRelease = false;
                        progress.textContent = "Calibration mode: hold all five fingers for 1.3 seconds.";
                    }
                    return;
                }
                if (fingersPressed) {
                    if (calibrationStart === null) calibrationStart = now;
                    const elapsed = now - calibrationStart;
                    progress.textContent = "Calibration: " + Math.min(100, Math.floor(elapsed / 13)) + "%";
                    if (elapsed >= 1300) {
                        const imu = sample.imu;
                        if (imu.quatW !== undefined) controller.calibrateNeutral(
                            { w: imu.quatW, x: imu.quatX, y: imu.quatY, z: imu.quatZ },
                            [imu.gravX, imu.gravY, imu.gravZ]);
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
            if (rotationKey !== null) return;
            if (calibrated && playing() && currentTan === -1) {
                const clock = Number.isFinite(raw.sys_mono) ? 'sys_mono' : Number.isFinite(raw.ts) ? 'ts' : 'arrival';
                window.dispatchEvent(new CustomEvent('tangram-motion-sample', { detail: {
                    sample, hand: selectedHand, time: clock === 'arrival' ? now / 1000 : raw[clock],
                    clock, device: raw.port || ''
                } }));
            }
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
            clearRotationPreview();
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
            input.cancel();
            clearTimeout(reconnectTimer);
            if (socket) socket.close();
        });
        window.addEventListener("pageshow", () => {
            if (suspended) { suspended = false; connect(); }
        });
        setInterval(() => {
            if (connected && lastSampleAt !== null && performance.now() - lastSampleAt > SAMPLE_TIMEOUT_MS) {
                window.dispatchEvent(new CustomEvent('tangram-motion-break'));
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
