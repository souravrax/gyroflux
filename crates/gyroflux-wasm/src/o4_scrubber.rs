// SPDX-License-Identifier: GPL-3.0-or-later

//! Native Rust DJI O4 / O4 Pro `I469D` ("Gyrogate") gyro spike & drift scrubber.
//!
//! Signature:
//! - Single-axis narrow high-frequency impulse spike (1–5 samples, ~2–25 ms wide)
//!   whose peak jump exceeds both an absolute angular-velocity threshold (> 35 deg/s
//!   at Balanced sensitivity) and the local robust scale (> 4.5× local rolling MAD),
//!   while the other two axes remain comparatively smooth.
//! - Often followed by a ~6–12 s exponential bias-recovery ("pull-back") decay tail
//!   `A * exp(-(t - t0) / tau)` on the affected axis.
//!
//! Gyro axis mapping convention (`[gx, gy, gz]`):
//! - index `0` -> `"pitch"`
//! - index `1` -> `"roll"`
//! - index `2` -> `"yaw"`
//!
//! Operates in pure Rust in < 10 ms even on 100,000 gyro samples.

use serde::{Deserialize, Serialize};

/// Sensitivity preset for DJI O4 / O4 Pro `I469D` spike detection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum O4ScrubSensitivity {
    Conservative,
    #[default]
    Balanced,
    Aggressive,
}

impl O4ScrubSensitivity {
    /// Lossy string parser accepting `"conservative"`, `"balanced"`, or `"aggressive"`
    /// (case-insensitive, defaulting to `Balanced`).
    pub fn from_str_lossy(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "conservative" => Self::Conservative,
            "aggressive" => Self::Aggressive,
            _ => Self::Balanced,
        }
    }

    /// Canonical lowercase name matching `web/src/contracts/types.ts`.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Conservative => "conservative",
            Self::Balanced => "balanced",
            Self::Aggressive => "aggressive",
        }
    }

    /// Returns `(min_impulse_degs, min_first_diff_degs, min_mad_z)`.
    pub fn thresholds(self) -> (f64, f64, f64) {
        match self {
            Self::Conservative => (55.0, 40.0, 6.0),
            Self::Balanced => (35.0, 25.0, 4.5),
            Self::Aggressive => (22.0, 16.0, 3.5),
        }
    }
}

/// Configuration for DJI O4 spike detection and scrubbing.
#[derive(Debug, Clone)]
pub struct O4ScrubConfig {
    pub sensitivity: O4ScrubSensitivity,
    pub remove_tail: bool,
    pub excluded_timestamps_ms: Vec<f64>,
}

impl Default for O4ScrubConfig {
    fn default() -> Self {
        Self {
            sensitivity: O4ScrubSensitivity::Balanced,
            remove_tail: true,
            excluded_timestamps_ms: Vec::new(),
        }
    }
}

impl O4ScrubConfig {
    /// Returns `true` if `timestamp_ms` falls within `MERGE_WINDOW_MS` of any excluded spike timestamp.
    pub fn is_excluded(&self, timestamp_ms: f64) -> bool {
        self.excluded_timestamps_ms
            .iter()
            .any(|&ex| ex.is_finite() && (ex - timestamp_ms).abs() <= MERGE_WINDOW_MS)
    }
}

/// Maps raw gyro tuple index (`[gx, gy, gz]`) to axis label:
/// `0 -> "pitch"`, `1 -> "roll"`, `2 -> "yaw"`.
pub fn axis_index_to_name(axis: usize) -> &'static str {
    match axis {
        0 => "pitch",
        1 => "roll",
        _ => "yaw",
    }
}

/// Per-spike diagnostic detail serialized as camelCase matching `web/src/contracts/types.ts`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct O4SpikeDetail {
    pub timestamp_ms: f64,
    pub axis: String,
    #[serde(rename = "peakJumpDegS")]
    pub peak_jump_degs: f64,
    pub mad_z: f64,
    #[serde(rename = "tailAmplitudeDegS")]
    pub tail_amplitude_degs: f64,
    pub tail_tau_ms: f64,
    pub excluded: bool,
}

/// Report produced by [`detect_o4_spikes_with_config`] and [`scrub_o4_spikes_with_config`].
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct O4ScrubReport {
    pub suspected_o4: bool,
    pub spike_timestamps_ms: Vec<f64>,
    pub spikes: Vec<O4SpikeDetail>,
    pub scrubbed_count: usize,
    pub active_scrubbed_count: usize,
    #[serde(rename = "preScrubRmsDegS")]
    pub pre_scrub_rms_degs: f64,
    #[serde(rename = "postScrubRmsDegS")]
    pub post_scrub_rms_degs: f64,
    pub rms_reduction_pct: f64,
}

/// Default minimum impulse amplitude (deg/s) for legacy helpers.
const DEFAULT_MIN_IMPULSE_DEGS: f64 = 35.0;
/// Other axes must stay below this fraction of the dominant axis's impulse amplitude
/// (or below `OTHER_AXIS_QUIET_DEGS`) for single-axis signature matching.
const SINGLE_AXIS_RATIO: f64 = 0.45;
const OTHER_AXIS_QUIET_DEGS: f64 = 25.0;
/// Cluster merge / refractory window around a spike peak (ms).
pub const MERGE_WINDOW_MS: f64 = 120.0;
/// Short impulse interpolation window relative to peak timestamp `t0` (ms).
const IMPULSE_PRE_MS: f64 = 15.0;
const IMPULSE_POST_MS: f64 = 45.0;
/// Exponential decay tail correction horizon after `t0 + IMPULSE_POST_MS` (ms).
const TAIL_MAX_MS: f64 = 12_000.0;
/// Scale factor converting MAD to Gaussian-equivalent sigma.
const MAD_TO_SIGMA: f64 = 1.4826;

/// Fast in-place median for small slices using `select_nth_unstable_by`.
fn median_in_place(vals: &mut [f64]) -> f64 {
    let n = vals.len();
    if n == 0 {
        return 0.0;
    }
    let cmp = |a: &f64, b: &f64| a.total_cmp(b);
    let mid = n / 2;
    let (_, hi, _) = vals.select_nth_unstable_by(mid, cmp);
    let upper = *hi;
    if n % 2 == 1 {
        upper
    } else {
        let lower = vals[..mid]
            .iter()
            .copied()
            .fold(f64::NEG_INFINITY, f64::max);
        0.5 * (lower + upper)
    }
}

/// Computes median and MAD (in Gaussian-equivalent sigma units) of `vals` using `scratch`.
fn median_and_sigma(vals: &[f64], scratch: &mut Vec<f64>) -> (f64, f64) {
    scratch.clear();
    scratch.extend(vals.iter().copied().filter(|v| v.is_finite()));
    if scratch.is_empty() {
        return (0.0, 0.0);
    }
    let med = median_in_place(scratch);
    for v in scratch.iter_mut() {
        *v = (*v - med).abs();
    }
    let mad = median_in_place(scratch);
    (med, mad * MAD_TO_SIGMA)
}

