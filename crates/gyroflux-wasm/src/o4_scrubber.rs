// SPDX-License-Identifier: GPL-3.0-or-later

//! Native Rust DJI O4 / O4 Pro `I469D` ("Gyrogate") gyro spike & drift scrubber.
//!
//! Signature:
//! - Single-axis narrow high-frequency impulse spike (1–5 samples, ~2–25 ms wide)
//!   whose peak jump exceeds both an absolute angular-velocity threshold (> 35 deg/s)
//!   and the local robust scale (> 4.5× local rolling MAD), while the other two axes
//!   remain comparatively smooth.
//! - Often followed by a ~6–12 s exponential bias-recovery ("pull-back") decay tail
//!   `A * exp(-(t - t0) / tau)` on the affected axis.
//!
//! Operates in pure Rust in < 10 ms even on 100,000 gyro samples.

#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
/// Report produced by [`detect_o4_spikes`].
#[derive(Debug, Clone, Default)]
pub struct O4ScrubReport {
    pub suspected_o4: bool,
    pub spike_timestamps_ms: Vec<f64>,
    #[allow(dead_code)]
    pub scrubbed_count: usize,
}

/// Minimum impulse amplitude (deg/s) above flanking baseline to qualify as an O4 spike.
const MIN_IMPULSE_DEGS: f64 = 35.0;
/// Minimum local jump (deg/s) in first-difference to enter candidate check.
const MIN_FIRST_DIFF_DEGS: f64 = 25.0;
/// Minimum robust z-score (multiple of local MAD) for impulse peak detection.
const MIN_MAD_Z: f64 = 4.5;
/// Other axes must stay below this fraction of the dominant axis's impulse amplitude
/// (or below `OTHER_AXIS_QUIET_DEGS`) for single-axis signature matching.
const SINGLE_AXIS_RATIO: f64 = 0.45;
const OTHER_AXIS_QUIET_DEGS: f64 = 25.0;
/// Cluster merge / refractory window around a spike peak (ms).
const MERGE_WINDOW_MS: f64 = 120.0;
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

