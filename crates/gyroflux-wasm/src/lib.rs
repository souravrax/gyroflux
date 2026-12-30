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
#[cfg(any(target_arch = "wasm32", test))]
use gyroflow_core::gyro_source::FileLoadOptions;
use gyroflow_core::gyro_source::{
    optical_correction::MeasuredParts,
    GyroSource, OpticalCorrection, OpticalCorrectionSettings, Quat64, TimeIMU, TimeQuat, TrackingMethod,
};
use gyroflow_core::lens_profile::LensProfile;
use gyroflow_core::stabilization::{
    distortion_model_from_name, projection, ComputeParams, FrameTransform, Interpolation, KernelParams,
};
use gyroflow_core::stabilization_params::{BackgroundMode, ReadoutDirection};
use gyroflow_core::synchronization::optical_motion::{
    self, context_checksum, measurement_params, Observation, OpticalMeasurements, OpticalPairSession,
};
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
    pub o4_scrub_sensitivity: String,
    pub o4_remove_tail: bool,
    pub o4_excluded_spikes_ms: Vec<f64>,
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
            o4_scrub_sensitivity: "balanced".to_string(),
            o4_remove_tail: true,
            o4_excluded_spikes_ms: Vec::new(),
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
    pub o4_scrub_sensitivity: Option<String>,
    pub o4_remove_tail: Option<bool>,
    pub o4_excluded_spikes_ms: Option<Vec<f64>>,
    pub background_mode: Option<String>,
    pub background_color: Option<String>,
    pub background_margin: Option<f64>,
    pub background_margin_feather: Option<f64>,
    pub interpolation: Option<String>,
}

#[derive(PartialEq, Eq)]
struct ImuProcessingKey {
    o4_gyro_scrub_enabled: bool,
    o4_scrub_sensitivity: String,
    o4_remove_tail: bool,
    o4_excluded_spikes_ms: Vec<u64>,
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
            o4_scrub_sensitivity: self.o4_scrub_sensitivity.clone(),
            o4_remove_tail: self.o4_remove_tail,
            o4_excluded_spikes_ms: self.o4_excluded_spikes_ms.iter().map(|v| v.to_bits()).collect(),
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
        if let Some(v) = patch.o4_scrub_sensitivity {
            let parsed = o4_scrubber::O4ScrubSensitivity::from_str_lossy(&v);
            self.o4_scrub_sensitivity = parsed.as_str().to_string();
        }
        if let Some(v) = patch.o4_remove_tail { self.o4_remove_tail = v; }
        if let Some(v) = patch.o4_excluded_spikes_ms {
            self.o4_excluded_spikes_ms = v.into_iter().filter(|x| x.is_finite()).collect();
        }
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame_readout_time_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame_readout_direction: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub integration_method: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_embedded_lens: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_lens_profile: Option<LensProfileSummary>,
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

/// Optical Correction state payload matching `OpticalCorrectionInfo` in `web/src/contracts/types.ts`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OpticalCorrectionInfo {
    available: bool,
    has_correction: bool,
    enabled: bool,
    applied: bool,
    stale: bool,
    has_motion: bool,
    strength: f64,
    per_frame: bool,
    frames: usize,
    measured_frames: usize,
    rms_deg: f64,
}

/// DJI O4 / O4 Pro diagnostics payload matching `O4Diagnostics` in `web/src/contracts/types.ts`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct O4Diagnostics {
    detected_unit: Option<String>,
    is_dji_o4: bool,
    suspected_i469d: bool,
    has_embedded_lens: bool,
    lens_source_label: String,
    gyro_source_label: String,
    is_external_gyro: bool,
    sample_rate_hz: f64,
    scrub_applied: bool,
    active_scrubbed_count: usize,
    #[serde(rename = "preScrubRmsDegS")]
    pre_scrub_rms_degs: f64,
    #[serde(rename = "postScrubRmsDegS")]
    post_scrub_rms_degs: f64,
    rms_reduction_pct: f64,
    spikes: Vec<o4_scrubber::O4SpikeDetail>,
}

