/* Grip/hold, double-tap and gyro mapping adapted from rehapiano-game's PentominoGame. */
(function () {
    "use strict";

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
            const dt = this.lastSample === null ? 0.02 : Math.max(0.001, (now - this.lastSample) / 1000);
            this.lastSample = now;
            const out = this.controller.update({ ...sample, ts: now }, dt);
            const grip = this.allPressed(sample);
            if (!ready) {
                this.cancel();
                return;
            }
            if (this.waitForRelease) {
                if (grip) return;
                this.waitForRelease = false;
            }
            const position = { x: out.posNorm.x, y: this.config.USE_LEFT_HAND ? -out.posNorm.y : out.posNorm.y };
            if (this.actions.cursor) this.actions.cursor(position, grip);
            if (grip && !this.gripping) {
                this.gripping = true;
                this.gripAt = now;
                this.gripPosition = position;
                this.transformed = false;
                this.flipDirection = 0;
                this.moveAttempted = false;
            }
            if (!grip && this.gripping) {
                const duration = now - this.gripAt;
                if (this.moving || this.transformed) {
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

            const gyro = out.gyro;
            const rotationDominant = Math.abs(gyro.z) > Math.abs(gyro.x);
            if (now - this.lastGesture >= 800) {
                let performed = false;
                if (rotationDominant && gyro.z > 20 && out.gyroZWasReleased) {
                    performed = this.actions.rotate();
                    if (performed) this.controller.consumeGyroZ();
                } else if (!rotationDominant && Math.abs(gyro.x) > 22 && out.gyroXWasReleased &&
                    (!this.flipDirection || this.flipDirection === Math.sign(gyro.x))) {
                    performed = this.actions.flip();
                    if (performed) {
                        this.controller.consumeGyroX();
                        this.flipDirection = Math.sign(gyro.x);
                    }
                }
                if (performed) {
                    this.lastGesture = now;
                    this.transformed = true;
                    this.tapAt = null;
                }
            }
            // As in Pentomino, a rotation/flip locks translation until the grip is released.
            if (!this.transformed && now - this.gripAt > 200) {
                if (!this.moveAttempted) {
                    this.moveAttempted = true;
                    this.moving = this.actions.begin(this.gripPosition) !== false;
                    this.tapAt = null;
                }
                if (this.moving) this.actions.move(position);
            }
        }
    }

    window.RehaPianoInput = RehaPianoInput;
})();