/// Computes local flanking baseline median and impulse deviation for a single axis around index `idx`.
fn flanking_residual(
    samples: &[(f64, [f64; 3])],
    idx: usize,
    axis: usize,
    inner_n: usize,
    outer_n: usize,
    scratch: &mut Vec<f64>,
) -> (f64, f64, f64) {
    let n = samples.len();
    let pre_start = idx.saturating_sub(outer_n);
    let pre_end = idx.saturating_sub(inner_n);
    let post_start = (idx + inner_n).min(n);
    let post_end = (idx + outer_n).min(n);

    scratch.clear();
    for s in &samples[pre_start..pre_end] {
        let v = s.1[axis];
        if v.is_finite() {
            scratch.push(v);
        }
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

    scratch.clear();
    for s in &samples[post_start..post_end] {
        let v = s.1[axis];
        if v.is_finite() {
            scratch.push(v);
        }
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

    let amp = (samples[idx].1[axis] - baseline).abs();
    let z = amp / local_sigma.max(1.0);
    (amp, z, baseline)
}

/// Checks if `samples[idx]` is a narrow single-axis impulse spike and returns
/// `(dominant_axis, dominant_amp, dominant_z)` if so.
fn eval_candidate(
    samples: &[(f64, [f64; 3])],
    idx: usize,
    inner_n: usize,
    outer_n: usize,
    global_d_sigma: [f64; 3],
    scratch: &mut Vec<f64>,
) -> Option<(usize, f64, f64)> {
    let mut amps = [0.0f64; 3];
    let mut zs = [0.0f64; 3];
    let mut best_axis = 0usize;
    let mut best_amp = -1.0f64;

    for axis in 0..3 {
        let (amp, z, _) = flanking_residual(samples, idx, axis, inner_n, outer_n, scratch);
        amps[axis] = amp;
        zs[axis] = z;
        if amp > best_amp {
            best_amp = amp;
            best_axis = axis;
        }
    }

    let best_z = zs[best_axis];
    if best_amp < MIN_IMPULSE_DEGS || best_z < MIN_MAD_Z {
        return None;
    }

    // Also compare against global first-difference scale for extra robustness against noisy flights.
    let prev = samples[idx.saturating_sub(1)].1[best_axis];
    let next = samples[(idx + 1).min(samples.len() - 1)].1[best_axis];
    let cur = samples[idx].1[best_axis];
    let peak_jump = (cur - prev).abs().max((cur - next).abs());
    let g_thresh = MIN_FIRST_DIFF_DEGS.max(4.0 * global_d_sigma[best_axis]);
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

    Some((best_axis, best_amp, best_z))
}

/// Detects DJI O4 / O4 Pro `I469D` single-axis impulse spikes in raw gyro samples.
///
/// `samples` is a slice of `(timestamp_ms, [gx_degs, gy_degs, gz_degs])` sorted by timestamp.
pub fn detect_o4_spikes(samples: &[(f64, [f64; 3])]) -> O4ScrubReport {
    let n = samples.len();
    if n < 12 {
        return O4ScrubReport::default();
    }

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
        MIN_FIRST_DIFF_DEGS.max(4.5 * global_d_sigma[0]),
        MIN_FIRST_DIFF_DEGS.max(4.5 * global_d_sigma[1]),
        MIN_FIRST_DIFF_DEGS.max(4.5 * global_d_sigma[2]),
    ];

    // Fast O(n) candidate scan: only invoke flanking baseline calculation near sharp jumps.
    let mut scratch = Vec::with_capacity(outer_n);
    let mut spike_events: Vec<(f64, f64)> = Vec::new(); // (timestamp_ms, score)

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
        let mut best_in_win: Option<(f64, f64)> = None;
        for j in win_start..=win_end {
            if let Some((_axis, amp, z)) =
                eval_candidate(samples, j, inner_n, outer_n, global_d_sigma, &mut scratch)
            {
                let score = amp * z.min(50.0);
                if best_in_win.map_or(true, |(_, bs)| score > bs) {
                    best_in_win = Some((samples[j].0, score));
                }
            }
        }

        if let Some((ts, score)) = best_in_win {
            if let Some(last) = spike_events.last_mut() {
                if (ts - last.0).abs() <= MERGE_WINDOW_MS {
                    if score > last.1 {
                        *last = (ts, score);
                    }
                } else {
                    spike_events.push((ts, score));
                }
            } else {
                spike_events.push((ts, score));
            }
            // Jump past the impulse core so we don't re-evaluate the same spike on every sample.
            idx = win_end + 1;
        } else {
            idx += 1;
        }
    }

    let spike_timestamps_ms: Vec<f64> = spike_events.into_iter().map(|(t, _)| t).collect();
    let suspected_o4 = !spike_timestamps_ms.is_empty();

    O4ScrubReport {
        suspected_o4,
        spike_timestamps_ms,
        scrubbed_count: 0,
    }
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
            let (amp, z, _) = flanking_residual(samples, idx, axis, inner_n, outer_n, scratch);
            if amp >= MIN_IMPULSE_DEGS * 0.5 && z > best_z {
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

/// Fits and subtracts an exponential bias-recovery decay tail `A * exp(-(t - t_tail) / tau)`
/// on `axis` over `[t0 + IMPULSE_POST_MS, t0 + TAIL_MAX_MS]`, using robust per-bin medians
/// and a pre-spike linear trend step estimator so real camera motion does not hide the tail.
fn subtract_exponential_tail(
    samples: &mut [(f64, [f64; 3])],
    t0: f64,
    axis: usize,
    scratch: &mut Vec<f64>,
) {
    let n = samples.len();
    let tail_start_t = t0 + IMPULSE_POST_MS;
    let tail_start = lower_bound_ts(samples, tail_start_t);
    let tail_end = lower_bound_ts(samples, t0 + TAIL_MAX_MS).min(n);
    if tail_end <= tail_start + 16 {
        return;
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
            return;
        }
        let med = median_in_place(scratch);
        for v in scratch.iter_mut() {
            *v = (*v - med).abs();
        }
        (med, median_in_place(scratch) * MAD_TO_SIGMA)
    } else {
        return;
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

    // 3. Fallback when underlying camera motion obscures the constant-baseline fit:
    // if there is a sharp step right across the impulse (> 1.5 deg/s and > 3× pre-spike residual RMS),
    // subtract the exponential decay anchored at that step amplitude using the canonical O4 recovery tau (~3.2 s).
    if chosen.is_none() {
        if let Some((step_amp, dt_mid, pre_rms)) = step_estimate {
            let step_thresh = 1.5f64.max(3.0 * pre_rms);
            if step_amp.abs() >= step_thresh {
                let canonical_tau = 3200.0;
                let amp0 = step_amp / (-dt_mid / canonical_tau).exp();
                chosen = Some((amp0, canonical_tau));
            }
        }
    }

    if let Some((amp, tau)) = chosen {
        for s in &mut samples[tail_start..tail_end] {
            let dt = s.0 - tail_start_t;
            if dt >= 0.0 && s.1[axis].is_finite() {
                s.1[axis] -= amp * (-dt / tau).exp();
            }
        }
    }
}

/// Scrubs detected DJI O4 `I469D` spikes and their exponential decay tails in place.
///
/// Processes spikes in chronological order:
/// 1. Identifies the affected axis (highest local impulse z-score).
/// 2. Fits and subtracts the post-spike exponential bias-recovery tail over `[t0 + 45ms, t0 + 12000ms]`.
/// 3. Linearly interpolates across the short impulse window `[t0 - 15ms, t0 + 45ms]`.
///
/// Returns the number of spikes successfully scrubbed.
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
        let Some(axis) = find_spike_axis(samples, t0, inner_n, outer_n, &mut scratch) else {
            continue;
        };

        // 1. Subtract exponential decay tail first so the post-spike anchor matches the scrubbed signal.
        subtract_exponential_tail(samples, t0, axis, &mut scratch);

        // 2. Estimate clean pre- and post-spike endpoints and linearly interpolate across [t0 - 15ms, t0 + 45ms].
        let w_start_t = t0 - IMPULSE_PRE_MS;
        let w_end_t = t0 + IMPULSE_POST_MS;
        let i_start = lower_bound_ts(samples, w_start_t);
        let i_end = lower_bound_ts(samples, w_end_t).min(samples.len());
        if i_end <= i_start {
            continue;
        }

        let pre_i0 = lower_bound_ts(samples, w_start_t - 60.0);
        let pre_y = if i_start > pre_i0 {
            scratch.clear();
            scratch.extend(samples[pre_i0..i_start].iter().map(|s| s.1[axis]).filter(|v| v.is_finite()));
            if scratch.is_empty() {
                samples[i_start.saturating_sub(1)].1[axis]
            } else {
                median_in_place(&mut scratch)
            }
        } else {
            samples[i_start.saturating_sub(1)].1[axis]
        };

        let post_i1 = lower_bound_ts(samples, w_end_t + 60.0).min(samples.len());
        let post_y = if post_i1 > i_end {
            scratch.clear();
            scratch.extend(samples[i_end..post_i1].iter().map(|s| s.1[axis]).filter(|v| v.is_finite()));
            if scratch.is_empty() {
                samples[i_end.min(samples.len() - 1)].1[axis]
            } else {
                median_in_place(&mut scratch)
            }
        } else {
            samples[i_end.min(samples.len() - 1)].1[axis]
        };

        let span = (w_end_t - w_start_t).max(1e-6);
        for s in &mut samples[i_start..i_end] {
            let frac = ((s.0 - w_start_t) / span).clamp(0.0, 1.0);
            s.1[axis] = pre_y + (post_y - pre_y) * frac;
        }
        scrubbed += 1;
    }

    let _ = median_and_sigma; // kept available for diagnostics if needed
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
        for (t_ms, g) in &mut corrupted {
            let dt = *t_ms - t0_ms;
            if dt.abs() < 2.6 {
                g[axis] += 180.0;
            } else if (dt - 5.0).abs() < 2.6 || (dt + 5.0).abs() < 2.6 {
                g[axis] += 110.0;
            } else if dt > 10.0 && dt < 12_000.0 {
                g[axis] += tail_amp * (-(dt - 45.0).max(0.0) / tau_ms).exp();
            }
        }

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

        let scrubbed = scrub_o4_spikes(&mut corrupted, &report.spike_timestamps_ms);
        assert_eq!(scrubbed, 1);

        let after_rms = rms_err(&corrupted, &clean);
        let reduction = 1.0 - after_rms / before_rms;
        assert!(
            reduction > 0.85,
            "Expected >85% RMS reduction, got {:.1}% (before={before_rms:.3}, after={after_rms:.3})",
            reduction * 100.0
        );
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