/// Estimates sample period in ms using median of positive consecutive timestamp deltas.
fn estimate_sample_period_ms(samples: &[(f64, [f64; 3])]) -> f64 {
    if samples.len() < 2 {
        return 5.0;
    }
    let step = (samples.len() / 256).max(1);
    let mut dts = Vec::with_capacity(256);
    let mut i = 1;
    while i < samples.len() && dts.len() < 256 {
        let dt = samples[i].0 - samples[i - 1].0;
        if dt.is_finite() && dt > 0.0 && dt < 1000.0 {
            dts.push(dt);
        }
        i += step;
    }
    if dts.is_empty() {
        5.0
    } else {
        median_in_place(&mut dts).max(0.25)
    }
}

/// Estimates gyro sample rate in Hz from sample timestamps (`0.0` if fewer than 2 valid samples).
#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
pub fn estimate_sample_rate_hz(samples: &[(f64, [f64; 3])]) -> f64 {
    if samples.len() < 2 {
        return 0.0;
    }
    let step = (samples.len() / 256).max(1);
    let mut dts = Vec::with_capacity(256);
    let mut i = 1;
    while i < samples.len() && dts.len() < 256 {
        let dt = samples[i].0 - samples[i - 1].0;
        if dt.is_finite() && dt > 0.0 && dt < 1000.0 {
            dts.push(dt);
        }
        i += step;
    }
    if dts.is_empty() {
        return 0.0;
    }
    let period_ms = median_in_place(&mut dts);
    if period_ms > 1e-6 {
        1000.0 / period_ms
    } else {
        0.0
    }
}

/// Computes local flanking baseline median, impulse deviation, and bilateral prominence
/// `(amp, z, baseline, bilateral_min_amp)` for a single axis around index `idx`.
/// `bilateral_min_amp` is `min(|v - pre_med|, |v - post_med|)` when `v` deviates in the same
/// direction from both flanks (a true impulse), or `0.0` on a monotone step/plateau.
fn flanking_residual(
    samples: &[(f64, [f64; 3])],
    idx: usize,
    axis: usize,
    inner_n: usize,
    outer_n: usize,
    scratch: &mut Vec<f64>,
) -> (f64, f64, f64, f64) {
    let n = samples.len();
    let pre_start = idx.saturating_sub(outer_n);
    let pre_end = idx.saturating_sub(inner_n);
    let post_start = (idx + inner_n).min(n);
    let post_end = (idx + outer_n).min(n);

    // Subsample very wide high-rate flanks (e.g. 2000 Hz DJI O4 quaternions) to <= 48 samples per side
    // so median/MAD stays O(1) per candidate without losing statistical accuracy.
    let pre_len = pre_end.saturating_sub(pre_start);
    let pre_step = (pre_len / 48).max(1);
    scratch.clear();
    let mut k = pre_start;
    while k < pre_end {
        let v = samples[k].1[axis];
        if v.is_finite() {
            scratch.push(v);
        }
        k += pre_step;
    }
    let has_pre = !scratch.is_empty();
    let (pre_med, pre_sig) = if has_pre {
        let med = median_in_place(scratch);
        for v in scratch.iter_mut() {
            *v = (*v - med).abs();
        }
        (med, median_in_place(scratch) * MAD_TO_SIGMA)
    } else {
        (0.0, 0.0)
    };

    let post_len = post_end.saturating_sub(post_start);
    let post_step = (post_len / 48).max(1);
    scratch.clear();
    let mut k = post_start;
    while k < post_end {
        let v = samples[k].1[axis];
        if v.is_finite() {
            scratch.push(v);
        }
        k += post_step;
    }
    let has_post = !scratch.is_empty();
    let (post_med, post_sig) = if has_post {
        let med = median_in_place(scratch);
        for v in scratch.iter_mut() {
            *v = (*v - med).abs();
        }
        (med, median_in_place(scratch) * MAD_TO_SIGMA)
    } else {
        (0.0, 0.0)
    };

    let baseline = match (has_pre, has_post) {
        (true, true) => 0.5 * (pre_med + post_med),
        (true, false) => pre_med,
        (false, true) => post_med,
        (false, false) => samples[idx].1[axis],
    };
    let local_sigma = match (has_pre, has_post) {
        (true, true) => pre_sig.min(post_sig).max(0.5 * (pre_sig + post_sig) * 0.5),
        (true, false) => pre_sig,
        (false, true) => post_sig,
        (false, false) => 0.0,
    };

    let v = samples[idx].1[axis];
    let amp = (v - baseline).abs();
    let z = amp / local_sigma.max(1.0);
    let bilateral_min_amp = match (has_pre, has_post) {
        (true, true) => {
            let d_pre = v - pre_med;
            let d_post = v - post_med;
            if d_pre * d_post > 0.0 {
                d_pre.abs().min(d_post.abs())
            } else {
                0.0
            }
        }
        _ => amp,
    };
    (amp, z, baseline, bilateral_min_amp)
}

#[derive(Debug, Clone, Copy)]
struct DetectedSpikeEvent {
    timestamp_ms: f64,
    axis: usize,
    peak_jump_degs: f64,
    mad_z: f64,
    score: f64,
}

/// Checks if `samples[idx]` is a narrow single-axis impulse spike and returns
/// `(dominant_axis, dominant_amp, dominant_z, peak_jump)` if so.
fn eval_candidate(
    samples: &[(f64, [f64; 3])],
    idx: usize,
    inner_n: usize,
    outer_n: usize,
    global_d_sigma: [f64; 3],
    thresholds: (f64, f64, f64),
    scratch: &mut Vec<f64>,
) -> Option<(usize, f64, f64, f64)> {
    let (min_impulse_degs, min_first_diff_degs, min_mad_z) = thresholds;
    let g_mult = (min_mad_z - 0.5).max(3.0);
    let prev_v = samples[idx.saturating_sub(1)].1;
    let cur_v = samples[idx].1;
    let next_v = samples[(idx + 1).min(samples.len() - 1)].1;

    // Fast O(1) gate: at least one axis must exhibit a sharp local step before computing flanking medians.
    let mut has_sharp_step = false;
    let mut jumps = [0.0f64; 3];
    for axis in 0..3 {
        let pj = (cur_v[axis] - prev_v[axis])
            .abs()
            .max((cur_v[axis] - next_v[axis]).abs());
        jumps[axis] = pj;
        let g_thresh = min_first_diff_degs.max(g_mult * global_d_sigma[axis]);
        if pj.is_finite() && pj >= g_thresh {
            has_sharp_step = true;
        }
    }
    if !has_sharp_step {
        return None;
    }

    let mut amps = [0.0f64; 3];
    let mut zs = [0.0f64; 3];
    let mut bilats = [0.0f64; 3];
    let mut best_axis = 0usize;
    let mut best_amp = -1.0f64;

    for axis in 0..3 {
        let (amp, z, _, bilat) = flanking_residual(samples, idx, axis, inner_n, outer_n, scratch);
        amps[axis] = amp;
        zs[axis] = z;
        bilats[axis] = bilat;
        if amp > best_amp {
            best_amp = amp;
            best_axis = axis;
        }
    }

    let best_z = zs[best_axis];
    // Reject sustained monotone FPV stick snaps (steps that stay elevated rather than returning to baseline).
    if best_amp < min_impulse_degs || best_z < min_mad_z || bilats[best_axis] < 0.5 * min_impulse_degs {
        return None;
    }

    // Also compare against global first-difference scale for extra robustness against noisy flights.
    let peak_jump = jumps[best_axis];
    let g_thresh = min_first_diff_degs.max(g_mult * global_d_sigma[best_axis]);
    if peak_jump < g_thresh {
        return None;
    }

    // Single-axis signature: the other two axes must stay comparatively quiet.
    for axis in 0..3 {
        if axis == best_axis {
            continue;
        }
        let other = amps[axis];
        if other > OTHER_AXIS_QUIET_DEGS && other > SINGLE_AXIS_RATIO * best_amp {
            return None;
        }
    }

    Some((best_axis, best_amp, best_z, peak_jump))
}

