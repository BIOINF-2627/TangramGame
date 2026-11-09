// Ported from rehapiano-game/src/utils/imuController.ts; no build step required.
(function () {
function ema(prev, cur, alpha) {
    return prev + alpha * (cur - prev);
}
function softDeadzone(value, threshold) {
    // Continuous at zero and at the noise threshold: small tilts never jump
    // from zero to a full-sized displacement as they did with a hard cutoff.
    if (threshold <= 0) return value;
    return value * Math.abs(value) / (Math.abs(value) + threshold);
}
function quatConjugate(q) {
    return { w: q.w, x: -q.x, y: -q.y, z: -q.z };
}
function quatMultiply(a, b) {
    return {
        w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
        x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
        y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
        z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    };
}
function rotateVecByQuat(q, v) {
    const qv = { w: 0, x: v[0], y: v[1], z: v[2] };
    const tmp = quatMultiply(q, qv);
    const res = quatMultiply(tmp, quatConjugate(q));
    return [res.x, res.y, res.z];
}
function unitVector(values) {
    if (!Array.isArray(values) || values.length !== 3 || !values.every(Number.isFinite)) return null;
    const length = Math.hypot(...values);
    return length > 1e-6 ? values.map(value => value / length) : null;
}
class SingleIMUController {
    constructor() {
        this.fPitch = 0;
        this.fRoll = 0;
        this.fGyroX = 0;
        this.fGyroY = 0;
        this.fGyroZ = 0;
        this.lpLinAccX = 0;
        this.lpLinAccY = 0;
        this.posX = 0; // normalized -1..1
        this.posY = 0;
        // === Plynulá interpolácia grid pozície ===
        this.targetGridX = 0;
        this.targetGridY = 0;
        this.smoothGridX = 0;
        this.smoothGridY = 0;
        this.lastEmittedGridX = -1;
        this.lastEmittedGridY = -1;
        this.gridSmoothAlpha = 0.12; // Nižšia hodnota = plynulejší pohyb (0.08-0.2)
        this.gridChangeThreshold = 0.55; // Hysterézia - musí byť bližšie ako táto hodnota
        // === Gyro hysterézia pre lepšiu separáciu akcií ===
        this.gyroZWasReleased = true;
        this.gyroXWasReleased = true;
        this.gyroYWasReleased = true;
        this.gyroZReleasedAt = 0; // Kedy začal byť gyroskop pod thresholdom
        this.gyroXReleasedAt = 0;
        this.gyroYReleasedAt = 0;
        this.gyroReleaseThreshold = 8; // °/s - gyroskop musí klesnúť pod túto hodnotu
        this.gyroReleaseTimeMs = 500; // ms - ako dlho musí byť pod thresholdom
        // quaternion calibration: neutral pose
        this.qNeutralInv = null;
        // Screen-down in the neutral palm plane. A phone-like wrist turn must
        // not rotate these reference axes along with the current sensor axes.
        this.screenDown = [-1, 0];
        // tuning
        this.alphaOrient = 0.18;
        this.deadzoneDeg = 3;
        this.maxTiltDeg = 25;
        this.maxSpeed = 1.0;
        this.gridSize = 20;
        this.precisionScale = 1.5;
        this.lpAlphaHP = 0.18;
        this.posAlpha = 0.28;
        this.tiltClamp = 0.8;
        this.tiltGain = 1.35;
        this.tiltDeadzone = 0.05;
        this.lastGestureTs = 0;
        this.gestureCooldownMs = 300;
        this.pickThreshold = 0.4;
        this.releaseThreshold = 0.25;
        this.gripActive = false;
    }
    calibrateNeutral(qCurrent, gravity) {
        const length = Math.hypot(qCurrent.w, qCurrent.x, qCurrent.y, qCurrent.z);
        if (!Number.isFinite(length) || length < 1e-6) return;
        const q = { w: qCurrent.w / length, x: qCurrent.x / length,
            y: qCurrent.y / length, z: qCurrent.z / length };
        this.qNeutralInv = quatConjugate(q);
        // gravX/Y/Z are gravity in device coordinates. If not supplied, the
        // orientation quaternion gives the same direction (world gravity +Z).
        const down = unitVector(gravity) || rotateVecByQuat(this.qNeutralInv, [0, 0, 1]);
        const projectedLength = Math.hypot(down[0], down[1]);
        // Near a face-up/down palm, gravity has no reliable direction in its
        // plane. Keep deterministic legacy axes rather than amplify tiny noise.
        this.screenDown = projectedLength > 0.15 ?
            [down[0] / projectedLength, down[1] / projectedLength] : [-1, 0];
    }
    recenterNeutral(raw) {
        if (!raw || ![raw.quatW, raw.quatX, raw.quatY, raw.quatZ].every(Number.isFinite)) return false;
        this.calibrateNeutral({ w: raw.quatW, x: raw.quatX, y: raw.quatY, z: raw.quatZ },
            [raw.gravX, raw.gravY, raw.gravZ]);
        this.posX = 0;
        this.posY = 0;
        return true;
    }
    normalize(raw) {
        var _a, _b, _c, _d, _e, _f, _g, _h, _j, _k, _l, _m, _o;
        return {
            pitchDeg: ((_a = raw.pitch) !== null && _a !== void 0 ? _a : 0) / 16,
            rollDeg: ((_b = raw.roll) !== null && _b !== void 0 ? _b : 0) / 16,
            yawDeg: ((_c = raw.yaw) !== null && _c !== void 0 ? _c : 0) / 16,
            // The live streamer already sends gyro in degrees/second (as in improved PentominoGame).
            gyroX_dps: ((_d = raw.gyroX) !== null && _d !== void 0 ? _d : 0),
            gyroY_dps: ((_e = raw.gyroY) !== null && _e !== void 0 ? _e : 0),
            gyroZ_dps: ((_f = raw.gyroZ) !== null && _f !== void 0 ? _f : 0),
            linAccX: ((_g = raw.linAccX) !== null && _g !== void 0 ? _g : 0) / 100,
            linAccY: ((_h = raw.linAccY) !== null && _h !== void 0 ? _h : 0) / 100,
            linAccZ: ((_j = raw.linAccZ) !== null && _j !== void 0 ? _j : 0) / 100,
            quat: raw.quatW !== undefined ? {
                w: (_k = raw.quatW) !== null && _k !== void 0 ? _k : 0,
                x: (_l = raw.quatX) !== null && _l !== void 0 ? _l : 0,
                y: (_m = raw.quatY) !== null && _m !== void 0 ? _m : 0,
                z: (_o = raw.quatZ) !== null && _o !== void 0 ? _o : 0,
            } : undefined
        };
    }
    update(sample, dtSec) {
        var _a;
        const t = (_a = sample.ts) !== null && _a !== void 0 ? _a : performance.now();
        const imu = this.normalize(sample.imu);
        this.fPitch = ema(this.fPitch, imu.pitchDeg, this.alphaOrient);
        this.fRoll = ema(this.fRoll, imu.rollDeg, this.alphaOrient);
        this.fGyroX = ema(this.fGyroX, imu.gyroX_dps, 0.12);
        this.fGyroY = ema(this.fGyroY, imu.gyroY_dps, 0.12);
        this.fGyroZ = ema(this.fGyroZ, imu.gyroZ_dps, 0.12);
        // HP on linAcc
        const aX = imu.linAccX;
        const aY = imu.linAccY;
        this.lpLinAccX = ema(this.lpLinAccX, aX, this.lpAlphaHP);
        this.lpLinAccY = ema(this.lpLinAccY, aY, this.lpAlphaHP);
        const hpX = aX - this.lpLinAccX;
        const hpY = aY - this.lpLinAccY;
        const adcNorm = (val) => Math.abs(val) / 128;
        const fingers = (sample.adc || []).slice(1, 5);
        const maxGrip = fingers.length ? Math.max(...fingers.map(adcNorm)) : 0;
        if (!this.gripActive && maxGrip > this.pickThreshold)
            this.gripActive = true;
        else if (this.gripActive && maxGrip < this.releaseThreshold)
            this.gripActive = false;
        const precision = this.gripActive ? this.precisionScale : 1.0;
        // Quaternion mapovanie kurzora
        let nx = 0, ny = 0;
        if (imu.quat && imu.quat.w !== undefined) {
            let q = imu.quat;
            if (this.qNeutralInv) {
                q = quatMultiply(this.qNeutralInv, q);
            }
            // Track the palm normal in the FIXED neutral frame, rather than
            // expressing an up vector in the moving device frame. Rotating the
            // glove like a phone (local Z) leaves its normal unchanged, even
            // when that turn follows a tilt. Project onto gravity-aligned axes
            // captured at calibration so portrait/landscape never swap X/Y.
            const normal = rotateVecByQuat(q, [0, 0, 1]);
            const [downX, downY] = this.screenDown;
            const dz = this.tiltDeadzone;
            const upX = softDeadzone(-downY * normal[0] + downX * normal[1], dz);
            const upY = softDeadzone(downX * normal[0] + downY * normal[1], dz);
            // Clamp and shape: scale by tiltClamp (smaller -> more sensitive), then tanh with tiltGain
            const sx = upX / this.tiltClamp;
            const sy = upY / this.tiltClamp;
            const shapedX = Math.tanh(this.tiltGain * sx);
            const shapedY = Math.tanh(this.tiltGain * sy);
            nx = shapedX * precision;
            ny = shapedY * precision;
        }
        else {
            // Fallback: use pitch/roll (Euler-based) if no quat
            const pitch = softDeadzone(this.fPitch, this.deadzoneDeg);
            const roll = softDeadzone(this.fRoll, this.deadzoneDeg);
            const normTilt = (v) => {
                const c = Math.max(-1, Math.min(1, v / this.maxTiltDeg));
                return Math.sign(c) * Math.pow(Math.abs(c), 3);
            };
            nx = normTilt(roll) * precision;
            ny = normTilt(pitch) * precision;
        }
        // Smoothly move pos towards target normalized tilt
        this.posX = ema(this.posX, nx, this.posAlpha);
        this.posY = ema(this.posY, ny, this.posAlpha);
        this.posX = Math.max(-1, Math.min(1, this.posX));
        this.posY = Math.max(-1, Math.min(1, this.posY));
        // === Aktualizuj hysteréziu gyroskopu s časovou podmienkou ===
        // Gyroskop musí byť pod thresholdom aspoň gyroReleaseTimeMs pred ďalšou akciou
        if (Math.abs(this.fGyroZ) < this.gyroReleaseThreshold) {
            // Začalo uvoľňovanie - zapiš čas ak ešte nebol
            if (this.gyroZReleasedAt === 0) {
                this.gyroZReleasedAt = t;
            }
            // Skontroluj či už prešiel dostatočne dlhý čas
            if (t - this.gyroZReleasedAt >= this.gyroReleaseTimeMs) {
                this.gyroZWasReleased = true;
            }
        }
        else {
            // Gyroskop je nad thresholdom - resetuj čas
            this.gyroZReleasedAt = 0;
        }
        if (Math.abs(this.fGyroX) < this.gyroReleaseThreshold) {
            if (this.gyroXReleasedAt === 0) {
                this.gyroXReleasedAt = t;
            }
            if (t - this.gyroXReleasedAt >= this.gyroReleaseTimeMs) {
                this.gyroXWasReleased = true;
            }
        }
        else {
            this.gyroXReleasedAt = 0;
        }
        // Gyro Y hysterézia (pre prepínanie blokov)
        if (Math.abs(this.fGyroY) < this.gyroReleaseThreshold) {
            if (this.gyroYReleasedAt === 0) {
                this.gyroYReleasedAt = t;
            }
            if (t - this.gyroYReleasedAt >= this.gyroReleaseTimeMs) {
                this.gyroYWasReleased = true;
            }
        }
        else {
            this.gyroYReleasedAt = 0;
        }
        let gesture = null;
        if (t - this.lastGestureTs > this.gestureCooldownMs) {
            if (hpX > 0.9) {
                gesture = 'flick-right';
                this.lastGestureTs = t;
            }
            else if (hpX < -0.9) {
                gesture = 'flick-left';
                this.lastGestureTs = t;
            }
            else if (hpY > 1.0) {
                gesture = 'flick-up';
                this.lastGestureTs = t;
            }
            else if (hpY < -1.0) {
                gesture = 'flick-down';
                this.lastGestureTs = t;
            }
        }
        // === Plynulá interpolácia grid pozície s hysteréziou ===
        const rawGridX = ((this.posX * 0.5) + 0.5) * (this.gridSize - 1);
        const rawGridY = ((this.posY * 0.5) + 0.5) * (this.gridSize - 1);
        this.targetGridX = Math.max(0, Math.min(this.gridSize - 1, rawGridX));
        this.targetGridY = Math.max(0, Math.min(this.gridSize - 1, rawGridY));
        // Plynulý prechod k cieľovej pozícii pomocou EMA
        this.smoothGridX = ema(this.smoothGridX, this.targetGridX, this.gridSmoothAlpha);
        this.smoothGridY = ema(this.smoothGridY, this.targetGridY, this.gridSmoothAlpha);
        // Hysterézia pre zmenu grid pozície - vyžaduj, aby smooth bol blízko novému cieľu
        let gx = this.lastEmittedGridX;
        let gy = this.lastEmittedGridY;
        if (this.lastEmittedGridX < 0) {
            // Prvá inicializácia
            gx = Math.round(this.smoothGridX);
            gy = Math.round(this.smoothGridY);
        }
        else {
            // Zmeň grid pozíciu iba ak smooth je dostatočne blízko novému cieľu
            const targetRoundedX = Math.round(this.targetGridX);
            const targetRoundedY = Math.round(this.targetGridY);
            if (targetRoundedX !== this.lastEmittedGridX) {
                const distToNewX = Math.abs(this.smoothGridX - targetRoundedX);
                if (distToNewX < this.gridChangeThreshold) {
                    gx = targetRoundedX;
                }
            }
            if (targetRoundedY !== this.lastEmittedGridY) {
                const distToNewY = Math.abs(this.smoothGridY - targetRoundedY);
                if (distToNewY < this.gridChangeThreshold) {
                    gy = targetRoundedY;
                }
            }
        }
        gx = Math.max(0, Math.min(this.gridSize - 1, gx));
        gy = Math.max(0, Math.min(this.gridSize - 1, gy));
        this.lastEmittedGridX = gx;
        this.lastEmittedGridY = gy;
        return {
            posNorm: { x: this.posX, y: this.posY },
            grid: { x: gx, y: gy },
            smoothGrid: { x: this.smoothGridX, y: this.smoothGridY },
            grip: this.gripActive,
            precision,
            gesture,
            rotateGesture: Math.abs(this.fGyroZ) > 150 ? (this.fGyroZ > 0 ? 'rotate-cw' : 'rotate-ccw') : null,
            // expose smoothed gyro rates for external mapping (deg/s)
            gyro: { x: this.fGyroX, y: this.fGyroY, z: this.fGyroZ },
            // === Nové: Flagy pre hysteréziu gyroskopu ===
            gyroZWasReleased: this.gyroZWasReleased,
            gyroXWasReleased: this.gyroXWasReleased,
            gyroYWasReleased: this.gyroYWasReleased,
            snap: this.gripActive ? { snapX: gx, snapY: gy } : null,
        };
    }
    // === Metódy na označenie, že gesto bolo vykonané ===
    consumeGyroZ() {
        this.gyroZWasReleased = false;
    }
    consumeGyroX() {
        this.gyroXWasReleased = false;
    }
    consumeGyroY() {
        this.gyroYWasReleased = false;
    }
    // === Reset pozície (volať pri zmene levelu) ===
    resetPosition(gridX, gridY) {
        const x = gridX !== null && gridX !== void 0 ? gridX : this.gridSize / 2;
        const y = gridY !== null && gridY !== void 0 ? gridY : this.gridSize / 2;
        this.smoothGridX = x;
        this.smoothGridY = y;
        this.targetGridX = x;
        this.targetGridY = y;
        this.lastEmittedGridX = Math.round(x);
        this.lastEmittedGridY = Math.round(y);
    }
    calibrateZero(pitchDeg, rollDeg) {
        this.fPitch = pitchDeg;
        this.fRoll = rollDeg;
    }
}
window.SingleIMUController = SingleIMUController;

})();
