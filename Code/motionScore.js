/* Browser implementation of the fitted recording-level RehaPiano motion index.
 * Numerical parity with weights_analysis/motion_model.py is tested separately. */
(function (root) {
    'use strict';
    const FEATURES = ['spectral_roughness', 'high_frequency_fraction'];
    const median = values => {
        const sorted = Array.from(values).sort((a, b) => a - b);
        const middle = Math.floor(sorted.length / 2);
        return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
    };

    function lowerBound(values, value, inclusive = false) {
        let low = 0, high = values.length;
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (values[middle] < value || (inclusive && values[middle] === value)) low = middle + 1;
            else high = middle;
        }
        return low;
    }

    function interpolate(x, y, value) {
        const right = lowerBound(x, value);
        if (right === 0) return y[0];
        if (right === x.length) return y[y.length - 1];
        const left = right - 1;
        return y[left] + (y[right] - y[left]) * (value - x[left]) / (x[right] - x[left]);
    }

    function fftMagnitude(values, size) {
        const real = new Float64Array(size), imaginary = new Float64Array(size);
        real.set(values);
        for (let i = 1, j = 0; i < size; i++) {
            let bit = size >> 1;
            while (j & bit) { j ^= bit; bit >>= 1; }
            j ^= bit;
            if (i < j) [real[i], real[j]] = [real[j], real[i]];
        }
        for (let width = 2; width <= size; width *= 2) {
            const half = width / 2;
            const stepReal = Math.cos(-2 * Math.PI / width), stepImaginary = Math.sin(-2 * Math.PI / width);
            for (let offset = 0; offset < size; offset += width) {
                let wr = 1, wi = 0;
                for (let i = 0; i < half; i++) {
                    const a = offset + i, b = a + half;
                    const tr = wr * real[b] - wi * imaginary[b];
                    const ti = wr * imaginary[b] + wi * real[b];
                    real[b] = real[a] - tr; imaginary[b] = imaginary[a] - ti;
                    real[a] += tr; imaginary[a] += ti;
                    [wr, wi] = [wr * stepReal - wi * stepImaginary, wr * stepImaginary + wi * stepReal];
                }
            }
        }
        return Float64Array.from({ length: size / 2 + 1 }, (_, i) => Math.hypot(real[i], imaginary[i]));
    }

    function spectralArcLength(speed, settings) {
        const size = 2 ** (Math.ceil(Math.log2(speed.length)) + settings.sparc_padding_level);
        const spectrum = fftMagnitude(speed, size), total = spectrum[0];
        if (!(total > 1e-12)) return null;
        let last = 0;
        const limit = Math.min(spectrum.length - 1, Math.floor(settings.sparc_cutoff_hz * size / settings.sampling_hz));
        for (let i = 0; i <= limit; i++) {
            if (spectrum[i] / total >= settings.sparc_amplitude_threshold) last = i;
        }
        if (last === 0) return null;
        let length = 0;
        for (let i = 1; i <= last; i++) length += Math.hypot(1 / last, (spectrum[i] - spectrum[i - 1]) / total);
        return -length;
    }

    function welch(speed, settings) {
        const fs = settings.sampling_hz, size = Math.min(speed.length, 256);
        const step = size - Math.floor(size / 2);
        const maxFrequency = Math.max(...settings.power_band_hz, ...settings.high_frequency_band_hz);
        const bins = Math.min(Math.floor(size / 2), Math.ceil(maxFrequency * size / fs)) + 1;
        const frequencies = Float64Array.from({ length: bins }, (_, i) => i * fs / size);
        const density = new Float64Array(bins);
        const window = Float64Array.from({ length: size }, (_, i) => .5 - .5 * Math.cos(2 * Math.PI * i / size));
        const windowPower = window.reduce((sum, value) => sum + value * value, 0);
        let segments = 0;
        for (let start = 0; start + size <= speed.length; start += step) {
            let mean = 0;
            for (let i = 0; i < size; i++) mean += speed[start + i] / size;
            const values = Float64Array.from(window, (value, i) => value * (speed[start + i] - mean));
            for (let k = 0; k < bins; k++) {
                const stepReal = Math.cos(-2 * Math.PI * k / size), stepImaginary = Math.sin(-2 * Math.PI * k / size);
                let wr = 1, wi = 0, real = 0, imaginary = 0;
                for (const value of values) {
                    real += value * wr; imaginary += value * wi;
                    [wr, wi] = [wr * stepReal - wi * stepImaginary, wr * stepImaginary + wi * stepReal];
                }
                const doubled = k !== 0 && !(size % 2 === 0 && k === size / 2);
                density[k] += (real * real + imaginary * imaginary) / (fs * windowPower) * (doubled ? 2 : 1);
            }
            segments++;
        }
        for (let i = 0; i < bins; i++) density[i] /= segments;
        return { frequencies, density };
    }

    function bandPower(frequencies, density, band) {
        const x = [band[0]], y = [interpolate(frequencies, density, band[0])];
        for (let i = 0; i < frequencies.length; i++) {
            if (frequencies[i] > band[0] && frequencies[i] < band[1]) { x.push(frequencies[i]); y.push(density[i]); }
        }
        x.push(band[1]); y.push(interpolate(frequencies, density, band[1]));
        let power = 0;
        for (let i = 1; i < x.length; i++) power += (x[i] - x[i - 1]) * (y[i] + y[i - 1]) / 2;
        return power;
    }

    function episodeFeatures(gyro, settings) {
        if (gyro.length < 8 || gyro.some(row => row.length !== 3 || !row.every(Number.isFinite))) return null;
        const speed = gyro.map(row => Math.hypot(...row));
        const mean = speed.reduce((sum, value) => sum + value, 0) / speed.length;
        if (mean < settings.min_mean_angular_speed_dps) return null;
        const sparc = spectralArcLength(speed, settings);
        if (sparc === null) return null;
        const { frequencies, density } = welch(speed, settings);
        const total = bandPower(frequencies, density, settings.power_band_hz);
        if (!(total > 1e-12)) return null;
        const high = bandPower(frequencies, density, settings.high_frequency_band_hz);
        return { spectral_roughness: -sparc, high_frequency_fraction: Math.max(0, Math.min(1, high / total)) };
    }

    function extractTrack(samples, settings) {
        const rejected = {}, reject = reason => { rejected[reason] = (rejected[reason] || 0) + 1; };
        const episodes = [];
        if (samples.length < 2) { reject('few_samples'); return { episodes, rejected }; }
        const origin = samples[0].t, times = samples.map(sample => sample.t - origin), dt = [];
        for (let i = 1; i < times.length; i++) {
            if (!(times[i] > times[i - 1])) { reject('timestamps'); return { episodes, rejected }; }
            dt.push(times[i] - times[i - 1]);
        }
        const typicalStep = median(dt);
        if (1 / typicalStep < .9 * settings.sampling_hz) { reject('low_sample_rate'); return { episodes, rejected }; }
        const intervals = [];
        let start = null;
        for (let i = 0; i <= samples.length; i++) {
            const pressed = i < samples.length && samples[i].adc.every(value => Math.abs(value) > settings.finger_threshold_abs_adc);
            if (pressed && start === null) start = times[i];
            if (!pressed && start !== null) {
                const end = i < samples.length ? times[i] : times[times.length - 1] + typicalStep;
                const previous = intervals[intervals.length - 1];
                if (previous && start - previous[1] <= settings.grip_gap_merge_s) previous[1] = end;
                else intervals.push([start, end]);
                start = null;
            }
        }
        const axes = [0, 1, 2].map(axis => samples.map(sample => sample.g[axis]));
        for (const [gripStart, gripEnd] of intervals) {
            const begin = gripStart + settings.grip_start_trim_s, end = Math.min(gripEnd, times[times.length - 1]);
            const duration = end - begin;
            if (duration < settings.min_episode_s) { reject('short'); continue; }
            if (duration > settings.max_episode_s) { reject('long'); continue; }
            const first = Math.max(0, lowerBound(times, begin, true) - 1);
            const last = Math.min(times.length, lowerBound(times, end) + 1);
            let hasGap = last - first < 2;
            for (let i = first + 1; i < last; i++) if (times[i] - times[i - 1] > settings.max_sample_gap_s) hasGap = true;
            if (hasGap) { reject('sample_gap'); continue; }
            const uniform = [];
            for (let i = 0; begin + i / settings.sampling_hz < end; i++) {
                const time = begin + i / settings.sampling_hz;
                uniform.push(axes.map(axis => interpolate(times, axis, time)));
            }
            const features = episodeFeatures(uniform, settings);
            if (!features) { reject('insufficient_motion'); continue; }
            episodes.push(features);
        }
        return { episodes, rejected };
    }

    function validateModel(artifact) {
        const s = artifact && artifact.settings;
        const required = ['sampling_hz', 'finger_threshold_abs_adc', 'grip_gap_merge_s', 'grip_start_trim_s',
            'min_episode_s', 'max_episode_s', 'max_sample_gap_s', 'min_mean_angular_speed_dps',
            'sparc_cutoff_hz', 'sparc_amplitude_threshold', 'sparc_padding_level', 'minimum_episodes_per_recording'];
        if (!s || artifact.schema_version !== 1 || required.some(key => !Number.isFinite(s[key]) || s[key] < 0) ||
            s.sampling_hz <= 0 || s.min_episode_s <= 0 || s.max_episode_s < s.min_episode_s ||
            s.max_sample_gap_s <= 0 || s.sparc_cutoff_hz <= 0 || s.sparc_amplitude_threshold <= 0 ||
            s.sparc_amplitude_threshold > 1 || !Number.isInteger(s.sparc_padding_level) || s.sparc_padding_level > 6 ||
            !Number.isInteger(s.minimum_episodes_per_recording) || s.minimum_episodes_per_recording < 1) throw new Error('Invalid motion model');
        for (const name of ['power_band_hz', 'high_frequency_band_hz']) {
            if (!Array.isArray(s[name]) || s[name].length !== 2 || !s[name].every(Number.isFinite) ||
                s[name][0] < 0 || s[name][1] <= s[name][0] || s[name][1] > s.sampling_hz / 2) throw new Error('Invalid motion frequency band');
        }
        for (const hand of ['left', 'right']) {
            const m = artifact.models && artifact.models[hand];
            if (!m || JSON.stringify(m.feature_names) !== JSON.stringify(FEATURES) || !Number.isFinite(m.intercept)) throw new Error('Invalid motion model');
            for (const name of ['mean', 'scale', 'coefficients', 'training_feature_min', 'training_feature_max']) {
                if (!Array.isArray(m[name]) || m[name].length !== 2 || !m[name].every(Number.isFinite)) throw new Error('Invalid motion model');
            }
            if (m.scale.some(value => value <= 0)) throw new Error('Invalid motion normalization');
            if (!Array.isArray(m.training_difficulties) || !Number.isFinite(m.training_episode_min)) throw new Error('Invalid motion training scope');
        }
        return artifact;
    }

    function scoreFeatures(features, model) {
        let logit = model.intercept;
        for (let i = 0; i < FEATURES.length; i++) {
            const value = features[FEATURES[i]];
            if (!Number.isFinite(value)) throw new Error('Invalid motion features');
            logit += model.coefficients[i] * (value - model.mean[i]) / model.scale[i];
        }
        return 100 / (1 + Math.exp(-logit));
    }

    function scoreTracks(tracks, artifact, difficulty) {
        validateModel(artifact);
        const byHand = new Map();
        for (const track of tracks) {
            if (!byHand.has(track.hand)) byHand.set(track.hand, { episodes: [], rejected: {} });
            const target = byHand.get(track.hand), extracted = extractTrack(track.samples, artifact.settings);
            target.episodes.push(...extracted.episodes);
            for (const [reason, count] of Object.entries(extracted.rejected)) target.rejected[reason] = (target.rejected[reason] || 0) + count;
        }
        return Array.from(byHand, ([hand, data]) => {
            const base = { hand, episodes: data.episodes.length, rejected: data.rejected,
                requiredEpisodes: artifact.settings.minimum_episodes_per_recording };
            if (data.episodes.length < artifact.settings.minimum_episodes_per_recording) return { ...base, status: 'insufficient' };
            const features = Object.fromEntries(FEATURES.map(name => [name, median(data.episodes.map(episode => episode[name]))]));
            const model = artifact.models[hand];
            return { ...base, status: 'scored', score: scoreFeatures(features, model), features,
                outsideTrainingDifficulty: !model.training_difficulties.includes(difficulty),
                outsideTrainingRange: FEATURES.some((name, i) => features[name] < model.training_feature_min[i] || features[name] > model.training_feature_max[i]),
                fewerEpisodesThanTraining: data.episodes.length < model.training_episode_min };
        });
    }

    class Collector {
        constructor() { this.reset(); }
        reset() { this.active = false; this.tracks = []; this.current = new Map(); }
        start() { this.reset(); this.active = true; }
        interrupt() { this.current.clear(); }
        add(detail) {
            if (!this.active || !detail || !['left', 'right'].includes(detail.hand) || !Number.isFinite(detail.time)) return false;
            const sample = detail.sample, g = sample && sample.imu && ['gyroX', 'gyroY', 'gyroZ'].map(key => sample.imu[key]);
            const adc = sample && Array.isArray(sample.adc) && sample.adc.slice(1, 6);
            if (!g || !g.every(Number.isFinite) || !adc || adc.length !== 5 || !adc.every(Number.isFinite)) return false;
            const source = (detail.clock || '') + ':' + (detail.device || '');
            let track = this.current.get(detail.hand);
            if (track && track.source === source && detail.time === track.samples[track.samples.length - 1].t) return false;
            if (!track || track.source !== source || detail.time < track.samples[track.samples.length - 1].t) {
                track = { hand: detail.hand, source, samples: [] };
                this.current.set(detail.hand, track); this.tracks.push(track);
            }
            track.samples.push({ t: detail.time, g, adc });
            return true;
        }
        finish() { this.active = false; this.current.clear(); return this.tracks; }
    }

    const api = { FEATURES, spectralArcLength, episodeFeatures, extractTrack, scoreFeatures, scoreTracks, validateModel, Collector };
    root.RehaPianoMotionScore = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