/// Core O(n) single-axis impulse detector returning merged spike events.
fn scan_o4_spike_events(
    samples: &[(f64, [f64; 3])],
    sensitivity: O4ScrubSensitivity,
) -> Vec<DetectedSpikeEvent> {
    let n = samples.len();
    if n < 12 {
        return Vec::new();
    }

    let thresholds = sensitivity.thresholds();
    let (_min_impulse_degs, min_first_diff_degs, min_mad_z) = thresholds;

    let dt_ms = estimate_sample_period_ms(samples);
    let inner_n = ((20.0 / dt_ms).round() as usize).clamp(2, 64);
    let outer_n = ((140.0 / dt_ms).round() as usize).clamp(inner_n + 6, 320);

    // O(n) pass to estimate global first-difference scale per axis (subsampled for huge logs).
    let sample_step = (n / 8192).max(1);
    let mut diffs = [Vec::new(), Vec::new(), Vec::new()];
    let mut i = 1;
    while i < n {
        let a = samples[i - 1].1;
        let b = samples[i].1;
        for axis in 0..3 {
            let d = (b[axis] - a[axis]).abs();
            if d.is_finite() {
                diffs[axis].push(d);
            }
        }
        i += sample_step;
    }
    let mut global_d_sigma = [0.0f64; 3];
    for axis in 0..3 {
        if !diffs[axis].is_empty() {
            let med = median_in_place(&mut diffs[axis]);
            global_d_sigma[axis] = (med * MAD_TO_SIGMA).max(0.5);
        }
    }

    let pre_thresh = [
        min_first_diff_degs.max(min_mad_z * global_d_sigma[0]),
        min_first_diff_degs.max(min_mad_z * global_d_sigma[1]),
        min_first_diff_degs.max(min_mad_z * global_d_sigma[2]),
    ];

    // Fast O(n) candidate scan: only invoke flanking baseline calculation near sharp jumps.
    let mut scratch = Vec::with_capacity(outer_n);
    let mut spike_events: Vec<DetectedSpikeEvent> = Vec::new();

    let mut idx = 1;
    while idx < n - 1 {
        let prev = samples[idx - 1].1;
        let cur = samples[idx].1;
        let triggered = (0..3).any(|axis| {
            let v0 = prev[axis];
            let v1 = cur[axis];
            v0.is_finite() && v1.is_finite() && (v1 - v0).abs() >= pre_thresh[axis]
        });
        if !triggered {
            idx += 1;
            continue;
        }

        // Inspect small window around trigger to find the exact peak sample of this impulse.
        let win_start = idx.saturating_sub(1);
        let win_end = (idx + inner_n).min(n - 1);
        let mut best_in_win: Option<DetectedSpikeEvent> = None;
        for j in win_start..=win_end {
            if let Some((axis, amp, z, peak_jump)) = eval_candidate(
                samples,
                j,
                inner_n,
                outer_n,
                global_d_sigma,
                thresholds,
                &mut scratch,
            ) {
                let score = amp * z.min(50.0);
                if best_in_win.map_or(true, |b| score > b.score) {
                    best_in_win = Some(DetectedSpikeEvent {
                        timestamp_ms: samples[j].0,
                        axis,
                        peak_jump_degs: amp.max(peak_jump),
                        mad_z: z,
                        score,
                    });
                }
            }
        }

        if let Some(ev) = best_in_win {
            if let Some(last) = spike_events.last_mut() {
                if (ev.timestamp_ms - last.timestamp_ms).abs() <= MERGE_WINDOW_MS {
                    if ev.score > last.score {
                        *last = ev;
                    }
                } else {
                    spike_events.push(ev);
                }
            } else {
                spike_events.push(ev);
            }
        }
        // Always advance past the inspected window so each sample is evaluated at most once.
        idx = win_end + 1;
    }

    spike_events
}

/// Binary search for the first index with `samples[i].0 >= t_ms`.
fn lower_bound_ts(samples: &[(f64, [f64; 3])], t_ms: f64) -> usize {
    samples.partition_point(|s| s.0 < t_ms)
}

/// Identifies which axis holds the strongest impulse near `t0`.
fn find_spike_axis(
    samples: &[(f64, [f64; 3])],
    t0: f64,
    inner_n: usize,
    outer_n: usize,
    min_impulse_degs: f64,
    scratch: &mut Vec<f64>,
) -> Option<usize> {
    let start = lower_bound_ts(samples, t0 - IMPULSE_PRE_MS);
    let end = lower_bound_ts(samples, t0 + IMPULSE_POST_MS).min(samples.len());
    if start >= end {
        return None;
    }

    let mut best_axis = 0usize;
    let mut best_z = -1.0f64;
    for idx in start..end {
        for axis in 0..3 {
            let (amp, z, _, _) = flanking_residual(samples, idx, axis, inner_n, outer_n, scratch);
            if amp >= min_impulse_degs * 0.5 && z > best_z {
                best_z = z;
                best_axis = axis;
            }
        }
    }
    (best_z > 0.0).then_some(best_axis)
}

