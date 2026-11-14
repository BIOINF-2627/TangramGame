/* Cursor-based grip/hold and continuous wrist rotation for RehaPiano. */
(function () {
    "use strict";
    // Flip gesture from improved PentominoGame, using the sensor's diagonal X/Y axis.
    const FLIP_STEP_DEG = 70, FLIP_DEADZONE_DPS = 50, FLIP_DOMINANCE = 1.6, FLIP_IDLE_RESET_MS = 400;
    const ROTATION_DEFAULTS = { ROTATION_START_DPS: 20, ROTATION_STOP_DPS: 8,
        ROTATION_CONFIRM_MS: 80, ROTATION_DOMINANCE: 1.5 };

    class RehaPianoInput {
        constructor(controller, actions, config) {
            this.controller = controller;
            this.actions = actions;
            this.config = config;
            this.rotationConfig = {};
            for (const [key, fallback] of Object.entries(ROTATION_DEFAULTS)) {
                this.rotationConfig[key] = Number.isFinite(config[key]) && config[key] > 0 ? config[key] : fallback;
            }
            this.rotationConfig.ROTATION_STOP_DPS = Math.min(this.rotationConfig.ROTATION_STOP_DPS,
                this.rotationConfig.ROTATION_START_DPS);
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
            this.rotationCandidateAt = null;
            this.rotationCandidateDegrees = 0;
            this.cursorPosition = null;
            this.cursorOffset = { x: 0, y: 0 };
            this.lastAutoRecenter = -Infinity;
            this.flipDegrees = 0;
            this.flipActiveAt = null;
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
            // Gravity is optional: incomplete/invalid vectors must not discard
            // otherwise valid quaternion or legacy Euler samples.
            const gravity = [payload.imu.gravX, payload.imu.gravY, payload.imu.gravZ];
            if (gravity.every(Number.isFinite)) {
                [imu.gravX, imu.gravY, imu.gravZ] = gravity;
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
            const sensitivity = this.config.TENSOMETER_SENSITIVITY || 1;
            return sample.adc.slice(1, 6).every(value =>
                Math.abs(value) > this.config.TENSOMETER_RAW_THRESHOLD / sensitivity ||
                Math.abs(value) / 128 > this.config.TENSOMETER_NORM_THRESHOLD / sensitivity);
        }

        updateRotation(imu, now, dt, grip) {
            const settings = this.rotationConfig;
            const rate = Math.abs(imu.gyroZ_dps) >= settings.ROTATION_STOP_DPS ? imu.gyroZ_dps : 0;
            if (this.rotationActiveAt !== null) {
                this.rotationDegrees += (this.previousRotationRate + rate) * 0.5 * dt;
                this.previousRotationRate = rate;
                if (rate !== 0) this.rotationActiveAt = now;
                return;
            }
            // Ordinary X/Y tilt and incidental Z noise must remain translation gestures.
            const deliberate = grip && Math.abs(rate) >= settings.ROTATION_START_DPS &&
                Math.abs(rate) >= settings.ROTATION_DOMINANCE * Math.hypot(imu.gyroX_dps, imu.gyroY_dps);
            if (!deliberate) {
                this.rotationCandidateAt = null;
                this.rotationCandidateDegrees = 0;
                this.previousRotationRate = 0;
                return;
            }
            if (this.rotationCandidateAt === null || Math.sign(rate) !== Math.sign(this.previousRotationRate)) {
                this.rotationCandidateAt = now;
                this.rotationCandidateDegrees = 0;
            } else {
                this.rotationCandidateDegrees += (this.previousRotationRate + rate) * 0.5 * dt;
            }
            this.previousRotationRate = rate;
            if (now - this.rotationCandidateAt >= settings.ROTATION_CONFIRM_MS) {
                this.rotationDegrees = this.rotationCandidateDegrees;
                this.rotationActiveAt = now;
                this.rotationCandidateAt = null;
            }
        }

        update(sample, now, ready) {
            const dt = this.lastSample === null ? 0 : Math.max(0, (now - this.lastSample) / 1000);
            this.lastSample = now;
            const out = this.controller.update({ ...sample, ts: now }, dt);
            const grip = this.allPressed(sample);
            const imu = this.controller.normalize(sample.imu);
            const rawRotationRate = imu.gyroZ_dps;
            if (!ready) {
                this.cancel();
                return;
            }
            if (this.waitForRelease) {
                if (grip) return;
                this.waitForRelease = false;
            }
            // Quaternion tilt is already expressed in the gravity-aligned
            // screen frame; the old right-hand X mirror would reverse it again.
            // Keep that mirror only for the legacy device-axis Euler fallback.
            const mirrorLegacyX = !this.config.USE_LEFT_HAND && !imu.quat;
            // SVG Y increases downward. Gravity-aligned vertical input needs
            // this conversion for both hands, not just the left glove.
            const invertY = this.config.USE_LEFT_HAND || !!imu.quat;
            const rawPosition = {
                x: mirrorLegacyX ? -out.posNorm.x : out.posNorm.x,
                y: invertY ? -out.posNorm.y : out.posNorm.y
            };
            const startingGrip = grip && !this.gripping;
            if (startingGrip) {
                this.gripping = true;
                this.gripAt = now;
                this.transformed = false;
                this.flipDirection = 0;
                this.flipDegrees = 0;
                this.flipActiveAt = null;
                this.moveAttempted = false;
                this.rotationDegrees = 0;
                this.previousRotationRate = 0;
                this.rotationActiveAt = null;
                this.rotationCandidateAt = null;
                this.rotationCandidateDegrees = 0;
            }
            if (this.gripping) this.updateRotation(imu, now, startingGrip ? 0 : dt, grip);
            // Freeze both cursor and piece from the first above-threshold sample,
            // including confirmation, the wrist pause and the settling animation.
            const rotating = this.rotationCandidateAt !== null || this.rotationActiveAt !== null ||
                !!(this.actions.isRotationSettling && this.actions.isRotationSettling());
            if (rotating && this.cursorPosition) {
                this.cursorOffset = { x: this.cursorPosition.x - rawPosition.x,
                    y: this.cursorPosition.y - rawPosition.y };
            }
            const position = rotating && this.cursorPosition ? { ...this.cursorPosition } : {
                x: Math.max(-1, Math.min(1, rawPosition.x + this.cursorOffset.x)),
                y: Math.max(-1, Math.min(1, rawPosition.y + this.cursorOffset.y))
            };
            this.cursorPosition = position;
            // If the absolute tilt mapping saturates while dragging, make the
            // current wrist pose the new neutral without moving the cursor or piece.
            if (grip && !rotating && now - this.lastAutoRecenter > 1200 &&
                Math.max(Math.abs(rawPosition.x), Math.abs(rawPosition.y)) > 0.92 &&
                this.controller.recenterNeutral(sample.imu)) {
                this.cursorOffset = { x: position.x, y: position.y };
                this.lastAutoRecenter = now;
                if (this.actions.rebaseMove && this.moving) this.actions.rebaseMove(position);
            }
            if (startingGrip) this.gripPosition = position;
            if (this.actions.cursor) this.actions.cursor(position, grip);
            if (!grip && this.gripping) {
                if (this.moving || this.transformed) {
                    if (this.transformed || Math.abs(this.rotationDegrees) > 0.01) this.actions.rotate(this.rotationDegrees);
                    this.actions.finish();
                }
                this.gripping = false;
                this.moving = false;
                this.transformed = false;
                this.rotationActiveAt = this.rotationCandidateAt = null;
                this.rotationDegrees = this.previousRotationRate = 0;
                return;
            }
            if (!grip) return;

            if (now - this.gripAt > 200) {
                if (!this.moveAttempted) {
                    this.moveAttempted = true;
                    this.moving = this.actions.begin(this.gripPosition) !== false;
                }
                if (this.moving) {
                    if (rotating) {
                        // Discard tilt changes during rotation so dragging resumes without a jump.
                        if (this.actions.rebaseMove) this.actions.rebaseMove(position);
                    } else this.actions.move(position);
                }
                if (Math.abs(this.rotationDegrees) > 0.01 && this.actions.rotate(this.rotationDegrees) !== false) {
                    this.transformed = true;
                } else if (this.transformed) {
                    // Returning the wrist to its starting angle also updates the preview.
                    this.actions.rotate(this.rotationDegrees);
                }
                // Ported from PentominoGame's wrist rotation: settle after a 700 ms pause.
                // Keep the current drag alive and unlock movement after the preview settles.
                if (this.rotationActiveAt !== null && now - this.rotationActiveAt > 700) {
                    if (Math.abs(this.rotationDegrees) > 0.01 && this.actions.settleRotation) {
                        this.actions.settleRotation();
                    }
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
                }
            }
        }
    }

    window.RehaPianoInput = RehaPianoInput;
})();