struct ChartBuffers {
    timestamps_ms: Vec<f64>,
    raw_x: Vec<f32>,
    raw_y: Vec<f32>,
    raw_z: Vec<f32>,
    smooth_x: Vec<f32>,
    smooth_y: Vec<f32>,
    smooth_z: Vec<f32>,
    quat_x: Option<Vec<f32>>,
    quat_y: Option<Vec<f32>>,
    quat_z: Option<Vec<f32>>,
    quat_w: Option<Vec<f32>>,
    smooth_quat_x: Option<Vec<f32>>,
    smooth_quat_y: Option<Vec<f32>>,
    smooth_quat_z: Option<Vec<f32>>,
    smooth_quat_w: Option<Vec<f32>>,
    zoom_fov: Option<Vec<f32>>,
    unscrubbed_x: Option<Vec<f32>>,
    unscrubbed_y: Option<Vec<f32>>,
    unscrubbed_z: Option<Vec<f32>>,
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

fn readout_direction_to_str(dir: ReadoutDirection) -> &'static str {
    match dir {
        ReadoutDirection::TopToBottom => "top_to_bottom",
        ReadoutDirection::BottomToTop => "bottom_to_top",
        ReadoutDirection::LeftToRight => "left_to_right",
        ReadoutDirection::RightToLeft => "right_to_left",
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

fn estimate_quat_sample_rate_hz(quats: &TimeQuat) -> f64 {
    if quats.len() < 2 {
        return 0.0;
    }
    let step = (quats.len() / 256).max(1);
    let mut dts_ms = Vec::with_capacity(256);
    let mut prev_ts: Option<i64> = None;
    for (idx, (&ts, _)) in quats.iter().enumerate() {
        if let Some(p) = prev_ts {
            if idx % step == 0 && dts_ms.len() < 256 {
                let dt_ms = (ts - p) as f64 / 1000.0;
                if dt_ms.is_finite() && dt_ms > 0.0 && dt_ms < 1000.0 {
                    dts_ms.push(dt_ms);
                }
            }
        }
        prev_ts = Some(ts);
    }
    if dts_ms.is_empty() {
        return 0.0;
    }
    dts_ms.sort_by(|a, b| a.total_cmp(b));
    let med = dts_ms[dts_ms.len() / 2];
    if med > 1e-6 { 1000.0 / med } else { 0.0 }
}

/// Computes angular velocity (deg/s) from a `TimeQuat` using a ~5 ms (200 Hz equivalent)
/// sliding window so high-rate 2000 Hz quaternion streams do not amplify 16-bit quantization noise.
fn compute_angular_velocity_samples(quats: &TimeQuat) -> Vec<(f64, [f32; 3])> {
    if quats.len() < 2 {
        return Vec::new();
    }
    let est_hz = estimate_quat_sample_rate_hz(quats);
    let stride = if est_hz > 250.0 {
        ((est_hz / 200.0).round() as usize).max(1)
    } else {
        1
    };
    let entries: Vec<(i64, Quat64)> = quats.iter().map(|(&t, &q)| (t, q)).collect();
    let mut out = Vec::with_capacity(entries.len());
    for i in 0..entries.len() {
        let prev_i = i.saturating_sub(stride);
        let omega = if prev_i == i {
            [0.0, 0.0, 0.0]
        } else {
            let dt_s = (entries[i].0 - entries[prev_i].0) as f64 / 1_000_000.0;
            if dt_s > 1e-6 && dt_s < 1.0 {
                let dq = entries[prev_i].1.inverse() * entries[i].1;
                let sv = dq.scaled_axis();
                [
                    (sv.x / dt_s * RAD_TO_DEG) as f32,
                    (sv.y / dt_s * RAD_TO_DEG) as f32,
                    (sv.z / dt_s * RAD_TO_DEG) as f32,
                ]
            } else {
                [0.0, 0.0, 0.0]
            }
        };
        out.push((entries[i].0 as f64 / 1000.0, omega));
    }
    out
}

/// Computes non-overlapping ~5 ms (~200 Hz) angular-velocity samples from a `TimeQuat`
/// for O4 `I469D` spike detection without 2000 Hz finite-difference quantization spikes.
fn compute_quat_detection_omega_200hz(quats: &TimeQuat) -> Vec<(f64, [f64; 3])> {
    if quats.len() < 2 {
        return Vec::new();
    }
    let est_hz = estimate_quat_sample_rate_hz(quats);
    let stride = if est_hz > 250.0 {
        ((est_hz / 200.0).round() as usize).max(1)
    } else {
        1
    };
    let entries: Vec<(i64, Quat64)> = quats.iter().map(|(&t, &q)| (t, q)).collect();
    let mut out = Vec::with_capacity(entries.len() / stride + 1);
    let mut prev_idx = 0usize;
    out.push((entries[0].0 as f64 / 1000.0, [0.0, 0.0, 0.0]));
    let mut i = stride;
    while i < entries.len() {
        let dt_s = (entries[i].0 - entries[prev_idx].0) as f64 / 1_000_000.0;
        let omega = if dt_s > 1e-6 && dt_s < 1.0 {
            let dq = entries[prev_idx].1.inverse() * entries[i].1;
            let sv = dq.scaled_axis();
            [
                sv.x / dt_s * RAD_TO_DEG,
                sv.y / dt_s * RAD_TO_DEG,
                sv.z / dt_s * RAD_TO_DEG,
            ]
        } else {
            [0.0, 0.0, 0.0]
        };
        out.push((entries[i].0 as f64 / 1000.0, omega));
        prev_idx = i;
        i += stride;
    }
    out
}

fn median_f64(vals: &mut [f64]) -> f64 {
    if vals.is_empty() {
        return 0.0;
    }
    vals.sort_by(|a, b| a.total_cmp(b));
    let mid = vals.len() / 2;
    if vals.len() % 2 == 1 {
        vals[mid]
    } else {
        0.5 * (vals[mid - 1] + vals[mid])
    }
}

/// Estimates median body-frame angular velocity (rad/s) over `[t_start_us, t_end_us]`
/// sampled at ~5 ms strides directly from the live `entries` quaternion slice.
fn estimate_flank_omega_rads(
    entries: &[(i64, Quat64)],
    t_start_us: i64,
    t_end_us: i64,
    stride: usize,
) -> Option<[f64; 3]> {
    let n = entries.len();
    if n < 2 {
        return None;
    }
    let i0 = entries.partition_point(|&(t, _)| t < t_start_us).min(n - 1);
    let i1 = entries.partition_point(|&(t, _)| t < t_end_us).min(n - 1);
    if i1 <= i0 + stride {
        return None;
    }
    let mut wx = Vec::new();
    let mut wy = Vec::new();
    let mut wz = Vec::new();
    let mut i = i0 + stride;
    while i <= i1 {
        let prev = i - stride;
        let dt_s = (entries[i].0 - entries[prev].0) as f64 / 1_000_000.0;
        if dt_s > 1e-6 && dt_s < 0.25 {
            let sv = (entries[prev].1.inverse() * entries[i].1).scaled_axis();
            if sv.x.is_finite() && sv.y.is_finite() && sv.z.is_finite() {
                wx.push(sv.x / dt_s);
                wy.push(sv.y / dt_s);
                wz.push(sv.z / dt_s);
            }
        }
        i += stride;
    }
    if wx.is_empty() {
        return None;
    }
    Some([median_f64(&mut wx), median_f64(&mut wy), median_f64(&mut wz)])
}

/// Applies physically exact local-window quaternion step-removal + exponential AHRS unwind
/// ONLY inside active (non-excluded) spike + tail windows.
///
/// For each spike:
/// 1. Brackets the impulse core (expanding dynamically up to ±70 ms to capture tight multi-impulse
///    I469D bursts like DJI O4P yaw clusters).
/// 2. Estimates clean baseline angular velocity `ω_base` (rad/s) from pre- and post-flanks on the
///    live `entries` array so overlapping tails compose cleanly.
/// 3. Computes expected clean orientation `q_expected_t1 = q0 * exp(ω_base * dt_core)` and the
///    world-frame glitch step error `q_err_world = q1 * q_expected_t1.inverse()`.
/// 4. Replaces `[t_start, t_end]` with `q0 * exp(ω_base * dt_k)` — removing 100% of the step jump
///    with exact C0 continuity at both `q0` and `q_expected_t1`.
/// 5. Unwinds `q_err_world.inverse()` exponentially over `[t_end, t_end + T_tail]` by left-multiplying
///    `entries[k].1 = I.slerp(&q_err_world.inverse(), decay) * entries[k].1`, which cancels the
///    rigid-body gyro impulse exactly even across large 3D camera rotations and guarantees zero
///    global drift outside the window.
fn apply_local_quaternion_scrub(
    orig_quats: &TimeQuat,
    omega_200hz: &[(f64, [f64; 3])],
    report: &o4_scrubber::O4ScrubReport,
    remove_tail: bool,
) -> TimeQuat {
    let mut active_spikes: Vec<&o4_scrubber::O4SpikeDetail> =
        report.spikes.iter().filter(|s| !s.excluded).collect();
    if orig_quats.len() < 4 || active_spikes.is_empty() {
        return orig_quats.clone();
    }
    active_spikes.sort_by(|a, b| a.timestamp_ms.total_cmp(&b.timestamp_ms));

    let est_hz = estimate_quat_sample_rate_hz(orig_quats);
    let stride = if est_hz > 250.0 {
        ((est_hz / 200.0).round() as usize).max(1)
    } else {
        1
    };

    let mut entries: Vec<(i64, Quat64)> = orig_quats.iter().map(|(&t, &q)| (t, q)).collect();
    let n = entries.len();
    let q_ident = Quat64::identity();
    let deg_to_rad = std::f64::consts::PI / 180.0;

    for sp in active_spikes {
        let axis_idx = match sp.axis.as_str() {
            "pitch" => 0usize,
            "roll" => 1usize,
            _ => 2usize,
        };

        // 1. Dynamically bracket multi-impulse bursts within ±70 ms around `sp.timestamp_ms`
        let mut core_start_ms = sp.timestamp_ms - 15.0;
        let mut core_end_ms = sp.timestamp_ms + 45.0;
        if omega_200hz.len() >= 16 {
            let pre_lo = omega_200hz.partition_point(|s| s.0 < sp.timestamp_ms - 220.0);
            let pre_hi = omega_200hz.partition_point(|s| s.0 < sp.timestamp_ms - 75.0);
            let post_lo = omega_200hz.partition_point(|s| s.0 < sp.timestamp_ms + 75.0);
            let post_hi = omega_200hz.partition_point(|s| s.0 < sp.timestamp_ms + 220.0);
            let mut flank_vals = Vec::with_capacity(64);
            for s in &omega_200hz[pre_lo..pre_hi.min(omega_200hz.len())] {
                if s.1[axis_idx].is_finite() {
                    flank_vals.push(s.1[axis_idx]);
                }
            }
            for s in &omega_200hz[post_lo.min(omega_200hz.len())..post_hi.min(omega_200hz.len())] {
                if s.1[axis_idx].is_finite() {
                    flank_vals.push(s.1[axis_idx]);
                }
            }
            if !flank_vals.is_empty() {
                let flank_med = median_f64(&mut flank_vals);
                let burst_lo = omega_200hz.partition_point(|s| s.0 < sp.timestamp_ms - 70.0);
                let burst_hi = omega_200hz
                    .partition_point(|s| s.0 <= sp.timestamp_ms + 70.0)
                    .min(omega_200hz.len());
                let burst_thresh = (sp.peak_jump_degs * 0.30).clamp(35.0, 80.0);
                let mut first_burst_ms: Option<f64> = None;
                let mut last_burst_ms: Option<f64> = None;
                for s in &omega_200hz[burst_lo..burst_hi] {
                    if (s.1[axis_idx] - flank_med).abs() >= burst_thresh {
                        if first_burst_ms.is_none() {
                            first_burst_ms = Some(s.0);
                        }
                        last_burst_ms = Some(s.0);
                    }
                }
                if let (Some(fb), Some(lb)) = (first_burst_ms, last_burst_ms) {
                    core_start_ms = core_start_ms.min(fb - 10.0);
                    core_end_ms = core_end_ms.max(lb + 15.0);
                }
            }
        }

        let t_start_us = (core_start_ms * 1000.0).round() as i64;
        let t_end_us = (core_end_ms * 1000.0).round() as i64;
        let i0 = entries.partition_point(|&(t, _)| t < t_start_us).min(n - 1);
        let i1 = entries.partition_point(|&(t, _)| t < t_end_us).min(n - 1);
        if i1 <= i0 + 1 {
            continue;
        }

        // 2. Estimate clean baseline angular velocity ω_base (rad/s) from live pre- and post-flanks
        let w_pre = estimate_flank_omega_rads(
            &entries,
            entries[i0].0 - 150_000,
            entries[i0].0 - 10_000,
            stride,
        );
        let w_post = estimate_flank_omega_rads(
            &entries,
            entries[i1].0 + 10_000,
            entries[i1].0 + 150_000,
            stride,
        );

        let mut w_base = [0.0f64; 3];
        for ax in 0..3 {
            w_base[ax] = match (w_pre, w_post) {
                (Some(pre), Some(post)) => {
                    let diff_rads = (post[ax] - pre[ax]).abs();
                    if ax == axis_idx && sp.tail_amplitude_degs.abs() > 1.0 {
                        // Prefer pre-flank on the affected axis when a post-spike bias tail is present.
                        pre[ax]
                    } else if diff_rads < 40.0 * deg_to_rad {
                        0.5 * (pre[ax] + post[ax])
                    } else {
                        pre[ax]
                    }
                }
                (Some(pre), None) => pre[ax],
                (None, Some(post)) => post[ax],
                (None, None) => 0.0,
            };
        }

        // 3. Expected clean orientation at i1 & single-axis body-frame glitch step error
        // Projecting onto ONLY `axis_idx` preserves 100% of real camera motion on the other 2 axes
        // even during aggressive multi-axis FPV maneuvers.
        let q0 = entries[i0].1;
        let q1 = entries[i1].1;
        let dt_core_s = ((entries[i1].0 - entries[i0].0) as f64 / 1_000_000.0).max(1e-6);
        let mut sv_proto = q0.scaled_axis();
        sv_proto.x = w_base[0] * dt_core_s;
        sv_proto.y = w_base[1] * dt_core_s;
        sv_proto.z = w_base[2] * dt_core_s;
        let q_expected_t1 = q0 * Quat64::from_scaled_axis(sv_proto);

        let mut q_err_body = q_expected_t1.inverse() * q1;
        if q_err_body.scalar() < 0.0 {
            q_err_body = Quat64::new_unchecked(-q_err_body.into_inner());
        }
        let err_axis_vec = q_err_body.scaled_axis();
        let step_rad = match axis_idx {
            0 => err_axis_vec.x,
            1 => err_axis_vec.y,
            _ => err_axis_vec.z,
        };
        // Guard against real rapid FPV stick flips: an I469D impulse step over a 60-120 ms core
        // is typically 0.5°–6° (never > 12°). Skip if the step exceeds physical glitch bounds.
        if !step_rad.is_finite() || step_rad.abs() > 12.0 * deg_to_rad {
            continue;
        }

        sv_proto.x = if axis_idx == 0 { step_rad } else { 0.0 };
        sv_proto.y = if axis_idx == 1 { step_rad } else { 0.0 };
        sv_proto.z = if axis_idx == 2 { step_rad } else { 0.0 };
        let q_err_axis_body = Quat64::from_scaled_axis(sv_proto);

        // Clean orientation at i1 removes ONLY the single-axis glitch step while keeping the
        // other 2 axes' true end-to-end orientation untouched.
        let q_clean_t1 = q1 * q_err_axis_body.inverse();
        let mut q_err_world_inv = q_clean_t1 * q1.inverse();
        if q_err_world_inv.scalar() < 0.0 {
            q_err_world_inv = Quat64::new_unchecked(-q_err_world_inv.into_inner());
        }

        // 4. Replace core [i0 + 1..=i1] with smooth geodesic from q0 to q_clean_t1 (exact C0 at i0 and i1)
        let span_us = (entries[i1].0 - entries[i0].0).max(1) as f64;
        for k in (i0 + 1)..=i1 {
            let frac = ((entries[k].0 - entries[i0].0) as f64 / span_us).clamp(0.0, 1.0);
            entries[k].1 = q0.slerp(&q_clean_t1, frac);
            entries[k].1.renormalize();
        }

        // 5. Exponentially unwind q_err_world across [i1 + 1..=j1] (exact C0 continuity at i1, zero drift at j1)
        let (tau_s, tail_dur_s) = if remove_tail {
            let tau = if sp.tail_tau_ms > 200.0 {
                sp.tail_tau_ms / 1000.0
            } else {
                3.2
            };
            (tau, (3.5 * tau).min(12.0))
        } else {
            // Smooth short blend when tail removal is disabled so there is never a hard step cliff at t1.
            (0.25, 0.4)
        };

        let tail_end_us = entries[i1].0 + (tail_dur_s * 1_000_000.0).round() as i64;
        let j1 = entries.partition_point(|&(t, _)| t < tail_end_us).min(n - 1);
        if j1 > i1 {
            let total_s = ((entries[j1].0 - entries[i1].0) as f64 / 1_000_000.0).max(1e-6);
            let e_end = (-total_s / tau_s).exp();
            let denom = (1.0 - e_end).max(1e-9);
            for k in (i1 + 1)..=j1 {
                let dt_s = ((entries[k].0 - entries[i1].0) as f64 / 1_000_000.0).max(0.0);
                let e_t = (-dt_s / tau_s).exp();
                let decay = ((e_t - e_end) / denom).clamp(0.0, 1.0);
                let corr = q_ident.slerp(&q_err_world_inv, decay);
                entries[k].1 = corr * entries[k].1;
                entries[k].1.renormalize();
            }
        }
    }

    entries.into_iter().collect()
}

fn sample_series_nearest_4(series: &[(f64, [f64; 4])], t_ms: f64) -> [f64; 4] {
    if series.is_empty() {
        return [0.0, 0.0, 0.0, 1.0];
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

fn sample_scalar_nearest(series: &[(f64, f64)], t_ms: f64) -> f64 {
    if series.is_empty() {
        return 0.0;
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
    orig_quaternions_backup: TimeQuat,
    original_integration_method: usize,
    user_set_integration_method: bool,
    spike_timestamps_ms: Vec<f64>,
    suspected_o4: bool,
    o4_scrub_applied: bool,
    last_o4_report: o4_scrubber::O4ScrubReport,
    is_external_gyro: bool,
    has_custom_lens_override: bool,
    last_sample_rate_hz: f64,
    has_embedded_gyro: bool,
    cached_compute_params: Option<ComputeParams>,
    active_auto_sync: Option<ActiveAutoSync>,
    active_optical_session: Option<OpticalPairSession>,
    optical_measurements: Option<OpticalMeasurements>,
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
            orig_quaternions_backup: TimeQuat::new(),
            original_integration_method: 2,
            user_set_integration_method: false,
            spike_timestamps_ms: Vec::new(),
            suspected_o4: false,
            o4_scrub_applied: false,
            last_o4_report: o4_scrubber::O4ScrubReport::default(),
            is_external_gyro: false,
            has_custom_lens_override: false,
            last_sample_rate_hz: 0.0,
            has_embedded_gyro: false,
            cached_compute_params: None,
            active_auto_sync: None,
            active_optical_session: None,
            optical_measurements: None,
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

        // Reset gyro/O4/lens/embedded-readout state for the new video.
        *self.mgr.lens.write() = LensProfile::default();
        self.raw_imu_backup.clear();
        self.orig_quaternions_backup.clear();
        self.user_set_integration_method = false;
        self.spike_timestamps_ms.clear();
        self.suspected_o4 = false;
        self.o4_scrub_applied = false;
        self.last_o4_report = o4_scrubber::O4ScrubReport::default();
        self.is_external_gyro = false;
        self.has_custom_lens_override = false;
        self.last_sample_rate_hz = 0.0;
        self.has_embedded_gyro = false;
        self.active_optical_session = None;
        self.optical_measurements = None;
        self.mgr.gyro.write().optical_correction = None;
        self.params.frame_readout_time_ms = 0.0;
        self.params.frame_readout_direction = "top_to_bottom".to_string();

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

        let has_builtin_lens = {
            let lens = self.mgr.lens.read();
            !lens.fisheye_params.camera_matrix.is_empty() || lens.calib_dimension.w > 0
        };
        if !has_builtin_lens {
            if let Some(ref cam_id) = camera_id_str {
                if !cam_id.is_empty() && self.mgr.lens_profile_db.read().contains_id(cam_id) {
                    let _ = self.mgr.load_lens_profile(cam_id);
                }
            }
        }

        // Preserve embedded rolling-shutter readout time/direction from metadata or autoloaded lens
        // BEFORE apply_params_to_mgr writes self.params back into self.mgr.params.
        self.sync_embedded_metadata_to_params();
        self.apply_params_to_mgr();
        self.recompute_internal();

        let (has_embedded_lens, active_lens_profile) = {
            let lens = self.mgr.lens.read();
            let loaded = !lens.fisheye_params.camera_matrix.is_empty() || lens.calib_dimension.w > 0;
            let summary = if loaded {
                let brand = if !lens.camera_brand.is_empty() {
                    lens.camera_brand.clone()
                } else {
                    self.mgr
                        .camera_id
                        .read()
                        .as_ref()
                        .map(|c| c.brand.clone())
                        .unwrap_or_default()
                };
                let model = if !lens.camera_model.is_empty() {
                    lens.camera_model.clone()
                } else {
                    camera_model.clone().unwrap_or_default()
                };
                let ratio = format_aspect_ratio(lens.calib_dimension.w, lens.calib_dimension.h);
                let is_embedded = has_builtin_lens && lens.identifier.is_empty();
                let id = if !lens.identifier.is_empty() {
                    lens.identifier.clone()
                } else {
                    "__embedded__".to_string()
                };
                let display_name = if is_embedded {
                    let label_cam = if !brand.is_empty()
                        && !model.is_empty()
                        && !model
                            .to_ascii_lowercase()
                            .starts_with(&brand.to_ascii_lowercase())
                    {
                        format!("{brand} {model}")
                    } else if !model.is_empty() {
                        model.clone()
                    } else {
                        "Camera".to_string()
                    };
                    if lens.calib_dimension.w > 0 && lens.calib_dimension.h > 0 {
                        format!(
                            "{label_cam} · {}×{} (Embedded)",
                            lens.calib_dimension.w, lens.calib_dimension.h
                        )
                    } else {
                        format!("{label_cam} (Embedded)")
                    }
                } else {
                    let dn = lens.get_display_name();
                    if !dn.is_empty() { dn } else { lens.get_name() }
                };
                Some(LensProfileSummary {
                    identifier: id,
                    display_name,
                    camera_brand: brand,
                    camera_model: model,
                    lens_model: if !lens.lens_model.is_empty() {
                        lens.lens_model.clone()
                    } else if is_embedded {
                        "Embedded calibration".to_string()
                    } else {
                        String::new()
                    },
                    aspect_ratio: ratio,
                    is_official: lens.official || is_embedded,
                })
            } else {
                None
            };
            (loaded && !self.has_custom_lens_override, summary)
        };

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
            frame_readout_time_ms: Some(self.params.frame_readout_time_ms),
            frame_readout_direction: Some(self.params.frame_readout_direction.clone()),
            integration_method: Some(self.params.integration_method.clone()),
            has_embedded_lens: Some(has_embedded_lens),
            active_lens_profile,
        };

        serde_wasm_bindgen::to_value(&summary).map_err(|e| js_err(e.to_string()))
    }

    /// Loads external gyro telemetry (`.bbl`, `.gcsv`, `.json`) via chunked `FileReaderSync`.
    #[cfg(target_arch = "wasm32")]
    pub fn load_external_gyro_from_file(&mut self, file: web_sys::File) -> Result<(), JsValue> {
        let filename = file.name();
        let size_bytes = file.size().max(0.0) as u64;
        let mut reader = reader::JsFileReader::new(file)?;

        self.active_optical_session = None;
        self.optical_measurements = None;
        self.mgr.gyro.write().optical_correction = None;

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

        self.is_external_gyro = true;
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
        let lens_readout = (adapted.frame_readout_time, adapted.frame_readout_direction);
        *self.mgr.lens.write() = adapted;
        self.has_custom_lens_override = true;
        if let Some(rt) = lens_readout.0 {
            if rt.is_finite() && rt > 0.0 {
                self.params.frame_readout_time_ms = rt;
                self.mgr.params.write().frame_readout_time = rt;
            }
        }
        if let Some(rd) = lens_readout.1 {
            self.params.frame_readout_direction = readout_direction_to_str(rd).to_string();
            self.mgr.params.write().frame_readout_direction = rd;
        }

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
        self.has_custom_lens_override = false;
        self.mgr.invalidate_smoothing();
        self.mgr.invalidate_zooming();
        self.recompute_internal();
        Ok(())
    }

    /// Returns specialized DJI O4 / O4 Pro diagnostics, spike list, and RMS scrub metrics.
    pub fn get_o4_diagnostics(&self) -> Result<JsValue, JsValue> {
        let diag = self.get_o4_diagnostics_native();
        serde_wasm_bindgen::to_value(&diag).map_err(|e| js_err(e.to_string()))
    }

    /// Merges a JSON patch into stabilization params, recomputes, and returns `{ params, chart }`.
    pub fn update_params(&mut self, patch_json: &str) -> Result<JsValue, JsValue> {
        let chart = self.update_params_native(patch_json).map_err(js_err)?;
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

    /// Starts a streaming pure-Rust Optical Correction session for tracked `(tracked_w, tracked_h)` frames.
    pub fn begin_optical_correction(
        &mut self,
        tracked_w: u32,
        tracked_h: u32,
        trim_start_ms: f64,
        trim_end_ms: f64,
    ) -> Result<(), JsValue> {
        self.begin_optical_correction_native(tracked_w, tracked_h, trim_start_ms, trim_end_ms)
            .map_err(js_err)
    }

    /// Feeds one tracked frame pair (`ids[i]` -> `[ax, ay, bx, by]` in `coords[i*4..i*4+4]`).
    pub fn feed_optical_pair(
        &mut self,
        frame_a: u32,
        ts_a_ms: f64,
        frame_b: u32,
        ts_b_ms: f64,
        ids: &[u32],
        coords: &[f32],
    ) -> Result<(), JsValue> {
        self.feed_optical_pair_native(frame_a, ts_a_ms, frame_b, ts_b_ms, ids, coords)
            .map_err(js_err)
    }

    /// Finishes the active Optical Correction session, fits the spline, installs it, and returns `{ info, chart }`.
    pub fn finish_optical_correction(
        &mut self,
        strength: f64,
        per_frame: bool,
    ) -> Result<JsValue, JsValue> {
        let (info, chart) = self
            .finish_optical_correction_native(strength, per_frame)
            .map_err(js_err)?;
        optical_result_to_js(&info, &chart)
    }

    /// Updates Optical Correction enabled/strength/perFrame, refitting from cached measurements when needed, and returns `{ info, chart }`.
    pub fn update_optical_correction(
        &mut self,
        enabled: bool,
        strength: f64,
        per_frame: bool,
    ) -> Result<JsValue, JsValue> {
        let (info, chart) = self
            .update_optical_correction_native(enabled, strength, per_frame)
            .map_err(js_err)?;
        optical_result_to_js(&info, &chart)
    }

    /// Clears the active Optical Correction and cached measurements, recomputes, and returns `{ info, chart }`.
    pub fn clear_optical_correction(&mut self) -> Result<JsValue, JsValue> {
        let (info, chart) = self.clear_optical_correction_native();
        optical_result_to_js(&info, &chart)
    }

    /// Returns the live Optical Correction state (`OpticalCorrectionInfo`).
    pub fn get_optical_correction_info(&self) -> Result<JsValue, JsValue> {
        let info = self.get_optical_correction_info_native();
        serde_wasm_bindgen::to_value(&info).map_err(|e| js_err(e.to_string()))
    }
}

// Pure-Rust helpers usable from host unit tests too.
impl GyrofluxWasmEngine {
    fn update_params_native(&mut self, patch_json: &str) -> Result<ChartBuffers, String> {
        let prev_imu_key = self.params.imu_processing_key();
        let prev_offset = self.params.gyro_offset_ms;
        let patch: StabilizationParamsPatch =
            serde_json::from_str(patch_json).map_err(|e| format!("Invalid params patch JSON: {e}"))?;

        let is_quaternion_only =
            self.raw_imu_backup.is_empty() && !self.orig_quaternions_backup.is_empty();
        let integration_touched = !is_quaternion_only
            && patch
                .integration_method
                .as_deref()
                .is_some_and(|m| m != self.params.integration_method);

        self.params.apply_patch(patch);

        if is_quaternion_only {
            // Quaternion-only clips (e.g. DJI O4 / O4 Pro djmd) have no raw IMU stream:
            // never switch to raw-IMU integrators 1..=6 (which would wipe out quaternions).
            self.params.integration_method = "none".to_string();
            self.user_set_integration_method = false;
        } else if integration_touched {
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

        if prev_imu_key != next_imu_key
            && (!self.raw_imu_backup.is_empty()
                || !self.orig_quaternions_backup.is_empty()
                || !self.mgr.gyro.read().quaternions.is_empty())
        {
            self.reprocess_raw_imu();
        }

        self.recompute_internal();
        Ok(self.build_chart_data())
    }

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

    fn fit_optical_correction_from_mgr(
        mgr: &StabilizationManager,
        measurements: &OpticalMeasurements,
        settings: &OpticalCorrectionSettings,
    ) -> Result<OpticalCorrection, String> {
        match MeasuredParts::of(&measurement_params(mgr)) {
            Some(parts) => gyroflow_core::gyro_source::optical_correction::solve_parts(
                measurements,
                settings,
                &parts,
            ),
            None => optical_motion::solve(measurements, settings),
        }
    }

    fn begin_optical_correction_native(
        &mut self,
        tracked_w: u32,
        tracked_h: u32,
        _trim_start_ms: f64,
        _trim_end_ms: f64,
    ) -> Result<(), String> {
        let session = OpticalPairSession::new(&self.mgr, (tracked_w, tracked_h), TrackingMethod::Klt)?;
        self.active_optical_session = Some(session);
        Ok(())
    }

    fn feed_optical_pair_native(
        &mut self,
        frame_a: u32,
        ts_a_ms: f64,
        frame_b: u32,
        ts_b_ms: f64,
        ids: &[u32],
        coords: &[f32],
    ) -> Result<(), String> {
        let session = self
            .active_optical_session
            .as_mut()
            .ok_or_else(|| "No active optical correction session; call begin_optical_correction first".to_string())?;
        if !ts_a_ms.is_finite() || !ts_b_ms.is_finite() {
            return Err("Optical pair timestamps must be finite".to_string());
        }
        let needed = ids
            .len()
            .checked_mul(4)
            .ok_or_else(|| "Optical observation count overflow".to_string())?;
        if coords.len() < needed {
            return Err(format!(
                "Optical coords buffer too small: got {} floats, expected at least {} for {} ids",
                coords.len(),
                needed,
                ids.len()
            ));
        }
        let mut obs = Vec::with_capacity(ids.len());
        for (i, &id) in ids.iter().enumerate() {
            let base = i * 4;
            let ax = coords[base];
            let ay = coords[base + 1];
            let bx = coords[base + 2];
            let by = coords[base + 3];
            if ax.is_finite() && ay.is_finite() && bx.is_finite() && by.is_finite() {
                obs.push(Observation {
                    id,
                    a: [ax, ay],
                    b: [bx, by],
                });
            }
        }
        session.push_pair(frame_a as usize, ts_a_ms, frame_b as usize, ts_b_ms, obs);
        Ok(())
    }

    fn finish_optical_correction_native(
        &mut self,
        strength: f64,
        per_frame: bool,
    ) -> Result<(OpticalCorrectionInfo, ChartBuffers), String> {
        let session = self
            .active_optical_session
            .take()
            .ok_or_else(|| "No active optical correction session; call begin_optical_correction first".to_string())?;
        let measurements = session.finish()?;
        let settings = OpticalCorrectionSettings {
            strength: if strength.is_finite() { strength.clamp(0.0, 1.0) } else { 0.5 },
            per_frame,
        };
        *self.mgr.optical_settings.write() = settings;
        let mut correction = Self::fit_optical_correction_from_mgr(&self.mgr, &measurements, &settings)?;
        correction.enabled = true;
        self.optical_measurements = Some(measurements);

        let context = context_checksum(&measurement_params(&self.mgr));
        {
            let mut gyro = self.mgr.gyro.write();
            gyro.optical_context = context;
            gyro.optical_correction = Some(Arc::new(correction));
            gyro.integrate();
        }
        self.mgr.invalidate_smoothing();
        self.mgr.invalidate_zooming();
        self.recompute_internal();

        Ok((self.get_optical_correction_info_native(), self.build_chart_data()))
    }

    fn update_optical_correction_native(
        &mut self,
        enabled: bool,
        strength: f64,
        per_frame: bool,
    ) -> Result<(OpticalCorrectionInfo, ChartBuffers), String> {
        let settings = OpticalCorrectionSettings {
            strength: if strength.is_finite() { strength.clamp(0.0, 1.0) } else { 0.5 },
            per_frame,
        };
        *self.mgr.optical_settings.write() = settings;

        let needs_refit = {
            let gyro = self.mgr.gyro.read();
            match gyro.optical_correction.as_ref() {
                Some(c) => c.settings != settings,
                None => self.optical_measurements.is_some(),
            }
        };

        let context = context_checksum(&measurement_params(&self.mgr));
        let mut changed = false;

        if needs_refit {
            if let Some(ref measurements) = self.optical_measurements {
                let mut correction = Self::fit_optical_correction_from_mgr(&self.mgr, measurements, &settings)?;
                correction.enabled = enabled;
                let mut gyro = self.mgr.gyro.write();
                gyro.optical_context = context;
                gyro.optical_correction = Some(Arc::new(correction));
                gyro.integrate();
                changed = true;
            }
        }

        if !changed {
            let mut gyro = self.mgr.gyro.write();
            if let Some(ref mut c) = gyro.optical_correction {
                Arc::make_mut(c).enabled = enabled;
                gyro.optical_context = context;
                gyro.integrate();
                changed = true;
            }
        }

        if changed {
            self.mgr.invalidate_smoothing();
            self.mgr.invalidate_zooming();
            self.recompute_internal();
        }

        Ok((self.get_optical_correction_info_native(), self.build_chart_data()))
    }

    fn clear_optical_correction_native(&mut self) -> (OpticalCorrectionInfo, ChartBuffers) {
        self.active_optical_session = None;
        self.optical_measurements = None;
        self.mgr.optical_generation.fetch_add(1, SeqCst);
        {
            let mut gyro = self.mgr.gyro.write();
            gyro.optical_correction = None;
            gyro.integrate();
        }
        self.mgr.invalidate_smoothing();
        self.mgr.invalidate_zooming();
        self.recompute_internal();
        (self.get_optical_correction_info_native(), self.build_chart_data())
    }

    fn get_optical_correction_info_native(&self) -> OpticalCorrectionInfo {
        let gyro = self.mgr.gyro.read();
        let has_motion = gyro.has_motion();
        match gyro.optical_correction.as_ref() {
            Some(c) => {
                let applied = gyro.optical_correction_applied && gyro.optical_correction_applies();
                OpticalCorrectionInfo {
                    available: true,
                    has_correction: true,
                    enabled: c.enabled,
                    applied,
                    stale: c.enabled && !applied,
                    has_motion,
                    strength: c.settings.strength,
                    per_frame: c.settings.per_frame,
                    frames: c.frames,
                    measured_frames: c.measured_frames,
                    rms_deg: if c.rms_deg.is_finite() { c.rms_deg } else { 0.0 },
                }
            }
            None => {
                let settings = *self.mgr.optical_settings.read();
                OpticalCorrectionInfo {
                    available: true,
                    has_correction: false,
                    enabled: false,
                    applied: false,
                    stale: false,
                    has_motion,
                    strength: settings.strength,
                    per_frame: settings.per_frame,
                    frames: 0,
                    measured_frames: 0,
                    rms_deg: 0.0,
                }
            }
        }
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
        let lens_readout = (adapted.frame_readout_time, adapted.frame_readout_direction);
        *self.mgr.lens.write() = adapted;
        self.has_custom_lens_override = true;
        if let Some(rt) = lens_readout.0 {
            if rt.is_finite() && rt > 0.0 {
                self.params.frame_readout_time_ms = rt;
                self.mgr.params.write().frame_readout_time = rt;
            }
        }
        if let Some(rd) = lens_readout.1 {
            self.params.frame_readout_direction = readout_direction_to_str(rd).to_string();
            self.mgr.params.write().frame_readout_direction = rd;
        }

        self.mgr.invalidate_smoothing();
        self.mgr.invalidate_zooming();
        self.recompute_internal();
        Ok(summary)
    }

    fn sync_embedded_metadata_to_params(&mut self) {
        let (mut readout_ms, mut readout_dir) = {
            let sp = self.mgr.params.read();
            (sp.frame_readout_time, sp.frame_readout_direction)
        };
        if !readout_ms.is_finite() || readout_ms <= 0.0 {
            let lens = self.mgr.lens.read();
            if let Some(rt) = lens.frame_readout_time {
                if rt.is_finite() && rt > 0.0 {
                    readout_ms = rt;
                }
            }
            if let Some(rd) = lens.frame_readout_direction {
                readout_dir = rd;
            }
        }
        if readout_ms.is_finite() && readout_ms > 0.0 {
            self.params.frame_readout_time_ms = readout_ms;
            self.params.frame_readout_direction = readout_direction_to_str(readout_dir).to_string();
        }
    }

    fn build_o4_config(&self) -> o4_scrubber::O4ScrubConfig {
        o4_scrubber::O4ScrubConfig {
            sensitivity: o4_scrubber::O4ScrubSensitivity::from_str_lossy(&self.params.o4_scrub_sensitivity),
            remove_tail: self.params.o4_remove_tail,
            excluded_timestamps_ms: self.params.o4_excluded_spikes_ms.clone(),
        }
    }

    fn get_o4_diagnostics_native(&self) -> O4Diagnostics {
        let (cam_brand, cam_model) = {
            let cid = self.mgr.camera_id.read();
            cid.as_ref()
                .map(|c| (c.brand.clone(), c.model.clone()))
                .unwrap_or_default()
        };
        let detected_source = {
            let gyro = self.mgr.gyro.read();
            let fm = gyro.file_metadata.read();
            fm.detected_source.clone()
        };
        let input_filename = self.mgr.input_file.read().url.clone();

        let detected_unit: Option<String> = if !cam_model.is_empty() {
            if cam_brand.eq_ignore_ascii_case("DJI") && cam_model.eq_ignore_ascii_case("O4P") {
                Some("DJI O4 Air Unit Pro (O4P)".to_string())
            } else if cam_brand.eq_ignore_ascii_case("DJI") && cam_model.eq_ignore_ascii_case("O4") {
                Some("DJI O4 Air Unit (O4)".to_string())
            } else if cam_brand.eq_ignore_ascii_case("DJI") && cam_model.eq_ignore_ascii_case("O4L") {
                Some("DJI O4 Air Unit Lite (O4L)".to_string())
            } else if !cam_brand.is_empty()
                && !cam_model
                    .to_ascii_lowercase()
                    .starts_with(&cam_brand.to_ascii_lowercase())
            {
                Some(format!("{cam_brand} {cam_model}"))
            } else {
                Some(cam_model.clone())
            }
        } else {
            detected_source.clone().filter(|s| !s.is_empty())
        };

        let hay = format!(
            "{} {} {} {}",
            cam_brand,
            cam_model,
            detected_source.as_deref().unwrap_or(""),
            input_filename
        )
        .to_ascii_lowercase();
        let is_dji_o4 = self.suspected_o4
            || hay.contains("o4")
            || hay.contains("air unit o4")
            || hay.contains("o4 pro")
            || hay.contains("o4 lite");

        let lens_loaded = {
            let lens = self.mgr.lens.read();
            !lens.fisheye_params.camera_matrix.is_empty() || lens.calib_dimension.w > 0
        };
        let has_embedded_lens = lens_loaded && !self.has_custom_lens_override;
        let lens_source_label = if lens_loaded {
            if self.has_custom_lens_override {
                "Custom / Mod profile".to_string()
            } else {
                "Embedded djmd".to_string()
            }
        } else {
            "None".to_string()
        };

        let gyro_source_label = if !self.has_embedded_gyro {
            "None".to_string()
        } else if self.is_external_gyro {
            "External Blackbox".to_string()
        } else if self.o4_scrub_applied {
            if !self.raw_imu_backup.is_empty() {
                "VQF (scrubbed)".to_string()
            } else {
                "Onboard Quaternions (scrubbed)".to_string()
            }
        } else {
            match self.mgr.gyro.read().integration_method {
                0 => "Onboard Quaternions".to_string(),
                1 => "Complementary (raw IMU)".to_string(),
                2 => "VQF (raw IMU)".to_string(),
                3 => "Simple Gyro (raw IMU)".to_string(),
                4 => "Simple Gyro+Accel (raw IMU)".to_string(),
                5 => "Mahony (raw IMU)".to_string(),
                6 => "Madgwick (raw IMU)".to_string(),
                _ => "VQF (raw IMU)".to_string(),
            }
        };

        O4Diagnostics {
            detected_unit,
            is_dji_o4,
            suspected_i469d: self.suspected_o4,
            has_embedded_lens,
            lens_source_label,
            gyro_source_label,
            is_external_gyro: self.is_external_gyro,
            sample_rate_hz: self.last_sample_rate_hz,
            scrub_applied: self.o4_scrub_applied,
            active_scrubbed_count: self.last_o4_report.active_scrubbed_count,
            pre_scrub_rms_degs: self.last_o4_report.pre_scrub_rms_degs,
            post_scrub_rms_degs: self.last_o4_report.post_scrub_rms_degs,
            rms_reduction_pct: self.last_o4_report.rms_reduction_pct,
            spikes: self.last_o4_report.spikes.clone(),
        }
    }

    #[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
    fn snapshot_raw_imu_and_detect_o4(&mut self) -> bool {
        let (backup, orig_quats, orig_method) = {
            let gyro = self.mgr.gyro.read();
            let fm = gyro.file_metadata.read();
            let raw = gyro.raw_imu(&fm).clone();
            let quats = if !fm.quaternions.is_empty() {
                fm.quaternions.clone()
            } else {
                gyro.quaternions.as_ref().clone()
            };
            (raw, quats, gyro.integration_method)
        };
        let has_data = !backup.is_empty() || !orig_quats.is_empty();
        self.raw_imu_backup = backup;
        self.orig_quaternions_backup = orig_quats;
        self.original_integration_method = orig_method;
        if self.raw_imu_backup.is_empty() && !self.orig_quaternions_backup.is_empty() {
            self.params.integration_method = "none".to_string();
            self.user_set_integration_method = false;
        }

        let (samples, sample_rate_hz): (Vec<(f64, [f64; 3])>, f64) =
            if !self.raw_imu_backup.is_empty() {
                let s: Vec<(f64, [f64; 3])> = self
                    .raw_imu_backup
                    .iter()
                    .filter_map(|s| s.gyro.map(|g| (s.timestamp_ms, g)))
                    .collect();
                let hz = o4_scrubber::estimate_sample_rate_hz(&s);
                (s, hz)
            } else if !self.orig_quaternions_backup.is_empty() {
                let hz = estimate_quat_sample_rate_hz(&self.orig_quaternions_backup);
                let s = compute_quat_detection_omega_200hz(&self.orig_quaternions_backup);
                (s, hz)
            } else {
                (Vec::new(), 0.0)
            };

        self.last_sample_rate_hz = sample_rate_hz;

        let config = self.build_o4_config();
        let report = o4_scrubber::detect_o4_spikes_with_config(&samples, &config);
        self.suspected_o4 = report.suspected_o4;
        self.spike_timestamps_ms = report.spike_timestamps_ms.clone();
        self.last_o4_report = report;
        self.o4_scrub_applied = false;

        // Sync embedded frame_readout_time / direction BEFORE apply_params_to_mgr overwrites mgr.params!
        self.sync_embedded_metadata_to_params();
        self.apply_params_to_mgr();
        let has_imu_transforms = self.mgr.gyro.read().imu_transforms.has_any();
        if (self.params.o4_gyro_scrub_enabled && self.suspected_o4) || has_imu_transforms || self.user_set_integration_method {
            self.reprocess_raw_imu();
        }
        has_data
    }

    fn reprocess_raw_imu(&mut self) {
        if self.raw_imu_backup.is_empty() {
            if !self.orig_quaternions_backup.is_empty() {
                let mut omega_samples = compute_quat_detection_omega_200hz(&self.orig_quaternions_backup);
                let omega_unscrubbed = omega_samples.clone();
                let config = self.build_o4_config();
                let next_quats = if self.params.o4_gyro_scrub_enabled {
                    let report = o4_scrubber::scrub_o4_spikes_with_config(&mut omega_samples, &config);
                    self.suspected_o4 = report.suspected_o4;
                    self.spike_timestamps_ms = report.spike_timestamps_ms.clone();
                    self.o4_scrub_applied = report.active_scrubbed_count > 0;
                    let quats = if self.o4_scrub_applied {
                        apply_local_quaternion_scrub(
                            &self.orig_quaternions_backup,
                            &omega_unscrubbed,
                            &report,
                            config.remove_tail,
                        )
                    } else {
                        self.orig_quaternions_backup.clone()
                    };
                    self.last_o4_report = report;
                    quats
                } else {
                    let report = o4_scrubber::detect_o4_spikes_with_config(&omega_samples, &config);
                    self.suspected_o4 = report.suspected_o4;
                    self.spike_timestamps_ms = report.spike_timestamps_ms.clone();
                    self.o4_scrub_applied = false;
                    self.last_o4_report = report;
                    self.orig_quaternions_backup.clone()
                };

                let mut gyro = self.mgr.gyro.write();
                let mut fm = gyro.file_metadata.read().clone();
                fm.quaternions = next_quats;
                gyro.file_metadata = fm.into();
                // Always keep onboard quaternion mode (0) when raw IMU is absent;
                // methods 1..=6 integrate empty raw_imu and would wipe out quaternions.
                gyro.integration_method = 0;
                gyro.integrate();
                drop(gyro);
                self.mgr.invalidate_smoothing();
                self.mgr.invalidate_zooming();
                return;
            }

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
        let config = self.build_o4_config();

        let mut gyro_tuples: Vec<(f64, [f64; 3])> = Vec::with_capacity(next_imu.len());
        let mut indices: Vec<usize> = Vec::with_capacity(next_imu.len());
        for (idx, s) in next_imu.iter().enumerate() {
            if let Some(g) = s.gyro {
                gyro_tuples.push((s.timestamp_ms, g));
                indices.push(idx);
            }
        }

        if self.params.o4_gyro_scrub_enabled {
            let report = o4_scrubber::scrub_o4_spikes_with_config(&mut gyro_tuples, &config);
            if report.active_scrubbed_count > 0 {
                for (k, &orig_idx) in indices.iter().enumerate() {
                    next_imu[orig_idx].gyro = Some(gyro_tuples[k].1);
                }
            }
            self.suspected_o4 = report.suspected_o4;
            self.spike_timestamps_ms = report.spike_timestamps_ms.clone();
            self.o4_scrub_applied = report.active_scrubbed_count > 0;
            self.last_o4_report = report;
        } else {
            let report = o4_scrubber::detect_o4_spikes_with_config(&gyro_tuples, &config);
            self.suspected_o4 = report.suspected_o4;
            self.spike_timestamps_ms = report.spike_timestamps_ms.clone();
            self.o4_scrub_applied = false;
            self.last_o4_report = report;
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
            if self.raw_imu_backup.is_empty() && !self.orig_quaternions_backup.is_empty() {
                gyro.integration_method = 0;
            } else if self.user_set_integration_method {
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
        let (duration_ms, min_fov, fovs_series) = {
            let p = self.mgr.params.read();
            let fovs_pts: Vec<(f64, f64)> = if !p.fovs.is_empty() {
                let max_fov = p
                    .fovs
                    .iter()
                    .copied()
                    .filter(|v| v.is_finite())
                    .fold(f64::NEG_INFINITY, f64::max);
                if max_fov.is_finite() {
                    p.fovs
                        .iter()
                        .enumerate()
                        .map(|(i, &fov)| (p.timestamp_at_frame(i as i32), (max_fov - fov).max(0.0)))
                        .collect()
                } else {
                    Vec::new()
                }
            } else {
                Vec::new()
            };
            (p.duration_ms.max(gyro.duration_ms), p.min_fov, fovs_pts)
        };
        let stats = StabilizationStats {
            max_pitch_deg: if gyro.max_angles.0.is_finite() { gyro.max_angles.0 } else { 0.0 },
            max_yaw_deg: if gyro.max_angles.1.is_finite() { gyro.max_angles.1 } else { 0.0 },
            max_roll_deg: if gyro.max_angles.2.is_finite() { gyro.max_angles.2 } else { 0.0 },
            max_zoom_percent: if min_fov.is_finite() && min_fov > 0.0001 { 100.0 / min_fov } else { 100.0 },
        };

        // Reverse the smoothed correction delta to recover original smoothed camera orientations,
        // matching upstream `TimelineGyroChart.rs:432`: `(*sq / q).inverse()`.
        let org_smoothed_quats: TimeQuat = if !gyro.smoothed_quaternions.is_empty()
            && gyro.smoothed_quaternions.len() == gyro.quaternions.len()
        {
            gyro.smoothed_quaternions
                .iter()
                .zip(gyro.quaternions.iter())
                .map(|((ts, sq), (_, q))| (*ts, (*sq / q).inverse()))
                .collect()
        } else {
            gyro.smoothed_quaternions
                .iter()
                .filter_map(|(ts, sq)| gyro.quaternions.get(ts).map(|q| (*ts, (*sq / q).inverse())))
                .collect()
        };

        let raw_series: Vec<(f64, [f32; 3])> = if !raw_imu.is_empty() {
            raw_imu
                .iter()
                .filter_map(|s| s.gyro.map(|g| (s.timestamp_ms, [g[0] as f32, g[1] as f32, g[2] as f32])))
                .collect()
        } else {
            compute_angular_velocity_samples(&gyro.quaternions)
        };
        let smooth_series = compute_angular_velocity_samples(&org_smoothed_quats);

        let sync_offsets_ms: Vec<SyncOffsetPoint> = gyro
            .get_offsets()
            .iter()
            .map(|(&ts_us, &offset_ms)| SyncOffsetPoint {
                timestamp_ms: ts_us as f64 / 1000.0,
                offset_ms,
            })
            .collect();

        let source_len = raw_series.len().max(smooth_series.len()).max(gyro.quaternions.len());
        if source_len == 0 || duration_ms <= 0.0 {
            return ChartBuffers {
                timestamps_ms: Vec::new(),
                raw_x: Vec::new(),
                raw_y: Vec::new(),
                raw_z: Vec::new(),
                smooth_x: Vec::new(),
                smooth_y: Vec::new(),
                smooth_z: Vec::new(),
                quat_x: None,
                quat_y: None,
                quat_z: None,
                quat_w: None,
                smooth_quat_x: None,
                smooth_quat_y: None,
                smooth_quat_z: None,
                smooth_quat_w: None,
                zoom_fov: None,
                unscrubbed_x: None,
                unscrubbed_y: None,
                unscrubbed_z: None,
                spike_timestamps_ms: self.spike_timestamps_ms.clone(),
                sync_offsets_ms,
                stats,
            };
        }

        let unscrubbed_series: Option<Vec<(f64, [f32; 3])>> = if self.o4_scrub_applied {
            if !self.raw_imu_backup.is_empty() {
                let v: Vec<(f64, [f32; 3])> = self
                    .raw_imu_backup
                    .iter()
                    .filter_map(|s| s.gyro.map(|g| (s.timestamp_ms, [g[0] as f32, g[1] as f32, g[2] as f32])))
                    .collect();
                if v.is_empty() { None } else { Some(v) }
            } else if !self.orig_quaternions_backup.is_empty() {
                let v = compute_angular_velocity_samples(&self.orig_quaternions_backup);
                if v.is_empty() { None } else { Some(v) }
            } else {
                None
            }
        } else {
            None
        };

        // Build offset-adjusted raw and smoothed quaternion series for Quaternions chart mode.
        let has_quats = !gyro.quaternions.is_empty();
        let raw_quat_series: Vec<(f64, [f64; 4])> = if has_quats {
            gyro.quaternions
                .iter()
                .map(|(&ts_us, q)| {
                    let mut ts = ts_us as f64 / 1000.0;
                    ts += gyro.offset_at_gyro_timestamp(ts);
                    let v = q.as_vector();
                    (ts, [v[0], v[1], v[2], v[3]])
                })
                .collect()
        } else {
            Vec::new()
        };
        let smooth_quat_series: Vec<(f64, [f64; 4])> = if !org_smoothed_quats.is_empty() {
            org_smoothed_quats
                .iter()
                .map(|(&ts_us, q)| {
                    let mut ts = ts_us as f64 / 1000.0;
                    ts += gyro.offset_at_gyro_timestamp(ts);
                    let v = q.as_vector();
                    (ts, [v[0], v[1], v[2], v[3]])
                })
                .collect()
        } else {
            Vec::new()
        };

        let count = source_len.min(MAX_CHART_POINTS);
        let mut timestamps_ms = Vec::with_capacity(count);
        let mut raw_x = Vec::with_capacity(count);
        let mut raw_y = Vec::with_capacity(count);
        let mut raw_z = Vec::with_capacity(count);
        let mut smooth_x = Vec::with_capacity(count);
        let mut smooth_y = Vec::with_capacity(count);
        let mut smooth_z = Vec::with_capacity(count);
        let mut unscrubbed_x = unscrubbed_series.as_ref().map(|_| Vec::with_capacity(count));
        let mut unscrubbed_y = unscrubbed_series.as_ref().map(|_| Vec::with_capacity(count));
        let mut unscrubbed_z = unscrubbed_series.as_ref().map(|_| Vec::with_capacity(count));

        let t_start = raw_series
            .first()
            .map(|p| p.0)
            .or_else(|| smooth_series.first().map(|p| p.0))
            .or_else(|| raw_quat_series.first().map(|p| p.0))
            .unwrap_or(0.0);
        let t_end = raw_series
            .last()
            .map(|p| p.0)
            .or_else(|| smooth_series.last().map(|p| p.0))
            .or_else(|| raw_quat_series.last().map(|p| p.0))
            .unwrap_or(duration_ms)
            .max(t_start + 1.0);

        let mut sampled_raw_q: Vec<[f64; 4]> = if has_quats { Vec::with_capacity(count) } else { Vec::new() };
        let mut sampled_smooth_q: Vec<[f64; 4]> = if has_quats { Vec::with_capacity(count) } else { Vec::new() };
        let mut prev_raw_q: Option<[f64; 4]> = None;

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
            if let Some(ref us) = unscrubbed_series {
                let u = sample_series_nearest(us, t);
                if let (Some(ux), Some(uy), Some(uz)) =
                    (unscrubbed_x.as_mut(), unscrubbed_y.as_mut(), unscrubbed_z.as_mut())
                {
                    ux.push(u[0]);
                    uy.push(u[1]);
                    uz.push(u[2]);
                }
            }
            if has_quats {
                let mut rq = sample_series_nearest_4(&raw_quat_series, t);
                if let Some(prev) = prev_raw_q {
                    let dot = rq[0] * prev[0] + rq[1] * prev[1] + rq[2] * prev[2] + rq[3] * prev[3];
                    if dot < 0.0 {
                        rq = [-rq[0], -rq[1], -rq[2], -rq[3]];
                    }
                }
                prev_raw_q = Some(rq);
                let mut sq = if !smooth_quat_series.is_empty() {
                    sample_series_nearest_4(&smooth_quat_series, t)
                } else {
                    rq
                };
                let dot_sr = sq[0] * rq[0] + sq[1] * rq[1] + sq[2] * rq[2] + sq[3] * rq[3];
                if dot_sr < 0.0 {
                    sq = [-sq[0], -sq[1], -sq[2], -sq[3]];
                }
                sampled_raw_q.push(rq);
                sampled_smooth_q.push(sq);
            }
        }

        let (quat_x, quat_y, quat_z, quat_w, smooth_quat_x, smooth_quat_y, smooth_quat_z, smooth_quat_w) =
            if has_quats {
                let mut qmax = 0.0f64;
                for q in &sampled_raw_q {
                    for &c in q {
                        if c.abs() > qmax {
                            qmax = c.abs();
                        }
                    }
                }
                let inv = if qmax > 1e-6 { 1.0 / qmax } else { 1.0 };
                let mut qx = Vec::with_capacity(count);
                let mut qy = Vec::with_capacity(count);
                let mut qz = Vec::with_capacity(count);
                let mut qw = Vec::with_capacity(count);
                let mut sqx = Vec::with_capacity(count);
                let mut sqy = Vec::with_capacity(count);
                let mut sqz = Vec::with_capacity(count);
                let mut sqw = Vec::with_capacity(count);
                for (rq, sq) in sampled_raw_q.iter().zip(sampled_smooth_q.iter()) {
                    qx.push((rq[0] * inv) as f32);
                    qy.push((rq[1] * inv) as f32);
                    qz.push((rq[2] * inv) as f32);
                    qw.push((rq[3] * inv) as f32);
                    sqx.push((sq[0] * inv) as f32);
                    sqy.push((sq[1] * inv) as f32);
                    sqz.push((sq[2] * inv) as f32);
                    sqw.push((sq[3] * inv) as f32);
                }
                (Some(qx), Some(qy), Some(qz), Some(qw), Some(sqx), Some(sqy), Some(sqz), Some(sqw))
            } else {
                (None, None, None, None, None, None, None, None)
            };

        let zoom_fov = if !fovs_series.is_empty() {
            let zmax = fovs_series
                .iter()
                .map(|&(_, v)| v.abs())
                .fold(0.0f64, f64::max);
            if zmax > 1e-6 {
                let mut zout = Vec::with_capacity(count);
                for &t in &timestamps_ms {
                    let v = sample_scalar_nearest(&fovs_series, t) / zmax;
                    zout.push(v.clamp(0.0, 1.0) as f32);
                }
                Some(zout)
            } else {
                None
            }
        } else {
            None
        };

        ChartBuffers {
            timestamps_ms,
            raw_x,
            raw_y,
            raw_z,
            smooth_x,
            smooth_y,
            smooth_z,
            quat_x,
            quat_y,
            quat_z,
            quat_w,
            smooth_quat_x,
            smooth_quat_y,
            smooth_quat_z,
            smooth_quat_w,
            zoom_fov,
            unscrubbed_x,
            unscrubbed_y,
            unscrubbed_z,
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
    if let (
        Some(qx),
        Some(qy),
        Some(qz),
        Some(qw),
        Some(sqx),
        Some(sqy),
        Some(sqz),
        Some(sqw),
    ) = (
        chart.quat_x.as_ref(),
        chart.quat_y.as_ref(),
        chart.quat_z.as_ref(),
        chart.quat_w.as_ref(),
        chart.smooth_quat_x.as_ref(),
        chart.smooth_quat_y.as_ref(),
        chart.smooth_quat_z.as_ref(),
        chart.smooth_quat_w.as_ref(),
    ) {
        let _ = js_sys::Reflect::set(&obj, &JsValue::from_str("quatX"), &js_sys::Float32Array::from(qx.as_slice()));
        let _ = js_sys::Reflect::set(&obj, &JsValue::from_str("quatY"), &js_sys::Float32Array::from(qy.as_slice()));
        let _ = js_sys::Reflect::set(&obj, &JsValue::from_str("quatZ"), &js_sys::Float32Array::from(qz.as_slice()));
        let _ = js_sys::Reflect::set(&obj, &JsValue::from_str("quatW"), &js_sys::Float32Array::from(qw.as_slice()));
        let _ = js_sys::Reflect::set(&obj, &JsValue::from_str("smoothQuatX"), &js_sys::Float32Array::from(sqx.as_slice()));
        let _ = js_sys::Reflect::set(&obj, &JsValue::from_str("smoothQuatY"), &js_sys::Float32Array::from(sqy.as_slice()));
        let _ = js_sys::Reflect::set(&obj, &JsValue::from_str("smoothQuatZ"), &js_sys::Float32Array::from(sqz.as_slice()));
        let _ = js_sys::Reflect::set(&obj, &JsValue::from_str("smoothQuatW"), &js_sys::Float32Array::from(sqw.as_slice()));
    }
    if let Some(zf) = chart.zoom_fov.as_ref() {
        let _ = js_sys::Reflect::set(&obj, &JsValue::from_str("zoomFov"), &js_sys::Float32Array::from(zf.as_slice()));
    }
    if let (Some(ux), Some(uy), Some(uz)) = (
        chart.unscrubbed_x.as_ref(),
        chart.unscrubbed_y.as_ref(),
        chart.unscrubbed_z.as_ref(),
    ) {
        let _ = js_sys::Reflect::set(
            &obj,
            &JsValue::from_str("unscrubbedX"),
            &js_sys::Float32Array::from(ux.as_slice()),
        );
        let _ = js_sys::Reflect::set(
            &obj,
            &JsValue::from_str("unscrubbedY"),
            &js_sys::Float32Array::from(uy.as_slice()),
        );
        let _ = js_sys::Reflect::set(
            &obj,
            &JsValue::from_str("unscrubbedZ"),
            &js_sys::Float32Array::from(uz.as_slice()),
        );
    }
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

fn optical_result_to_js(info: &OpticalCorrectionInfo, chart: &ChartBuffers) -> Result<JsValue, JsValue> {
    let info_val = serde_wasm_bindgen::to_value(info).map_err(|e| js_err(e.to_string()))?;
    let chart_obj = chart_to_js(chart);
    let out = js_sys::Object::new();
    js_sys::Reflect::set(&out, &JsValue::from_str("info"), &info_val)?;
    js_sys::Reflect::set(&out, &JsValue::from_str("chart"), &chart_obj)?;
    Ok(out.into())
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

    #[test]
    fn o4_diagnostics_serialization_and_unscrubbed_chart_overlay() {
        let mut engine = GyrofluxWasmEngine::new();
        engine.mgr.init_from_video_data(20_000.0, 60.0, 1200, (3840, 2160));
        engine.mgr.input_file.write().url = "DJI_O4_Pro_flight.MP4".to_string();

        // 20 s of 200 Hz synthetic gyro with an O4 I469D spike + tail on roll (axis 1) at t = 6000 ms
        let mut imu = Vec::with_capacity(4000);
        for i in 0..4000 {
            let t_ms = i as f64 * 5.0;
            let t_s = t_ms / 1000.0;
            let gx = 12.0 * (2.0 * std::f64::consts::PI * 0.2 * t_s).sin();
            let mut gy = 8.0 * (2.0 * std::f64::consts::PI * 0.15 * t_s).cos();
            let gz = 15.0 * (2.0 * std::f64::consts::PI * 0.1 * t_s).sin();
            let dt = t_ms - 6000.0;
            if dt.abs() < 2.6 {
                gy += 180.0;
            } else if (dt - 5.0).abs() < 2.6 || (dt + 5.0).abs() < 2.6 {
                gy += 110.0;
            } else if dt > 10.0 && dt < 12_000.0 {
                gy += 8.0 * (-(dt - 45.0).max(0.0) / 3200.0).exp();
            }
            imu.push(TimeIMU {
                timestamp_ms: t_ms,
                gyro: Some([gx, gy, gz]),
                accl: Some([0.0, 0.0, 1.0]),
                magn: None,
            });
        }
        {
            let mut gyro = engine.mgr.gyro.write();
            gyro.duration_ms = 20_000.0;
            gyro.integration_method = 0; // simulate onboard quaternions
            gyro.set_raw_imu_override(imu);
            gyro.integrate();
        }

        engine.has_embedded_gyro = engine.snapshot_raw_imu_and_detect_o4();
        let diag_before = engine.get_o4_diagnostics_native();
        assert!(diag_before.is_dji_o4);
        assert!(diag_before.suspected_i469d);
        assert!(!diag_before.scrub_applied);
        assert_eq!(diag_before.active_scrubbed_count, 0);
        assert_eq!(diag_before.spikes.len(), 1);
        assert_eq!(diag_before.spikes[0].axis, "roll");
        assert!((diag_before.sample_rate_hz - 200.0).abs() < 1.0);
        assert_eq!(diag_before.gyro_source_label, "Onboard Quaternions");

        // Before scrub, chart should have no unscrubbed overlay
        let chart_before = engine.build_chart_data();
        assert!(chart_before.unscrubbed_x.is_none());

        // Enable scrubbing via params patch & reprocess
        let patch: StabilizationParamsPatch = serde_json::from_str(
            r#"{"o4GyroScrubEnabled": true, "o4ScrubSensitivity": "balanced", "o4RemoveTail": true}"#,
        )
        .expect("parse o4 patch");
        engine.params.apply_patch(patch);
        engine.reprocess_raw_imu();
        engine.recompute_internal();

        let diag_after = engine.get_o4_diagnostics_native();
        assert!(diag_after.scrub_applied);
        assert_eq!(diag_after.active_scrubbed_count, 1);
        assert_eq!(diag_after.gyro_source_label, "VQF (scrubbed)");
        assert!(diag_after.rms_reduction_pct > 20.0);

        // Verify exact camelCase JSON keys match web/src/contracts/types.ts
        let diag_json = serde_json::to_value(&diag_after).expect("serialize O4Diagnostics");
        assert!(diag_json.get("detectedUnit").is_some());
        assert!(diag_json.get("isDjiO4").is_some());
        assert!(diag_json.get("suspectedI469d").is_some());
        assert!(diag_json.get("hasEmbeddedLens").is_some());
        assert!(diag_json.get("lensSourceLabel").is_some());
        assert!(diag_json.get("gyroSourceLabel").is_some());
        assert!(diag_json.get("isExternalGyro").is_some());
        assert!(diag_json.get("sampleRateHz").is_some());
        assert!(diag_json.get("scrubApplied").is_some());
        assert!(diag_json.get("activeScrubbedCount").is_some());
        assert!(diag_json.get("preScrubRmsDegS").is_some());
        assert!(diag_json.get("postScrubRmsDegS").is_some());
        assert!(diag_json.get("rmsReductionPct").is_some());
        let spike0 = &diag_json["spikes"][0];
        assert!(spike0.get("timestampMs").is_some());
        assert!(spike0.get("axis").is_some());
        assert!(spike0.get("peakJumpDegS").is_some());
        assert!(spike0.get("madZ").is_some());
        assert!(spike0.get("tailAmplitudeDegS").is_some());
        assert!(spike0.get("tailTauMs").is_some());
        assert!(spike0.get("excluded").is_some());

        // After scrub, chart should attach unscrubbed overlay arrays of exact same length
        let chart_after = engine.build_chart_data();
        assert_eq!(
            chart_after.unscrubbed_y.as_ref().map(|v| v.len()),
            Some(chart_after.timestamps_ms.len())
        );
    }

    #[test]
    fn probe_real_dji_o4_clip_if_present() {
        let path = std::path::Path::new(r"C:\Users\soura\Downloads\DJI O4\DJI_20260512143154_0002_D.MP4");
        if !path.exists() {
            println!("Real DJI O4 clip not present at {}, skipping probe.", path.display());
            return;
        }
        let mut file = std::fs::File::open(path).expect("open real DJI O4 MP4 read-only");
        let size_bytes = file.metadata().expect("file metadata").len();
        let filename = path.file_name().unwrap().to_string_lossy().to_string();

        let mut engine = GyrofluxWasmEngine::new();
        // Use the clip's exact container video metadata (1440x1080 @ 60000/1001 fps, 62362.3 ms, 3738 frames)
        engine
            .mgr
            .init_from_video_data(62_362.3, 60_000.0 / 1001.0, 3738, (1440, 1080));
        engine.mgr.input_file.write().url = filename.clone();
        engine
            .mgr
            .load_gyro_data(
                &mut file,
                size_bytes,
                &filename,
                true,
                &FileLoadOptions::default(),
                |_| {},
                Arc::new(AtomicBool::new(false)),
            )
            .expect("load real DJI O4 gyro data");

        engine.has_embedded_gyro = engine.snapshot_raw_imu_and_detect_o4();

        let cam_id_debug = format!("{:?}", *engine.mgr.camera_id.read());
        let (detected_source, imu_len, quat_len, orig_int_method, duration_ms) = {
            let gyro = engine.mgr.gyro.read();
            let fm = gyro.file_metadata.read();
            (
                fm.detected_source.clone(),
                engine.raw_imu_backup.len(),
                gyro.quaternions.len(),
                engine.original_integration_method,
                gyro.duration_ms,
            )
        };
        let (lens_name, lens_id, lens_model, calib_dim, cam_mat_len, dist_model, lens_readout) = {
            let lens = engine.mgr.lens.read();
            (
                lens.get_name(),
                lens.identifier.clone(),
                lens.lens_model.clone(),
                (lens.calib_dimension.w, lens.calib_dimension.h),
                lens.fisheye_params.camera_matrix.len(),
                lens.distortion_model.clone(),
                lens.frame_readout_time,
            )
        };
        let (sp_readout_ms, sp_readout_dir, gyro_offsets_len) = {
            let sp = engine.mgr.params.read();
            let offs = engine.mgr.gyro.read().get_offsets().len();
            (sp.frame_readout_time, sp.frame_readout_direction, offs)
        };

        println!("=== REAL DJI O4 CLIP PROBE ===");
        println!("file: {filename} ({size_bytes} bytes)");
        println!("camera_id: {cam_id_debug}");
        println!("detected_source: {detected_source:?}");
        println!("duration_ms: {duration_ms:.2}, imu_samples: {imu_len}, quats: {quat_len}");
        println!("sample_rate_hz: {:.2}, original_integration_method: {orig_int_method}", engine.last_sample_rate_hz);
        println!("embedded_readout: mgr.params=({sp_readout_ms:.3} ms, {sp_readout_dir:?}), synced_params=({:.3} ms, {:?}), lens_readout={lens_readout:?}, gyro_offsets={gyro_offsets_len}",
            engine.params.frame_readout_time_ms, engine.params.frame_readout_direction);
        println!("lens: name={lens_name:?} id={lens_id:?} model={lens_model:?} calib_dim={calib_dim:?} cam_mat_len={cam_mat_len} dist_model={dist_model:?}");

        let diag = engine.get_o4_diagnostics_native();
        println!(
            "diagnostics (default/off): detected_unit={:?} is_dji_o4={} suspected_i469d={} has_embedded_lens={} lens_source={:?} gyro_source={:?}",
            diag.detected_unit,
            diag.is_dji_o4,
            diag.suspected_i469d,
            diag.has_embedded_lens,
            diag.lens_source_label,
            diag.gyro_source_label
        );

        // Recompute and inspect ComputeParams / KernelParams / transform matrices at t = 15000 ms
        engine.recompute_internal();
        let (kp, mats) = engine.compute_uniforms_native(15_000.0, 1440, 1080);
        let cp = ComputeParams::from_manager(&engine.mgr);
        let fovs_len = engine.mgr.params.read().fovs.len();
        println!(
            "ComputeParams: {}x{}, readout={:.3}ms ({:?}), fovs_len={}, distortion={:?}",
            cp.width, cp.height, cp.frame_readout_time, cp.frame_readout_direction, fovs_len, cp.distortion_model.id()
        );
        println!(
            "KernelParams@15s: size={}x{}, f={:?}, c={:?}, k[0..4]={:?}, fov={:.4}, matrix_count={}, distortion_model={}",
            kp.width, kp.height, kp.f, kp.c, &kp.k[0..4], kp.fov, kp.matrix_count, kp.distortion_model as i32
        );
        if let Some(m0) = mats.first() {
            println!("transform.matrices[0]: [{:.4}, {:.4}, {:.4} | {:.4}, {:.4}, {:.4} | {:.4}, {:.4}, {:.4}]",
                m0[0], m0[1], m0[2], m0[3], m0[4], m0[5], m0[6], m0[7], m0[8]);
        }

        let samples: Vec<(f64, [f64; 3])> = if !engine.raw_imu_backup.is_empty() {
            engine
                .raw_imu_backup
                .iter()
                .filter_map(|s| s.gyro.map(|g| (s.timestamp_ms, g)))
                .collect()
        } else {
            compute_quat_detection_omega_200hz(&engine.orig_quaternions_backup)
        };
        println!("extracted_angular_velocity_samples (200Hz equiv): {}", samples.len());

        // STEP 1 DIAGNOSTIC: inspect actual waveform around key detected timestamps + raw quaternion dt_ms stats
        {
            let q_entries: Vec<(i64, Quat64)> = engine
                .orig_quaternions_backup
                .iter()
                .map(|(&t, &q)| (t, q))
                .collect();
            let mut min_dt = f64::INFINITY;
            let mut max_dt = 0.0f64;
            let mut big_dts = 0usize;
            for w in q_entries.windows(2) {
                let dt = (w[1].0 - w[0].0) as f64 / 1000.0;
                if dt < min_dt { min_dt = dt; }
                if dt > max_dt { max_dt = dt; }
                if dt > 2.0 { big_dts += 1; }
            }
            println!("raw quat dt_ms stats: min={min_dt:.4} max={max_dt:.4} count(>2ms)={big_dts}");

            for &center_ms in &[10520.5f64, 10845.0, 15684.1, 17428.8] {
                let c_idx = samples.partition_point(|s| s.0 < center_ms);
                let lo = c_idx.saturating_sub(12);
                let hi = (c_idx + 13).min(samples.len());
                println!("--- Waveform @ {center_ms:.1} ms (200Hz equiv, idx {lo}..{hi}) ---");
                let q0_idx = q_entries.partition_point(|&(t, _)| (t as f64 / 1000.0) < samples[lo].0).min(q_entries.len() - 1);
                let q0 = q_entries[q0_idx].1;
                for idx in lo..hi {
                    let (t_ms, w) = samples[idx];
                    let qi = q_entries.partition_point(|&(t, _)| (t as f64 / 1000.0) < t_ms).min(q_entries.len() - 1);
                    let ang_deg = q0.angle_to(&q_entries[qi].1) * RAD_TO_DEG;
                    let dq_sv = (q0.inverse() * q_entries[qi].1).scaled_axis() * RAD_TO_DEG;
                    let dt_local = if idx > 0 { t_ms - samples[idx - 1].0 } else { 0.0 };
                    println!(
                        "  t={t_ms:8.2}ms dt={dt_local:5.2}ms w=[{:7.2}, {:7.2}, {:7.2}] deg/s | ang_from_start={ang_deg:6.2}deg rel_rpy=[{:6.2}, {:6.2}, {:6.2}]",
                        w[0], w[1], w[2], dq_sv.x, dq_sv.y, dq_sv.z
                    );
                }
            }
        }

        for sens in [
            o4_scrubber::O4ScrubSensitivity::Conservative,
            o4_scrubber::O4ScrubSensitivity::Balanced,
            o4_scrubber::O4ScrubSensitivity::Aggressive,
        ] {
            let mut copy = samples.clone();
            let cfg = o4_scrubber::O4ScrubConfig {
                sensitivity: sens,
                remove_tail: true,
                excluded_timestamps_ms: Vec::new(),
            };
            let report = o4_scrubber::scrub_o4_spikes_with_config(&mut copy, &cfg);
            println!(
                "sensitivity={:<12} detected={} scrubbed={} pre_rms={:.3} post_rms={:.3} reduction={:.1}%",
                sens.as_str(),
                report.spikes.len(),
                report.active_scrubbed_count,
                report.pre_scrub_rms_degs,
                report.post_scrub_rms_degs,
                report.rms_reduction_pct
            );
            for (idx, sp) in report.spikes.iter().take(10).enumerate() {
                println!(
                    "  spike[{idx}]: t={:.1}ms axis={} jump={:.2}deg/s z={:.2} tail_amp={:.2}deg/s tail_tau={:.0}ms",
                    sp.timestamp_ms, sp.axis, sp.peak_jump_degs, sp.mad_z, sp.tail_amplitude_degs, sp.tail_tau_ms
                );
            }
        }

        // Simulate App.tsx sending the ENTIRE StabilizationParams payload with default
        // integrationMethod: "vqf" and o4GyroScrubEnabled: true on this quaternion-only O4P clip!
        let full_app_patch = serde_json::json!({
            "enabled": true,
            "smoothingMethod": "default",
            "smoothness": 0.5,
            "integrationMethod": "vqf",
            "o4GyroScrubEnabled": true,
            "o4ScrubSensitivity": "balanced",
            "o4RemoveTail": true,
            "o4ExcludedSpikesMs": []
        })
        .to_string();
        let chart = engine
            .update_params_native(&full_app_patch)
            .expect("update_params_native with full App.tsx payload");
        let quat_count = engine.mgr.gyro.read().quaternions.len();
        let smooth_count = engine.mgr.gyro.read().smoothed_quaternions.len();
        let raw_energy: f64 = chart.raw_x.iter().map(|&v| (v as f64) * (v as f64)).sum();
        let smooth_energy: f64 = chart.smooth_x.iter().map(|&v| (v as f64) * (v as f64)).sum();
        let diag_after = engine.get_o4_diagnostics_native();
        let (max_ang_delta_deg, mean_ang_delta_deg) = {
            let scrubbed_q = engine.mgr.gyro.read().quaternions.clone();
            let mut max_d = 0.0f64;
            let mut sum_d = 0.0f64;
            let mut cnt = 0usize;
            for ((_, q_orig), (_, q_new)) in engine.orig_quaternions_backup.iter().zip(scrubbed_q.iter()) {
                let d = q_orig.angle_to(q_new) * RAD_TO_DEG;
                if d.is_finite() {
                    if d > max_d { max_d = d; }
                    sum_d += d;
                    cnt += 1;
                }
            }
            (max_d, if cnt > 0 { sum_d / cnt as f64 } else { 0.0 })
        };
        println!(
            "after full App.tsx patch (vqf + scrub=true): quats={quat_count} smoothed={smooth_count} chart_pts={} raw_energy={raw_energy:.1} smooth_energy={smooth_energy:.1} quatX={:?} smoothQuatW={:?} zoomFov={:?} scrub_applied={} active_scrubbed={} max_ang_delta={max_ang_delta_deg:.3}deg mean_ang_delta={mean_ang_delta_deg:.3}deg gyro_source={:?}",
            chart.timestamps_ms.len(),
            chart.quat_x.as_ref().map(|v| v.len()),
            chart.smooth_quat_w.as_ref().map(|v| v.len()),
            chart.zoom_fov.as_ref().map(|v| v.len()),
            diag_after.scrub_applied,
            diag_after.active_scrubbed_count,
            diag_after.gyro_source_label
        );
        assert!(quat_count > 1000, "quaternions must not vanish on O4P clip (got {quat_count})");
        assert!(smooth_count > 1000, "smoothed_quaternions must not vanish on O4P clip (got {smooth_count})");
        assert!(chart.timestamps_ms.len() > 100, "chart timestamps must be populated");
        assert!(raw_energy > 1.0, "chart raw_x must have non-zero energy");
        assert!(smooth_energy > 1.0, "chart smooth_x must have non-zero energy");
        assert!(max_ang_delta_deg > 0.5, "real O4P scrub should remove measurable angular step (>0.5 deg), got {max_ang_delta_deg:.3} deg");
        assert_eq!(chart.quat_x.as_ref().map(|v| v.len()), Some(chart.timestamps_ms.len()));
        assert_eq!(chart.quat_w.as_ref().map(|v| v.len()), Some(chart.timestamps_ms.len()));
        assert_eq!(chart.smooth_quat_x.as_ref().map(|v| v.len()), Some(chart.timestamps_ms.len()));
        assert_eq!(chart.smooth_quat_w.as_ref().map(|v| v.len()), Some(chart.timestamps_ms.len()));
        if diag_after.scrub_applied {
            assert_eq!(
                chart.unscrubbed_x.as_ref().map(|v| v.len()),
                Some(chart.timestamps_ms.len()),
                "unscrubbed_x overlay must be present when scrub is applied"
            );
        }
        println!("=== END REAL DJI O4 CLIP PROBE ===");
    }

    #[test]
    fn test_quaternion_scrub_removes_i469d_step_and_tail() {
        // Synthesize a 26 s smooth ground-truth 2000 Hz TimeQuat trajectory (52,000 samples)
        // with continuous 3-axis camera motion.
        let hz = 2000.0;
        let dt_s = 1.0 / hz;
        let count = (26.0 * hz) as usize;
        let deg_to_rad = std::f64::consts::PI / 180.0;

        let mut q_true = TimeQuat::new();
        let mut cur_q = Quat64::identity();
        let mut sv_proto = cur_q.scaled_axis();
        for i in 0..count {
            let t_s = i as f64 * dt_s;
            let ts_us = (t_s * 1_000_000.0).round() as i64;
            if i > 0 {
                let wx = 18.0 * (2.0 * std::f64::consts::PI * 0.25 * t_s).sin() * deg_to_rad;
                let wy = 12.0 * (2.0 * std::f64::consts::PI * 0.18 * t_s + 0.5).cos() * deg_to_rad;
                let wz = 22.0 * (2.0 * std::f64::consts::PI * 0.12 * t_s - 0.4).sin() * deg_to_rad;
                sv_proto.x = wx * dt_s;
                sv_proto.y = wy * dt_s;
                sv_proto.z = wz * dt_s;
                cur_q *= Quat64::from_scaled_axis(sv_proto);
                cur_q.renormalize();
            }
            q_true.insert(ts_us, cur_q);
        }

        // Inject a realistic DJI O4 I469D glitch at t = 5.0 s:
        // +3.8° single-axis yaw orientation jump over 20 ms followed by an exponential AHRS
        // decay back to 0 with tau = 3.2 s (world-frame rigid-body glitch step + AHRS pull-back).
        let t0_s = 5.0;
        let ramp_s = 0.020;
        let step_rad = 3.8 * deg_to_rad;
        let tau_s = 3.2;

        // World-frame error axis aligned with camera's yaw axis at t = 5.0 s
        let q_at_t0 = *q_true.range(5_000_000..).next().unwrap().1;
        sv_proto.x = 0.0;
        sv_proto.y = 0.0;
        sv_proto.z = step_rad;
        let q_step_world = q_at_t0 * Quat64::from_scaled_axis(sv_proto) * q_at_t0.inverse();
        let q_ident = Quat64::identity();

        let mut q_glitched = TimeQuat::new();
        for (&ts_us, &qt) in &q_true {
            let t_s = ts_us as f64 / 1_000_000.0;
            let frac = if t_s < t0_s {
                0.0
            } else if t_s < t0_s + ramp_s {
                (t_s - t0_s) / ramp_s
            } else {
                (-(t_s - (t0_s + ramp_s)) / tau_s).exp()
            };
            let q_err = q_ident.slerp(&q_step_world, frac);
            q_glitched.insert(ts_us, q_err * qt);
        }

        let max_err_deg = |a: &TimeQuat, b: &TimeQuat| -> f64 {
            a.iter()
                .zip(b.iter())
                .map(|((_, qa), (_, qb))| qa.angle_to(qb) * RAD_TO_DEG)
                .fold(0.0f64, f64::max)
        };

        let before_max_err = max_err_deg(&q_glitched, &q_true);
        assert!(
            before_max_err >= 3.5,
            "Glitched trajectory must have >= 3.5 deg error before scrub, got {before_max_err:.3} deg"
        );

        let omega_200 = compute_quat_detection_omega_200hz(&q_glitched);
        let mut omega_mut = omega_200.clone();
        let report = o4_scrubber::scrub_o4_spikes_with_config(&mut omega_mut, &o4_scrubber::O4ScrubConfig::default());
        assert!(report.suspected_o4, "Should detect synthetic I469D quaternion glitch");
        assert_eq!(report.active_scrubbed_count, 1, "Expected 1 active spike, got {:?}", report.spikes);

        let q_scrubbed = apply_local_quaternion_scrub(&q_glitched, &omega_200, &report, true);
        let after_max_err = max_err_deg(&q_scrubbed, &q_true);
        let end_err_deg = q_scrubbed
            .range(25_000_000..)
            .next()
            .unwrap()
            .1
            .angle_to(q_true.range(25_000_000..).next().unwrap().1)
            * RAD_TO_DEG;
        let drift_vs_orig_deg = q_scrubbed
            .range(25_000_000..)
            .next()
            .unwrap()
            .1
            .angle_to(q_glitched.range(25_000_000..).next().unwrap().1)
            * RAD_TO_DEG;

        println!(
            "Synthetic I469D quat scrub: before_max_err={before_max_err:.3}deg -> after_max_err={after_max_err:.3}deg ({:.1}% reduction), err@25s={end_err_deg:.5}deg, drift_vs_orig@25s={drift_vs_orig_deg:.6}deg",
            (1.0 - after_max_err / before_max_err) * 100.0
        );
        assert!(
            after_max_err <= 0.5,
            "Expected <= 0.5 deg max error after quaternion scrub (>= 85% reduction), got {after_max_err:.3} deg (before={before_max_err:.3} deg)"
        );
        assert!(
            end_err_deg < 0.01 && drift_vs_orig_deg < 1e-6,
            "Expected < 0.01 deg error and 0.0 drift at t=25s, got err={end_err_deg:.5} deg, drift={drift_vs_orig_deg:.6} deg"
        );
    }

    #[test]
    fn test_optical_correction_end_to_end_synthetic() {
        let mut engine = GyrofluxWasmEngine::new();
        let fps = 60.0;
        let frame_count = 120usize;
        let duration_ms = frame_count as f64 / fps * 1000.0;
        let video_w = 1280usize;
        let video_h = 720usize;
        let tracked_w = 640u32;
        let tracked_h = 360u32;

        engine.mgr.init_from_video_data(duration_ms, fps, frame_count, (video_w, video_h));
        engine.mgr.params.write().output_size = (video_w, video_h);

        // Configure a clean pinhole lens profile so undistortion and projection match exactly.
        let fx_full = 800.0f64;
        let fy_full = 800.0f64;
        let cx_full = video_w as f64 * 0.5;
        let cy_full = video_h as f64 * 0.5;
        {
            let mut lens = LensProfile::default();
            lens.calib_dimension.w = video_w;
            lens.calib_dimension.h = video_h;
            lens.fisheye_params.camera_matrix = vec![
                [fx_full, 0.0, cx_full],
                [0.0, fy_full, cy_full],
                [0.0, 0.0, 1.0],
            ];
            lens.fisheye_params.distortion_coeffs = vec![0.0, 0.0, 0.0, 0.0];
            *engine.mgr.lens.write() = lens;
        }

        let make_vec3 = |x: f64, y: f64, z: f64| {
            let mut v = Quat64::identity().scaled_axis();
            v.x = x;
            v.y = y;
            v.z = z;
            v
        };

        // Smooth true camera orientation + vibrating corrupted gyro (12 Hz sinusoidal error).
        let q_true_at = |t_s: f64| -> Quat64 {
            let yaw = 0.08 * (2.0 * std::f64::consts::PI * 0.25 * t_s).sin();
            let pitch = 0.04 * (2.0 * std::f64::consts::PI * 0.20 * t_s).sin();
            Quat64::from_euler_angles(pitch, yaw, 0.0)
        };
        let q_gyro_at = |t_s: f64| -> Quat64 {
            let vib_x = (1.5f64).to_radians() * (2.0 * std::f64::consts::PI * 12.0 * t_s).sin();
            let vib_y = (1.2f64).to_radians() * (2.0 * std::f64::consts::PI * 12.0 * t_s + 0.7).cos();
            let vib = Quat64::from_scaled_axis(make_vec3(vib_x, vib_y, 0.0));
            q_true_at(t_s) * vib.inverse()
        };

        // Populate 300 Hz corrupted onboard quaternions.
        let mut quats = TimeQuat::new();
        let quat_hz = 300.0;
        let quat_samples = ((duration_ms / 1000.0) * quat_hz).round() as usize + 1;
        for i in 0..quat_samples {
            let t_s = i as f64 / quat_hz;
            let ts_us = (t_s * 1_000_000.0).round() as i64;
            quats.insert(ts_us, q_gyro_at(t_s));
        }

        {
            let mut gyro = engine.mgr.gyro.write();
            let mut fm = gyro.file_metadata.read().clone();
            fm.quaternions = quats.clone();
            gyro.file_metadata = fm.into();
            gyro.duration_ms = duration_ms;
            gyro.integration_method = 0;
            gyro.integrate();
        }
        engine.orig_quaternions_backup = quats;
        engine.has_embedded_gyro = true;
        engine.params.integration_method = "none".to_string();
        engine.apply_params_to_mgr();
        engine.recompute_internal();

        // Build 360 persistent 3D world points distributed across all 6 vertical bands.
        let fx_tr = fx_full * tracked_w as f64 / video_w as f64;
        let fy_tr = fy_full * tracked_h as f64 / video_h as f64;
        let cx_tr = tracked_w as f64 * 0.5;
        let cy_tr = tracked_h as f64 * 0.5;
        let q0 = q_true_at(0.0);
        let mut world_pts = Vec::new();
        let mut next_id = 1u32;
        for row in 0..18 {
            for col in 0..20 {
                let u = 40.0 + (col as f64 / 19.0) * (tracked_w as f64 - 80.0);
                let v = 18.0 + (row as f64 / 17.0) * (tracked_h as f64 - 36.0);
                let bx = (u - cx_tr) / fx_tr;
                let by = (v - cy_tr) / fy_tr;
                let bz = 1.0;
                // Camera bearing -> quat frame (`to_quat_frame` flips Y and Z) -> world frame.
                let v_quat = make_vec3(bx, -by, -bz).normalize();
                let w = q0 * v_quat;
                world_pts.push((next_id, w));
                next_id += 1;
            }
        }

        let project_at = |t_s: f64, w: &[f64; 3]| -> Option<[f32; 2]> {
            let v_quat = q_true_at(t_s).inverse() * make_vec3(w[0], w[1], w[2]);
            // Quat frame -> camera frame (flip Y and Z back).
            let cx = v_quat.x;
            let cy = -v_quat.y;
            let cz = -v_quat.z;
            if cz <= 0.2 {
                return None;
            }
            let u = (cx / cz) * fx_tr + cx_tr;
            let v = (cy / cz) * fy_tr + cy_tr;
            if u >= 2.0 && u <= (tracked_w as f64 - 2.0) && v >= 2.0 && v <= (tracked_h as f64 - 2.0) {
                Some([u as f32, v as f32])
            } else {
                None
            }
        };

        // 1. Begin -> Feed 90 pairs -> Finish(0.5, false)
        engine
            .begin_optical_correction_native(tracked_w, tracked_h, 0.0, duration_ms)
            .expect("begin_optical_correction_native");

        for frame_a in 0..90u32 {
            let frame_b = frame_a + 1;
            let ts_a_ms = frame_a as f64 * 1000.0 / fps;
            let ts_b_ms = frame_b as f64 * 1000.0 / fps;
            let mut ids = Vec::with_capacity(world_pts.len());
            let mut coords = Vec::with_capacity(world_pts.len() * 4);
            for (id, w) in &world_pts {
                let w_arr = [w.x, w.y, w.z];
                if let (Some(pa), Some(pb)) = (project_at(ts_a_ms / 1000.0, &w_arr), project_at(ts_b_ms / 1000.0, &w_arr)) {
                    ids.push(*id);
                    coords.extend_from_slice(&[pa[0], pa[1], pb[0], pb[1]]);
                }
            }
            engine
                .feed_optical_pair_native(frame_a, ts_a_ms, frame_b, ts_b_ms, &ids, &coords)
                .expect("feed_optical_pair_native");
        }

        let (info, _chart) = engine
            .finish_optical_correction_native(0.5, false)
            .expect("finish_optical_correction_native");
        assert!(info.available, "optical correction should be available");
        assert!(info.has_correction, "optical correction should be installed");
        assert!(info.enabled, "optical correction should be enabled");
        assert!(info.applied, "optical correction should be applied");
        assert!(!info.stale, "optical correction should not be stale");
        assert!(info.has_motion, "has_motion should reflect embedded quaternions");
        assert!(
            info.measured_frames > 0,
            "expected measured_frames > 0, got {}",
            info.measured_frames
        );
        assert!(
            info.rms_deg > 0.1,
            "expected measurable correction rms_deg > 0.1 deg, got {}",
            info.rms_deg
        );

        // 2. Refit with update_optical_correction_native(true, 0.8, true)
        let (info_refit, _) = engine
            .update_optical_correction_native(true, 0.8, true)
            .expect("update_optical_correction_native refit");
        assert!(info_refit.has_correction);
        assert!(info_refit.enabled);
        assert!(info_refit.applied);
        assert!(!info_refit.stale);
        assert!((info_refit.strength - 0.8).abs() < 1e-9);
        assert!(info_refit.per_frame);
        assert!(info_refit.rms_deg > 0.1);

        // 3. Toggle disabled without clearing
        let (info_disabled, _) = engine
            .update_optical_correction_native(false, 0.8, true)
            .expect("update_optical_correction_native disable");
        assert!(info_disabled.has_correction);
        assert!(!info_disabled.enabled);
        assert!(!info_disabled.applied);
        assert!(!info_disabled.stale);

        // 4. Clear resets everything
        let (info_cleared, _) = engine.clear_optical_correction_native();
        assert!(!info_cleared.has_correction);
        assert!(!info_cleared.enabled);
        assert!(!info_cleared.applied);
        assert_eq!(info_cleared.measured_frames, 0);
        assert_eq!(info_cleared.frames, 0);
    }
}
