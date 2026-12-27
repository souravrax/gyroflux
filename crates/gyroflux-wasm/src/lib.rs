// SPDX-License-Identifier: GPL-3.0-or-later

//! Pure-Rust WebAssembly stabilization engine (`gyroflux-wasm`).
//!
//! Exports `GyrofluxWasmEngine` wrapping `gyroflow-core`'s pure-CPU math path:
//! - Chunked `FileReaderSync` telemetry parsing (DJI O4, GoPro, Insta360, Sony, `.bbl`, `.gcsv`)
//! - Native Rust DJI O4 `I469D` gyro spike & 12 s decay-tail scrubber
//! - Lens profile database search, selection, and auto-matching
//! - Exact `KernelParams` (416 bytes) + rolling-shutter matrix packing for WebGPU

mod o4_scrubber;
#[cfg(target_arch = "wasm32")]
mod reader;

use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, Ordering::SeqCst},
    Arc,
};

use gyroflow_core::filtering::{Lowpass, Median};
#[cfg(target_arch = "wasm32")]
use gyroflow_core::gyro_source::FileLoadOptions;
use gyroflow_core::gyro_source::{GyroSource, TimeIMU, TimeQuat};
use gyroflow_core::lens_profile::LensProfile;
use gyroflow_core::stabilization::{
    distortion_model_from_name, projection, ComputeParams, FrameTransform, Interpolation, KernelParams,
};
use gyroflow_core::stabilization_params::{BackgroundMode, ReadoutDirection};
use gyroflow_core::synchronization::{optimsync::OptimSync, GrayImage, PoseEstimator, SyncParams};
use gyroflow_core::{GyroflowProjectType, StabilizationManager};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

/// Installs a browser console panic hook for better WASM error diagnostics.
#[wasm_bindgen]
pub fn init_panic_hook() {
    console_error_panic_hook::set_once();
}

/// Returns the byte size of `gyroflow_core::stabilization::KernelParams` (416 bytes).
#[wasm_bindgen]
pub fn kernel_params_size() -> usize {
    std::mem::size_of::<KernelParams>()
}

/// Returns the crate version.
#[wasm_bindgen]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// Stabilization parameters matching `web/src/contracts/types.ts` exactly (camelCase JSON).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StabilizationParamsState {
    pub enabled: bool,
    // Stabilization
    pub smoothing_method: String,
    pub smoothness: f64,
    pub per_axis: bool,
    pub smoothness_pitch: f64,
    pub smoothness_yaw: f64,
    pub smoothness_roll: f64,
    pub max_smoothness: f64,
    pub max_smoothness_at_high_velocity: f64,
    pub second_pass: bool,
    pub fov: f64,
    pub fov_overview: bool,
    pub show_safe_area: bool,
    pub lens_correction_amount: f64,
    pub adaptive_zoom: f64,
    pub zooming_method: String,
    pub zooming_algorithm: String,
    pub zoom_limit_percent: f64,
    pub zoom_limit_iterations: usize,
    // Horizon Lock
    pub horizon_lock_enabled: bool,
    pub horizon_lock_amount: f64,
    pub horizon_roll_deg: f64,
    pub horizon_lock_pitch_enabled: bool,
    pub horizon_lock_pitch_deg: f64,
    pub horizon_auto_lock: bool,
    pub turn_threshold: f64,
    pub turn_smoothness_ms: f64,
    pub turn_multiplier: f64,
    // Rolling shutter & speed & 3D rotation
    pub frame_readout_time_ms: f64,
    pub frame_readout_direction: String,
    pub video_speed: f64,
    pub video_speed_affects_smoothing: bool,
    pub video_speed_affects_zooming: bool,
    pub additional_rotation_pitch: f64,
    pub additional_rotation_yaw: f64,
    pub additional_rotation_roll: f64,
    // Video & Lens
    pub video_rotation_deg: f64,
    pub output_projection: String,
    pub underwater: bool,
    // Motion data
    pub low_pass_filter_enabled: bool,
    pub low_pass_filter_hz: f64,
    pub median_filter_enabled: bool,
    pub median_filter_samples: i32,
    pub imu_rotation_enabled: bool,
    pub imu_rotation_pitch: f64,
    pub imu_rotation_roll: f64,
    pub imu_rotation_yaw: f64,
    pub gyro_bias_enabled: bool,
    pub gyro_bias_x: f64,
    pub gyro_bias_y: f64,
    pub gyro_bias_z: f64,
    pub imu_orientation: String,
    pub integration_method: String,
    pub gyro_offset_ms: f64,
    pub o4_gyro_scrub_enabled: bool,
    // Background & Advanced
    pub background_mode: String,
    pub background_color: String,
    pub background_margin: f64,
    pub background_margin_feather: f64,
    pub interpolation: String,
}

impl Default for StabilizationParamsState {
    fn default() -> Self {
        Self {
            enabled: true,
            smoothing_method: "default".to_string(),
            smoothness: 0.5,
            per_axis: false,
            smoothness_pitch: 0.5,
            smoothness_yaw: 0.5,
            smoothness_roll: 0.5,
            max_smoothness: 1.0,
            max_smoothness_at_high_velocity: 0.1,
            second_pass: true,
            fov: 1.0,
            fov_overview: false,
            show_safe_area: false,
            lens_correction_amount: 1.0,
            adaptive_zoom: 4.0,
            zooming_method: "dynamic".to_string(),
            zooming_algorithm: "envelope".to_string(),
            zoom_limit_percent: 130.0,
            zoom_limit_iterations: 5,
            horizon_lock_enabled: false,
            horizon_lock_amount: 100.0,
            horizon_roll_deg: 0.0,
            horizon_lock_pitch_enabled: false,
            horizon_lock_pitch_deg: 0.0,
            horizon_auto_lock: false,
            turn_threshold: 5.0,
            turn_smoothness_ms: 500.0,
            turn_multiplier: 1.0,
            frame_readout_time_ms: 0.0,
            frame_readout_direction: "top_to_bottom".to_string(),
            video_speed: 1.0,
            video_speed_affects_smoothing: true,
            video_speed_affects_zooming: true,
            additional_rotation_pitch: 0.0,
            additional_rotation_yaw: 0.0,
            additional_rotation_roll: 0.0,
            video_rotation_deg: 0.0,
            output_projection: "automatic".to_string(),
            underwater: false,
            low_pass_filter_enabled: false,
            low_pass_filter_hz: 50.0,
            median_filter_enabled: false,
            median_filter_samples: 5,
            imu_rotation_enabled: false,
            imu_rotation_pitch: 0.0,
            imu_rotation_roll: 0.0,
            imu_rotation_yaw: 0.0,
            gyro_bias_enabled: false,
            gyro_bias_x: 0.0,
            gyro_bias_y: 0.0,
            gyro_bias_z: 0.0,
            imu_orientation: "XYZ".to_string(),
            integration_method: "vqf".to_string(),
            gyro_offset_ms: 0.0,
            o4_gyro_scrub_enabled: false,
            background_mode: "solid".to_string(),
            background_color: "#111111".to_string(),
            background_margin: 0.2,
            background_margin_feather: 0.05,
            interpolation: "Lanczos4".to_string(),
        }
    }
}

/// Partial JSON patch for `update_params`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct StabilizationParamsPatch {
    pub enabled: Option<bool>,
    pub smoothing_method: Option<String>,
    pub smoothness: Option<f64>,
    pub per_axis: Option<bool>,
    pub smoothness_pitch: Option<f64>,
    pub smoothness_yaw: Option<f64>,
    pub smoothness_roll: Option<f64>,
    pub max_smoothness: Option<f64>,
    pub max_smoothness_at_high_velocity: Option<f64>,
    pub second_pass: Option<bool>,
    pub fov: Option<f64>,
    pub fov_overview: Option<bool>,
    pub show_safe_area: Option<bool>,
    pub lens_correction_amount: Option<f64>,
    pub adaptive_zoom: Option<f64>,
    pub zooming_method: Option<String>,
    pub zooming_algorithm: Option<String>,
    pub zoom_limit_percent: Option<f64>,
    pub zoom_limit_iterations: Option<usize>,
    pub horizon_lock_enabled: Option<bool>,
    pub horizon_lock_amount: Option<f64>,
    pub horizon_roll_deg: Option<f64>,
    pub horizon_lock_pitch_enabled: Option<bool>,
    pub horizon_lock_pitch_deg: Option<f64>,
    pub horizon_auto_lock: Option<bool>,
    pub turn_threshold: Option<f64>,
    pub turn_smoothness_ms: Option<f64>,
    pub turn_multiplier: Option<f64>,
    pub frame_readout_time_ms: Option<f64>,
    pub frame_readout_direction: Option<String>,
    pub video_speed: Option<f64>,
    pub video_speed_affects_smoothing: Option<bool>,
    pub video_speed_affects_zooming: Option<bool>,
    pub additional_rotation_pitch: Option<f64>,
    pub additional_rotation_yaw: Option<f64>,
    pub additional_rotation_roll: Option<f64>,
    pub video_rotation_deg: Option<f64>,
    pub output_projection: Option<String>,
    pub underwater: Option<bool>,
    pub low_pass_filter_enabled: Option<bool>,
    pub low_pass_filter_hz: Option<f64>,
    pub median_filter_enabled: Option<bool>,
    pub median_filter_samples: Option<i32>,
    pub imu_rotation_enabled: Option<bool>,
    pub imu_rotation_pitch: Option<f64>,
    pub imu_rotation_roll: Option<f64>,
    pub imu_rotation_yaw: Option<f64>,
    pub gyro_bias_enabled: Option<bool>,
    pub gyro_bias_x: Option<f64>,
    pub gyro_bias_y: Option<f64>,
    pub gyro_bias_z: Option<f64>,
    pub imu_orientation: Option<String>,
    pub integration_method: Option<String>,
    pub gyro_offset_ms: Option<f64>,
    pub o4_gyro_scrub_enabled: Option<bool>,
    pub background_mode: Option<String>,
    pub background_color: Option<String>,
    pub background_margin: Option<f64>,
    pub background_margin_feather: Option<f64>,
    pub interpolation: Option<String>,
}

#[derive(PartialEq, Eq)]
struct ImuProcessingKey {
    o4_gyro_scrub_enabled: bool,
    low_pass_filter_enabled: bool,
    low_pass_filter_hz: u64,
    median_filter_enabled: bool,
    median_filter_samples: i32,
    imu_rotation_enabled: bool,
    imu_rotation_pitch: u64,
    imu_rotation_roll: u64,
    imu_rotation_yaw: u64,
    gyro_bias_enabled: bool,
    gyro_bias_x: u64,
    gyro_bias_y: u64,
    gyro_bias_z: u64,
    imu_orientation: String,
    integration_method: String,
}

impl StabilizationParamsState {
    fn imu_processing_key(&self) -> ImuProcessingKey {
        ImuProcessingKey {
            o4_gyro_scrub_enabled: self.o4_gyro_scrub_enabled,
            low_pass_filter_enabled: self.low_pass_filter_enabled,
            low_pass_filter_hz: self.low_pass_filter_hz.to_bits(),
            median_filter_enabled: self.median_filter_enabled,
            median_filter_samples: self.median_filter_samples,
            imu_rotation_enabled: self.imu_rotation_enabled,
            imu_rotation_pitch: self.imu_rotation_pitch.to_bits(),
            imu_rotation_roll: self.imu_rotation_roll.to_bits(),
            imu_rotation_yaw: self.imu_rotation_yaw.to_bits(),
            gyro_bias_enabled: self.gyro_bias_enabled,
            gyro_bias_x: self.gyro_bias_x.to_bits(),
            gyro_bias_y: self.gyro_bias_y.to_bits(),
            gyro_bias_z: self.gyro_bias_z.to_bits(),
            imu_orientation: self.imu_orientation.clone(),
            integration_method: self.integration_method.clone(),
        }
    }