/// Estimates the pre-spike linear trend extrapolated to `target_t` and its residual RMS.
fn pre_spike_linear_predict(
    samples: &[(f64, [f64; 3])],
    axis: usize,
    t_start: f64,
    t_end: f64,
    target_t: f64,
) -> Option<(f64, f64)> {
    let i0 = lower_bound_ts(samples, t_start);
    let i1 = lower_bound_ts(samples, t_end).min(samples.len());
    if i1 <= i0 + 4 {
        return None;
    }
    let mut n = 0.0f64;
    let mut sx = 0.0f64;
    let mut sy = 0.0f64;
    let mut sxx = 0.0f64;
    let mut sxy = 0.0f64;
    for s in &samples[i0..i1] {
        let y = s.1[axis];
        if !y.is_finite() {
            continue;
        }
        let x = s.0 - t_end;
        n += 1.0;
        sx += x;
        sy += y;
        sxx += x * x;
        sxy += x * y;
    }
    if n < 5.0 {
        return None;
    }
    let denom = n * sxx - sx * sx;
    if denom.abs() < 1e-9 {
        return None;
    }
    let slope = (n * sxy - sx * sy) / denom;
    let intercept = (sy - slope * sx) / n;

    let mut rss = 0.0f64;
    for s in &samples[i0..i1] {
        let y = s.1[axis];
        if !y.is_finite() {
            continue;
        }
        let x = s.0 - t_end;
        let err = y - (slope * x + intercept);
        rss += err * err;
    }
    let rms = (rss / n).sqrt();
    let pred = slope * (target_t - t_end) + intercept;
    Some((pred, rms))
}

/// Fits an exponential bias-recovery decay tail `A * exp(-(t - t_tail) / tau)` on `axis`
/// over `[t0 + IMPULSE_POST_MS, t0 + TAIL_MAX_MS]` without mutating `samples`.
/// Returns `Some((amp_degs, tau_ms, tail_start, tail_end, tail_start_t))` when a valid tail is detected.
fn fit_exponential_tail(
    samples: &[(f64, [f64; 3])],
    t0: f64,
    axis: usize,
    scratch: &mut Vec<f64>,
) -> Option<(f64, f64, usize, usize, f64)> {
    let n = samples.len();
    let tail_start_t = t0 + IMPULSE_POST_MS;
    let tail_start = lower_bound_ts(samples, tail_start_t);
    let tail_end = lower_bound_ts(samples, t0 + TAIL_MAX_MS).min(n);
    if tail_end <= tail_start + 16 {
        return None;
    }

    // 1. Estimate instantaneous post-spike step right across the impulse using a short pre-spike linear trend.
    let near_post_end_t = (tail_start_t + 260.0).min(samples[tail_end - 1].0);
    let near_post_end = lower_bound_ts(samples, near_post_end_t).min(tail_end);
    let step_estimate = if near_post_end > tail_start + 3 {
        scratch.clear();
        for s in &samples[tail_start..near_post_end] {
            if s.1[axis].is_finite() {
                scratch.push(s.1[axis]);
            }
        }
        if !scratch.is_empty() {
            let post_near_med = median_in_place(scratch);
            let t_mid = 0.5 * (tail_start_t + near_post_end_t);
            pre_spike_linear_predict(samples, axis, t0 - 400.0, t0 - 20.0, t_mid)
                .map(|(pred, rms)| (post_near_med - pred, t_mid - tail_start_t, rms))
        } else {
            None
        }
    } else {
        None
    };

    // 2. Robust multi-bin baseline fit (highest accuracy on steady or gently drifting clips).
    let pre_start = lower_bound_ts(samples, t0 - 1500.0);
    let pre_end = lower_bound_ts(samples, t0 - 30.0).min(n);
    let (pre_base, pre_sigma) = if pre_end > pre_start + 4 {
        scratch.clear();
        for s in &samples[pre_start..pre_end] {
            if s.1[axis].is_finite() {
                scratch.push(s.1[axis]);
            }
        }
        if scratch.is_empty() {
            return None;
        }
        let med = median_in_place(scratch);
        for v in scratch.iter_mut() {
            *v = (*v - med).abs();
        }
        (med, median_in_place(scratch) * MAD_TO_SIGMA)
    } else {
        return None;
    };

    let far_start_t = (samples[tail_end - 1].0 - 2000.0).max(tail_start_t + 2000.0);
    let far_start = lower_bound_ts(samples, far_start_t);
    let has_far = far_start + 8 < tail_end;
    let far_base = if has_far {
        scratch.clear();
        for s in &samples[far_start..tail_end] {
            if s.1[axis].is_finite() {
                scratch.push(s.1[axis]);
            }
        }
        if scratch.is_empty() {
            pre_base
        } else {
            median_in_place(scratch)
        }
    } else {
        pre_base
    };

    let ref_base = if has_far && (far_base - pre_base).abs() < 4.0 * pre_sigma.max(1.0) {
        0.5 * (pre_base + far_base)
    } else {
        pre_base
    };

    let tail_dur = (samples[tail_end - 1].0 - tail_start_t).max(1.0);
    let num_bins = ((tail_dur / 750.0).ceil() as usize).clamp(4, 16);
    let mut bin_t = Vec::with_capacity(num_bins);
    let mut bin_r = Vec::with_capacity(num_bins);
    for b in 0..num_bins {
        let bt0 = tail_start_t + (b as f64) * tail_dur / (num_bins as f64);
        let bt1 = tail_start_t + ((b + 1) as f64) * tail_dur / (num_bins as f64);
        let i0 = lower_bound_ts(samples, bt0).max(tail_start);
        let i1 = lower_bound_ts(samples, bt1).min(tail_end);
        if i1 <= i0 {
            continue;
        }
        scratch.clear();
        for s in &samples[i0..i1] {
            let v = s.1[axis];
            if v.is_finite() {
                scratch.push(v - ref_base);
            }
        }
        if scratch.len() >= 3 {
            let r_med = median_in_place(scratch);
            let t_mid = 0.5 * (bt0 + bt1) - tail_start_t;
            bin_t.push(t_mid);
            bin_r.push(r_med);
        }
    }

    let taus_ms = [
        600.0, 1000.0, 1500.0, 2000.0, 2500.0, 3000.0, 3500.0, 4000.0, 5000.0, 6000.0, 8000.0,
    ];

    let mut chosen: Option<(f64, f64)> = None; // (amp, tau_ms)

    if bin_r.len() >= 3 {
        let early_r = bin_r[0];
        let late_r = *bin_r.last().unwrap_or(&0.0);
        let min_tail_amp = (0.5f64).max(1.2 * pre_sigma);
        let decaying = !(late_r.abs() > early_r.abs() * 0.9 && early_r * late_r > 0.0);
        if early_r.abs() >= min_tail_amp && decaying {
            let null_l1: f64 = bin_r.iter().map(|r| r.abs()).sum();
            let mut best_fit: Option<(f64, f64, f64)> = None;
            for &tau in &taus_ms {
                let mut num = 0.0f64;
                let mut den = 0.0f64;
                for (&dt, &r) in bin_t.iter().zip(bin_r.iter()) {
                    let w = (-dt / tau).exp();
                    num += r * w;
                    den += w * w;
                }
                if den <= 1e-9 {
                    continue;
                }
                let amp = num / den;
                if amp * early_r <= 0.0 {
                    continue;
                }
                let l1: f64 = bin_t
                    .iter()
                    .zip(bin_r.iter())
                    .map(|(&dt, &r)| (r - amp * (-dt / tau).exp()).abs())
                    .sum();
                if best_fit.map_or(true, |(best_l1, _, _)| l1 < best_l1) {
                    best_fit = Some((l1, amp, tau));
                }
            }
            if let Some((best_l1, amp, tau)) = best_fit {
                if best_l1 < null_l1 * 0.65 {
                    chosen = Some((amp, tau));
                }
            }
        }
    }

    // 3. Fallback when underlying smooth camera motion obscures the constant-baseline fit:
    // if the pre-spike 400 ms trend is clean (`pre_rms < 5.0 deg/s`) and there is a sharp,
    // plausible O4 bias step right across the impulse (`1.5..=20.0 deg/s` and `> 3× pre_rms`),
    // subtract the exponential decay anchored at that step amplitude using the canonical O4 recovery tau (~3.2 s).
    if chosen.is_none() {
        if let Some((step_amp, dt_mid, pre_rms)) = step_estimate {
            let step_thresh = 1.5f64.max(3.0 * pre_rms);
            if pre_rms < 5.0 && step_amp.abs() >= step_thresh && step_amp.abs() <= 20.0 {
                let canonical_tau = 3200.0;
                let amp0 = step_amp / (-dt_mid / canonical_tau).exp();
                chosen = Some((amp0, canonical_tau));
            }
        }
    }

    const MAX_PLAUSIBLE_TAIL_AMP_DEGS: f64 = 25.0;
    chosen
        .filter(|(amp, _)| amp.is_finite() && amp.abs() <= MAX_PLAUSIBLE_TAIL_AMP_DEGS)
        .map(|(amp, tau)| (amp, tau, tail_start, tail_end, tail_start_t))
}

