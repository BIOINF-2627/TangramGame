/* Grip/hold, double-tap and continuous wrist rotation for RehaPiano. */
(function () {
    "use strict";
    // Flip gesture from improved PentominoGame, using the sensor's diagonal X/Y axis.
    const FLIP_STEP_DEG = 70, FLIP_DEADZONE_DPS = 50, FLIP_DOMINANCE = 1.6, FLIP_IDLE_RESET_MS = 400;

    class RehaPianoInput {
        constructor(controller, actions, config) {
            this.controller = controller;
            this.actions = actions;
            this.config = config;
            this.reset();
        }

        reset() {
            this.cancel();
            this.waitForRelease = true;
            this.lastSample = null;
            this.lastGesture = -Infinity;
        }

        cancel() {
            if (this.moving || this.transformed) this.actions.finish();
            if (this.actions.hideCursor) this.actions.hideCursor();
            this.gripping = false;
            this.moving = false;
            this.moveAttempted = false;
            this.transformed = false;
            this.rotationDegrees = 0;
            this.previousRotationRate = 0;
            this.rotationActiveAt = null;
            this.flipDegrees = 0;
            this.flipActiveAt = null;
            this.tapAt = null;
            this.waitForRelease = true;
        }

        static parse(payload) {
            if (!payload || (payload.kind !== "sample" && !payload.adc) ||
                !Array.isArray(payload.adc) || payload.adc.length < 6 ||
                !payload.adc.slice(1, 6).every(Number.isFinite) ||
                !payload.imu || typeof payload.imu !== "object") return null;
            const fields = ["pitch", "roll", "yaw", "gyroX", "gyroY", "gyroZ",
                "linAccX", "linAccY", "linAccZ", "quatW", "quatX", "quatY", "quatZ"];
            const imu = {};
            for (const key of fields) {
                if (payload.imu[key] !== undefined) {
                    if (!Number.isFinite(payload.imu[key])) return null;
                    imu[key] = payload.imu[key];
                }
            }
            const quaternion = [imu.quatW, imu.quatX, imu.quatY, imu.quatZ];
            const hasQuaternion = quaternion.every(Number.isFinite);
            if (imu.quatW !== undefined && (!hasQuaternion || Math.hypot(...quaternion) < 0.0001)) return null;
            if (!hasQuaternion && !(Number.isFinite(imu.pitch) && Number.isFinite(imu.roll))) return null;
            if (hasQuaternion) {
                const length = Math.hypot(...quaternion);
                [imu.quatW, imu.quatX, imu.quatY, imu.quatZ] = quaternion.map(v => v / length);
            }
            return { adc: payload.adc.slice(), imu };
        }

        allPressed(sample) {
            return sample.adc.slice(1, 6).every(value =>
                Math.abs(value) > this.config.TENSOMETER_RAW_THRESHOLD ||
                Math.abs(value) / 128 > this.config.TENSOMETER_NORM_THRESHOLD);
        }

        update(sample, now, ready) {
            const dt = this.lastSample === null ? 0 : Math.max(0, (now - this.lastSample) / 1000);
            this.lastSample = now;
            const out = this.controller.update({ ...sample, ts: now }, dt);
            const grip = this.allPressed(sample);
            // Integrate angular velocity, so slow and fast turns through the same angle match.
            const imu = this.controller.normalize(sample.imu);
            const rawRotationRate = imu.gyroZ_dps;
            const rotationRate = Math.abs(rawRotationRate) >= 1 ? rawRotationRate : 0;
            if (!ready) {
                this.cancel();
                return;
            }
            if (this.waitForRelease) {
                if (grip) return;
                this.waitForRelease = false;
            }
            // Match improved PentominoGame: invert right-hand X and left-hand Y.
            const position = {
                x: this.config.USE_LEFT_HAND ? out.posNorm.x : -out.posNorm.x,
                y: this.config.USE_LEFT_HAND ? -out.posNorm.y : out.posNorm.y
            };
            if (this.actions.cursor) this.actions.cursor(position, grip);
            if (grip && !this.gripping) {
                this.gripping = true;
                this.gripAt = now;
                this.gripPosition = position;
                this.transformed = false;
                this.flipDirection = 0;
                this.flipDegrees = 0;
                this.flipActiveAt = null;
                this.moveAttempted = false;
                this.rotationDegrees = 0;
                this.previousRotationRate = rotationRate;
                this.rotationActiveAt = rotationRate !== 0 ? now : null;
            } else if (this.gripping) {
                this.rotationDegrees += (this.previousRotationRate + rotationRate) * 0.5 * dt;
                this.previousRotationRate = rotationRate;
                if (rotationRate !== 0) this.rotationActiveAt = now;
            }
            if (!grip && this.gripping) {
                const duration = now - this.gripAt;
                if (this.moving || this.transformed) {
                    if (this.transformed || Math.abs(this.rotationDegrees) > 0.01) this.actions.rotate(this.rotationDegrees);
                    this.actions.finish();
                    this.tapAt = null;
                } else if (duration < 200) {
                    const distance = Math.abs(position.x - this.gripPosition.x) + Math.abs(position.y - this.gripPosition.y);
                    if (this.tapAt !== null && now - this.tapAt <= 1000 &&
                        (distance <= 2 / (this.controller.gridSize - 1) || now - this.tapAt <= 300)) {
                        this.actions.next();
                        this.tapAt = null;
                    } else this.tapAt = now;
                } else this.tapAt = null;
                this.gripping = false;
                this.moving = false;
                this.transformed = false;
                return;
            }
            if (!grip) return;

            if (now - this.gripAt > 200) {
                if (!this.moveAttempted) {
                    this.moveAttempted = true;
                    this.moving = this.actions.begin(this.gripPosition) !== false;
                    this.tapAt = null;
                }
                if (this.moving) this.actions.move(position);
                if (Math.abs(this.rotationDegrees) > 0.01 && this.actions.rotate(this.rotationDegrees) !== false) {
                    this.transformed = true;
                    this.tapAt = null;
                } else if (this.transformed) {
                    // Returning the wrist to its starting angle also updates the preview.
                    this.actions.rotate(this.rotationDegrees);
                }
                // Ported from PentominoGame's wrist rotation: settle after a 700 ms pause.
                // Keep the current drag alive; only restart the rotation accumulator.
                if (this.rotationActiveAt !== null && now - this.rotationActiveAt > 700 &&
                    Math.abs(this.rotationDegrees) > 0.01 && this.actions.settleRotation) {
                    this.actions.settleRotation();
                    this.rotationDegrees = 0;
                    this.previousRotationRate = 0;
                    this.rotationActiveAt = null;
                }
            }
            const flipRate = (imu.gyroY_dps - imu.gyroX_dps) / Math.SQRT2;
            const perpendicularRate = (imu.gyroY_dps + imu.gyroX_dps) / Math.SQRT2;
            const flipDominant = Math.abs(flipRate) > FLIP_DOMINANCE * Math.abs(perpendicularRate) &&
                Math.abs(flipRate) > FLIP_DOMINANCE * Math.abs(rawRotationRate);
            if (Math.abs(this.rotationDegrees) >= 20) {
                this.flipDegrees = 0;
                this.flipActiveAt = null;
            } else if (flipDominant && Math.abs(flipRate) > FLIP_DEADZONE_DPS) {
                if (this.flipDegrees !== 0 && Math.sign(flipRate) !== Math.sign(this.flipDegrees)) this.flipDegrees = 0;
                this.flipDegrees += flipRate * (now === this.gripAt ? 0 : Math.min(dt, 0.1));
                this.flipActiveAt = now;
            } else if (this.flipActiveAt !== null && now - this.flipActiveAt > FLIP_IDLE_RESET_MS) {
                this.flipDegrees = 0;
            }
            if (now - this.gripAt > 200 && now - this.lastGesture >= 800 && Math.abs(this.flipDegrees) >= FLIP_STEP_DEG) {
                const direction = Math.sign(this.flipDegrees);
                this.flipDegrees = 0;
                // Returning the wrist after a flip must not mirror the piece back.
                if ((!this.flipDirection || this.flipDirection === direction) && this.actions.flip()) {
                    this.controller.consumeGyroX();
                    this.flipDirection = direction;
                    this.lastGesture = now;
                    this.transformed = true;
                    this.tapAt = null;
                }
            }
        }
    }

    window.RehaPianoInput = RehaPianoInput;
})();