    fn apply_patch(&mut self, patch: StabilizationParamsPatch) {
        if let Some(v) = patch.enabled { self.enabled = v; }
        if let Some(v) = patch.smoothing_method { self.smoothing_method = v; }
        if let Some(v) = patch.smoothness { self.smoothness = v.clamp(0.0, 1.0); }
        if let Some(v) = patch.per_axis { self.per_axis = v; }
        if let Some(v) = patch.smoothness_pitch { self.smoothness_pitch = v.clamp(0.0, 1.0); }
        if let Some(v) = patch.smoothness_yaw { self.smoothness_yaw = v.clamp(0.0, 1.0); }
        if let Some(v) = patch.smoothness_roll { self.smoothness_roll = v.clamp(0.0, 1.0); }
        if let Some(v) = patch.max_smoothness { self.max_smoothness = v.clamp(0.0, 1.0); }
        if let Some(v) = patch.max_smoothness_at_high_velocity { self.max_smoothness_at_high_velocity = v.clamp(0.0, 1.0); }
        if let Some(v) = patch.second_pass { self.second_pass = v; }
        if let Some(v) = patch.fov { self.fov = v.clamp(0.1, 3.0); }
        if let Some(v) = patch.fov_overview { self.fov_overview = v; }
        if let Some(v) = patch.show_safe_area { self.show_safe_area = v; }
        if let Some(v) = patch.lens_correction_amount { self.lens_correction_amount = v.clamp(0.0, 1.0); }
        if let Some(v) = patch.adaptive_zoom { self.adaptive_zoom = v.max(0.0); }
        if let Some(v) = patch.zooming_method { self.zooming_method = v; }
        if let Some(v) = patch.zooming_algorithm { self.zooming_algorithm = v; }
        if let Some(v) = patch.zoom_limit_percent { self.zoom_limit_percent = v.clamp(110.0, 300.0); }
        if let Some(v) = patch.zoom_limit_iterations { self.zoom_limit_iterations = v.clamp(1, 15); }
        if let Some(v) = patch.horizon_lock_enabled { self.horizon_lock_enabled = v; }
        if let Some(v) = patch.horizon_lock_amount { self.horizon_lock_amount = v.clamp(0.0, 100.0); }
        if let Some(v) = patch.horizon_roll_deg { self.horizon_roll_deg = v.clamp(-180.0, 180.0); }
        if let Some(v) = patch.horizon_lock_pitch_enabled { self.horizon_lock_pitch_enabled = v; }
        if let Some(v) = patch.horizon_lock_pitch_deg { self.horizon_lock_pitch_deg = v.clamp(-90.0, 90.0); }
        if let Some(v) = patch.horizon_auto_lock { self.horizon_auto_lock = v; }
        if let Some(v) = patch.turn_threshold { self.turn_threshold = v.max(0.0); }
        if let Some(v) = patch.turn_smoothness_ms { self.turn_smoothness_ms = v.max(0.0); }
        if let Some(v) = patch.turn_multiplier { self.turn_multiplier = v.clamp(0.0, 2.0); }
        if let Some(v) = patch.frame_readout_time_ms { self.frame_readout_time_ms = v.max(0.0); }
        if let Some(v) = patch.frame_readout_direction { self.frame_readout_direction = v; }
        if let Some(v) = patch.video_speed { self.video_speed = v.clamp(0.1, 10.0); }
        if let Some(v) = patch.video_speed_affects_smoothing { self.video_speed_affects_smoothing = v; }
        if let Some(v) = patch.video_speed_affects_zooming { self.video_speed_affects_zooming = v; }
        if let Some(v) = patch.additional_rotation_pitch { self.additional_rotation_pitch = v.clamp(-180.0, 180.0); }
        if let Some(v) = patch.additional_rotation_yaw { self.additional_rotation_yaw = v.clamp(-180.0, 180.0); }
        if let Some(v) = patch.additional_rotation_roll { self.additional_rotation_roll = v.clamp(-180.0, 180.0); }
        if let Some(v) = patch.video_rotation_deg { self.video_rotation_deg = v.clamp(-360.0, 360.0); }
        if let Some(v) = patch.output_projection { self.output_projection = v; }
        if let Some(v) = patch.underwater { self.underwater = v; }
        if let Some(v) = patch.low_pass_filter_enabled { self.low_pass_filter_enabled = v; }
        if let Some(v) = patch.low_pass_filter_hz { if v.is_finite() { self.low_pass_filter_hz = v.max(0.0); } }
        if let Some(v) = patch.median_filter_enabled { self.median_filter_enabled = v; }
        if let Some(v) = patch.median_filter_samples { self.median_filter_samples = v.max(0); }
        if let Some(v) = patch.imu_rotation_enabled { self.imu_rotation_enabled = v; }
        if let Some(v) = patch.imu_rotation_pitch { if v.is_finite() { self.imu_rotation_pitch = v; } }
        if let Some(v) = patch.imu_rotation_roll { if v.is_finite() { self.imu_rotation_roll = v; } }
        if let Some(v) = patch.imu_rotation_yaw { if v.is_finite() { self.imu_rotation_yaw = v; } }
        if let Some(v) = patch.gyro_bias_enabled { self.gyro_bias_enabled = v; }
        if let Some(v) = patch.gyro_bias_x { if v.is_finite() { self.gyro_bias_x = v; } }
        if let Some(v) = patch.gyro_bias_y { if v.is_finite() { self.gyro_bias_y = v; } }
        if let Some(v) = patch.gyro_bias_z { if v.is_finite() { self.gyro_bias_z = v; } }
        if let Some(v) = patch.imu_orientation { self.imu_orientation = v; }
        if let Some(v) = patch.integration_method { self.integration_method = v; }
        if let Some(v) = patch.gyro_offset_ms { if v.is_finite() { self.gyro_offset_ms = v; } }
        if let Some(v) = patch.o4_gyro_scrub_enabled { self.o4_gyro_scrub_enabled = v; }
        if let Some(v) = patch.background_mode { self.background_mode = v; }
        if let Some(v) = patch.background_color { self.background_color = v; }
        if let Some(v) = patch.background_margin { self.background_margin = v.clamp(0.0, 0.5); }
        if let Some(v) = patch.background_margin_feather { self.background_margin_feather = v.clamp(0.0, 0.5); }
        if let Some(v) = patch.interpolation { self.interpolation = v; }
    }
}

/// Summary matching `LensProfileSummary` in `web/src/contracts/types.ts`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LensProfileSummary {
    pub identifier: String,
    pub display_name: String,
    pub camera_brand: String,
    pub camera_model: String,
    pub lens_model: String,
    pub aspect_ratio: String,
    pub is_official: bool,
}

/// Bundled item schema expected in `web/public/lens_profiles.json`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BundledLensProfileEntry {
    pub identifier: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub camera_brand: String,
    #[serde(default)]
    pub camera_model: String,
    #[serde(default)]
    pub lens_model: String,
    #[serde(default)]
    pub aspect_ratio: String,
    #[serde(default)]
    pub is_official: bool,
    pub profile: serde_json::Value,
}

/// Summary matching `VideoSummary` in `web/src/contracts/types.ts`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoSummary {
    pub filename: String,
    pub size_bytes: u64,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub duration_ms: f64,
    pub frame_count: u32,
    pub codec: String,
    pub camera_model: Option<String>,
    pub has_embedded_gyro: bool,
    pub suspected_o4_i469d: bool,
    pub o4_spikes_detected: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SyncOffsetPoint {
    pub timestamp_ms: f64,
    pub offset_ms: f64,
}

/// AutoSync settings matching `web/src/contracts/types.ts` (camelCase JSON).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SyncSettingsWasm {
    pub initial_offset_sec: f64,
    pub check_negative_offset: bool,
    pub search_size_sec: f64,
    pub calc_initial_fast: bool,
    pub max_sync_points: usize,
    pub auto_sync_points: bool,
    pub every_nth_frame: usize,
    pub time_per_sync_point_sec: f64,
    pub processing_resolution: String,
    pub of_method: String,
    pub pose_method: String,
    pub offset_method: String,
    pub sync_lpf_hz: f64,
}