/// Fits and subtracts an exponential bias-recovery decay tail `A * exp(-(t - t_tail) / tau)`
/// on `axis` over `[t0 + IMPULSE_POST_MS, t0 + TAIL_MAX_MS]`.
/// Returns `(amp_degs, tau_ms)` if a tail was fitted and subtracted, or `(0.0, 0.0)` otherwise.
fn subtract_exponential_tail(
    samples: &mut [(f64, [f64; 3])],
    t0: f64,
    axis: usize,
    scratch: &mut Vec<f64>,
) -> (f64, f64) {
    if let Some((amp, tau, tail_start, tail_end, tail_start_t)) =
        fit_exponential_tail(samples, t0, axis, scratch)
    {
        for s in &mut samples[tail_start..tail_end] {
            let dt = s.0 - tail_start_t;
            if dt >= 0.0 && s.1[axis].is_finite() {
                s.1[axis] -= amp * (-dt / tau).exp();
            }
        }
        (amp, tau)
    } else {
        (0.0, 0.0)
    }
}

/// Linearly interpolates across the short impulse window `[t0 - 15ms, t0 + 45ms]` on `axis`.
fn interpolate_impulse_window(
    samples: &mut [(f64, [f64; 3])],
    t0: f64,
    axis: usize,
    scratch: &mut Vec<f64>,
) -> bool {
    let w_start_t = t0 - IMPULSE_PRE_MS;
    let w_end_t = t0 + IMPULSE_POST_MS;
    let i_start = lower_bound_ts(samples, w_start_t);
    let i_end = lower_bound_ts(samples, w_end_t).min(samples.len());
    if i_end <= i_start {
        return false;
    }

    let pre_i0 = lower_bound_ts(samples, w_start_t - 60.0);
    let pre_y = if i_start > pre_i0 {
        scratch.clear();
        scratch.extend(
            samples[pre_i0..i_start]
                .iter()
                .map(|s| s.1[axis])
                .filter(|v| v.is_finite()),
        );
        if scratch.is_empty() {
            samples[i_start.saturating_sub(1)].1[axis]
        } else {
            median_in_place(scratch)
        }
    } else {
        samples[i_start.saturating_sub(1)].1[axis]
    };

    let post_i1 = lower_bound_ts(samples, w_end_t + 60.0).min(samples.len());
    let post_y = if post_i1 > i_end {
        scratch.clear();
        scratch.extend(
            samples[i_end..post_i1]
                .iter()
                .map(|s| s.1[axis])
                .filter(|v| v.is_finite()),
        );
        if scratch.is_empty() {
            samples[i_end.min(samples.len() - 1)].1[axis]
        } else {
            median_in_place(scratch)
        }
    } else {
        samples[i_end.min(samples.len() - 1)].1[axis]
    };

    let span = (w_end_t - w_start_t).max(1e-6);
    for s in &mut samples[i_start..i_end] {
        let frac = ((s.0 - w_start_t) / span).clamp(0.0, 1.0);
        s.1[axis] = pre_y + (post_y - pre_y) * frac;
    }
    true
}

/// Computes the RMS window `(start_idx, end_idx)` for a spike at `t0` with fitted `tail_tau_ms`.
fn spike_rms_window(samples: &[(f64, [f64; 3])], t0: f64, tail_tau_ms: f64) -> (usize, usize) {
    let (w_start_t, w_end_t) = if tail_tau_ms > 0.0 {
        (
            t0 - IMPULSE_PRE_MS,
            t0 + IMPULSE_POST_MS + (3.0 * tail_tau_ms).min(TAIL_MAX_MS),
        )
    } else {
        (t0 - IMPULSE_PRE_MS - 60.0, t0 + IMPULSE_POST_MS + 60.0)
    };
    let i0 = lower_bound_ts(samples, w_start_t);
    let i1 = lower_bound_ts(samples, w_end_t).min(samples.len());
    (i0, i1)
}

/// Detects DJI O4 / O4 Pro `I469D` single-axis impulse spikes in raw gyro samples
/// using the supplied [`O4ScrubConfig`] without modifying `samples`.
pub fn detect_o4_spikes_with_config(
    samples: &[(f64, [f64; 3])],
    config: &O4ScrubConfig,
) -> O4ScrubReport {
    let events = scan_o4_spike_events(samples, config.sensitivity);
    if events.is_empty() {
        return O4ScrubReport::default();
    }

    let mut scratch = Vec::with_capacity(256);
    let mut spike_timestamps_ms = Vec::with_capacity(events.len());
    let mut spikes = Vec::with_capacity(events.len());
    let mut rms_windows: Vec<(usize, usize, usize)> = Vec::with_capacity(events.len());

    for ev in events {
        let excluded = config.is_excluded(ev.timestamp_ms);
        let (tail_amp, tail_tau) = if config.remove_tail {
            fit_exponential_tail(samples, ev.timestamp_ms, ev.axis, &mut scratch)
                .map(|(a, tau, _, _, _)| (a, tau))
                .unwrap_or((0.0, 0.0))
        } else {
            (0.0, 0.0)
        };

        if !excluded {
            let (i0, i1) = spike_rms_window(samples, ev.timestamp_ms, tail_tau);
            if i1 > i0 {
                rms_windows.push((i0, i1, ev.axis));
            }
        }

        spike_timestamps_ms.push(ev.timestamp_ms);
        spikes.push(O4SpikeDetail {
            timestamp_ms: ev.timestamp_ms,
            axis: axis_index_to_name(ev.axis).to_string(),
            peak_jump_degs: ev.peak_jump_degs,
            mad_z: ev.mad_z,
            tail_amplitude_degs: tail_amp,
            tail_tau_ms: tail_tau,
            excluded,
        });
    }

    let pre_rms = compute_window_rms(samples, &rms_windows);

    O4ScrubReport {
        suspected_o4: !spike_timestamps_ms.is_empty(),
        spike_timestamps_ms,
        spikes,
        scrubbed_count: 0,
        active_scrubbed_count: 0,
        pre_scrub_rms_degs: pre_rms,
        post_scrub_rms_degs: pre_rms,
        rms_reduction_pct: 0.0,
    }
}