impl Default for SyncSettingsWasm {
    fn default() -> Self {
        Self {
            initial_offset_sec: 0.0,
            check_negative_offset: false,
            search_size_sec: 5.0,
            calc_initial_fast: false,
            max_sync_points: 3,
            auto_sync_points: false,
            every_nth_frame: 1,
            time_per_sync_point_sec: 1.0,
            processing_resolution: "720p".to_string(),
            of_method: "akaze".to_string(),
            pose_method: "almeida".to_string(),
            offset_method: "rs_sync".to_string(),
            sync_lpf_hz: 0.0,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AutoSyncRangeMs {
    pub start_ms: f64,
    pub end_ms: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AutoSyncPlan {
    pub sync_points_ms: Vec<f64>,
    pub ranges_ms: Vec<AutoSyncRangeMs>,
    pub target_height: i32,
    pub every_nth_frame: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AutoSyncResultPoint {
    pub timestamp_ms: f64,
    pub offset_ms: f64,
    pub cost: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AutoSyncResultJson {
    pub points: Vec<AutoSyncResultPoint>,
}

struct ActiveAutoSync {
    estimator: PoseEstimator,
    settings: SyncSettingsWasm,
    ranges_us: Vec<(i64, i64)>,
    #[allow(dead_code)]
    sync_points_ms: Vec<f64>,
}

fn map_processing_resolution(res: &str) -> i32 {
    match res.trim().to_ascii_lowercase().as_str() {
        "full" => -1,
        "2160p" | "4k" => 2160,
        "1080p" => 1080,
        "720p" => 720,
        "480p" => 480,
        _ => 720,
    }
}

fn map_pose_method(name: &str) -> u32 {
    match name.trim().to_ascii_lowercase().as_str() {
        "almeida" => 1,
        "eight_point" | "eightpoint" => 2,
        _ => 1,
    }
}

fn map_offset_method(name: &str) -> u32 {
    match name.trim().to_ascii_lowercase().as_str() {
        "essential_matrix" | "essentialmatrix" => 0,
        "visual_features" | "visualfeatures" => 1,
        "rs_sync" | "rssync" => 2,
        _ => 2,
    }
}

fn even_sync_points_ms(start_ms: f64, end_ms: f64, max_points: usize) -> Vec<f64> {
    let n = max_points.max(1);
    let span = (end_ms - start_ms).max(0.0);
    if span <= 0.0 {
        return vec![start_ms];
    }
    let chunk = span / n as f64;
    (0..n).map(|i| start_ms + chunk * 0.5 + i as f64 * chunk).collect()
}

fn plan_sync_points_ms(
    start_ms: f64,
    end_ms: f64,
    settings: &SyncSettingsWasm,
    gyro: &GyroSource,
) -> Vec<f64> {
    let max_points = settings.max_sync_points.max(1);
    if !settings.auto_sync_points || end_ms <= start_ms {
        return even_sync_points_ms(start_ms, end_ms, max_points);
    }

    let initial_offset_ms = if settings.initial_offset_sec.is_finite() {
        settings.initial_offset_sec * 1000.0
    } else {
        0.0
    };

    // Guard OptimSync against very short or empty IMU recordings where fft_size exceeds sample count.
    let (has_enough_for_fft, raw_peaks) = {
        let fm = gyro.file_metadata.read();
        let raw_imu = gyro.raw_imu(&fm);
        let span_ms = raw_imu
            .first()
            .zip(raw_imu.last())
            .map(|(a, b)| b.timestamp_ms - a.timestamp_ms)
            .unwrap_or(0.0);
        let enough = raw_imu.len() >= 16 && span_ms > 1500.0;

        // Per-chunk peak gyro magnitude fallback when OptimSync yields no points (e.g. short clips).
        let chunk = (end_ms - start_ms) / max_points as f64;
        let mut peaks = Vec::with_capacity(max_points);
        for i in 0..max_points {
            let c_start = start_ms + i as f64 * chunk;
            let c_end = c_start + chunk;
            let mut best: Option<(f64, f64)> = None;
            for s in raw_imu.iter() {
                let ts = s.timestamp_ms + initial_offset_ms;
                if ts < c_start || ts > c_end {
                    continue;
                }
                if let Some(g) = s.gyro {
                    let mag = (g[0] * g[0] + g[1] * g[1] + g[2] * g[2]).sqrt();
                    if mag.is_finite() && best.map_or(true, |(_, bm)| mag > bm) {
                        best = Some((ts, mag));
                    }
                }
            }
            if let Some((ts, mag)) = best {
                if mag > 1.0 {
                    peaks.push(ts);
                } else {
                    peaks.push(c_start + chunk * 0.5);
                }
            } else {
                peaks.push(c_start + chunk * 0.5);
            }
        }
        (enough, peaks)
    };

    if has_enough_for_fft {
        if let Some(mut optsync) = OptimSync::new(gyro) {
            let trim_s = vec![(
                (start_ms - initial_offset_ms) / 1000.0,
                (end_ms - initial_offset_ms) / 1000.0,
            )];
            let (points, _rank, _ratio) = optsync.run(max_points, trim_s);
            let shifted: Vec<f64> = points
                .into_iter()
                .map(|t| t + initial_offset_ms)
                .filter(|&t| t.is_finite() && t >= start_ms && t <= end_ms)
                .collect();
            if !shifted.is_empty() {
                return shifted;
            }
        }
    }

    if !raw_peaks.is_empty() {
        raw_peaks
    } else {
        even_sync_points_ms(start_ms, end_ms, max_points)
    }
}

fn better_of_offsets(
    a: Vec<(f64, f64, f64)>,
    b: Vec<(f64, f64, f64)>,
) -> Vec<(f64, f64, f64)> {
    let valid_avg = |xs: &[(f64, f64, f64)]| -> f64 {
        let mut sum = 0.0;
        let mut count = 0usize;
        for &(_, _, cost) in xs {
            if cost.is_finite() && cost < f64::MAX * 0.5 {
                sum += cost;
                count += 1;
            }
        }
        if count == 0 {
            f64::INFINITY
        } else {
            sum / count as f64
        }
    };
    if valid_avg(&b) < valid_avg(&a) {
        b
    } else {
        a
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StabilizationStats {
    pub max_pitch_deg: f64,
    pub max_yaw_deg: f64,
    pub max_roll_deg: f64,
    pub max_zoom_percent: f64,
}

struct ChartBuffers {
    timestamps_ms: Vec<f64>,
    raw_x: Vec<f32>,
    raw_y: Vec<f32>,
    raw_z: Vec<f32>,
    smooth_x: Vec<f32>,
    smooth_y: Vec<f32>,
    smooth_z: Vec<f32>,
    spike_timestamps_ms: Vec<f64>,
    sync_offsets_ms: Vec<SyncOffsetPoint>,
    stats: StabilizationStats,
}

/// KernelParams flag bits matching `web/src/contracts/types.ts` and `wgpu_undistort.wgsl`.
const FLAG_HAS_DIGITAL_LENS: i32 = 1 << 1;
const FLAG_HORIZONTAL_RS: i32 = 1 << 4;
const FLAG_HAS_MESH_DATA: i32 = 1 << 9;
const FLAG_ANY_UNDERWATER: i32 = 1 << 11;

const MAX_CHART_POINTS: usize = 1000;
const RAD_TO_DEG: f64 = 180.0 / std::f64::consts::PI;

fn format_aspect_ratio(w: usize, h: usize) -> String {
    if w == 0 || h == 0 {
        return String::new();
    }
    fn gcd(mut a: usize, mut b: usize) -> usize {
        while b != 0 {
            let t = a % b;
            a = b;
            b = t;
        }
        a.max(1)
    }
    let g = gcd(w, h);
    let rw = w / g;
    let rh = h / g;
    if rw <= 32 && rh <= 32 {
        format!("{rw}:{rh}")
    } else {
        let ratio = w as f64 / h as f64;
        if (ratio - 16.0 / 9.0).abs() < 0.03 {
            "16:9".to_string()
        } else if (ratio - 4.0 / 3.0).abs() < 0.03 {
            "4:3".to_string()
        } else if (ratio - 8.0 / 7.0).abs() < 0.03 {
            "8:7".to_string()
        } else if (ratio - 9.0 / 16.0).abs() < 0.03 {
            "9:16".to_string()
        } else {
            format!("{ratio:.2}:1")
        }
    }
}

fn identity_matrix_row() -> [f32; 16] {
    [
        1.0, 0.0, 0.0,
        0.0, 1.0, 0.0,
        0.0, 0.0, 1.0,
        0.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
    ]
}

fn canonical_model_id(id: &str) -> &str {
    match id {
        "gopro6_superview" => "gopro_superview",
        other => other,
    }
}

fn map_integration_method(method: &str) -> usize {
    match method {
        "none" => 0,
        "complementary" => 1,
        "vqf" => 2,
        "simple_gyro" => 3,
        "simple_gyro_accel" => 4,
        "mahony" => 5,
        "madgwick" => 6,
        _ => 2,
    }
}

fn is_valid_imu_orientation(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 3 {
        return false;
    }
    if !b.iter().all(|c| matches!(c, b'X' | b'x' | b'Y' | b'y' | b'Z' | b'z')) {
        return false;
    }
    let mut axes = [
        b[0].to_ascii_uppercase(),
        b[1].to_ascii_uppercase(),
        b[2].to_ascii_uppercase(),
    ];
    axes.sort_unstable();
    axes == [b'X', b'Y', b'Z']
}

fn parse_hex_color(hex: &str) -> [f32; 4] {
    let s = hex.trim().trim_start_matches('#');
    let parse_byte = |pair: &str| u8::from_str_radix(pair, 16).ok().map(|v| v as f32 / 255.0);
    if s.len() == 6 {
        if let (Some(r), Some(g), Some(b)) = (parse_byte(&s[0..2]), parse_byte(&s[2..4]), parse_byte(&s[4..6])) {
            return [r, g, b, 1.0];
        }
    } else if s.len() == 8 {
        if let (Some(r), Some(g), Some(b), Some(a)) = (
            parse_byte(&s[0..2]),
            parse_byte(&s[2..4]),
            parse_byte(&s[4..6]),
            parse_byte(&s[6..8]),
        ) {
            return [r, g, b, a];
        }
    } else if s.len() == 3 {
        let expand = |i: usize| {
            u8::from_str_radix(&s[i..i + 1], 16)
                .ok()
                .map(|v| (v * 17) as f32 / 255.0)
        };
        if let (Some(r), Some(g), Some(b)) = (expand(0), expand(1), expand(2)) {
            return [r, g, b, 1.0];
        }
    }
    [0x11 as f32 / 255.0, 0x11 as f32 / 255.0, 0x11 as f32 / 255.0, 1.0]
}

fn map_output_projection(name: &str) -> i32 {
    match name {
        "automatic" => projection::AUTOMATIC,
        "rectilinear" => projection::OutputProjection::Rectilinear as i32,
        "stereographic" => projection::OutputProjection::Stereographic as i32,
        "equidistant" => projection::OutputProjection::Equidistant as i32,
        "equisolid" => projection::OutputProjection::EquisolidAngle as i32,
        "orthographic" => projection::OutputProjection::Orthographic as i32,
        _ => projection::AUTOMATIC,
    }
}

fn map_readout_direction(name: &str) -> ReadoutDirection {
    match name {
        "bottom_to_top" | "BottomToTop" => ReadoutDirection::BottomToTop,
        "left_to_right" | "LeftToRight" => ReadoutDirection::LeftToRight,
        "right_to_left" | "RightToLeft" => ReadoutDirection::RightToLeft,
        _ => ReadoutDirection::TopToBottom,
    }
}

fn apply_ewa_coeffs(kp: &mut KernelParams, interp: Interpolation) {
    kp.interpolation = interp as i32;
    if kp.interpolation > 8 {
        let (b, c) = match interp {
            Interpolation::RobidouxSharp => (0.2620145, 0.3689927),
            Interpolation::Robidoux => (0.3782157, 0.3108921),
            Interpolation::Mitchell => (0.3333333, 0.3333333),
            Interpolation::CatmullRom => (0.0000000, 0.5000000),
            _ => (0.0, 0.0),
        };
        kp.ewa_coeffs_p[0] = (6.0 - 2.0 * b) / 6.0;
        kp.ewa_coeffs_p[1] = 0.0;
        kp.ewa_coeffs_p[2] = (-18.0 + 12.0 * b + 6.0 * c) / 6.0;
        kp.ewa_coeffs_p[3] = (12.0 - 9.0 * b - 6.0 * c) / 6.0;
        kp.ewa_coeffs_q[0] = (8.0 * b + 24.0 * c) / 6.0;
        kp.ewa_coeffs_q[1] = (-12.0 * b - 48.0 * c) / 6.0;
        kp.ewa_coeffs_q[2] = (6.0 * b + 30.0 * c) / 6.0;
        kp.ewa_coeffs_q[3] = (-1.0 * b - 6.0 * c) / 6.0;
    } else {
        kp.ewa_coeffs_p = [0.0; 4];
        kp.ewa_coeffs_q = [0.0; 4];
    }
}

fn compute_angular_velocity_samples(quats: &TimeQuat) -> Vec<(f64, [f32; 3])> {
    if quats.len() < 2 {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(quats.len());
    let mut iter = quats.iter();
    let (mut prev_ts, mut prev_q) = match iter.next() {
        Some((&t, &q)) => (t, q),
        None => return Vec::new(),
    };
    out.push((prev_ts as f64 / 1000.0, [0.0, 0.0, 0.0]));
    for (&ts, &q) in iter {
        let dt_s = (ts - prev_ts) as f64 / 1_000_000.0;
        let omega = if dt_s > 1e-6 && dt_s < 1.0 {
            let dq = prev_q.inverse() * q;
            let sv = dq.scaled_axis();
            [
                (sv.x / dt_s * RAD_TO_DEG) as f32,
                (sv.y / dt_s * RAD_TO_DEG) as f32,
                (sv.z / dt_s * RAD_TO_DEG) as f32,
            ]
        } else {
            [0.0, 0.0, 0.0]
        };
        out.push((ts as f64 / 1000.0, omega));
        prev_ts = ts;
        prev_q = q;
    }
    out
}

fn sample_series_nearest(series: &[(f64, [f32; 3])], t_ms: f64) -> [f32; 3] {
    if series.is_empty() {
        return [0.0, 0.0, 0.0];
    }
    let idx = series.partition_point(|p| p.0 < t_ms);
    if idx == 0 {
        series[0].1
    } else if idx >= series.len() {
        series[series.len() - 1].1
    } else {
        let p0 = series[idx - 1];
        let p1 = series[idx];
        if (t_ms - p0.0).abs() <= (p1.0 - t_ms).abs() {
            p0.1
        } else {
            p1.1
        }
    }
}

fn js_err(msg: impl ToString) -> JsValue {
    JsValue::from_str(&msg.to_string())
}

#[wasm_bindgen]
pub struct GyrofluxWasmEngine {
    mgr: StabilizationManager,
    params: StabilizationParamsState,
    lens_summaries: Vec<LensProfileSummary>,
    lens_profiles: HashMap<String, LensProfile>,
    raw_imu_backup: Vec<TimeIMU>,
    original_integration_method: usize,
    user_set_integration_method: bool,
    spike_timestamps_ms: Vec<f64>,
    suspected_o4: bool,
    o4_scrub_applied: bool,
    has_embedded_gyro: bool,
    cached_compute_params: Option<ComputeParams>,
    active_auto_sync: Option<ActiveAutoSync>,
}

impl Default for GyrofluxWasmEngine {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl GyrofluxWasmEngine {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        let mgr = StabilizationManager::default();
        // Prevent core from trying to walk local filesystem lens folders in WASM.
        mgr.lens_profile_db.write().loaded = true;
        let mut engine = Self {
            mgr,
            params: StabilizationParamsState::default(),
            lens_summaries: Vec::new(),
            lens_profiles: HashMap::new(),
            raw_imu_backup: Vec::new(),
            original_integration_method: 2,
            user_set_integration_method: false,
            spike_timestamps_ms: Vec::new(),
            suspected_o4: false,
            o4_scrub_applied: false,
            has_embedded_gyro: false,
            cached_compute_params: None,
            active_auto_sync: None,
        };
        engine.apply_params_to_mgr();
        engine
    }

    /// Loads bundled lens profiles from JSON (`web/public/lens_profiles.json` or plain Gyroflow objects).
    pub fn load_lens_profiles_json(&mut self, json_str: &str) -> Result<usize, JsValue> {
        let value: serde_json::Value =
            serde_json::from_str(json_str).map_err(|e| js_err(format!("Invalid lens profiles JSON: {e}")))?;

        let items = match value {
            serde_json::Value::Array(arr) => arr,
            obj @ serde_json::Value::Object(_) => vec![obj],
            _ => return Err(js_err("Lens profiles JSON must be an array or object")),
        };

        let mut loaded_count = 0usize;
        let mut db = self.mgr.lens_profile_db.write();
        db.loaded = true;

        for item in items {
            if let Ok(entry) = serde_json::from_value::<BundledLensProfileEntry>(item.clone()) {
                let mut profile = LensProfile::default();
                if profile.load_from_json_value(&entry.profile).is_none() {
                    continue;
                }
                let id = if !entry.identifier.is_empty() {
                    entry.identifier
                } else if !profile.identifier.is_empty() {
                    profile.identifier.clone()
                } else {
                    profile.get_name()
                };
                if id.is_empty() {
                    continue;
                }
                profile.identifier = id.clone();

                let summary = LensProfileSummary {
                    identifier: id.clone(),
                    display_name: if !entry.display_name.is_empty() {
                        entry.display_name
                    } else {
                        profile.get_display_name()
                    },
                    camera_brand: if !entry.camera_brand.is_empty() {
                        entry.camera_brand
                    } else {
                        profile.camera_brand.clone()
                    },
                    camera_model: if !entry.camera_model.is_empty() {
                        entry.camera_model
                    } else {
                        profile.camera_model.clone()
                    },
                    lens_model: if !entry.lens_model.is_empty() {
                        entry.lens_model
                    } else {
                        profile.lens_model.clone()
                    },
                    aspect_ratio: if !entry.aspect_ratio.is_empty() {
                        entry.aspect_ratio
                    } else {
                        format_aspect_ratio(profile.calib_dimension.w, profile.calib_dimension.h)
                    },
                    is_official: entry.is_official || profile.official,
                };

                db.insert_profile(id.clone(), profile.clone());
                self.lens_profiles.insert(id.clone(), profile);
                self.lens_summaries.push(summary);
                loaded_count += 1;
            } else if item.is_object() {
                let mut profile = LensProfile::default();
                if profile.load_from_json_value(&item).is_none() {
                    continue;
                }
                let id = if !profile.identifier.is_empty() {
                    profile.identifier.clone()
                } else {
                    profile.get_name()
                };
                if id.is_empty() {
                    continue;
                }
                let summary = LensProfileSummary {
                    identifier: id.clone(),
                    display_name: profile.get_display_name(),
                    camera_brand: profile.camera_brand.clone(),
                    camera_model: profile.camera_model.clone(),
                    lens_model: profile.lens_model.clone(),
                    aspect_ratio: format_aspect_ratio(profile.calib_dimension.w, profile.calib_dimension.h),
                    is_official: profile.official,
                };
                db.insert_profile(id.clone(), profile.clone());
                self.lens_profiles.insert(id.clone(), profile);
                self.lens_summaries.push(summary);
                loaded_count += 1;
            }
        }

        Ok(loaded_count)
    }

    /// Parses telemetry from a local MP4/MOV `File` via chunked `FileReaderSync` without loading the file into RAM.
    #[cfg(target_arch = "wasm32")]
    pub fn load_telemetry_from_file(
        &mut self,
        file: web_sys::File,
        width: u32,
        height: u32,
        fps: f64,
        duration_ms: f64,
        frame_count: u32,
        codec: &str,
    ) -> Result<JsValue, JsValue> {
        let filename = file.name();
        let size_bytes = file.size().max(0.0) as u64;

        let safe_fps = if fps.is_finite() && fps > 0.0 { fps } else { 30.0 };
        let safe_duration = if duration_ms.is_finite() && duration_ms > 0.0 { duration_ms } else { 1000.0 };
        let safe_frames = if frame_count > 0 {
            frame_count as usize
        } else {
            ((safe_duration / 1000.0) * safe_fps).round().max(1.0) as usize
        };

        self.mgr
            .init_from_video_data(safe_duration, safe_fps, safe_frames, (width as usize, height as usize));
        {
            let mut p = self.mgr.params.write();
            p.output_size = (width as usize, height as usize);
        }
        self.mgr.input_file.write().url = filename.clone();

        // Reset gyro/O4 state for the new video.
        self.raw_imu_backup.clear();
        self.user_set_integration_method = false;
        self.spike_timestamps_ms.clear();
        self.suspected_o4 = false;
        self.o4_scrub_applied = false;
        self.has_embedded_gyro = false;

        let mut reader = reader::JsFileReader::new(file)?;
        let load_res = self.mgr.load_gyro_data(
            &mut reader,
            size_bytes,
            &filename,
            true,
            &FileLoadOptions::default(),
            |_| {},
            Arc::new(AtomicBool::new(false)),
        );

        match load_res {
            Ok(()) => {
                self.has_embedded_gyro = self.snapshot_raw_imu_and_detect_o4();
            }
            Err(e) => {
                log::warn!("No embedded gyro track in {filename}: {e}");
                self.has_embedded_gyro = false;
            }
        }

        // Auto-match lens profile via camera identifier when present.
        let camera_id_str = self
            .mgr
            .camera_id
            .read()
            .as_ref()
            .map(|c| c.get_identifier_for_autoload());
        let camera_model = self
            .mgr
            .camera_id
            .read()
            .as_ref()
            .map(|c| c.model.clone())
            .filter(|m| !m.is_empty())
            .or_else(|| {
                self.mgr
                    .gyro
                    .read()
                    .file_metadata
                    .read()
                    .detected_source
                    .clone()
            });

        if let Some(ref cam_id) = camera_id_str {
            if !cam_id.is_empty() && self.mgr.lens_profile_db.read().contains_id(cam_id) {
                let _ = self.mgr.load_lens_profile(cam_id);
            }
        }

        self.apply_params_to_mgr();
        self.recompute_internal();

        let summary = VideoSummary {
            filename,
            size_bytes,
            width,
            height,
            fps: safe_fps,
            duration_ms: safe_duration,
            frame_count: safe_frames as u32,
            codec: codec.to_string(),
            camera_model,
            has_embedded_gyro: self.has_embedded_gyro,
            suspected_o4_i469d: self.suspected_o4,
            o4_spikes_detected: self.spike_timestamps_ms.len(),
        };

        serde_wasm_bindgen::to_value(&summary).map_err(|e| js_err(e.to_string()))
    }

    /// Loads external gyro telemetry (`.bbl`, `.gcsv`, `.json`) via chunked `FileReaderSync`.
    #[cfg(target_arch = "wasm32")]
    pub fn load_external_gyro_from_file(&mut self, file: web_sys::File) -> Result<(), JsValue> {
        let filename = file.name();
        let size_bytes = file.size().max(0.0) as u64;
        let mut reader = reader::JsFileReader::new(file)?;

        self.mgr
            .load_gyro_data(
                &mut reader,
                size_bytes,
                &filename,
                false,
                &FileLoadOptions::default(),
                |_| {},
                Arc::new(AtomicBool::new(false)),
            )
            .map_err(|e| js_err(format!("Failed to load external gyro {filename}: {e}")))?;

        self.has_embedded_gyro = self.snapshot_raw_imu_and_detect_o4();
        self.apply_params_to_mgr();
        self.recompute_internal();
        Ok(())
    }

    /// Case-insensitive token search over loaded lens profile summaries (top 40 results).
    pub fn search_lens_profiles(&self, query: &str) -> Result<JsValue, JsValue> {
        let tokens: Vec<String> = query
            .to_ascii_lowercase()
            .split_whitespace()
            .map(|s| s.to_string())
            .collect();

        let results: Vec<&LensProfileSummary> = self
            .lens_summaries
            .iter()
            .filter(|s| {
                if tokens.is_empty() {
                    return true;
                }
                let hay = format!(
                    "{} {} {} {} {} {}",
                    s.identifier,
                    s.display_name,
                    s.camera_brand,
                    s.camera_model,
                    s.lens_model,
                    s.aspect_ratio
                )
                .to_ascii_lowercase();
                tokens.iter().all(|tok| hay.contains(tok))
            })
            .take(40)
            .collect();

        serde_wasm_bindgen::to_value(&results).map_err(|e| js_err(e.to_string()))
    }

    /// Selects a lens profile by identifier, adapts it to the active video dimensions, and recomputes.
    pub fn select_lens_profile(&mut self, identifier: &str) -> Result<(), JsValue> {
        let profile = self
            .lens_profiles
            .get(identifier)
            .cloned()
            .or_else(|| self.mgr.lens_profile_db.read().get_by_id(identifier).cloned())
            .ok_or_else(|| js_err(format!("Lens profile not found: {identifier}")))?;

        let (size, fps) = {
            let p = self.mgr.params.read();
            (p.size, p.fps)
        };
        let camera_id = self
            .mgr
            .camera_id
            .read()
            .as_ref()
            .map(|c| c.get_identifier_for_autoload())
            .unwrap_or_default();

        let mut adapted = profile;
        if size.0 > 0 && size.1 > 0 {
            adapted.adapt_to_video(size, fps, &camera_id);
        }
        *self.mgr.lens.write() = adapted;

        self.mgr.invalidate_smoothing();
        self.mgr.invalidate_zooming();
        self.recompute_internal();
        Ok(())
    }

    /// Loads a user-provided custom lens profile JSON, adapts it to the video, recomputes, and returns its summary.
    pub fn load_custom_lens_profile_json(&mut self, json_str: &str) -> Result<JsValue, JsValue> {
        let summary = self.load_custom_lens_profile_native(json_str)?;
        serde_wasm_bindgen::to_value(&summary).map_err(|e| js_err(e.to_string()))
    }

    /// Clears the active lens profile back to default and recomputes.
    pub fn clear_lens_profile(&mut self) -> Result<(), JsValue> {
        *self.mgr.lens.write() = LensProfile::default();
        self.mgr.invalidate_smoothing();
        self.mgr.invalidate_zooming();
        self.recompute_internal();
        Ok(())
    }

    /// Merges a JSON patch into stabilization params, recomputes, and returns `{ params, chart }`.
    pub fn update_params(&mut self, patch_json: &str) -> Result<JsValue, JsValue> {
        let prev_imu_key = self.params.imu_processing_key();
        let prev_offset = self.params.gyro_offset_ms;
        let patch: StabilizationParamsPatch =
            serde_json::from_str(patch_json).map_err(|e| js_err(format!("Invalid params patch JSON: {e}")))?;
        let integration_touched = patch.integration_method.is_some();
        self.params.apply_patch(patch);

        if integration_touched {
            self.user_set_integration_method = true;
        }
        let next_imu_key = self.params.imu_processing_key();
        let offset_changed = (prev_offset - self.params.gyro_offset_ms).abs() > 1e-9;

        self.apply_params_to_mgr();

        if offset_changed {
            let mut gyro = self.mgr.gyro.write();
            gyro.clear_offsets();
            if self.params.gyro_offset_ms.abs() > 1e-6 {
                gyro.set_offset(0, self.params.gyro_offset_ms);
            }
            drop(gyro);
            self.mgr.invalidate_smoothing();
            self.mgr.invalidate_zooming();
        }

        if prev_imu_key != next_imu_key && (!self.raw_imu_backup.is_empty() || !self.mgr.gyro.read().quaternions.is_empty()) {
            self.reprocess_raw_imu();
        }

        self.recompute_internal();

        let chart = self.build_chart_data();
        let params_val = serde_wasm_bindgen::to_value(&self.params).map_err(|e| js_err(e.to_string()))?;
        let chart_obj = chart_to_js(&chart);

        let out = js_sys::Object::new();
        js_sys::Reflect::set(&out, &JsValue::from_str("params"), &params_val)?;
        js_sys::Reflect::set(&out, &JsValue::from_str("chart"), &chart_obj)?;
        Ok(out.into())
    }

    /// Computes exact packed `KernelParams` (416 bytes) and rolling-shutter matrices for `timestamp_ms`.
    pub fn compute_frame_uniforms(
        &mut self,
        timestamp_ms: f64,
        out_w: u32,
        out_h: u32,
    ) -> Result<JsValue, JsValue> {
        let out_w = out_w.max(1);
        let out_h = out_h.max(1);

        {
            let mut p = self.mgr.params.write();
            if p.output_size != (out_w as usize, out_h as usize) {
                p.output_size = (out_w as usize, out_h as usize);
                if p.size.0 == 0 || p.size.1 == 0 {
                    p.size = (out_w as usize, out_h as usize);
                }
                self.cached_compute_params = None;
            }
        }

        let cp = self
            .cached_compute_params
            .get_or_insert_with(|| ComputeParams::from_manager(&self.mgr));

        let frame_idx = cp.frame_at_timestamp(timestamp_ms).max(0) as usize;
        let mut transform = FrameTransform::at_timestamp(cp, timestamp_ms, frame_idx);

        let mut kp = transform.kernel_params;
        kp.width = cp.width.max(out_w as usize) as i32;
        kp.height = cp.height.max(out_h as usize) as i32;
        kp.stride = kp.width;
        kp.output_width = out_w as i32;
        kp.output_height = out_h as i32;
        kp.output_stride = kp.output_width;
        kp.bytes_per_pixel = 4;
        kp.pix_element_count = 4;
        let interp = self.mgr.stabilization.read().interpolation;
        apply_ewa_coeffs(&mut kp, interp);
        kp.max_pixel_value = 1.0;
        kp.pixel_value_limit = 1.0;
        kp.background = [cp.background[0], cp.background[1], cp.background[2], cp.background[3]];
        kp.background_mode = cp.background_mode as i32;
        kp.distortion_model = distortion_model_from_name(canonical_model_id(cp.distortion_model.id()));
        kp.digital_lens = match cp.digital_lens.as_ref() {
            Some(dl) => distortion_model_from_name(canonical_model_id(dl.id())),
            None => distortion_model_from_name("none"),
        };

        let mut flags = 0i32;
        if cp.digital_lens.is_some() {
            flags |= FLAG_HAS_DIGITAL_LENS;
        }
        if cp.frame_readout_direction.is_horizontal() {
            flags |= FLAG_HORIZONTAL_RS;
        }
        if !transform.mesh_data.is_empty() && cp.distortion_model.uses_camera_mesh() {
            flags |= FLAG_HAS_MESH_DATA;
        }
        if (cp.light_refraction_coefficient - 1.0).abs() > 1e-6 && cp.light_refraction_coefficient > 0.0 {
            flags |= FLAG_ANY_UNDERWATER;
        }
        kp.flags = flags;

        let sa_fov = if cp.show_safe_area || cp.fov_overview {
            let fov = cp
                .keyframes
                .value_at_video_timestamp(&gyroflow_core::keyframes::KeyframeType::Fov, timestamp_ms)
                .unwrap_or(cp.fov_scale) as f32;
            if cp.fov_overview {
                (if cp.adaptive_zoom_window == 0.0 { 1.0 } else { 1.0 / fov.max(0.0001) }) + 1.0
            } else {
                fov / (if cp.adaptive_zoom_window == 0.0 { transform.minimal_fov.max(0.0001) as f32 } else { 1.0 })
            }
        } else {
            1.0
        };
        let ow = kp.output_width as f32;
        let oh = kp.output_height as f32;
        let pos_x = (ow - ow / sa_fov.max(0.0001)) * 0.5;
        let pos_y = (oh - oh / sa_fov.max(0.0001)) * 0.5;
        kp.safe_area_rect = [pos_x, pos_y, ow - pos_x, oh - pos_y];

        let zoom_percent = if !self.params.enabled {
            100.0
        } else {
            let norm_fov = if cp.width > 0 && cp.output_width > 0 {
                transform.fov * (cp.output_width as f64 / cp.width as f64)
            } else {
                transform.fov
            };
            if norm_fov.is_finite() && norm_fov > 0.0001 {
                100.0 / norm_fov
            } else {
                100.0
            }
        };

        if !self.params.enabled {
            transform.matrices = vec![identity_matrix_row()];
            kp.matrix_count = 1;
            kp.lens_correction_amount = 0.0;
            kp.fov = 1.0;
            kp.translation2d = [0.0, 0.0];
        } else if transform.matrices.is_empty() {
            transform.matrices.push(identity_matrix_row());
            kp.matrix_count = 1;
        } else {
            kp.matrix_count = transform.matrices.len() as i32;
        }

        let kp_bytes = bytemuck::bytes_of(&kp);
        let kp_u8 = js_sys::Uint8Array::from(kp_bytes);

        let mat_floats: &[f32] = bytemuck::cast_slice(&transform.matrices);
        let mat_f32 = js_sys::Float32Array::from(mat_floats);

        let out = js_sys::Object::new();
        js_sys::Reflect::set(&out, &JsValue::from_str("kernelParamsBytes"), &kp_u8)?;
        js_sys::Reflect::set(&out, &JsValue::from_str("matrices"), &mat_f32)?;
        js_sys::Reflect::set(
            &out,
            &JsValue::from_str("matrixCount"),
            &JsValue::from_f64(transform.matrices.len() as f64),
        )?;
        js_sys::Reflect::set(
            &out,
            &JsValue::from_str("zoomPercent"),
            &JsValue::from_f64(zoom_percent),
        )?;

        if !transform.mesh_data.is_empty() {
            let mesh_f32_vec: Vec<f32> = transform.mesh_data.iter().map(|&v| v as f32).collect();
            let mesh_f32 = js_sys::Float32Array::from(mesh_f32_vec.as_slice());
            js_sys::Reflect::set(&out, &JsValue::from_str("meshData"), &mesh_f32)?;
        }

        Ok(out.into())
    }

    /// Exports a Gyroflow v4 project JSON string for the current state.
    pub fn export_gyroflow_project_json(&self) -> Result<String, JsValue> {
        self.mgr
            .export_gyroflow_data(GyroflowProjectType::Simple, "{}", None)
            .map_err(|e| js_err(format!("Failed to export Gyroflow project: {e}")))
    }

    /// Initializes an AutoSync session, computes sync point windows, and configures the upstream `PoseEstimator`.
    pub fn begin_auto_sync(
        &mut self,
        settings_json: &str,
        trim_start_ms: f64,
        trim_end_ms: f64,
    ) -> Result<String, JsValue> {
        self.begin_auto_sync_native(settings_json, trim_start_ms, trim_end_ms)
            .map_err(js_err)
    }

    /// Feeds one grayscale (luma) frame into the active AutoSync session for AKAZE feature extraction.
    pub fn feed_auto_sync_frame(
        &mut self,
        frame_no: u32,
        timestamp_us: f64,
        width: u32,
        height: u32,
        luma: &[u8],
    ) -> Result<(), JsValue> {
        self.feed_auto_sync_frame_native(frame_no, timestamp_us, width, height, luma)
            .map_err(js_err)
    }

    /// Runs upstream pose estimation + offset solving (`rs_sync`, `essential_matrix`, or `visual_features`) and applies offsets.
    pub fn finish_auto_sync(&mut self) -> Result<String, JsValue> {
        self.finish_auto_sync_native().map_err(js_err)
    }

    /// Clears all sync points from `GyroSource` and recomputes gyro + stabilization smoothing/zooming.
    pub fn clear_sync_points(&mut self) -> Result<(), JsValue> {
        self.clear_sync_points_native().map_err(js_err)
    }

    /// Sets or removes (when `offset_ms` is `NaN`) a sync point offset at `timestamp_ms`, then recomputes.
    pub fn set_sync_point_offset(&mut self, timestamp_ms: f64, offset_ms: f64) -> Result<(), JsValue> {
        self.set_sync_point_offset_native(timestamp_ms, offset_ms)
            .map_err(js_err)
    }
}

// Pure-Rust helpers usable from host unit tests too.
impl GyrofluxWasmEngine {
    fn begin_auto_sync_native(
        &mut self,
        settings_json: &str,
        trim_start_ms: f64,
        trim_end_ms: f64,
    ) -> Result<String, String> {
        let settings: SyncSettingsWasm = if settings_json.trim().is_empty() {
            SyncSettingsWasm::default()
        } else {
            serde_json::from_str(settings_json)
                .map_err(|e| format!("Invalid auto-sync settings JSON: {e}"))?
        };

        let duration_ms = {
            let p = self.mgr.params.read();
            let g_dur = self.mgr.gyro.read().duration_ms;
            p.duration_ms.max(g_dur).max(0.0)
        };

        let (start_ms, end_ms) = if trim_start_ms.is_finite()
            && trim_end_ms.is_finite()
            && trim_end_ms > trim_start_ms
        {
            let s = trim_start_ms.max(0.0);
            let e = if duration_ms > 0.0 {
                trim_end_ms.min(duration_ms)
            } else {
                trim_end_ms
            };
            if e > s {
                (s, e)
            } else {
                (0.0, duration_ms)
            }
        } else {
            (0.0, duration_ms)
        };

        let sync_points_ms = {
            let gyro = self.mgr.gyro.read();
            plan_sync_points_ms(start_ms, end_ms, &settings, &gyro)
        };

        let half_window_ms = if settings.time_per_sync_point_sec.is_finite()
            && settings.time_per_sync_point_sec > 0.0
        {
            settings.time_per_sync_point_sec * 500.0
        } else {
            500.0
        };

        let clamp_max_ms = if duration_ms > 0.0 { duration_ms } else { end_ms.max(start_ms) };
        let ranges_ms: Vec<AutoSyncRangeMs> = sync_points_ms
            .iter()
            .map(|&center| AutoSyncRangeMs {
                start_ms: (center - half_window_ms).max(0.0),
                end_ms: (center + half_window_ms).min(clamp_max_ms.max(center)),
            })
            .collect();

        let ranges_us: Vec<(i64, i64)> = ranges_ms
            .iter()
            .map(|r| ((r.start_ms * 1000.0).round() as i64, (r.end_ms * 1000.0).round() as i64))
            .collect();

        let every_nth_frame = settings.every_nth_frame.max(1);
        let lpf_val = if settings.sync_lpf_hz.is_finite() && settings.sync_lpf_hz > 0.0 {
            (settings.sync_lpf_hz * 100.0).round() as u32
        } else {
            0
        };
        let pose_method = map_pose_method(&settings.pose_method);
        let offset_method = map_offset_method(&settings.offset_method);
        let target_height = map_processing_resolution(&settings.processing_resolution);

        let estimator = PoseEstimator::default();
        estimator.lpf.store(lpf_val, SeqCst);
        estimator.every_nth_frame.store(every_nth_frame as u32, SeqCst);
        estimator.pose_method.store(pose_method, SeqCst);
        estimator.offset_method.store(offset_method, SeqCst);

        self.active_auto_sync = Some(ActiveAutoSync {
            estimator,
            settings,
            ranges_us,
            sync_points_ms: sync_points_ms.clone(),
        });

        let plan = AutoSyncPlan {
            sync_points_ms,
            ranges_ms,
            target_height,
            every_nth_frame,
        };
        serde_json::to_string(&plan).map_err(|e| format!("Failed to serialize auto-sync plan: {e}"))
    }

    fn feed_auto_sync_frame_native(
        &mut self,
        frame_no: u32,
        timestamp_us: f64,
        width: u32,
        height: u32,
        luma: &[u8],
    ) -> Result<(), String> {
        let session = self
            .active_auto_sync
            .as_ref()
            .ok_or_else(|| "No active auto-sync session; call begin_auto_sync first".to_string())?;
        if width == 0 || height == 0 {
            return Err("Frame dimensions must be non-zero".to_string());
        }
        if !timestamp_us.is_finite() {
            return Err("Frame timestamp_us must be finite".to_string());
        }
        let expected = (width as usize)
            .checked_mul(height as usize)
            .ok_or_else(|| "Frame dimensions overflow".to_string())?;
        if luma.len() < expected {
            return Err(format!(
                "Luma buffer too small: got {} bytes, expected at least {} ({}x{})",
                luma.len(),
                expected,
                width,
                height
            ));
        }

        let img = GrayImage::from_raw(width, height, luma[..expected].to_vec())
            .ok_or_else(|| "Failed to construct GrayImage from luma buffer".to_string())?;

        // of_method 0 = OFAkaze (pure Rust, works on wasm32 without OpenCV/GPU).
        session.estimator.detect_features(
            frame_no as usize,
            timestamp_us.round() as i64,
            Arc::new(img),
            width,
            height,
            0,
            None,
        );
        Ok(())
    }

    fn finish_auto_sync_native(&mut self) -> Result<String, String> {
        let session = self
            .active_auto_sync
            .take()
            .ok_or_else(|| "No active auto-sync session; call begin_auto_sync first".to_string())?;

        let compute_params = ComputeParams::from_manager(&self.mgr);
        let mgr_fps = self.mgr.params.read().fps;
        let fps = if mgr_fps.is_finite() && mgr_fps > 0.0 {
            mgr_fps
        } else {
            30.0
        };
        let scaled_fps = if compute_params.scaled_fps.is_finite() && compute_params.scaled_fps > 0.0 {
            compute_params.scaled_fps
        } else {
            fps
        };

        let offset_method = session.estimator.offset_method.load(SeqCst);
        let pose_method = session.estimator.pose_method.load(SeqCst);
        let every_nth_frame = session.settings.every_nth_frame.max(1);

        session
            .estimator
            .process_detected_frames(fps, scaled_fps, &compute_params);
        session.estimator.recalculate_gyro_data(fps, true);
        session
            .estimator
            .cache_optical_flow(if offset_method == 1 { 2 } else { 1 });
        session.estimator.cleanup();

        let sync_params = SyncParams {
            initial_offset: session.settings.initial_offset_sec * 1000.0,
            initial_offset_inv: session.settings.check_negative_offset,
            search_size: (session.settings.search_size_sec * 1000.0).max(10.0),
            calc_initial_fast: session.settings.calc_initial_fast,
            max_sync_points: session.settings.max_sync_points.max(1),
            every_nth_frame,
            time_per_syncpoint: (session.settings.time_per_sync_point_sec * 1000.0).max(50.0),
            of_method: 0,
            offset_method: offset_method as usize,
            pose_method: pose_method as usize,
            auto_sync_points: session.settings.auto_sync_points,
            ..Default::default()
        };

        let cancel_flag = Arc::new(AtomicBool::new(false));
        let mut raw_offsets = session.estimator.find_offsets(
            &session.ranges_us,
            &sync_params,
            &compute_params,
            |_| {},
            cancel_flag.clone(),
        );

        if session.settings.check_negative_offset && sync_params.initial_offset.abs() > 1e-6 {
            let mut neg_params = sync_params.clone();
            neg_params.initial_offset = -sync_params.initial_offset;
            let neg_offsets = session.estimator.find_offsets(
                &session.ranges_us,
                &neg_params,
                &compute_params,
                |_| {},
                cancel_flag,
            );
            raw_offsets = better_of_offsets(raw_offsets, neg_offsets);
        }

        let valid_points: Vec<AutoSyncResultPoint> = raw_offsets
            .into_iter()
            .filter(|&(ts_ms, offset_ms, cost)| {
                ts_ms.is_finite() && offset_ms.is_finite() && cost.is_finite() && cost < f64::MAX * 0.5
            })
            .map(|(timestamp_ms, offset_ms, cost)| AutoSyncResultPoint {
                timestamp_ms,
                offset_ms,
                cost,
            })
            .collect();

        if !valid_points.is_empty() {
            self.mgr.clear_offsets();
            for pt in &valid_points {
                let ts_us = (pt.timestamp_ms * 1000.0).round() as i64;
                self.mgr.set_offset(ts_us, pt.offset_ms);
            }
            self.mgr.recompute_gyro();
            self.recompute_internal();
        }

        let payload = AutoSyncResultJson {
            points: valid_points,
        };
        serde_json::to_string(&payload)
            .map_err(|e| format!("Failed to serialize auto-sync results: {e}"))
    }

    fn clear_sync_points_native(&mut self) -> Result<(), String> {
        self.mgr.clear_offsets();
        self.mgr.recompute_gyro();
        self.recompute_internal();
        Ok(())
    }

    fn set_sync_point_offset_native(&mut self, timestamp_ms: f64, offset_ms: f64) -> Result<(), String> {
        if !timestamp_ms.is_finite() {
            return Err("timestampMs must be finite".to_string());
        }
        let ts_us = (timestamp_ms * 1000.0).round() as i64;
        if offset_ms.is_nan() {
            self.mgr.remove_offset(ts_us);
        } else if offset_ms.is_finite() {
            self.mgr.set_offset(ts_us, offset_ms);
        } else {
            return Err("offsetMs must be finite or NaN".to_string());
        }
        self.mgr.recompute_gyro();
        self.recompute_internal();
        Ok(())
    }
    fn load_custom_lens_profile_native(&mut self, json_str: &str) -> Result<LensProfileSummary, JsValue> {
        let value: serde_json::Value = serde_json::from_str(json_str)
            .map_err(|e| js_err(format!("Invalid lens profile JSON: {e}")))?;
        let mut profile = LensProfile::default();
        if profile.load_from_json_value(&value).is_none() {
            return Err(js_err("JSON is not a valid Gyroflow lens profile"));
        }
        let id = if !profile.identifier.is_empty() {
            profile.identifier.clone()
        } else {
            let name = profile.get_name();
            if name.is_empty() {
                "custom_lens_profile".to_string()
            } else {
                name
            }
        };
        profile.identifier = id.clone();

        let summary = LensProfileSummary {
            identifier: id.clone(),
            display_name: profile.get_display_name(),
            camera_brand: profile.camera_brand.clone(),
            camera_model: profile.camera_model.clone(),
            lens_model: profile.lens_model.clone(),
            aspect_ratio: format_aspect_ratio(profile.calib_dimension.w, profile.calib_dimension.h),
            is_official: profile.official,
        };

        let (size, fps) = {
            let p = self.mgr.params.read();
            (p.size, p.fps)
        };
        let camera_id = self
            .mgr
            .camera_id
            .read()
            .as_ref()
            .map(|c| c.get_identifier_for_autoload())
            .unwrap_or_default();

        let mut adapted = profile.clone();
        if size.0 > 0 && size.1 > 0 {
            adapted.adapt_to_video(size, fps, &camera_id);
        }

        {
            let mut db = self.mgr.lens_profile_db.write();
            db.loaded = true;
            db.insert_profile(id.clone(), profile.clone());
        }
        self.lens_profiles.insert(id.clone(), profile);
        if let Some(existing) = self.lens_summaries.iter_mut().find(|s| s.identifier == id) {
            *existing = summary.clone();
        } else {
            self.lens_summaries.insert(0, summary.clone());
        }
        *self.mgr.lens.write() = adapted;

        self.mgr.invalidate_smoothing();
        self.mgr.invalidate_zooming();
        self.recompute_internal();
        Ok(summary)
    }

    fn snapshot_raw_imu_and_detect_o4(&mut self) -> bool {
        let (backup, orig_method) = {
            let gyro = self.mgr.gyro.read();
            let fm = gyro.file_metadata.read();
            let raw = gyro.raw_imu(&fm).clone();
            (raw, gyro.integration_method)
        };
        let has_data = !backup.is_empty() || !self.mgr.gyro.read().quaternions.is_empty();
        self.raw_imu_backup = backup;
        self.original_integration_method = orig_method;

        let samples: Vec<(f64, [f64; 3])> = self
            .raw_imu_backup
            .iter()
            .filter_map(|s| s.gyro.map(|g| (s.timestamp_ms, g)))
            .collect();

        let report = o4_scrubber::detect_o4_spikes(&samples);
        self.suspected_o4 = report.suspected_o4;
        self.spike_timestamps_ms = report.spike_timestamps_ms;
        self.o4_scrub_applied = false;

        self.apply_params_to_mgr();
        let has_imu_transforms = self.mgr.gyro.read().imu_transforms.has_any();
        if (self.params.o4_gyro_scrub_enabled && self.suspected_o4) || has_imu_transforms || self.user_set_integration_method {
            self.reprocess_raw_imu();
        }
        has_data
    }

    fn reprocess_raw_imu(&mut self) {
        if self.raw_imu_backup.is_empty() {
            let mut gyro = self.mgr.gyro.write();
            if self.user_set_integration_method {
                gyro.integration_method = map_integration_method(&self.params.integration_method);
            }
            gyro.integrate();
            drop(gyro);
            self.mgr.invalidate_smoothing();
            self.mgr.invalidate_zooming();
            return;
        }

        let mut next_imu = self.raw_imu_backup.clone();
        let should_scrub = self.params.o4_gyro_scrub_enabled && !self.spike_timestamps_ms.is_empty();

        if should_scrub {
            let mut gyro_tuples: Vec<(f64, [f64; 3])> = Vec::with_capacity(next_imu.len());
            let mut indices: Vec<usize> = Vec::with_capacity(next_imu.len());
            for (idx, s) in next_imu.iter().enumerate() {
                if let Some(g) = s.gyro {
                    gyro_tuples.push((s.timestamp_ms, g));
                    indices.push(idx);
                }
            }
            let scrubbed_n = o4_scrubber::scrub_o4_spikes(&mut gyro_tuples, &self.spike_timestamps_ms);
            for (k, &orig_idx) in indices.iter().enumerate() {
                next_imu[orig_idx].gyro = Some(gyro_tuples[k].1);
            }
            self.o4_scrub_applied = scrubbed_n > 0;
        } else {
            self.o4_scrub_applied = false;
        }

        let duration_fallback = self.mgr.params.read().duration_ms;
        {
            let mut gyro = self.mgr.gyro.write();
            let transforms = gyro.imu_transforms.clone();

            if transforms.has_any() {
                for x in next_imu.iter_mut() {
                    if let Some(g) = x.gyro.as_mut() {
                        transforms.transform_gyro(g);
                    }
                    if let Some(a) = x.accl.as_mut() {
                        transforms.transform(a, true);
                    }
                    if let Some(m) = x.magn.as_mut() {
                        transforms.transform(m, false);
                    }
                }

                let len = next_imu.len();
                let mut duration_ms = gyro.duration_ms.max(duration_fallback);
                if duration_ms <= 0.0 && len >= 2 {
                    duration_ms = (next_imu[len - 1].timestamp_ms - next_imu[0].timestamp_ms).max(0.0);
                }
                if len > 0 && duration_ms > 0.0 {
                    let sample_rate = len as f64 / (duration_ms / 1000.0);
                    if transforms.imu_lpf > 0.0 && sample_rate > transforms.imu_lpf * 2.0 {
                        if let Err(e) = Lowpass::filter_gyro_forward_backward(transforms.imu_lpf, sample_rate, &mut next_imu) {
                            log::error!("LPF filter error: {e:?}");
                        }
                    }
                    if transforms.imu_mf > 0 && sample_rate > 0.0 {
                        Median::filter_gyro_forward_backward(transforms.imu_mf, sample_rate, &mut next_imu);
                    }
                }
            }

            if self.user_set_integration_method {
                gyro.integration_method = map_integration_method(&self.params.integration_method);
            } else if self.o4_scrub_applied && self.original_integration_method == 0 {
                // Switch from camera-baked quaternions to VQF so scrubbed raw IMU takes effect.
                gyro.integration_method = 2;
            } else {
                gyro.integration_method = self.original_integration_method;
            }

            gyro.set_raw_imu_override(next_imu);
            gyro.integrate();
        }
        self.mgr.invalidate_smoothing();
        self.mgr.invalidate_zooming();
    }

    fn apply_params_to_mgr(&mut self) {
        let p = &self.params;
        {
            let mut gyro = self.mgr.gyro.write();
            gyro.imu_transforms.imu_lpf = if p.low_pass_filter_enabled && p.low_pass_filter_hz > 0.0 {
                p.low_pass_filter_hz
            } else {
                0.0
            };
            gyro.imu_transforms.imu_mf = if p.median_filter_enabled && p.median_filter_samples > 0 {
                p.median_filter_samples
            } else {
                0
            };
            if p.imu_rotation_enabled {
                gyro.imu_transforms.set_imu_rotation(
                    p.imu_rotation_pitch,
                    p.imu_rotation_roll,
                    p.imu_rotation_yaw,
                );
            } else {
                gyro.imu_transforms.imu_rotation_angles = None;
                gyro.imu_transforms.imu_rotation = None;
            }
            gyro.imu_transforms.gyro_bias = if p.gyro_bias_enabled {
                Some([p.gyro_bias_x, p.gyro_bias_y, p.gyro_bias_z])
            } else {
                None
            };
            gyro.imu_transforms.imu_orientation = if is_valid_imu_orientation(&p.imu_orientation) {
                Some(p.imu_orientation.clone())
            } else {
                None
            };
            if self.user_set_integration_method {
                gyro.integration_method = map_integration_method(&p.integration_method);
            }
        }

        {
            let mut smoothing = self.mgr.smoothing.write();
            match p.smoothing_method.as_str() {
                "none" => {
                    smoothing.set_current(0);
                }
                "optimal" => {
                    smoothing.set_current(2);
                    let per_axis = p.per_axis;
                    let s = smoothing.current_mut();
                    s.set_parameter("per_axis", if per_axis { 1.0 } else { 0.0 });
                    s.set_parameter("smoothness", p.smoothness);
                    s.set_parameter("smoothness_pitch", p.smoothness_pitch);
                    s.set_parameter("smoothness_yaw", p.smoothness_yaw);
                    s.set_parameter("smoothness_roll", p.smoothness_roll);
                }
                "plain3d" => {
                    smoothing.set_current(3);
                    let tc = (0.02 + p.smoothness * 2.0).max(0.01);
                    smoothing.current_mut().set_parameter("time_constant", tc);
                }
                "fixed" => {
                    smoothing.set_current(4);
                    smoothing.current_mut().set_parameter("roll", 0.0);
                    smoothing.current_mut().set_parameter("pitch", 0.0);
                    smoothing.current_mut().set_parameter("yaw", 0.0);
                }
                "per_axis" => {
                    smoothing.set_current(1);
                    let s = smoothing.current_mut();
                    s.set_parameter("per_axis", 1.0);
                    s.set_parameter("smoothness_pitch", p.smoothness_pitch);
                    s.set_parameter("smoothness_yaw", p.smoothness_yaw);
                    s.set_parameter("smoothness_roll", p.smoothness_roll);
                    s.set_parameter("max_smoothness", p.max_smoothness);
                    s.set_parameter("alpha_0_1s", p.max_smoothness_at_high_velocity);
                    s.set_parameter("second_pass", if p.second_pass { 1.0 } else { 0.0 });
                }
                _ => {
                    smoothing.set_current(1);
                    let s = smoothing.current_mut();
                    s.set_parameter("per_axis", if p.per_axis { 1.0 } else { 0.0 });
                    s.set_parameter("smoothness", p.smoothness);
                    s.set_parameter("smoothness_pitch", p.smoothness_pitch);
                    s.set_parameter("smoothness_yaw", p.smoothness_yaw);
                    s.set_parameter("smoothness_roll", p.smoothness_roll);
                    s.set_parameter("max_smoothness", p.max_smoothness);
                    s.set_parameter("alpha_0_1s", p.max_smoothness_at_high_velocity);
                    s.set_parameter("second_pass", if p.second_pass { 1.0 } else { 0.0 });
                }
            }
            let hl = &mut smoothing.horizon_lock;
            hl.lock_enabled = p.horizon_lock_enabled && p.horizon_lock_amount > 1e-6;
            hl.horizonlockpercent = if p.horizon_lock_enabled {
                p.horizon_lock_amount.clamp(0.0, 100.0)
            } else {
                0.0
            };
            hl.horizonroll = p.horizon_roll_deg.clamp(-180.0, 180.0);
            hl.lock_pitch = p.horizon_lock_pitch_enabled;
            hl.horizonpitch = p.horizon_lock_pitch_deg.clamp(-90.0, 90.0);
            hl.automatic_lock = p.horizon_auto_lock;
            hl.turn_threshold = p.turn_threshold;
            hl.turn_smoothing_ms = p.turn_smoothness_ms;
            hl.turn_multiplier = p.turn_multiplier;
        }

        {
            let mut sp = self.mgr.params.write();
            sp.stab_enabled = p.enabled;
            sp.fov = p.fov;
            sp.fov_overview = p.fov_overview;
            sp.show_safe_area = p.show_safe_area || p.fov_overview;
            sp.lens_correction_amount = p.lens_correction_amount;
            sp.frame_readout_time = p.frame_readout_time_ms;
            sp.frame_readout_direction = map_readout_direction(&p.frame_readout_direction);
            sp.video_speed = p.video_speed;
            sp.video_speed_affects_smoothing = p.video_speed_affects_smoothing;
            sp.video_speed_affects_zooming = p.video_speed_affects_zooming;
            // Upstream axis order: (yaw = X, pitch = Y, roll = Z).
            sp.additional_rotation = (
                p.additional_rotation_yaw,
                p.additional_rotation_pitch,
                p.additional_rotation_roll,
            );
            sp.video_rotation = p.video_rotation_deg;
            sp.output_projection = map_output_projection(&p.output_projection);
            sp.light_refraction_coefficient = if p.underwater { 1.333 } else { 1.0 };
            sp.max_zoom = Some(p.zoom_limit_percent);
            sp.max_zoom_iterations = p.zoom_limit_iterations;
            sp.adaptive_zoom_method = match p.zooming_algorithm.as_str() {
                "gaussian" => 0,
                _ => 1, // EnvelopeFollower
            };
            match p.zooming_method.as_str() {
                "static" => {
                    sp.adaptive_zoom_window = -1.0;
                }
                "disabled" => {
                    sp.adaptive_zoom_window = 0.0;
                }
                _ => {
                    sp.adaptive_zoom_window = p.adaptive_zoom.max(0.0);
                }
            }
            sp.background_mode = match p.background_mode.as_str() {
                "repeat" => BackgroundMode::RepeatPixels,
                "mirror" => BackgroundMode::MirrorPixels,
                "margin_feather" => BackgroundMode::MarginWithFeather,
                _ => BackgroundMode::SolidColor,
            };
            let bg = parse_hex_color(&p.background_color);
            sp.background[0] = bg[0];
            sp.background[1] = bg[1];
            sp.background[2] = bg[2];
            sp.background[3] = bg[3];
            sp.background_margin = p.background_margin;
            sp.background_margin_feather = p.background_margin_feather;
        }

        {
            self.mgr.stabilization.write().interpolation = Interpolation::from(p.interpolation.as_str());
        }
    }

    fn recompute_internal(&mut self) {
        self.mgr.recompute_blocking();
        self.cached_compute_params = Some(ComputeParams::from_manager(&self.mgr));
    }

    fn build_chart_data(&self) -> ChartBuffers {
        let gyro = self.mgr.gyro.read();
        let fm = gyro.file_metadata.read();
        let raw_imu = gyro.raw_imu(&fm);
        let (duration_ms, min_fov) = {
            let p = self.mgr.params.read();
            (p.duration_ms.max(gyro.duration_ms), p.min_fov)
        };
        let stats = StabilizationStats {
            max_pitch_deg: if gyro.max_angles.0.is_finite() { gyro.max_angles.0 } else { 0.0 },
            max_yaw_deg: if gyro.max_angles.1.is_finite() { gyro.max_angles.1 } else { 0.0 },
            max_roll_deg: if gyro.max_angles.2.is_finite() { gyro.max_angles.2 } else { 0.0 },
            max_zoom_percent: if min_fov.is_finite() && min_fov > 0.0001 { 100.0 / min_fov } else { 100.0 },
        };

        let raw_series: Vec<(f64, [f32; 3])> = if !raw_imu.is_empty() {
            raw_imu
                .iter()
                .filter_map(|s| s.gyro.map(|g| (s.timestamp_ms, [g[0] as f32, g[1] as f32, g[2] as f32])))
                .collect()
        } else {
            compute_angular_velocity_samples(&gyro.quaternions)
        };
        let smooth_series = compute_angular_velocity_samples(&gyro.smoothed_quaternions);

        let sync_offsets_ms: Vec<SyncOffsetPoint> = gyro
            .get_offsets()
            .iter()
            .map(|(&ts_us, &offset_ms)| SyncOffsetPoint {
                timestamp_ms: ts_us as f64 / 1000.0,
                offset_ms,
            })
            .collect();

        let source_len = raw_series.len().max(smooth_series.len());
        if source_len == 0 || duration_ms <= 0.0 {
            return ChartBuffers {
                timestamps_ms: Vec::new(),
                raw_x: Vec::new(),
                raw_y: Vec::new(),
                raw_z: Vec::new(),
                smooth_x: Vec::new(),
                smooth_y: Vec::new(),
                smooth_z: Vec::new(),
                spike_timestamps_ms: self.spike_timestamps_ms.clone(),
                sync_offsets_ms,
                stats,
            };
        }

        let count = source_len.min(MAX_CHART_POINTS);
        let mut timestamps_ms = Vec::with_capacity(count);
        let mut raw_x = Vec::with_capacity(count);
        let mut raw_y = Vec::with_capacity(count);
        let mut raw_z = Vec::with_capacity(count);
        let mut smooth_x = Vec::with_capacity(count);
        let mut smooth_y = Vec::with_capacity(count);
        let mut smooth_z = Vec::with_capacity(count);

        let t_start = raw_series
            .first()
            .map(|p| p.0)
            .or_else(|| smooth_series.first().map(|p| p.0))
            .unwrap_or(0.0);
        let t_end = raw_series
            .last()
            .map(|p| p.0)
            .or_else(|| smooth_series.last().map(|p| p.0))
            .unwrap_or(duration_ms)
            .max(t_start + 1.0);

        for i in 0..count {
            let frac = if count <= 1 { 0.0 } else { i as f64 / (count - 1) as f64 };
            let t = t_start + frac * (t_end - t_start);
            let r = sample_series_nearest(&raw_series, t);
            let s = sample_series_nearest(&smooth_series, t);
            timestamps_ms.push(t);
            raw_x.push(r[0]);
            raw_y.push(r[1]);
            raw_z.push(r[2]);
            smooth_x.push(s[0]);
            smooth_y.push(s[1]);
            smooth_z.push(s[2]);
        }

        ChartBuffers {
            timestamps_ms,
            raw_x,
            raw_y,
            raw_z,
            smooth_x,
            smooth_y,
            smooth_z,
            spike_timestamps_ms: self.spike_timestamps_ms.clone(),
            sync_offsets_ms,
            stats,
        }
    }

    #[cfg(test)]
    fn compute_uniforms_native(&mut self, timestamp_ms: f64, out_w: u32, out_h: u32) -> (KernelParams, Vec<[f32; 16]>) {
        {
            let mut p = self.mgr.params.write();
            p.output_size = (out_w as usize, out_h as usize);
            if p.size.0 == 0 || p.size.1 == 0 {
                p.size = (out_w as usize, out_h as usize);
            }
        }
        let cp = ComputeParams::from_manager(&self.mgr);
        let frame_idx = cp.frame_at_timestamp(timestamp_ms).max(0) as usize;
        let mut transform = FrameTransform::at_timestamp(&cp, timestamp_ms, frame_idx);
        let mut kp = transform.kernel_params;
        kp.width = cp.width.max(out_w as usize) as i32;
        kp.height = cp.height.max(out_h as usize) as i32;
        kp.stride = kp.width;
        kp.output_width = out_w as i32;
        kp.output_height = out_h as i32;
        kp.output_stride = kp.output_width;
        kp.max_pixel_value = 1.0;
        kp.pixel_value_limit = 1.0;
        let interp = self.mgr.stabilization.read().interpolation;
        apply_ewa_coeffs(&mut kp, interp);
        kp.background = [cp.background[0], cp.background[1], cp.background[2], cp.background[3]];
        kp.background_mode = cp.background_mode as i32;
        kp.distortion_model = distortion_model_from_name(canonical_model_id(cp.distortion_model.id()));
        if cp.frame_readout_direction.is_horizontal() {
            kp.flags |= FLAG_HORIZONTAL_RS;
        }
        if (cp.light_refraction_coefficient - 1.0).abs() > 1e-6 && cp.light_refraction_coefficient > 0.0 {
            kp.flags |= FLAG_ANY_UNDERWATER;
        }
        let sa_fov = if cp.show_safe_area || cp.fov_overview {
            let fov = cp
                .keyframes
                .value_at_video_timestamp(&gyroflow_core::keyframes::KeyframeType::Fov, timestamp_ms)
                .unwrap_or(cp.fov_scale) as f32;
            if cp.fov_overview {
                (if cp.adaptive_zoom_window == 0.0 { 1.0 } else { 1.0 / fov.max(0.0001) }) + 1.0
            } else {
                fov / (if cp.adaptive_zoom_window == 0.0 { transform.minimal_fov.max(0.0001) as f32 } else { 1.0 })
            }
        } else {
            1.0
        };
        let ow = kp.output_width as f32;
        let oh = kp.output_height as f32;
        let pos_x = (ow - ow / sa_fov.max(0.0001)) * 0.5;
        let pos_y = (oh - oh / sa_fov.max(0.0001)) * 0.5;
        kp.safe_area_rect = [pos_x, pos_y, ow - pos_x, oh - pos_y];
        if !self.params.enabled {
            transform.matrices = vec![identity_matrix_row()];
            kp.matrix_count = 1;
            kp.lens_correction_amount = 0.0;
            kp.fov = 1.0;
        } else if transform.matrices.is_empty() {
            transform.matrices.push(identity_matrix_row());
            kp.matrix_count = 1;
        } else {
            kp.matrix_count = transform.matrices.len() as i32;
        }
        (kp, transform.matrices)
    }
}

fn chart_to_js(chart: &ChartBuffers) -> js_sys::Object {
    let obj = js_sys::Object::new();
    let _ = js_sys::Reflect::set(
        &obj,
        &JsValue::from_str("timestampsMs"),
        &js_sys::Float64Array::from(chart.timestamps_ms.as_slice()),
    );
    let _ = js_sys::Reflect::set(
        &obj,
        &JsValue::from_str("rawX"),
        &js_sys::Float32Array::from(chart.raw_x.as_slice()),
    );
    let _ = js_sys::Reflect::set(
        &obj,
        &JsValue::from_str("rawY"),
        &js_sys::Float32Array::from(chart.raw_y.as_slice()),
    );
    let _ = js_sys::Reflect::set(
        &obj,
        &JsValue::from_str("rawZ"),
        &js_sys::Float32Array::from(chart.raw_z.as_slice()),
    );
    let _ = js_sys::Reflect::set(
        &obj,
        &JsValue::from_str("smoothX"),
        &js_sys::Float32Array::from(chart.smooth_x.as_slice()),
    );
    let _ = js_sys::Reflect::set(
        &obj,
        &JsValue::from_str("smoothY"),
        &js_sys::Float32Array::from(chart.smooth_y.as_slice()),
    );
    let _ = js_sys::Reflect::set(
        &obj,
        &JsValue::from_str("smoothZ"),
        &js_sys::Float32Array::from(chart.smooth_z.as_slice()),
    );
    let _ = js_sys::Reflect::set(
        &obj,
        &JsValue::from_str("spikeTimestampsMs"),
        &js_sys::Float64Array::from(chart.spike_timestamps_ms.as_slice()),
    );
    let sync_val = serde_wasm_bindgen::to_value(&chart.sync_offsets_ms).unwrap_or_else(|_| js_sys::Array::new().into());
    let _ = js_sys::Reflect::set(&obj, &JsValue::from_str("syncOffsetsMs"), &sync_val);
    let stats_val = serde_wasm_bindgen::to_value(&chart.stats).unwrap_or(JsValue::UNDEFINED);
    let _ = js_sys::Reflect::set(&obj, &JsValue::from_str("stats"), &stats_val);
    obj
}

#[cfg(test)]
mod tests {
    use super::*;
    use gyroflow_core::stabilization::KernelParams;
    use std::mem::{offset_of, size_of};

    #[test]
    fn kernel_params_layout_matches_wgsl() {
        assert_eq!(size_of::<KernelParams>() % 16, 0, "KernelParams must be 16-byte aligned in total size");

        // Verify exact byte offsets match wgpu_undistort.wgsl KernelParams struct
        assert_eq!(offset_of!(KernelParams, width), 0);
        assert_eq!(offset_of!(KernelParams, height), 4);
        assert_eq!(offset_of!(KernelParams, stride), 8);
        assert_eq!(offset_of!(KernelParams, output_width), 12);
        assert_eq!(offset_of!(KernelParams, output_height), 16);
        assert_eq!(offset_of!(KernelParams, output_stride), 20);
        assert_eq!(offset_of!(KernelParams, matrix_count), 24);
        assert_eq!(offset_of!(KernelParams, interpolation), 28);
        assert_eq!(offset_of!(KernelParams, background_mode), 32);
        assert_eq!(offset_of!(KernelParams, flags), 36);
        assert_eq!(offset_of!(KernelParams, bytes_per_pixel), 40);
        assert_eq!(offset_of!(KernelParams, pix_element_count), 44);
        assert_eq!(offset_of!(KernelParams, background), 48);
        assert_eq!(offset_of!(KernelParams, f), 64);
        assert_eq!(offset_of!(KernelParams, c), 72);
        assert_eq!(offset_of!(KernelParams, k), 80);
        assert_eq!(offset_of!(KernelParams, fov), 176);
        assert_eq!(offset_of!(KernelParams, field_limit), 180);
        assert_eq!(offset_of!(KernelParams, lens_correction_amount), 184);
        assert_eq!(offset_of!(KernelParams, input_vertical_stretch), 188);
        assert_eq!(offset_of!(KernelParams, input_horizontal_stretch), 192);
        assert_eq!(offset_of!(KernelParams, background_margin), 196);
        assert_eq!(offset_of!(KernelParams, background_margin_feather), 200);
        assert_eq!(offset_of!(KernelParams, canvas_scale), 204);
        assert_eq!(offset_of!(KernelParams, input_rotation), 208);
        assert_eq!(offset_of!(KernelParams, output_rotation), 212);
        assert_eq!(offset_of!(KernelParams, translation2d), 216);
        assert_eq!(offset_of!(KernelParams, translation3d), 224);
        assert_eq!(offset_of!(KernelParams, source_rect), 240);
        assert_eq!(offset_of!(KernelParams, output_rect), 256);
        assert_eq!(offset_of!(KernelParams, digital_lens_params), 272);
        assert_eq!(offset_of!(KernelParams, safe_area_rect), 336);
        assert_eq!(offset_of!(KernelParams, max_pixel_value), 352);
        assert_eq!(offset_of!(KernelParams, distortion_model), 356);
        assert_eq!(offset_of!(KernelParams, digital_lens), 360);
        assert_eq!(offset_of!(KernelParams, pixel_value_limit), 364);
        assert_eq!(offset_of!(KernelParams, light_refraction_coefficient), 368);
        assert_eq!(offset_of!(KernelParams, plane_index), 372);
        assert_eq!(offset_of!(KernelParams, output_projection), 376);
        assert_eq!(offset_of!(KernelParams, reserved2), 380);
        assert_eq!(offset_of!(KernelParams, ewa_coeffs_p), 384);
        assert_eq!(offset_of!(KernelParams, ewa_coeffs_q), 400);
        assert_eq!(size_of::<KernelParams>(), 416);
        assert_eq!(kernel_params_size(), 416);
    }

    #[test]
    fn engine_recompute_and_uniforms_with_synthetic_imu() {
        let mut engine = GyrofluxWasmEngine::new();
        engine
            .mgr
            .init_from_video_data(2000.0, 60.0, 120, (1920, 1080));

        // Feed synthetic IMU samples directly into GyroSource and integrate
        let mut imu = Vec::with_capacity(400);
        for i in 0..400 {
            let t_ms = i as f64 * 5.0;
            let t_s = t_ms / 1000.0;
            imu.push(TimeIMU {
                timestamp_ms: t_ms,
                gyro: Some([12.0 * (t_s * 6.0).sin(), 4.0 * (t_s * 4.0).cos(), 0.5]),
                accl: Some([0.0, 0.0, 1.0]),
                magn: None,
            });
        }
        {
            let mut gyro = engine.mgr.gyro.write();
            gyro.duration_ms = 2000.0;
            gyro.integration_method = 2; // VQF
            gyro.set_raw_imu_override(imu);
            gyro.integrate();
        }
        engine.has_embedded_gyro = engine.snapshot_raw_imu_and_detect_o4();
        assert!(engine.has_embedded_gyro);
        assert!(!engine.suspected_o4);

        engine.apply_params_to_mgr();
        engine.recompute_internal();

        let (kp, mats) = engine.compute_uniforms_native(500.0, 1920, 1080);
        assert_eq!(bytemuck::bytes_of(&kp).len(), 416);
        assert_eq!(kp.width, 1920);
        assert_eq!(kp.height, 1080);
        assert_eq!(kp.output_width, 1920);
        assert_eq!(kp.output_height, 1080);
        assert_eq!(kp.max_pixel_value, 1.0);
        assert_eq!(kp.pixel_value_limit, 1.0);
        assert!(!mats.is_empty());
        assert_eq!(kp.matrix_count as usize, mats.len());

        // Bypass mode must yield identity matrix and zero lens correction
        engine.params.enabled = false;
        let (kp_off, mats_off) = engine.compute_uniforms_native(500.0, 1920, 1080);
        assert_eq!(kp_off.matrix_count, 1);
        assert_eq!(kp_off.lens_correction_amount, 0.0);
        assert_eq!(mats_off[0], identity_matrix_row());

        let chart = engine.build_chart_data();
        assert!(!chart.timestamps_ms.is_empty());
        assert!(chart.timestamps_ms.len() <= MAX_CHART_POINTS);
        assert_eq!(chart.raw_x.len(), chart.timestamps_ms.len());
        assert_eq!(chart.smooth_x.len(), chart.timestamps_ms.len());
    }

    #[test]
    fn engine_loads_lens_profile_and_exports_project() {
        let mut engine = GyrofluxWasmEngine::new();
        let sample_bundle = r#"[
            {
                "identifier": "dji_o4_pro_test",
                "displayName": "DJI O4 Air Unit Pro 4K Wide",
                "cameraBrand": "DJI",
                "cameraModel": "O4 Air Unit Pro",
                "lensModel": "Wide",
                "aspectRatio": "16:9",
                "isOfficial": true,
                "profile": {
                    "name": "DJI O4 Air Unit Pro 4K Wide",
                    "camera_brand": "DJI",
                    "camera_model": "O4 Air Unit Pro",
                    "lens_model": "Wide",
                    "calib_dimension": { "w": 3840, "h": 2160 },
                    "orig_dimension": { "w": 3840, "h": 2160 },
                    "official": true,
                    "identifier": "dji_o4_pro_test",
                    "distortion_model": "opencv_fisheye",
                    "fisheye_params": {
                        "RMS_error": 0.25,
                        "camera_matrix": [[1900.0, 0.0, 1920.0], [0.0, 1900.0, 1080.0], [0.0, 0.0, 1.0]],
                        "distortion_coeffs": [-0.02, 0.01, -0.005, 0.001]
                    }
                }
            }
        ]"#;
        let count = engine.load_lens_profiles_json(sample_bundle).expect("load lens JSON");
        assert_eq!(count, 1);
        engine
            .mgr
            .init_from_video_data(1000.0, 60.0, 60, (3840, 2160));
        engine.select_lens_profile("dji_o4_pro_test").expect("select profile");

        let proj_json = engine.export_gyroflow_project_json().expect("export json");
        assert!(proj_json.contains("Gyroflow data file"));
    }

    #[test]
    fn parity_params_lpf_overview_bg_lens_and_stats() {
        let mut engine = GyrofluxWasmEngine::new();
        engine
            .mgr
            .init_from_video_data(2000.0, 60.0, 120, (1920, 1080));

        // Synthetic high-frequency noisy IMU so LPF visibly attenuates energy
        let mut imu = Vec::with_capacity(400);
        for i in 0..400 {
            let t_ms = i as f64 * 5.0;
            let t_s = t_ms / 1000.0;
            let hf = if i % 2 == 0 { 25.0 } else { -25.0 };
            imu.push(TimeIMU {
                timestamp_ms: t_ms,
                gyro: Some([10.0 * (t_s * 5.0).sin() + hf, 5.0 * (t_s * 3.0).cos(), 0.2]),
                accl: Some([0.0, 0.0, 1.0]),
                magn: None,
            });
        }
        {
            let mut gyro = engine.mgr.gyro.write();
            gyro.duration_ms = 2000.0;
            gyro.integration_method = 2;
            gyro.set_raw_imu_override(imu);
            gyro.integrate();
        }
        engine.has_embedded_gyro = engine.snapshot_raw_imu_and_detect_o4();

        let patch_json = r##"{
            "smoothingMethod": "optimal",
            "perAxis": true,
            "smoothnessPitch": 0.7,
            "smoothnessYaw": 0.4,
            "smoothnessRoll": 0.6,
            "maxSmoothness": 0.9,
            "maxSmoothnessAtHighVelocity": 0.2,
            "secondPass": false,
            "fovOverview": true,
            "showSafeArea": true,
            "zoomingMethod": "dynamic",
            "zoomingAlgorithm": "gaussian",
            "zoomLimitPercent": 150,
            "zoomLimitIterations": 7,
            "horizonLockEnabled": true,
            "horizonLockAmount": 80,
            "horizonRollDeg": 12,
            "horizonLockPitchEnabled": true,
            "horizonLockPitchDeg": -5,
            "horizonAutoLock": true,
            "turnThreshold": 8.0,
            "turnSmoothnessMs": 400.0,
            "turnMultiplier": 1.2,
            "frameReadoutTimeMs": 14.5,
            "frameReadoutDirection": "left_to_right",
            "videoSpeed": 1.5,
            "videoSpeedAffectsSmoothing": false,
            "videoSpeedAffectsZooming": false,
            "additionalRotationPitch": 10.0,
            "additionalRotationYaw": 20.0,
            "additionalRotationRoll": 30.0,
            "videoRotationDeg": 90.0,
            "outputProjection": "stereographic",
            "underwater": true,
            "lowPassFilterEnabled": true,
            "lowPassFilterHz": 15.0,
            "medianFilterEnabled": true,
            "medianFilterSamples": 5,
            "imuRotationEnabled": true,
            "imuRotationPitch": 1.0,
            "imuRotationRoll": 2.0,
            "imuRotationYaw": 3.0,
            "gyroBiasEnabled": true,
            "gyroBiasX": 0.1,
            "gyroBiasY": -0.2,
            "gyroBiasZ": 0.3,
            "imuOrientation": "xYz",
            "integrationMethod": "mahony",
            "gyroOffsetMs": 12.5,
            "backgroundMode": "margin_feather",
            "backgroundColor": "#336699",
            "backgroundMargin": 0.25,
            "backgroundMarginFeather": 0.1,
            "interpolation": "EWA: Mitchell"
        }"##;
        let patch: StabilizationParamsPatch = serde_json::from_str(patch_json).expect("parse parity patch");
        engine.params.apply_patch(patch);
        engine.user_set_integration_method = true;
        engine.apply_params_to_mgr();
        {
            let mut gyro = engine.mgr.gyro.write();
            gyro.clear_offsets();
            gyro.set_offset(0, engine.params.gyro_offset_ms);
        }
        engine.reprocess_raw_imu();
        engine.recompute_internal();

        // Verify core params applied accurately
        {
            let sp = engine.mgr.params.read();
            assert!(sp.fov_overview);
            assert!(sp.show_safe_area);
            assert_eq!(sp.adaptive_zoom_method, 0);
            assert_eq!(sp.max_zoom, Some(150.0));
            assert_eq!(sp.max_zoom_iterations, 7);
            assert!(matches!(sp.frame_readout_direction, ReadoutDirection::LeftToRight));
            assert!((sp.video_speed - 1.5).abs() < 1e-6);
            assert!(!sp.video_speed_affects_smoothing);
            assert!(!sp.video_speed_affects_zooming);
            assert_eq!(sp.additional_rotation, (20.0, 10.0, 30.0));
            assert!((sp.video_rotation - 90.0).abs() < 1e-6);
            assert_eq!(sp.output_projection, projection::OutputProjection::Stereographic as i32);
            assert!((sp.light_refraction_coefficient - 1.333).abs() < 1e-6);
            assert!(matches!(sp.background_mode, BackgroundMode::MarginWithFeather));
            assert!((sp.background[0] - 0x33 as f32 / 255.0).abs() < 1e-3);
            assert!((sp.background[1] - 0x66 as f32 / 255.0).abs() < 1e-3);
            assert!((sp.background[2] - 0x99 as f32 / 255.0).abs() < 1e-3);
            assert!((sp.background[3] - 1.0).abs() < 1e-6);
            assert!((sp.background_margin - 0.25).abs() < 1e-6);
            assert!((sp.background_margin_feather - 0.1).abs() < 1e-6);
        }
        {
            let gyro = engine.mgr.gyro.read();
            assert_eq!(gyro.integration_method, 5); // Mahony
            assert!((gyro.imu_transforms.imu_lpf - 15.0).abs() < 1e-6);
            assert_eq!(gyro.imu_transforms.imu_mf, 5);
            assert_eq!(gyro.imu_transforms.imu_orientation.as_deref(), Some("xYz"));
            assert_eq!(gyro.imu_transforms.gyro_bias, Some([0.1, -0.2, 0.3]));
            assert_eq!(gyro.imu_transforms.imu_rotation_angles, Some([1.0, 2.0, 3.0]));
            assert_eq!(gyro.get_offsets().get(&0).copied(), Some(12.5));
        }
        {
            let hl = &engine.mgr.smoothing.read().horizon_lock;
            assert!(hl.lock_enabled);
            assert!((hl.horizonlockpercent - 80.0).abs() < 1e-6);
            assert!((hl.horizonroll - 12.0).abs() < 1e-6);
            assert!(hl.lock_pitch);
            assert!((hl.horizonpitch - -5.0).abs() < 1e-6);
            assert!(hl.automatic_lock);
            assert!((hl.turn_threshold - 8.0).abs() < 1e-6);
            assert!((hl.turn_smoothing_ms - 400.0).abs() < 1e-6);
            assert!((hl.turn_multiplier - 1.2).abs() < 1e-6);
        }
        assert!(matches!(engine.mgr.stabilization.read().interpolation, Interpolation::Mitchell));

        // Check KernelParams reflects underwater, background color, EWA Mitchell, and fovOverview safe area
        let (kp, _) = engine.compute_uniforms_native(500.0, 1920, 1080);
        assert_eq!(kp.interpolation, Interpolation::Mitchell as i32);
        assert!(kp.ewa_coeffs_p[0] > 0.0);
        assert!((kp.light_refraction_coefficient - 1.333).abs() < 1e-3);
        assert_ne!(kp.flags & FLAG_ANY_UNDERWATER, 0);
        assert_ne!(kp.flags & FLAG_HORIZONTAL_RS, 0);
        assert_eq!(kp.background_mode, BackgroundMode::MarginWithFeather as i32);
        assert!(kp.safe_area_rect[0] > 0.0 && kp.safe_area_rect[2] < 1920.0);

        // Verify stats are populated & finite (max_zoom_percent can be <100% under stereographic/underwater refraction)
        let chart = engine.build_chart_data();
        assert!(chart.stats.max_zoom_percent.is_finite() && chart.stats.max_zoom_percent > 0.0,
            "unexpected max_zoom_percent: {}", chart.stats.max_zoom_percent);
        assert!(chart.stats.max_pitch_deg.is_finite());
        assert!(chart.stats.max_yaw_deg.is_finite());
        assert!(chart.stats.max_roll_deg.is_finite());

        // Verify LPF + median actually attenuated high-frequency noise on stored raw_imu
        {
            let gyro = engine.mgr.gyro.read();
            let fm = gyro.file_metadata.read();
            let filtered_peak = gyro
                .raw_imu(&fm)
                .iter()
                .filter_map(|s| s.gyro.map(|g| g[0].abs()))
                .fold(0.0f64, f64::max);
            assert!(filtered_peak < 30.0, "LPF/median should attenuate HF spikes, got peak {filtered_peak}");
        }

        // Verify custom lens profile load & clear
        let single_profile = r#"{
            "name": "Custom Test Fisheye",
            "camera_brand": "TestCam",
            "camera_model": "M1",
            "lens_model": "Wide",
            "calib_dimension": { "w": 1920, "h": 1080 },
            "orig_dimension": { "w": 1920, "h": 1080 },
            "identifier": "custom_test_fisheye",
            "distortion_model": "opencv_fisheye",
            "fisheye_params": {
                "RMS_error": 0.2,
                "camera_matrix": [[950.0, 0.0, 960.0], [0.0, 950.0, 540.0], [0.0, 0.0, 1.0]],
                "distortion_coeffs": [-0.01, 0.005, 0.0, 0.0]
            }
        }"#;
        let summary = engine.load_custom_lens_profile_native(single_profile).expect("load custom profile");
        assert_eq!(summary.identifier, "custom_test_fisheye");
        assert_eq!(engine.mgr.lens.read().identifier, "custom_test_fisheye");

        engine.clear_lens_profile().expect("clear lens profile");
        assert!(engine.mgr.lens.read().identifier.is_empty());

        // Verify DefaultAlgo second_pass parameter is writable
        engine.params.smoothing_method = "default".to_string();
        engine.params.second_pass = false;
        engine.apply_params_to_mgr();
        assert_eq!(engine.mgr.smoothing.read().current().get_parameter("second_pass"), 0.0);
        assert_eq!(engine.mgr.smoothing.read().current().get_parameter("alpha_0_1s"), 0.2);
    }

    fn make_synthetic_textured_luma(width: u32, height: u32, shift_x: f32, shift_y: f32) -> Vec<u8> {
        let mut buf = vec![24u8; (width * height) as usize];
        // Draw deterministic multi-scale high-contrast shapes for reliable AKAZE keypoints.
        let features: &[(f32, f32, f32, u8)] = &[
            (60.0, 50.0, 10.0, 240),
            (130.0, 45.0, 12.0, 230),
            (210.0, 60.0, 9.0, 250),
            (265.0, 55.0, 11.0, 220),
            (45.0, 120.0, 14.0, 235),
            (115.0, 110.0, 8.0, 255),
            (180.0, 125.0, 13.0, 225),
            (250.0, 115.0, 10.0, 245),
            (75.0, 175.0, 11.0, 230),
            (155.0, 185.0, 15.0, 240),
            (225.0, 170.0, 9.0, 250),
            (280.0, 180.0, 12.0, 215),
        ];
        for y in 0..height {
            for x in 0..width {
                let fx = x as f32 - shift_x;
                let fy = y as f32 - shift_y;
                let mut v = 24.0f32;
                // Background subtle checker to increase corners
                let cx = ((fx / 24.0).floor() as i32) & 1;
                let cy = ((fy / 24.0).floor() as i32) & 1;
                if (cx ^ cy) == 1 {
                    v = 56.0;
                }
                for &(bx, by, r, bright) in features {
                    let dx = fx - bx;
                    let dy = fy - by;
                    if dx.abs() <= r && dy.abs() <= r {
                        let dist2 = dx * dx + dy * dy;
                        if dist2 <= r * r {
                            v = bright as f32;
                        } else {
                            v = 180.0;
                        }
                    }
                }
                buf[(y * width + x) as usize] = v.clamp(0.0, 255.0) as u8;
            }
        }
        buf
    }

    #[test]
    fn auto_sync_begin_plans_even_windows_and_clamps_trim() {
        let mut engine = GyrofluxWasmEngine::new();
        engine.mgr.init_from_video_data(10_000.0, 30.0, 300, (1920, 1080));

        let settings = r#"{
            "initialOffsetSec": 0.5,
            "checkNegativeOffset": true,
            "searchSizeSec": 3.0,
            "calcInitialFast": false,
            "maxSyncPoints": 3,
            "autoSyncPoints": false,
            "everyNthFrame": 2,
            "timePerSyncPointSec": 2.0,
            "processingResolution": "480p",
            "ofMethod": "akaze",
            "poseMethod": "eight_point",
            "offsetMethod": "essential_matrix",
            "syncLpfHz": 12.5
        }"#;

        let plan_json = engine
            .begin_auto_sync_native(settings, 1000.0, 7000.0)
            .expect("begin auto sync");
        let plan: serde_json::Value = serde_json::from_str(&plan_json).expect("parse plan");

        assert_eq!(plan["targetHeight"], 480);
        assert_eq!(plan["everyNthFrame"], 2);

        let pts = plan["syncPointsMs"].as_array().expect("syncPointsMs");
        assert_eq!(pts.len(), 3);
        // [1000, 7000] split into 3 chunks of 2000 -> centers 2000, 4000, 6000
        assert!((pts[0].as_f64().unwrap() - 2000.0).abs() < 1e-6);
        assert!((pts[1].as_f64().unwrap() - 4000.0).abs() < 1e-6);
        assert!((pts[2].as_f64().unwrap() - 6000.0).abs() < 1e-6);

        let ranges = plan["rangesMs"].as_array().expect("rangesMs");
        assert_eq!(ranges.len(), 3);
        assert!((ranges[0]["startMs"].as_f64().unwrap() - 1000.0).abs() < 1e-6);
        assert!((ranges[0]["endMs"].as_f64().unwrap() - 3000.0).abs() < 1e-6);

        let session = engine.active_auto_sync.as_ref().expect("active session");
        assert_eq!(session.estimator.pose_method.load(SeqCst), 2);
        assert_eq!(session.estimator.offset_method.load(SeqCst), 0);
        assert_eq!(session.estimator.every_nth_frame.load(SeqCst), 2);
        assert_eq!(session.estimator.lpf.load(SeqCst), 1250);

        // Verify resolution mapping table and fallback when trim_end_ms <= trim_start_ms
        assert_eq!(map_processing_resolution("full"), -1);
        assert_eq!(map_processing_resolution("2160p"), 2160);
        assert_eq!(map_processing_resolution("1080p"), 1080);
        assert_eq!(map_processing_resolution("720p"), 720);
        assert_eq!(map_processing_resolution("480p"), 480);

        let fallback_json = engine
            .begin_auto_sync_native(r#"{"maxSyncPoints":2,"timePerSyncPointSec":4.0,"processingResolution":"full"}"#, 5000.0, 1000.0)
            .expect("begin fallback");
        let fb: serde_json::Value = serde_json::from_str(&fallback_json).expect("parse fallback");
        assert_eq!(fb["targetHeight"], -1);
        let fb_pts = fb["syncPointsMs"].as_array().unwrap();
        assert!((fb_pts[0].as_f64().unwrap() - 2500.0).abs() < 1e-6);
        assert!((fb_pts[1].as_f64().unwrap() - 7500.0).abs() < 1e-6);
    }

    #[test]
    fn auto_sync_begin_auto_points_selects_high_motion_windows() {
        let mut engine = GyrofluxWasmEngine::new();
        engine.mgr.init_from_video_data(16_000.0, 30.0, 480, (1920, 1080));

        // 16 s of 100 Hz gyro with a strong yaw burst around t = 6.0 s and t = 11.0 s.
        let mut imu = Vec::with_capacity(1600);
        for i in 0..1600 {
            let t_ms = i as f64 * 10.0;
            let t_s = t_ms / 1000.0;
            let burst1 = if (t_s - 6.0).abs() < 1.0 { 120.0 * (t_s * 18.0).sin() } else { 0.2 };
            let burst2 = if (t_s - 11.0).abs() < 1.0 { 140.0 * (t_s * 22.0).cos() } else { 0.2 };
            imu.push(TimeIMU {
                timestamp_ms: t_ms,
                gyro: Some([burst1 + burst2, 0.5 * burst1, 0.2]),
                accl: Some([0.0, 0.0, 1.0]),
                magn: None,
            });
        }
        {
            let mut gyro = engine.mgr.gyro.write();
            gyro.duration_ms = 16_000.0;
            gyro.integration_method = 2;
            gyro.set_raw_imu_override(imu);
            gyro.integrate();
        }

        let plan_json = engine
            .begin_auto_sync_native(
                r#"{"maxSyncPoints":2,"autoSyncPoints":true,"timePerSyncPointSec":1.5,"processingResolution":"720p"}"#,
                0.0,
                16_000.0,
            )
            .expect("begin auto sync points");
        let plan: serde_json::Value = serde_json::from_str(&plan_json).expect("parse auto plan");
        let pts = plan["syncPointsMs"].as_array().expect("syncPointsMs");
        assert!(!pts.is_empty());
        for p in pts {
            let v = p.as_f64().unwrap();
            assert!((0.0..=16_000.0).contains(&v), "sync point out of range: {v}");
        }
    }

    #[test]
    fn auto_sync_feed_synthetic_frames_and_finish_runs_real_pipeline() {
        let mut engine = GyrofluxWasmEngine::new();
        engine.mgr.init_from_video_data(2000.0, 30.0, 60, (320, 220));

        // Synthetic smooth IMU
        let mut imu = Vec::with_capacity(200);
        for i in 0..200 {
            let t_ms = i as f64 * 10.0;
            imu.push(TimeIMU {
                timestamp_ms: t_ms,
                gyro: Some([0.0, 18.0 * (t_ms / 1000.0 * 4.0).sin(), 0.0]),
                accl: Some([0.0, 0.0, 1.0]),
                magn: None,
            });
        }
        {
            let mut gyro = engine.mgr.gyro.write();
            gyro.duration_ms = 2000.0;
            gyro.integration_method = 2;
            gyro.set_raw_imu_override(imu);
            gyro.integrate();
        }

        // Feed synthetic textured frames with horizontal shift (panning) into AKAZE + PoseAlmeida + rs_sync
        engine
            .begin_auto_sync_native(
                r#"{
                    "maxSyncPoints": 1,
                    "timePerSyncPointSec": 0.5,
                    "searchSizeSec": 0.2,
                    "poseMethod": "almeida",
                    "offsetMethod": "rs_sync",
                    "processingResolution": "480p"
                }"#,
                0.0,
                1000.0,
            )
            .expect("begin sync");

        let w = 320u32;
        let h = 220u32;
        for f in 0..6u32 {
            let ts_ms = f as f64 * (1000.0 / 30.0);
            let luma = make_synthetic_textured_luma(w, h, f as f32 * 3.0, f as f32 * 0.5);
            engine
                .feed_auto_sync_frame_native(f, ts_ms * 1000.0, w, h, &luma)
                .expect("feed frame");
        }

        {
            let session = engine.active_auto_sync.as_ref().expect("active session");
            let sr = session.estimator.sync_results.read();
            assert_eq!(sr.len(), 6);
            let total_features: usize = sr.values().map(|fr| {
                use gyroflow_core::synchronization::OpticalFlowTrait;
                fr.of_method.features().len()
            }).sum();
            assert!(total_features > 0, "AKAZE should extract features from textured synthetic frames");
        }

        // Reject too-small luma buffer cleanly
        let err = engine.feed_auto_sync_frame_native(99, 999_000.0, w, h, &[0u8; 10]);
        assert!(err.is_err());

        let result_json = engine.finish_auto_sync_native().expect("finish auto sync");
        let parsed: serde_json::Value = serde_json::from_str(&result_json).expect("parse result JSON");
        assert!(parsed["points"].is_array());
        assert!(engine.active_auto_sync.is_none(), "session should be consumed on finish");
    }

    #[test]
    fn auto_sync_set_remove_clear_and_chart_sync_offsets() {
        let mut engine = GyrofluxWasmEngine::new();
        engine.mgr.init_from_video_data(4000.0, 30.0, 120, (1920, 1080));

        let mut imu = Vec::with_capacity(400);
        for i in 0..400 {
            let t_ms = i as f64 * 10.0;
            imu.push(TimeIMU {
                timestamp_ms: t_ms,
                gyro: Some([5.0 * (t_ms / 1000.0).sin(), 2.0, 0.0]),
                accl: Some([0.0, 0.0, 1.0]),
                magn: None,
            });
        }
        {
            let mut gyro = engine.mgr.gyro.write();
            gyro.duration_ms = 4000.0;
            gyro.integration_method = 2;
            gyro.set_raw_imu_override(imu);
            gyro.integrate();
        }
        engine.has_embedded_gyro = engine.snapshot_raw_imu_and_detect_o4();

        engine.set_sync_point_offset_native(500.0, 42.5).expect("set offset 1");
        engine.set_sync_point_offset_native(2500.0, -18.25).expect("set offset 2");

        let chart = engine.build_chart_data();
        assert_eq!(chart.sync_offsets_ms.len(), 2);
        assert!((chart.sync_offsets_ms[0].timestamp_ms - 500.0).abs() < 1e-3);
        assert!((chart.sync_offsets_ms[0].offset_ms - 42.5).abs() < 1e-6);
        assert!((chart.sync_offsets_ms[1].timestamp_ms - 2500.0).abs() < 1e-3);
        assert!((chart.sync_offsets_ms[1].offset_ms - -18.25).abs() < 1e-6);

        // Update existing offset and remove the other via NaN
        engine.set_sync_point_offset_native(500.0, 10.0).expect("update offset");
        engine.set_sync_point_offset_native(2500.0, f64::NAN).expect("remove offset");

        let chart2 = engine.build_chart_data();
        assert_eq!(chart2.sync_offsets_ms.len(), 1);
        assert!((chart2.sync_offsets_ms[0].offset_ms - 10.0).abs() < 1e-6);

        // Clear all sync points
        engine.clear_sync_points_native().expect("clear sync points");
        let chart3 = engine.build_chart_data();
        assert!(chart3.sync_offsets_ms.is_empty());
    }
}