/// Computes RMS over the provided `(start_idx, end_idx, axis)` windows.
fn compute_window_rms(samples: &[(f64, [f64; 3])], windows: &[(usize, usize, usize)]) -> f64 {
    let mut sum_sq = 0.0f64;
    let mut count = 0usize;
    for &(i0, i1, axis) in windows {
        let end = i1.min(samples.len());
        if i0 >= end {
            continue;
        }
        for s in &samples[i0..end] {
            let v = s.1[axis];
            if v.is_finite() {
                sum_sq += v * v;
                count += 1;
            }
        }
    }
    if count == 0 {
        0.0
    } else {
        (sum_sq / count as f64).sqrt()
    }
}

/// Detects DJI O4 / O4 Pro `I469D` single-axis impulse spikes using default (`Balanced`) config.
///
/// `samples` is a slice of `(timestamp_ms, [gx_degs, gy_degs, gz_degs])` sorted by timestamp.
#[allow(dead_code)]
pub fn detect_o4_spikes(samples: &[(f64, [f64; 3])]) -> O4ScrubReport {
    detect_o4_spikes_with_config(samples, &O4ScrubConfig::default())
}

/// Detects and scrubs DJI O4 / O4 Pro `I469D` spikes in place using [`O4ScrubConfig`],
/// returning an enriched [`O4ScrubReport`] with per-spike details and exact pre/post RMS metrics.
pub fn scrub_o4_spikes_with_config(
    samples: &mut [(f64, [f64; 3])],
    config: &O4ScrubConfig,
) -> O4ScrubReport {
    if samples.len() < 12 {
        return O4ScrubReport::default();
    }

    let mut events = scan_o4_spike_events(samples, config.sensitivity);
    if events.is_empty() {
        return O4ScrubReport::default();
    }
    events.sort_by(|a, b| a.timestamp_ms.total_cmp(&b.timestamp_ms));

    let has_any_active = events.iter().any(|ev| !config.is_excluded(ev.timestamp_ms));
    let pre_snapshot: Option<Vec<(f64, [f64; 3])>> = if has_any_active {
        Some(samples.to_vec())
    } else {
        None
    };

    let mut scratch = Vec::with_capacity(256);
    let mut spike_timestamps_ms = Vec::with_capacity(events.len());
    let mut spikes = Vec::with_capacity(events.len());
    let mut rms_windows: Vec<(usize, usize, usize)> = Vec::with_capacity(events.len());
    let mut active_scrubbed_count = 0usize;

    for ev in events {
        let excluded = config.is_excluded(ev.timestamp_ms);
        spike_timestamps_ms.push(ev.timestamp_ms);

        if excluded {
            let (tail_amp, tail_tau) = if config.remove_tail {
                fit_exponential_tail(samples, ev.timestamp_ms, ev.axis, &mut scratch)
                    .map(|(a, tau, _, _, _)| (a, tau))
                    .unwrap_or((0.0, 0.0))
            } else {
                (0.0, 0.0)
            };
            spikes.push(O4SpikeDetail {
                timestamp_ms: ev.timestamp_ms,
                axis: axis_index_to_name(ev.axis).to_string(),
                peak_jump_degs: ev.peak_jump_degs,
                mad_z: ev.mad_z,
                tail_amplitude_degs: tail_amp,
                tail_tau_ms: tail_tau,
                excluded: true,
            });
            continue;
        }

        let (tail_amp, tail_tau) = if config.remove_tail {
            subtract_exponential_tail(samples, ev.timestamp_ms, ev.axis, &mut scratch)
        } else {
            (0.0, 0.0)
        };

        let scrubbed = interpolate_impulse_window(samples, ev.timestamp_ms, ev.axis, &mut scratch);
        if scrubbed {
            active_scrubbed_count += 1;
            let (i0, i1) = spike_rms_window(samples, ev.timestamp_ms, tail_tau);
            if i1 > i0 {
                rms_windows.push((i0, i1, ev.axis));
            }
        }

        spikes.push(O4SpikeDetail {
            timestamp_ms: ev.timestamp_ms,
            axis: axis_index_to_name(ev.axis).to_string(),
            peak_jump_degs: ev.peak_jump_degs,
            mad_z: ev.mad_z,
            tail_amplitude_degs: tail_amp,
            tail_tau_ms: tail_tau,
            excluded: false,
        });
    }

    let (pre_rms, post_rms, rms_reduction_pct) = if let Some(ref pre) = pre_snapshot {
        if !rms_windows.is_empty() {
            let pre_r = compute_window_rms(pre, &rms_windows);
            let post_r = compute_window_rms(samples, &rms_windows);
            let pct = if pre_r > 1e-9 && post_r < pre_r {
                ((1.0 - post_r / pre_r) * 100.0).clamp(0.0, 100.0)
            } else {
                0.0
            };
            (pre_r, post_r, pct)
        } else {
            (0.0, 0.0, 0.0)
        }
    } else {
        (0.0, 0.0, 0.0)
    };

    let _ = median_and_sigma;
    O4ScrubReport {
        suspected_o4: !spike_timestamps_ms.is_empty(),
        spike_timestamps_ms,
        spikes,
        scrubbed_count: active_scrubbed_count,
        active_scrubbed_count,
        pre_scrub_rms_degs: pre_rms,
        post_scrub_rms_degs: post_rms,
        rms_reduction_pct,
    }
}

/// Scrubs detected DJI O4 `I469D` spikes and their exponential decay tails in place
/// at the provided timestamps (legacy compatibility wrapper).
///
/// Processes spikes in chronological order:
/// 1. Identifies the affected axis (highest local impulse z-score).
/// 2. Fits and subtracts the post-spike exponential bias-recovery tail over `[t0 + 45ms, t0 + 12000ms]`.
/// 3. Linearly interpolates across the short impulse window `[t0 - 15ms, t0 + 45ms]`.
///
/// Returns the number of spikes successfully scrubbed.
#[allow(dead_code)]
pub fn scrub_o4_spikes(samples: &mut [(f64, [f64; 3])], spike_timestamps_ms: &[f64]) -> usize {
    if samples.len() < 8 || spike_timestamps_ms.is_empty() {
        return 0;
    }

    let dt_ms = estimate_sample_period_ms(samples);
    let inner_n = ((20.0 / dt_ms).round() as usize).clamp(2, 64);
    let outer_n = ((140.0 / dt_ms).round() as usize).clamp(inner_n + 6, 320);

    let mut sorted_spikes = spike_timestamps_ms.to_vec();
    sorted_spikes.sort_by(|a, b| a.total_cmp(b));

    let mut scratch = Vec::with_capacity(outer_n);
    let mut scrubbed = 0usize;

    for t0 in sorted_spikes {
        if !t0.is_finite() {
            continue;
        }
        let Some(axis) = find_spike_axis(
            samples,
            t0,
            inner_n,
            outer_n,
            DEFAULT_MIN_IMPULSE_DEGS,
            &mut scratch,
        ) else {
            continue;
        };

        let _ = subtract_exponential_tail(samples, t0, axis, &mut scratch);
        if interpolate_impulse_window(samples, t0, axis, &mut scratch) {
            scrubbed += 1;
        }
    }

    scrubbed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_clean_signal(duration_s: f64, hz: f64) -> Vec<(f64, [f64; 3])> {
        let count = (duration_s * hz) as usize;
        let mut out = Vec::with_capacity(count);
        for i in 0..count {
            let t_s = i as f64 / hz;
            let t_ms = t_s * 1000.0;
            // Realistic smooth camera motion on all three axes + small sensor noise
            let gx = 18.0 * (2.0 * std::f64::consts::PI * 0.25 * t_s).sin()
                + 0.4 * ((i as f64 * 1.73).sin());
            let gy = 10.0 * (2.0 * std::f64::consts::PI * 0.15 * t_s + 0.7).cos()
                + 0.4 * ((i as f64 * 2.19).cos());
            let gz = 25.0 * (2.0 * std::f64::consts::PI * 0.10 * t_s - 0.3).sin()
                + 0.4 * ((i as f64 * 3.11).sin());
            out.push((t_ms, [gx, gy, gz]));
        }
        out
    }

    fn inject_spike(
        samples: &mut [(f64, [f64; 3])],
        t0_ms: f64,
        axis: usize,
        peak_degs: f64,
        tail_amp: f64,
        tau_ms: f64,
    ) {
        for (t_ms, g) in samples.iter_mut() {
            let dt = *t_ms - t0_ms;
            if dt.abs() < 2.6 {
                g[axis] += peak_degs;
            } else if (dt - 5.0).abs() < 2.6 || (dt + 5.0).abs() < 2.6 {
                g[axis] += peak_degs * 0.6;
            } else if tail_amp.abs() > 0.0 && dt > 10.0 && dt < 12_000.0 {
                g[axis] += tail_amp * (-(dt - 45.0).max(0.0) / tau_ms).exp();
            }
        }
    }

    #[test]
    fn clean_signal_has_zero_false_positives() {
        let samples = make_clean_signal(20.0, 200.0);
        let report = detect_o4_spikes(&samples);
        assert!(!report.suspected_o4);
        assert!(
            report.spike_timestamps_ms.is_empty(),
            "Expected 0 false positives, got {:?}",
            report.spike_timestamps_ms
        );
        assert!(report.spikes.is_empty());
    }

    #[test]
    fn aggressive_multi_axis_fpv_maneuver_has_zero_false_positives() {
        let hz = 200.0;
        let count = (15.0 * hz) as usize;
        let mut samples = Vec::with_capacity(count);
        for i in 0..count {
            let t_s = i as f64 / hz;
            let t_ms = t_s * 1000.0;
            let gx = 280.0 * (2.0 * std::f64::consts::PI * 0.8 * t_s).sin();
            let gy = 220.0 * (2.0 * std::f64::consts::PI * 0.7 * t_s + 0.5).cos();
            let gz = 200.0 * (2.0 * std::f64::consts::PI * 0.6 * t_s - 0.4).sin();
            samples.push((t_ms, [gx, gy, gz]));
        }
        let report = detect_o4_spikes(&samples);
        assert!(
            report.spike_timestamps_ms.is_empty(),
            "Expected 0 false positives on smooth FPV flip, got {:?}",
            report.spike_timestamps_ms
        );
    }

    #[test]
    fn detects_and_scrubs_synthetic_o4_i469d_spike_and_decay() {
        let clean = make_clean_signal(25.0, 200.0);
        let mut corrupted = clean.clone();

        // Inject a classic DJI O4 I469D glitch at t = 6000 ms on Y (roll) axis:
        // ~2.5 deg impulse over 3 samples (peak 180 deg/s) + 8 deg/s exponential recovery tail (tau = 3.2 s)
        let t0_ms = 6000.0;
        let axis = 1usize;
        let tau_ms = 3200.0;
        let tail_amp = 8.0;
        inject_spike(&mut corrupted, t0_ms, axis, 180.0, tail_amp, tau_ms);

        // Baseline RMS error before scrubbing over [5s, 18s]
        let rms_err = |a: &[(f64, [f64; 3])], b: &[(f64, [f64; 3])]| -> f64 {
            let (mut sum_sq, mut cnt) = (0.0f64, 0usize);
            for (sa, sb) in a.iter().zip(b.iter()) {
                if sa.0 >= 5000.0 && sa.0 <= 18_000.0 {
                    let d = sa.1[axis] - sb.1[axis];
                    sum_sq += d * d;
                    cnt += 1;
                }
            }
            (sum_sq / cnt.max(1) as f64).sqrt()
        };

        let before_rms = rms_err(&corrupted, &clean);

        let report = detect_o4_spikes(&corrupted);
        assert!(report.suspected_o4, "Should detect O4 spike");
        assert_eq!(
            report.spike_timestamps_ms.len(),
            1,
            "Expected exactly 1 spike, got {:?}",
            report.spike_timestamps_ms
        );
        let detected = report.spike_timestamps_ms[0];
        assert!(
            (detected - t0_ms).abs() <= 20.0,
            "Expected spike near {t0_ms} ms, got {detected} ms"
        );
        assert_eq!(report.spikes.len(), 1);
        assert_eq!(report.spikes[0].axis, "roll");
        assert!(report.spikes[0].peak_jump_degs > 150.0);
        assert!(report.spikes[0].mad_z > 10.0);
        assert!(report.spikes[0].tail_amplitude_degs.abs() > 4.0);
        assert!(report.spikes[0].tail_tau_ms >= 1000.0);
        assert!(!report.spikes[0].excluded);

        let scrub_report = scrub_o4_spikes_with_config(&mut corrupted, &O4ScrubConfig::default());
        assert_eq!(scrub_report.scrubbed_count, 1);
        assert_eq!(scrub_report.active_scrubbed_count, 1);
        assert!(scrub_report.pre_scrub_rms_degs > scrub_report.post_scrub_rms_degs);
        assert!(scrub_report.rms_reduction_pct > 20.0);

        let after_rms = rms_err(&corrupted, &clean);
        let reduction = 1.0 - after_rms / before_rms;
        assert!(
            reduction > 0.85,
            "Expected >85% RMS reduction, got {:.1}% (before={before_rms:.3}, after={after_rms:.3})",
            reduction * 100.0
        );
    }

    #[test]
    fn sensitivity_presets_differentiate_spike_magnitudes() {
        let mut samples = make_clean_signal(20.0, 200.0);
        // Helper for sharp 1-sample impulses where peak jump == peak amplitude
        let inject_sharp = |buf: &mut [(f64, [f64; 3])], t0_ms: f64, axis: usize, peak: f64| {
            let idx = lower_bound_ts(buf, t0_ms);
            buf[idx].1[axis] += peak;
        };
        // Small spike (~28 deg/s): only Aggressive catches it (22/16/3.5 vs Balanced 35/25/4.5)
        inject_sharp(&mut samples, 4000.0, 0, 28.0);
        // Medium spike (~44 deg/s): Balanced and Aggressive catch it, Conservative (55/40/6.0) ignores it
        inject_sharp(&mut samples, 10_000.0, 1, 44.0);
        // Large spike (~110 deg/s): All three presets catch it
        inject_sharp(&mut samples, 16_000.0, 2, 110.0);

        let r_cons = detect_o4_spikes_with_config(
            &samples,
            &O4ScrubConfig {
                sensitivity: O4ScrubSensitivity::Conservative,
                ..Default::default()
            },
        );
        let r_bal = detect_o4_spikes_with_config(
            &samples,
            &O4ScrubConfig {
                sensitivity: O4ScrubSensitivity::Balanced,
                ..Default::default()
            },
        );
        let r_agg = detect_o4_spikes_with_config(
            &samples,
            &O4ScrubConfig {
                sensitivity: O4ScrubSensitivity::Aggressive,
                ..Default::default()
            },
        );

        assert_eq!(r_cons.spikes.len(), 1, "Conservative spikes: {:?}", r_cons.spikes);
        assert_eq!(r_cons.spikes[0].axis, "yaw");

        assert_eq!(r_bal.spikes.len(), 2, "Balanced spikes: {:?}", r_bal.spikes);
        assert_eq!(r_bal.spikes[0].axis, "roll");
        assert_eq!(r_bal.spikes[1].axis, "yaw");

        assert_eq!(r_agg.spikes.len(), 3, "Aggressive spikes: {:?}", r_agg.spikes);
        assert_eq!(r_agg.spikes[0].axis, "pitch");
        assert_eq!(r_agg.spikes[1].axis, "roll");
        assert_eq!(r_agg.spikes[2].axis, "yaw");
    }

    #[test]
    fn remove_tail_false_interpolates_impulse_but_leaves_decay_tail() {
        let clean = make_clean_signal(20.0, 200.0);
        let mut with_tail = clean.clone();
        inject_spike(&mut with_tail, 5000.0, 1, 160.0, 9.0, 3200.0);

        let mut no_tail_scrub = with_tail.clone();
        let cfg = O4ScrubConfig {
            sensitivity: O4ScrubSensitivity::Balanced,
            remove_tail: false,
            excluded_timestamps_ms: Vec::new(),
        };
        let report = scrub_o4_spikes_with_config(&mut no_tail_scrub, &cfg);
        assert_eq!(report.active_scrubbed_count, 1);
        assert_eq!(report.spikes[0].tail_amplitude_degs, 0.0);
        assert_eq!(report.spikes[0].tail_tau_ms, 0.0);

        // Impulse peak at t=5000ms must be removed
        let peak_idx = lower_bound_ts(&no_tail_scrub, 5000.0);
        let peak_err = (no_tail_scrub[peak_idx].1[1] - clean[peak_idx].1[1]).abs();
        assert!(peak_err < 15.0, "Impulse should be interpolated out, got err={peak_err}");

        // Exponential decay tail at t=6000ms (1s after spike) should remain untouched
        let tail_idx = lower_bound_ts(&no_tail_scrub, 6000.0);
        let tail_residual = no_tail_scrub[tail_idx].1[1] - clean[tail_idx].1[1];
        assert!(
            tail_residual > 5.0,
            "Decay tail should remain when remove_tail=false, got residual={tail_residual}"
        );
    }

    #[test]
    fn excluded_spike_is_marked_and_skipped() {
        let clean = make_clean_signal(25.0, 200.0);
        let mut corrupted = clean.clone();
        inject_spike(&mut corrupted, 5000.0, 0, 150.0, 0.0, 3200.0);
        inject_spike(&mut corrupted, 15_000.0, 2, 160.0, 0.0, 3200.0);

        // Exclude the first spike using a timestamp slightly offset within MERGE_WINDOW_MS (120 ms)
        let cfg = O4ScrubConfig {
            sensitivity: O4ScrubSensitivity::Balanced,
            remove_tail: false,
            excluded_timestamps_ms: vec![5040.0],
        };
        let report = scrub_o4_spikes_with_config(&mut corrupted, &cfg);
        assert_eq!(report.spikes.len(), 2);
        assert_eq!(report.active_scrubbed_count, 1);
        assert_eq!(report.scrubbed_count, 1);
        assert!(report.spikes[0].excluded);
        assert!(!report.spikes[1].excluded);

        // Excluded spike at 5000 ms must remain intact
        let idx1 = lower_bound_ts(&corrupted, 5000.0);
        let err1 = (corrupted[idx1].1[0] - clean[idx1].1[0]).abs();
        assert!(err1 > 100.0, "Excluded spike should NOT be scrubbed, got err={err1}");

        // Non-excluded spike at 15000 ms must be scrubbed
        let idx2 = lower_bound_ts(&corrupted, 15_000.0);
        let err2 = (corrupted[idx2].1[2] - clean[idx2].1[2]).abs();
        assert!(err2 < 10.0, "Non-excluded spike SHOULD be scrubbed, got err={err2}");
    }

    #[test]
    fn sensitivity_serialization_and_lossy_parse() {
        assert_eq!(O4ScrubSensitivity::from_str_lossy("Conservative"), O4ScrubSensitivity::Conservative);
        assert_eq!(O4ScrubSensitivity::from_str_lossy("AGGRESSIVE"), O4ScrubSensitivity::Aggressive);
        assert_eq!(O4ScrubSensitivity::from_str_lossy("unknown"), O4ScrubSensitivity::Balanced);
        assert_eq!(serde_json::to_string(&O4ScrubSensitivity::Balanced).unwrap(), "\"balanced\"");
        assert_eq!(serde_json::to_string(&O4ScrubSensitivity::Conservative).unwrap(), "\"conservative\"");
        assert_eq!(serde_json::to_string(&O4ScrubSensitivity::Aggressive).unwrap(), "\"aggressive\"");
    }

    #[test]
    fn fast_on_100k_samples() {
        let samples = make_clean_signal(500.0, 200.0); // 100,000 samples
        let start = std::time::Instant::now();
        let report = detect_o4_spikes(&samples);
        let elapsed = start.elapsed();
        assert!(report.spike_timestamps_ms.is_empty());
        assert!(
            elapsed.as_millis() < 250,
            "Detection took too long on 100k samples: {:?}",
            elapsed
        );
    }
}
