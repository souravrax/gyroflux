// SPDX-License-Identifier: GPL-3.0-or-later
// Gyroflux WebGPU preview shader.
//
// Ported from Gyroflow's src/core/gpu/wgpu_undistort.wgsl
// (Copyright (c) 2021-2022 Adrian <adrian.eddy at gmail>) and the distortion models in
// src/core/stabilization/distortion_models/*.wgsl / *.rs
// (Copyright (c) 2022 Adrian <adrian.eddy at gmail>; GoPro model Copyright (c) 2026 Adrian).
//
// This variant binds a `texture_2d<f32>` (binding 3) for offscreen WebCodecs VideoFrame
// export and for fallback rendering when importExternalTexture() is unavailable or the source
// is an ImageBitmap.
//
// Bindings (identical for both pipelines, only binding 3 differs in texture type):
//   @group(0) @binding(0) params   : KernelParams  (uniform, 416 bytes)
//   @group(0) @binding(1) matrices : array<f32>    (storage, 16 floats per rolling-shutter row)
//   @group(0) @binding(2) overlay  : OverlayParams (uniform, 16 bytes)
//   @group(0) @binding(3) input_tex: texture_2d<f32>
//   @group(0) @binding(4) input_sampler: sampler (linear, clamp-to-edge)

struct KernelParams {
    width: i32,
    height: i32,
    stride: i32,
    output_width: i32,
    output_height: i32,
    output_stride: i32,
    matrix_count: i32,
    interpolation: i32,
    background_mode: i32,
    flags: i32,
    bytes_per_pixel: i32,
    pix_element_count: i32,
    background: vec4<f32>,
    f: vec2<f32>,
    c: vec2<f32>,
    k1: vec4<f32>,
    k2: vec4<f32>,
    k3: vec4<f32>,
    k4: vec4<f32>,
    k5: vec4<f32>,
    k6: vec4<f32>,
    fov: f32,
    field_limit: f32,
    lens_correction_amount: f32,
    input_vertical_stretch: f32,
    input_horizontal_stretch: f32,
    background_margin: f32,
    background_margin_feather: f32,
    canvas_scale: f32,
    input_rotation: f32,
    output_rotation: f32,
    translation2d: vec2<f32>,
    translation3d: vec4<f32>,
    source_rect: vec4<i32>,
    output_rect: vec4<i32>,
    digital_lens_params: array<vec4<f32>, 4>,
    safe_area_rect: vec4<f32>,
    max_pixel_value: f32,
    distortion_model: i32,
    digital_lens: i32,
    pixel_value_limit: f32,
    light_refraction_coefficient: f32,
    plane_index: i32,
    output_projection: i32,
    reserved2: f32,
    ewa_coeffs_p: vec4<f32>,
    ewa_coeffs_q: vec4<f32>,
}

struct OverlayParams {
    split_ratio: f32,
    bypass: u32,
    show_safe_area: u32,
    padding: u32,
}

@group(0) @binding(0) var<uniform> params: KernelParams;
@group(0) @binding(1) var<storage, read> matrices: array<f32>;
@group(0) @binding(2) var<uniform> overlay: OverlayParams;
@group(0) @binding(3) var input_tex: texture_2d<f32>;
@group(0) @binding(4) var input_sampler: sampler;

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

fn map_coord(x: f32, in_min: f32, in_max: f32, out_min: f32, out_max: f32) -> f32 {
    return (x - in_min) * (out_max - out_min) / (in_max - in_min) + out_min;
}

fn rotate_point(pos: vec2<f32>, angle: f32, origin: vec2<f32>, origin2: vec2<f32>) -> vec2<f32> {
    return vec2<f32>(
        cos(angle) * (pos.x - origin.x) - sin(angle) * (pos.y - origin.y) + origin2.x,
        sin(angle) * (pos.x - origin.x) + cos(angle) * (pos.y - origin.y) + origin2.y
    );
}

// ---------------------------------------------------------------------------------------------
// Distortion model: OpenCV Fisheye (model id 1)
// ---------------------------------------------------------------------------------------------

fn fisheye_undistort_point(pos: vec2<f32>) -> vec2<f32> {
    // No calibration: a pinhole, so the image radius is `tan theta`
    if (params.k1.x == 0.0 && params.k1.y == 0.0 && params.k1.z == 0.0 && params.k1.w == 0.0) {
        let r = length(pos);
        if (r < 1e-12) { return pos; }
        return pos * (atan(r) / r);
    }
    let theta_d = min(max(length(pos), -3.141592653589793), 3.141592653589793);

    var converged = false;
    var theta = theta_d;
    var scale = 0.0;

    if (abs(theta_d) > 1e-6) {
        theta = 0.0;
        for (var i: i32 = 0; i < 15; i = i + 1) {
            let theta2 = theta * theta;
            let theta4 = theta2 * theta2;
            let theta6 = theta4 * theta2;
            let theta8 = theta6 * theta2;
            let k0_theta2 = params.k1.x * theta2;
            let k1_theta4 = params.k1.y * theta4;
            let k2_theta6 = params.k1.z * theta6;
            let k3_theta8 = params.k1.w * theta8;
            // new_theta = theta - theta_fix, theta_fix = f0(theta) / f0'(theta)
            let theta_fix = clamp(
                (theta * (1.0 + k0_theta2 + k1_theta4 + k2_theta6 + k3_theta8) - theta_d) /
                (1.0 + 3.0 * k0_theta2 + 5.0 * k1_theta4 + 7.0 * k2_theta6 + 9.0 * k3_theta8),
                -0.9, 0.9
            );
            theta -= theta_fix;
            if (abs(theta_fix) < 1e-6) {
                converged = true;
                break;
            }
        }
        scale = theta / theta_d;
    } else {
        converged = true;
    }

    let theta_flipped = (theta_d < 0.0 && theta > 0.0) || (theta_d > 0.0 && theta < 0.0);
    // Nothing past 180 degrees is a ray the pipeline can carry
    if (abs(theta) >= 3.14159265) { return vec2<f32>(-99999.0, -99999.0); }
    if (converged && !theta_flipped) { return pos * scale; }
    return vec2<f32>(-99999.0, -99999.0);
}

fn fisheye_distort_point(x: f32, y: f32, z: f32) -> vec2<f32> {
    // No calibration: a pinhole, which has no image of a ray at or past 90 degrees
    if (params.k1.x == 0.0 && params.k1.y == 0.0 && params.k1.z == 0.0 && params.k1.w == 0.0) {
        if (z > 1e-9) { return vec2<f32>(x, y) / z; }
        return vec2<f32>(x, y) * 1e9;
    }
    let pos = vec2<f32>(x, y);
    let r = length(pos);
    // atan2 against the ray's own z, so the angle is right past 90 degrees too
    let theta = atan2(r, z);
    let theta2 = theta * theta;
    let theta4 = theta2 * theta2;
    let theta6 = theta4 * theta2;
    let theta8 = theta4 * theta4;
    let theta_d = theta * (1.0 + dot(params.k1, vec4<f32>(theta2, theta4, theta6, theta8)));
    var scale = 1.0;
    if (r > 1e-12) { scale = theta_d / r; }
    return pos * scale;
}

// ---------------------------------------------------------------------------------------------
// Distortion model: OpenCV Standard (model id 2)
// k1 = k1, k2, p1, p2 ; k2 = k3, k4, k5, k6 ; k3 = s1, s2, s3, s4
// ---------------------------------------------------------------------------------------------

fn standard_plane(pos: vec2<f32>) -> vec2<f32> {
    let x = pos.x;
    let y = pos.y;
    let r2 = x * x + y * y;
    let rad = (1.0 + r2 * (params.k1.x + r2 * (params.k1.y + r2 * params.k2.x))) /
              (1.0 + r2 * (params.k2.y + r2 * (params.k2.z + r2 * params.k2.w)));
    return vec2<f32>(
        x * rad + params.k1.z * 2.0 * x * y + params.k1.w * (r2 + 2.0 * x * x) + params.k3.x * r2 + params.k3.y * r2 * r2,
        y * rad + params.k1.z * (r2 + 2.0 * y * y) + params.k1.w * 2.0 * x * y + params.k3.z * r2 + params.k3.w * r2 * r2
    );
}

fn standard_jacobian(pos: vec2<f32>) -> vec4<f32> {
    let x = pos.x;
    let y = pos.y;
    let r2 = x * x + y * y;
    let cd = 1.0 + r2 * (params.k1.x + r2 * (params.k1.y + r2 * params.k2.x));
    let cd2 = 1.0 + r2 * (params.k2.y + r2 * (params.k2.z + r2 * params.k2.w));
    let rad = cd / cd2;
    // d(rad)/d(r2)
    let drad = (params.k1.x + r2 * (2.0 * params.k1.y + 3.0 * params.k2.x * r2) -
                rad * (params.k2.y + r2 * (2.0 * params.k2.z + 3.0 * params.k2.w * r2))) / cd2;
    // d(thin prism)/d(r2)
    let sx = params.k3.x + 2.0 * params.k3.y * r2;
    let sy = params.k3.z + 2.0 * params.k3.w * r2;
    let p1 = params.k1.z;
    let p2 = params.k1.w;
    return vec4<f32>(
        rad + 2.0 * x * x * drad + 2.0 * p1 * y + 6.0 * p2 * x + 2.0 * x * sx,
        2.0 * x * y * drad + 2.0 * p1 * x + 2.0 * p2 * y + 2.0 * y * sx,
        2.0 * x * y * drad + 2.0 * p1 * x + 2.0 * p2 * y + 2.0 * x * sy,
        rad + 2.0 * y * y * drad + 6.0 * p1 * y + 2.0 * p2 * x + 2.0 * y * sy
    );
}

// Newton on the whole map from `seed`: returns (pos.x, pos.y, err) where err is 1e30 where
// the map has turned over at the point (no ray on the branch the camera images with).
fn standard_polish(seed: vec2<f32>, p: vec2<f32>) -> vec3<f32> {
    var pos = seed;
    var e = standard_plane(pos) - p;
    var err = max(abs(e.x), abs(e.y));
    let tol = 5e-7 * (1.0 + length(p));
    for (var attempt: i32 = 0; attempt < 2; attempt = attempt + 1) {
        for (var it: i32 = 0; it < 8; it = it + 1) {
            if (!(err > tol)) { break; }
            let j = standard_jacobian(pos);
            let det = j.x * j.w - j.y * j.z;
            if (!(det > 0.0)) { break; }
            let step = vec2<f32>(j.w * e.x - j.y * e.y, j.x * e.y - j.z * e.x) / det;
            var lambda = 1.0;
            var moved = false;
            for (var b: i32 = 0; b < 4; b = b + 1) {
                let c = pos - lambda * step;
                let ce = standard_plane(c) - p;
                let cerr = max(abs(ce.x), abs(ce.y));
                if (cerr < err) {
                    pos = c;
                    e = ce;
                    err = cerr;
                    moved = true;
                    break;
                }
                lambda = lambda * 0.5;
            }
            if (!moved) { break; }
        }
        let jf = standard_jacobian(pos);
        if (jf.x * jf.w - jf.y * jf.z > 0.0) {
            if (attempt == 1 && !(err <= 1e-6 * (1.0 + length(p)))) { err = 1e30; }
            break;
        }
        // A point past a fold of the map has no ray: back towards the axis until the map
        // keeps its orientation, then Newton from there.
        err = 1e30;
        if (attempt == 1) { break; }
        let pos0 = pos;
        var s = 1e-3;
        var onto = false;
        for (var r: i32 = 0; r < 8; r = r + 1) {
            let c = pos0 * (1.0 - s);
            let cj = standard_jacobian(c);
            if (cj.x * cj.w - cj.y * cj.z > 0.0) {
                pos = c;
                onto = true;
                break;
            }
            s = s * 2.0;
        }
        if (!onto) { break; }
        e = standard_plane(pos) - p;
        err = max(abs(e.x), abs(e.y));
    }
    return vec3<f32>(pos.x, pos.y, err);
}

fn standard_radial(r: f32) -> f32 {
    let r2 = r * r;
    return r * (1.0 + r2 * (params.k1.x + r2 * (params.k1.y + r2 * params.k2.x))) /
               (1.0 + r2 * (params.k2.y + r2 * (params.k2.z + r2 * params.k2.w)));
}

// The plane radius whose radial image is r_d: bracketed from the axis outwards and bisected.
// Returns -1 where the curve turns back, or runs out, before it reaches r_d.
fn standard_solve_radial(r_d: f32) -> f32 {
    var lo = 0.0;
    var hi = r_d;
    var g_hi = standard_radial(hi);
    for (var n: i32 = 0; n < 31; n = n + 1) {
        if (g_hi >= r_d) { break; }
        let g_next = standard_radial(hi * 2.0);
        if (!(g_next > g_hi) || n == 30) { return -1.0; }
        lo = hi;
        hi = hi * 2.0;
        g_hi = g_next;
    }
    for (var i: i32 = 0; i < 40; i = i + 1) {
        let mid = 0.5 * (lo + hi);
        if (standard_radial(mid) < r_d) { lo = mid; } else { hi = mid; }
    }
    return 0.5 * (lo + hi);
}

fn standard_undistort_point(pos_param: vec2<f32>) -> vec2<f32> {
    var pos = pos_param;
    let start_pos = pos;

    // Compensate distortion iteratively
    for (var i: i32 = 0; i < 20; i = i + 1) {
        let r2 = pos.x * pos.x + pos.y * pos.y;
        let icdist = (1.0 + ((params.k2.w * r2 + params.k2.z) * r2 + params.k2.y) * r2) /
                     (1.0 + ((params.k2.x * r2 + params.k1.y) * r2 + params.k1.x) * r2);
        if (icdist < 0.0) {
            return vec2<f32>(-99999.0, -99999.0);
        }
        let delta_x = 2.0 * params.k1.z * pos.x * pos.y + params.k1.w * (r2 + 2.0 * pos.x * pos.x) + params.k3.x * r2 + params.k3.y * r2 * r2;
        let delta_y = params.k1.z * (r2 + 2.0 * pos.y * pos.y) + 2.0 * params.k1.w * pos.x * pos.y + params.k3.z * r2 + params.k3.w * r2 * r2;
        pos = vec2<f32>(
            (start_pos.x - delta_x) * icdist,
            (start_pos.y - delta_y) * icdist
        );
    }

    if (!(abs(pos.x) < 1e30 && abs(pos.y) < 1e30)) { pos = start_pos; }
    let tol = 1e-4 * (1.0 + length(start_pos));
    var q = standard_polish(pos, start_pos);
    if (!(q.z <= tol)) {
        let r_d = length(start_pos);
        let r = standard_solve_radial(r_d);
        if (r >= 0.0 && r_d > 1e-12) {
            q = standard_polish(start_pos * (r / r_d), start_pos);
        }
    }
    if (!(q.z <= tol)) { return vec2<f32>(-99999.0, -99999.0); }
    pos = q.xy;

    // The solve runs in the z=1 plane; the pipeline carries rays as angle vectors
    let r = length(pos);
    if (r < 1e-12) { return pos; }
    return pos * (atan(r) / r);
}

fn standard_distort_point(x: f32, y: f32, z: f32) -> vec2<f32> {
    // A rectilinear model has no image of a ray at or past 90 degrees: send it far outside the frame
    var pos = vec2<f32>(x, y) * 1e9;
    if (z > 1e-9) { pos = vec2<f32>(x, y) / z; }
    let r2 = pos.x * pos.x + pos.y * pos.y;
    let r4 = r2 * r2;
    let r6 = r4 * r2;
    let a1 = 2.0 * pos.x * pos.y;
    let a2 = r2 + 2.0 * pos.x * pos.x;
    let a3 = r2 + 2.0 * pos.y * pos.y;
    let cdist = 1.0 + params.k1.x * r2 + params.k1.y * r4 + params.k2.x * r6;
    let icdist2 = 1.0 / (1.0 + params.k2.y * r2 + params.k2.z * r4 + params.k2.w * r6);
    return vec2<f32>(
        pos.x * cdist * icdist2 + params.k1.z * a1 + params.k1.w * a2 + params.k3.x * r2 + params.k3.y * r4,
        pos.y * cdist * icdist2 + params.k1.z * a3 + params.k1.w * a1 + params.k3.z * r2 + params.k3.w * r4
    );
}

// ---------------------------------------------------------------------------------------------
// Distortion model: Poly3 (model id 3)
// ---------------------------------------------------------------------------------------------

fn poly3_undistort_point(pos: vec2<f32>) -> vec2<f32> {
    let newton_eps = 0.00001;
    let inv_k1 = 1.0 / params.k1.x;
    let rd = length(pos);
    if (rd == 0.0) { return pos; }
    let rd_div_k1 = rd * inv_k1;

    var ru = rd;
    for (var i: i32 = 0; i < 10; i = i + 1) {
        let fru = ru * ru * ru + ru * inv_k1 - rd_div_k1;
        if (fru >= -newton_eps && fru < newton_eps) { break; }
        if (i > 5) { return vec2<f32>(-99999.0, -99999.0); }
        ru = ru - (fru / (3.0 * ru * ru + inv_k1));
    }
    if (ru < 0.0) { return vec2<f32>(-99999.0, -99999.0); }

    // `ru` is the radius in the z=1 plane; the pipeline carries rays as angle vectors
    return pos * (atan(ru) / rd);
}

fn poly3_distort_point(x: f32, y: f32, z: f32) -> vec2<f32> {
    var pos = vec2<f32>(x, y) * 1e9;
    if (z > 1e-9) { pos = vec2<f32>(x, y) / z; }
    let poly2 = params.k1.x * (pos.x * pos.x + pos.y * pos.y) + 1.0;
    return pos * poly2;
}

// ---------------------------------------------------------------------------------------------
// Distortion model: Poly5 (model id 4)
// ---------------------------------------------------------------------------------------------

fn poly5_undistort_point(pos: vec2<f32>) -> vec2<f32> {
    let newton_eps = 0.00001;
    let rd = length(pos);
    if (rd == 0.0) { return pos; }

    var ru = rd;
    for (var i: i32 = 0; i < 10; i = i + 1) {
        let ru2 = ru * ru;
        let fru = ru * (1.0 + params.k1.x * ru2 + params.k1.y * ru2 * ru2) - rd;
        if (fru >= -newton_eps && fru < newton_eps) { break; }
        if (i > 5) { return vec2<f32>(-99999.0, -99999.0); }
        ru = ru - (fru / (1.0 + 3.0 * params.k1.x * ru2 + 5.0 * params.k1.y * ru2 * ru2));
    }
    if (ru < 0.0) { return vec2<f32>(-99999.0, -99999.0); }

    return pos * (atan(ru) / rd);
}

fn poly5_distort_point(x: f32, y: f32, z: f32) -> vec2<f32> {
    var pos = vec2<f32>(x, y) * 1e9;
    if (z > 1e-9) { pos = vec2<f32>(x, y) / z; }
    let ru2 = pos.x * pos.x + pos.y * pos.y;
    let poly4 = 1.0 + params.k1.x * ru2 + params.k1.y * ru2 * ru2;
    return pos * poly4;
}

// ---------------------------------------------------------------------------------------------
// Distortion model: PtLens (model id 5)
// ---------------------------------------------------------------------------------------------

fn ptlens_undistort_point(pos: vec2<f32>) -> vec2<f32> {
    let newton_eps = 0.00001;
    let rd = length(pos);
    if (rd == 0.0) { return pos; }

    var ru = rd;
    for (var i: i32 = 0; i < 10; i = i + 1) {
        let fru = ru * (params.k1.x * ru * ru * ru + params.k1.y * ru * ru + params.k1.z * ru + 1.0) - rd;
        if (fru >= -newton_eps && fru < newton_eps) { break; }
        if (i > 5) { return vec2<f32>(-99999.0, -99999.0); }
        ru = ru - (fru / (4.0 * params.k1.x * ru * ru * ru + 3.0 * params.k1.y * ru * ru + 2.0 * params.k1.z * ru + 1.0));
    }
    if (ru < 0.0) { return vec2<f32>(-99999.0, -99999.0); }

    return pos * (atan(ru) / rd);
}

fn ptlens_distort_point(x: f32, y: f32, z: f32) -> vec2<f32> {
    var pos = vec2<f32>(x, y) * 1e9;
    if (z > 1e-9) { pos = vec2<f32>(x, y) / z; }
    let ru2 = pos.x * pos.x + pos.y * pos.y;
    let r = sqrt(ru2);
    let poly3 = params.k1.x * ru2 * r + params.k1.y * ru2 + params.k1.z * r + 1.0;
    return pos * poly3;
}

// ---------------------------------------------------------------------------------------------
// Distortion model: Insta360 (model id 6)
// ---------------------------------------------------------------------------------------------

fn insta360_radial(m: f32, k1: f32, k2: f32, k3: f32) -> f32 {
    let m2 = m * m;
    return m * (1.0 + k1 * m2 + k2 * m2 * m2 + k3 * m2 * m2 * m2);
}

fn insta360_radial_derivative(m: f32, k1: f32, k2: f32, k3: f32) -> f32 {
    let m2 = m * m;
    return 1.0 + 3.0 * k1 * m2 + 5.0 * k2 * m2 * m2 + 7.0 * k3 * m2 * m2 * m2;
}

fn insta360_m_max(xi: f32) -> f32 {
    if (xi > 1.0) { return 1.0 / sqrt(xi * xi - 1.0); }
    return 1e4;
}

fn insta360_solve_radial(r: f32, guess: f32, m_max: f32, k1: f32, k2: f32, k3: f32) -> f32 {
    var lo = 0.0;
    var hi = m_max;
    var m = clamp(guess, 0.0, m_max);
    for (var i: i32 = 0; i < 20; i = i + 1) {
        let d = insta360_radial_derivative(m, k1, k2, k3);
        if (d <= 1e-9) {
            hi = m;
            m = 0.5 * (lo + hi);
        } else {
            let f = insta360_radial(m, k1, k2, k3) - r;
            if (abs(f) <= 2e-7 * (1.0 + r)) { break; }
            if (f < 0.0) { lo = m; } else { hi = m; }
            let next = m - f / d;
            if (next >= lo && next <= hi) { m = next; } else { m = 0.5 * (lo + hi); }
        }
    }
    return m;
}

fn insta360_plane(uv: vec2<f32>) -> vec2<f32> {
    let k1 = params.k1.x;
    let k2 = params.k1.y;
    let k3 = params.k1.z;
    let p1 = params.k1.w;
    let p2 = params.k2.x;
    let r2 = dot(uv, uv);
    let rad = 1.0 + r2 * (k1 + r2 * (k2 + r2 * k3));
    return vec2<f32>(
        uv.x * rad + 2.0 * p1 * uv.x * uv.y + p2 * (r2 + 2.0 * uv.x * uv.x),
        uv.y * rad + 2.0 * p2 * uv.x * uv.y + p1 * (r2 + 2.0 * uv.y * uv.y)
    );
}

fn insta360_plane_jacobian(uv: vec2<f32>) -> vec4<f32> {
    let k1 = params.k1.x;
    let k2 = params.k1.y;
    let k3 = params.k1.z;
    let p1 = params.k1.w;
    let p2 = params.k2.x;
    let u = uv.x;
    let v = uv.y;
    let r2 = u * u + v * v;
    let rad = 1.0 + r2 * (k1 + r2 * (k2 + r2 * k3));
    let drad = k1 + r2 * (2.0 * k2 + 3.0 * k3 * r2);
    return vec4<f32>(
        rad + 2.0 * u * u * drad + 2.0 * p1 * v + 6.0 * p2 * u,
        2.0 * u * v * drad + 2.0 * p1 * u + 2.0 * p2 * v,
        2.0 * u * v * drad + 2.0 * p2 * v + 2.0 * p1 * u,
        rad + 2.0 * v * v * drad + 2.0 * p2 * u + 6.0 * p1 * v
    );
}

fn insta360_distort_point(px: f32, py: f32, pz: f32) -> vec2<f32> {
    let k1 = params.k1.x;
    let k2 = params.k1.y;
    let k3 = params.k1.z;
    let p1 = params.k1.w;
    let p2 = params.k2.x;
    let xi = params.k2.y;

    var p = vec3<f32>(px, py, pz);
    p /= length(p);

    let x = p.x / (p.z + xi);
    let y = p.y / (p.z + xi);

    let r2 = x * x + y * y;
    let r4 = r2 * r2;
    let r6 = r4 * r2;

    return vec2<f32>(
        x * (1.0 + k1 * r2 + k2 * r4 + k3 * r6) + 2.0 * p1 * x * y + p2 * (r2 + 2.0 * x * x),
        y * (1.0 + k1 * r2 + k2 * r4 + k3 * r6) + 2.0 * p2 * x * y + p1 * (r2 + 2.0 * y * y)
    );
}

fn insta360_undistort_point(p: vec2<f32>) -> vec2<f32> {
    let k1 = params.k1.x;
    let k2 = params.k1.y;
    let k3 = params.k1.z;
    let p1 = params.k1.w;
    let p2 = params.k2.x;
    let xi = params.k2.y;

    let r_d = length(p);
    if (r_d < 1e-9) { return p; }

    let m_max = insta360_m_max(xi);
    let sphere_ends = insta360_radial_derivative(m_max, k1, k2, k3) > 0.0;
    if (sphere_ends && insta360_radial(m_max, k1, k2, k3) + 4.0 * m_max * m_max * (abs(p1) + abs(p2)) < r_d) {
        return vec2<f32>(-99999.0, -99999.0);
    }
    let past_the_rim = sphere_ends && insta360_radial(m_max, k1, k2, k3) < r_d;

    // Strip the tangential terms, invert the radial polynomial, re-evaluate them
    var a = p;
    var uv = vec2<f32>(0.0, 0.0);
    var m = r_d;
    var r_s = r_d;
    for (var i: i32 = 0; i < 3; i = i + 1) {
        r_s = length(a);
        m = insta360_solve_radial(r_s, m, m_max, k1, k2, k3);
        if (r_s > 1e-12) { uv = a * (m / r_s); } else { uv = vec2<f32>(0.0, 0.0); }
        let r2 = dot(uv, uv);
        a = p - vec2<f32>(
            2.0 * p1 * uv.x * uv.y + p2 * (r2 + 2.0 * uv.x * uv.x),
            2.0 * p2 * uv.x * uv.y + p1 * (r2 + 2.0 * uv.y * uv.y)
        );
    }

    // Large tangential terms leave that pixels off: Newton on the whole map finishes from here
    var e = insta360_plane(uv) - p;
    var err = max(abs(e.x), abs(e.y));
    let tol = 5e-7 * (1.0 + r_d);
    var exact_only = past_the_rim;
    for (var attempt: i32 = 0; attempt < 2; attempt = attempt + 1) {
        for (var it: i32 = 0; it < 8; it = it + 1) {
            if (!(err > tol)) { break; }
            let j = insta360_plane_jacobian(uv);
            let det = j.x * j.w - j.y * j.z;
            if (!(det > 0.0)) { break; }
            let step = vec2<f32>(j.w * e.x - j.y * e.y, j.x * e.y - j.z * e.x) / det;
            var lambda = 1.0;
            var moved = false;
            for (var b: i32 = 0; b < 4; b = b + 1) {
                let c = uv - lambda * step;
                if (dot(c, c) <= m_max * m_max) {
                    let ce = insta360_plane(c) - p;
                    let cerr = max(abs(ce.x), abs(ce.y));
                    if (cerr < err) {
                        uv = c;
                        e = ce;
                        err = cerr;
                        moved = true;
                        break;
                    }
                }
                lambda = lambda * 0.5;
            }
            if (!moved) { break; }
        }
        let jf = insta360_plane_jacobian(uv);
        if (jf.x * jf.w - jf.y * jf.z > 0.0) { break; }
        err = 1e30;
        if (attempt == 1) { break; }
        let uv0 = uv;
        var s = 1e-3;
        var onto = false;
        for (var r: i32 = 0; r < 8; r = r + 1) {
            let c = uv0 * (1.0 - s);
            let cj = insta360_plane_jacobian(c);
            if (cj.x * cj.w - cj.y * cj.z > 0.0) {
                uv = c;
                onto = true;
                break;
            }
            s = s * 2.0;
        }
        if (!onto) { break; }
        e = insta360_plane(uv) - p;
        err = max(abs(e.x), abs(e.y));
        exact_only = true;
    }

    // How far the map lands from the point is the test of whether there was a ray here at all
    var accept_err = 1e-4 * (1.0 + r_d);
    if (exact_only) { accept_err = 1e-6 * (1.0 + r_d); }
    if (!(err <= accept_err)) { return vec2<f32>(-99999.0, -99999.0); }

    // Unified sphere -> ray angle
    let rho2 = dot(uv, uv);
    let disc = 1.0 + (1.0 - xi * xi) * rho2;
    if (disc < 0.0) { return vec2<f32>(-99999.0, -99999.0); }
    let alpha = (xi + sqrt(disc)) / (rho2 + 1.0);
    let rho = sqrt(rho2);
    if (rho < 1e-12) { return vec2<f32>(0.0, 0.0); }
    return uv * (atan2(rho * alpha, alpha - xi) / rho);
}

// ---------------------------------------------------------------------------------------------
// Distortion model: GoPro native POLY (model id 10)
// Raw POLY radial coefficients r0..r6 live in params.k1.x..w and params.k2.x..z.
// ---------------------------------------------------------------------------------------------

fn gopro_poly_eval(p: f32) -> f32 {
    return params.k1.x + p * (params.k1.y + p * (params.k1.z + p * (params.k1.w + p * (params.k2.x + p * (params.k2.y + p * params.k2.z)))));
}

fn gopro_poly_deriv(p: f32) -> f32 {
    return params.k1.y + p * (2.0 * params.k1.z + p * (3.0 * params.k1.w + p * (4.0 * params.k2.x + p * (5.0 * params.k2.y + p * (6.0 * params.k2.z)))));
}

fn gopro_poly_invert(theta: f32) -> f32 {
    var p = (theta - params.k1.x) / params.k1.y;
    for (var i: i32 = 0; i < 10; i = i + 1) {
        let d = gopro_poly_deriv(p);
        if (abs(d) < 1e-12) { break; }
        let fix = (gopro_poly_eval(p) - theta) / d;
        p -= fix;
        if (abs(fix) < 1e-7) { break; }
    }
    return p;
}

fn gopro_undistort_point(pos: vec2<f32>) -> vec2<f32> {
    let r_norm = length(pos);
    // No POLY block: a pinhole, so the image radius is `tan theta`
    if (params.k1.y == 0.0) {
        if (r_norm < 1e-12) { return pos; }
        return pos * (atan(r_norm) / r_norm);
    }
    if (r_norm < 1e-9) { return pos; }
    let p = r_norm / params.k1.y;
    let theta = gopro_poly_eval(p);
    if (!(theta > 0.0 && theta < 3.14159265)) { return vec2<f32>(-99999.0, -99999.0); }
    return pos * (theta / r_norm);
}

fn gopro_distort_point(x: f32, y: f32, z: f32) -> vec2<f32> {
    // No POLY block: a pinhole, which has no image of a ray at or past 90 degrees
    if (params.k1.y == 0.0) {
        if (z > 1e-9) { return vec2<f32>(x, y) / z; }
        return vec2<f32>(x, y) * 1e9;
    }
    let pos = vec2<f32>(x, y);
    let r = length(pos);
    if (r < 1e-12) { return vec2<f32>(0.0, 0.0); }
    let theta = atan2(r, z);
    return pos * (params.k1.y * gopro_poly_invert(theta) / r);
}

// ---------------------------------------------------------------------------------------------
// Dynamic distortion model dispatch
// 0 = None, 1 = OpenCVFisheye, 2 = OpenCVStandard, 3 = Poly3, 4 = Poly5, 5 = PtLens,
// 6 = Insta360, 10 = GoPro.
// ---------------------------------------------------------------------------------------------

fn lens_distort_point(x: f32, y: f32, z: f32) -> vec2<f32> {
    let model = params.distortion_model;
    if (model == 1) { return fisheye_distort_point(x, y, z); }
    if (model == 2) { return standard_distort_point(x, y, z); }
    if (model == 3) { return poly3_distort_point(x, y, z); }
    if (model == 4) { return poly5_distort_point(x, y, z); }
    if (model == 5) { return ptlens_distort_point(x, y, z); }
    if (model == 6) { return insta360_distort_point(x, y, z); }
    if (model == 10) { return gopro_distort_point(x, y, z); }
    // None (0) / unsupported: rectilinear pinhole projection
    if (z > 1e-9) { return vec2<f32>(x / z, y / z); }
    return vec2<f32>(x, y) * 1e9;
}

fn lens_undistort_point(pos: vec2<f32>) -> vec2<f32> {
    let model = params.distortion_model;
    if (model == 1) { return fisheye_undistort_point(pos); }
    if (model == 2) { return standard_undistort_point(pos); }
    if (model == 3) { return poly3_undistort_point(pos); }
    if (model == 4) { return poly5_undistort_point(pos); }
    if (model == 5) { return ptlens_undistort_point(pos); }
    if (model == 6) { return insta360_undistort_point(pos); }
    if (model == 10) { return gopro_undistort_point(pos); }
    // None (0) / unsupported: pinhole -> angle vector
    let r = length(pos);
    if (r < 1e-12) { return pos; }
    return pos * (atan(r) / r);
}

// ---------------------------------------------------------------------------------------------
// Output projections
// The pipeline carries a ray as an angle vector: |.| is the angle from the axis in radians,
// the direction is the azimuth.
// 0 = rectilinear, 1 = stereographic, 2 = equidistant, 3 = equisolid, 4 = orthographic
// ---------------------------------------------------------------------------------------------

fn ray_unproject(n: vec2<f32>, proj: i32) -> vec2<f32> {
    let r = length(n);
    if (r < 1e-12) { return vec2<f32>(0.0, 0.0); }
    var theta = atan(r);
    if (proj == 1) { theta = 2.0 * atan(r * 0.5); }
    else if (proj == 2) { theta = r; }
    else if (proj == 3) { theta = 2.0 * asin(min(r * 0.5, 1.0)); }
    else if (proj == 4) { theta = asin(min(r, 1.0)); }
    return n * (theta / r);
}

fn ray_radius(theta: f32, proj: i32) -> f32 {
    if (proj == 1) { return 2.0 * tan(theta * 0.5); }
    if (proj == 2) { return theta; }
    if (proj == 3) { return 2.0 * sin(theta * 0.5); }
    if (proj == 4) { return sin(theta); }
    if (theta < 1.5707) { return tan(theta); }
    return 1e9;
}

fn ray_theta(r: f32, proj: i32) -> f32 {
    if (proj == 1) { return 2.0 * atan(r * 0.5); }
    if (proj == 2) { return r; }
    if (proj == 3) { return 2.0 * asin(min(r * 0.5, 1.0)); }
    if (proj == 4) { return asin(min(r, 1.0)); }
    return atan(r);
}

fn ray_to_dir(ray: vec2<f32>) -> vec3<f32> {
    let theta = length(ray);
    if (theta < 1e-12) { return vec3<f32>(ray.x, ray.y, 1.0); }
    return vec3<f32>(ray * (sin(theta) / theta), cos(theta));
}

// ---------------------------------------------------------------------------------------------
// Lens-correction blend (partial correction between source lens and output projection)
// ---------------------------------------------------------------------------------------------

fn blend_residual(theta: f32, u: vec2<f32>, t: f32, a: f32) -> f32 {
    var th = theta;
    if ((params.flags & 2048) != 0 && params.light_refraction_coefficient != 1.0 && params.light_refraction_coefficient > 0.0) {
        th = asin(clamp(sin(th) * params.light_refraction_coefficient, -1.0, 1.0));
    }
    let s = sin(th);
    let c = cos(th);
    let p = lens_distort_point(u.x * s, u.y * s, c);
    return (1.0 - a) * length(p) + a * ray_radius(theta, params.output_projection) - t;
}

fn blend_offset(ray: vec2<f32>, nb: vec2<f32>, a: f32) -> vec2<f32> {
    let theta = length(ray);
    if (theta < 1e-12) { return -nb; }
    let u = ray / theta;
    var th = theta;
    if ((params.flags & 2048) != 0 && params.light_refraction_coefficient != 1.0 && params.light_refraction_coefficient > 0.0) {
        th = asin(clamp(sin(th) * params.light_refraction_coefficient, -1.0, 1.0));
    }
    let s = sin(th);
    let c = cos(th);
    let p = lens_distort_point(u.x * s, u.y * s, c);
    return (1.0 - a) * p + a * u * ray_radius(theta, params.output_projection) - nb;
}

fn polish_blend(ray_in: vec2<f32>, nb: vec2<f32>, a: f32, cap: f32) -> vec2<f32> {
    var ray = ray_in;
    let tol = 1e-6 * (1.0 + length(nb));
    var e = blend_offset(ray, nb, a);
    var err = max(abs(e.x), abs(e.y));
    for (var it: i32 = 0; it < 4; it = it + 1) {
        if (!(err > tol)) { break; }
        // The differences step toward the axis, so they never reach past the end of the lens
        var hx = 1e-3;
        if (ray.x > 0.0) { hx = -1e-3; }
        var hy = 1e-3;
        if (ray.y > 0.0) { hy = -1e-3; }
        let ex = blend_offset(vec2<f32>(ray.x + hx, ray.y), nb, a);
        let ey = blend_offset(vec2<f32>(ray.x, ray.y + hy), nb, a);
        let jx = (ex - e) / hx;
        let jy = (ey - e) / hy;
        let det = jx.x * jy.y - jy.x * jx.y;
        if (!(det > 0.0)) { break; }
        let step = vec2<f32>(jy.y * e.x - jy.x * e.y, jx.x * e.y - jx.y * e.x) / det;
        var lambda = 1.0;
        var moved = false;
        for (var b: i32 = 0; b < 4; b = b + 1) {
            let c = ray - lambda * step;
            if (dot(c, c) <= cap * cap) {
                let ce = blend_offset(c, nb, a);
                let cerr = max(abs(ce.x), abs(ce.y));
                if (cerr < err) {
                    ray = c;
                    e = ce;
                    err = cerr;
                    moved = true;
                    break;
                }
            }
            lambda = lambda * 0.5;
        }
        if (!moved) { break; }
    }
    return ray;
}

// ---------------------------------------------------------------------------------------------
// 3D rotation + translation + lens re-distortion + IBIS shift/roll + focus breathing
// matrices layout per row (16 floats):
//   0..8  : 3x3 rotation matrix
//   9..13 : IBIS shift x, y, roll, offset x, y
//   14    : focus breathing magnification
//   15    : padding
// ---------------------------------------------------------------------------------------------

fn rotate_and_distort(ray: vec2<f32>, idx: u32) -> vec2<f32> {
    let d = ray_to_dir(ray);
    var p3x = (d.x * matrices[idx + 0u]) + (d.y * matrices[idx + 1u]) + (d.z * matrices[idx + 2u]) + params.translation3d.x;
    var p3y = (d.x * matrices[idx + 3u]) + (d.y * matrices[idx + 4u]) + (d.z * matrices[idx + 5u]) + params.translation3d.y;
    var p3w = (d.x * matrices[idx + 6u]) + (d.y * matrices[idx + 7u]) + (d.z * matrices[idx + 8u]) + params.translation3d.z;

    let rxy = length(vec2<f32>(p3x, p3y));
    // The ray's angle in the source camera: past the lens's own field it has no image at all
    let theta = atan2(rxy, p3w);
    if (params.field_limit > 0.0 && theta > params.field_limit) {
        return vec2<f32>(-99999.0, -99999.0);
    }

    // Refraction (underwater): Snell's law on the angle itself, exact for any field
    if ((params.flags & 2048) != 0 && params.light_refraction_coefficient != 1.0 && params.light_refraction_coefficient > 0.0 && rxy > 1e-12) {
        let sin_d = sin(theta) * params.light_refraction_coefficient;
        if (sin_d >= 1.0 || p3w <= 0.0) { return vec2<f32>(-99999.0, -99999.0); }
        let theta_d = asin(sin_d);
        let s = sin(theta_d) / rxy;
        p3x *= s;
        p3y *= s;
        p3w = cos(theta_d);
    }

    var uv = lens_distort_point(p3x, p3y, p3w);
    // Focus breathing: this row's magnification of the source image
    if (matrices[idx + 14u] > 0.0) { uv *= matrices[idx + 14u]; }
    uv *= params.f;

    if ((params.flags & 256) != 0 && (matrices[idx + 9u] != 0.0 || matrices[idx + 10u] != 0.0 || matrices[idx + 11u] != 0.0 || matrices[idx + 12u] != 0.0 || matrices[idx + 13u] != 0.0)) {
        // The camera applies the sensor roll before the sensor/lens shift, so undo the shift
        // first and then the roll.
        let ang_rad = matrices[idx + 11u];
        let cos_a = cos(-ang_rad);
        let sin_a = sin(-ang_rad);
        let shifted = vec2<f32>(uv.x - matrices[idx + 9u] + matrices[idx + 12u], uv.y - matrices[idx + 10u] + matrices[idx + 13u]);
        uv = vec2<f32>(
            cos_a * shifted.x - sin_a * shifted.y,
            sin_a * shifted.x + cos_a * shifted.y
        );
    }

    uv += params.c;

    if (params.input_horizontal_stretch > 0.001) { uv.x /= params.input_horizontal_stretch; }
    if (params.input_vertical_stretch > 0.001) { uv.y /= params.input_vertical_stretch; }

    return uv;
}

// ---------------------------------------------------------------------------------------------
// Output pixel -> source pixel coordinate
// ---------------------------------------------------------------------------------------------

fn undistort_coord(position: vec2<f32>) -> vec2<f32> {
    var out_pos = position;
    if ((params.flags & 64) != 0) { // HAS_OUTPUT_RECT
        out_pos = vec2<f32>(
            map_coord(position.x, f32(params.output_rect.x), f32(params.output_rect.x + params.output_rect.z), 0.0, f32(params.output_width)),
            map_coord(position.y, f32(params.output_rect.y), f32(params.output_rect.y + params.output_rect.w), 0.0, f32(params.output_height))
        );
    }
    out_pos += params.translation2d;

    // Output pixel -> ray. A ray of angle theta lands at `(1-a)*R(theta) + a*P(theta)` of the
    // output plane: where the source lens images it, mixed with where the output projection
    // wants it. Both maps rise with theta, so the mix does too and the root is bracketed by
    // the angles the two projections would each have given on their own.
    var stretch = 1.0;
    if (params.input_horizontal_stretch > 0.01) { stretch = 1.0 / params.input_horizontal_stretch; }
    let out_c = vec2<f32>(f32(params.output_width) / 2.0, f32(params.output_height) / 2.0);
    let out_f = params.f * stretch / max(params.fov, 1e-4);
    let a = params.lens_correction_amount;
    let n_raw = (out_pos - out_c) / out_f;
    let n = n_raw;
    var ray = ray_unproject(n_raw, params.output_projection);

    if (a < 1.0) {
        let nb = n * (1.0 - a) + n_raw * a;
        let t = length(nb);
        if (t > 1e-9) {
            let u = nb / t;
            let lo = length(ray);
            let src = lens_undistort_point(n);
            let has_src = src.x > -99998.0;
            if (!has_src && !(params.field_limit > 0.0)) { return vec2<f32>(-99999.0, -99999.0); }
            let refr = (params.flags & 2048) != 0 && params.light_refraction_coefficient != 1.0 && params.light_refraction_coefficient > 0.0;
            var hi = params.field_limit;
            if (has_src) { hi = length(src); }
            if (refr) {
                hi = asin(clamp(sin(min(hi, 1.5707963)) / params.light_refraction_coefficient, -1.0, 1.0));
            }
            var edge = !has_src;
            if (a > 0.0) { hi = min(hi, ray_theta(t / a, params.output_projection)); }

            if (a <= 0.0) {
                if (!has_src) { return vec2<f32>(-99999.0, -99999.0); }
                // Exactly the source lens's own ray, tangential terms and all
                ray = src;
                if (refr) {
                    let th = length(src);
                    if (th > 1e-12) {
                        ray = src * (asin(clamp(sin(min(th, 1.5707963)) / params.light_refraction_coefficient, -1.0, 1.0)) / th);
                    }
                }
            } else {
                var l = min(lo, hi);
                var h = max(lo, hi);
                var cap = 3.1415927;
                if (params.field_limit > 0.0) { cap = params.field_limit; }
                if (refr) {
                    cap = asin(clamp(sin(min(cap, 1.5707963)) / params.light_refraction_coefficient, -1.0, 1.0));
                }
                if (h > cap) { h = cap; l = min(l, cap); edge = true; }
                var gl = blend_residual(l, u, t, a);
                var gh = blend_residual(h, u, t, a);
                var theta = h;
                if (gh < 0.0) {
                    if (edge) { return vec2<f32>(-99999.0, -99999.0); }
                } else {
                    // The projection's own angle overshoots: bracket from the axis where residual is -t
                    if (gl >= 0.0) { l = 0.0; gl = -t; }
                    // Regula falsi, Illinois variant
                    var side: i32 = 0;
                    for (var i: i32 = 0; i < 6; i = i + 1) {
                        let d = gh - gl;
                        if (abs(d) > 1e-12) {
                            theta = clamp(l - gl * (h - l) / d, l, h);
                        } else {
                            theta = 0.5 * (l + h);
                        }
                        let gt = blend_residual(theta, u, t, a);
                        if (gt < 0.0) {
                            l = theta;
                            gl = gt;
                            if (side == -1) { gh *= 0.5; }
                            side = -1;
                        } else {
                            h = theta;
                            gh = gt;
                            if (side == 1) { gl *= 0.5; }
                            side = 1;
                        }
                    }
                }
                // The source lens's own ray is off its radius by the tangential terms; that
                // offset belongs to the source leg, so it fades out with it.
                var dir = u;
                if (has_src) {
                    let sl = length(src);
                    let nl = length(n);
                    if (sl > 1e-12 && nl > 1e-12) {
                        let dd = u + (1.0 - a) * (src / sl - n / nl);
                        let dl = length(dd);
                        if (dl > 1e-12) { dir = dd / dl; }
                    }
                }
                ray = dir * theta;
                // Non-radial lenses (OpenCV Standard, Insta360) need the 2D Newton polish
                if (params.distortion_model == 2 || params.distortion_model == 6) {
                    ray = polish_blend(ray, nb, a, cap);
                }
            }
        }
    }

    // Per-row rolling shutter matrix selection
    let horizontal_rs = (params.flags & 16) != 0; // HORIZONTAL_RS
    let mcount = max(1, params.matrix_count);
    let rs_limit = select(params.height, params.width, horizontal_rs);
    let rs_coord = select(out_pos.y, out_pos.x, horizontal_rs);
    var sy = u32(min(max(i32(round(rs_coord)), 0), rs_limit));
    if (mcount > 1) {
        // Middle matrix lookup determines where this ray actually landed in the source
        let mid_idx = u32((mcount / 2) * 16);
        let uv_mid = rotate_and_distort(ray, mid_idx);
        if (uv_mid.x > -99998.0) {
            let rs_mid = select(uv_mid.y, uv_mid.x, horizontal_rs);
            sy = u32(min(max(i32(round(rs_mid)), 0), rs_limit));
        }
    }
    let idx = min(sy, u32(mcount - 1)) * 16u;
    var uv = rotate_and_distort(ray, idx);
    // No picture for this ray: it stays background, untouched by rotation / edge modes
    if (uv.x <= -99998.0) { return uv; }

    var frame_size = vec2<f32>(f32(params.width), f32(params.height));
    if (params.input_rotation != 0.0) {
        let rotation = params.input_rotation * (3.14159265359 / 180.0);
        let size = frame_size;
        frame_size = abs(round(rotate_point(size, rotation, vec2<f32>(0.0, 0.0), vec2<f32>(0.0, 0.0))));
        uv = rotate_point(uv, rotation, size / 2.0, frame_size / 2.0);
    }

    // `uv` is in the input frame now, turned by the input rotation, so its edges are those
    // of `frame_size`.
    let width_f = frame_size.x;
    let height_f = frame_size.y;
    if (params.background_mode == 1) { // edge repeat
        uv = max(vec2<f32>(3.0, 3.0), min(vec2<f32>(width_f - 3.0, height_f - 3.0), uv));
    } else if (params.background_mode == 2) { // edge mirror
        let rx = round(uv.x);
        let ry = round(uv.y);
        let width3 = width_f - 3.0;
        let height3 = height_f - 3.0;
        if (rx > width3) { uv.x = width3 - (rx - width3); }
        if (rx < 3.0) { uv.x = 3.0 + width_f - (width3 + rx); }
        if (ry > height3) { uv.y = height3 - (ry - height3); }
        if (ry < 3.0) { uv.y = 3.0 + height_f - (height3 + ry); }
    }

    if ((params.flags & 32) != 0 && params.background_mode != 3) { // HAS_SOURCE_RECT
        uv = vec2<f32>(
            map_coord(uv.x, 0.0, frame_size.x, f32(params.source_rect.x), f32(params.source_rect.x + params.source_rect.z)),
            map_coord(uv.y, 0.0, frame_size.y, f32(params.source_rect.y), f32(params.source_rect.y + params.source_rect.w))
        );
    }

    return uv;
}

// ---------------------------------------------------------------------------------------------
// Export / Texture2D sampling (bilinear, or Catmull-Rom bicubic when interpolation > 8)
// ---------------------------------------------------------------------------------------------

// Catmull-Rom cubic filter kernel (a = -0.5), used for the optional high-quality export path.
fn catmull_rom_weight(x: f32) -> f32 {
    let ax = abs(x);
    if (ax <= 1.0) {
        return (1.5 * ax - 2.5) * ax * ax + 1.0;
    }
    if (ax < 2.0) {
        return ((-0.5 * ax + 2.5) * ax - 4.0) * ax + 2.0;
    }
    return 0.0;
}

fn sample_source_bicubic(uv: vec2<f32>) -> vec4<f32> {
    let tdims_u = textureDimensions(input_tex, 0);
    let tdims = vec2<i32>(i32(tdims_u.x), i32(tdims_u.y));
    let dims_f = vec2<f32>(f32(tdims_u.x), f32(tdims_u.y));
    let max_xy = vec2<i32>(max(0, tdims.x - 1), max(0, tdims.y - 1));
    let base = vec2<i32>(i32(floor(uv.x)), i32(floor(uv.y)));
    let f = uv - vec2<f32>(f32(base.x), f32(base.y));
    var sum = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    var wsum = 0.0;
    for (var j: i32 = -1; j <= 2; j = j + 1) {
        let wy = catmull_rom_weight(f.y - f32(j));
        for (var i: i32 = -1; i <= 2; i = i + 1) {
            let wx = catmull_rom_weight(f.x - f32(i));
            let w = wx * wy;
            let c = clamp(vec2<i32>(base.x + i, base.y + j), vec2<i32>(0, 0), max_xy);
            sum += textureLoad(input_tex, c, 0) * w;
            wsum += w;
        }
    }
    if (abs(wsum) > 1e-6) {
        return sum / wsum;
    }
    let uv_norm = (uv + vec2<f32>(0.5, 0.5)) / dims_f;
    return textureSampleLevel(input_tex, input_sampler, uv_norm, 0.0);
}

// Source pixel coordinates use pixel centres on whole coordinates (0 .. width-1), matching the
// CPU / OpenCL kernels and the upstream textureLoad path. Normalized texture coordinates place
// pixel i's centre at (i + 0.5) / size.
fn sample_source_px(uv: vec2<f32>) -> vec4<f32> {
    if (params.interpolation > 8) {
        return sample_source_bicubic(uv);
    }
    let dims = vec2<f32>(f32(max(1, params.width)), f32(max(1, params.height)));
    let uv_norm = (uv + vec2<f32>(0.5, 0.5)) / dims;
    return textureSampleLevel(input_tex, input_sampler, uv_norm, 0.0);
}

fn raw_sample(uv_norm: vec2<f32>) -> vec4<f32> {
    let clamped = clamp(uv_norm, vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0));
    return textureSampleLevel(input_tex, input_sampler, clamped, 0.0);
}

fn source_bounds() -> vec4<f32> {
    var x = f32(params.source_rect.x);
    var y = f32(params.source_rect.y);
    var w = f32(params.source_rect.z);
    var h = f32(params.source_rect.w);
    if (w <= 0.0 || h <= 0.0) {
        x = 0.0;
        y = 0.0;
        w = f32(params.width);
        h = f32(params.height);
    }
    return vec4<f32>(x, y, w, h);
}

fn apply_safe_area(pix_in: vec4<f32>, p: vec2<f32>) -> vec4<f32> {
    let rect = params.safe_area_rect;
    // Crisp 1px neutral frame along the safe-area border.
    let on_vertical_edge = (abs(p.x - rect.x) <= 0.5 || abs(p.x - rect.z) <= 0.5) &&
                           p.y >= rect.y - 0.5 && p.y <= rect.w + 0.5;
    let on_horizontal_edge = (abs(p.y - rect.y) <= 0.5 || abs(p.y - rect.w) <= 0.5) &&
                             p.x >= rect.x - 0.5 && p.x <= rect.z + 0.5;
    if (on_vertical_edge || on_horizontal_edge) {
        return vec4<f32>(0.78, 0.78, 0.78, pix_in.a);
    }
    let in_safe = p.x >= rect.x && p.x <= rect.z && p.y >= rect.y && p.y <= rect.w;
    if (!in_safe) {
        return vec4<f32>(pix_in.r * 0.5, pix_in.g * 0.5, pix_in.b * 0.5, pix_in.a);
    }
    return pix_in;
}

fn render_stabilized(position: vec2<f32>) -> vec4<f32> {
    let bg = params.background * params.max_pixel_value;

    if ((params.flags & 4) != 0) { // FILL_WITH_BACKGROUND
        return bg;
    }

    var out_pos = position;
    if ((params.flags & 64) != 0) { // HAS_OUTPUT_RECT
        out_pos = vec2<f32>(
            map_coord(position.x, f32(params.output_rect.x), f32(params.output_rect.x + params.output_rect.z), 0.0, f32(params.output_width)),
            map_coord(position.y, f32(params.output_rect.y), f32(params.output_rect.y + params.output_rect.w), 0.0, f32(params.output_height))
        );
    }
    let p = out_pos;
    if (out_pos.x < 0.0 || out_pos.y < 0.0 || out_pos.x > f32(params.output_width) || out_pos.y > f32(params.output_height)) {
        return bg;
    }

    let uv = undistort_coord(position);
    var pixel = bg;
    if (uv.x > -99998.0) {
        if (params.background_mode == 3) { // margin with feather
            var frame_size = vec2<f32>(f32(params.width), f32(params.height));
            if (params.input_rotation != 0.0) {
                let rotation = params.input_rotation * (3.14159265359 / 180.0);
                let size = frame_size;
                frame_size = abs(round(rotate_point(size, rotation, vec2<f32>(0.0, 0.0), vec2<f32>(0.0, 0.0))));
            }
            let widthf = frame_size.x - 1.0;
            let heightf = frame_size.y - 1.0;
            let feather = max(0.0001, params.background_margin_feather * (f32(params.height) - 1.0));
            var uv_margin = uv;
            var pt2 = uv;
            var alpha = 1.0;
            if ((uv_margin.x > widthf - feather) || (uv_margin.x < feather) || (uv_margin.y > heightf - feather) || (uv_margin.y < feather)) {
                alpha = max(0.0, min(1.0, min(min(widthf - uv_margin.x, heightf - uv_margin.y), min(uv_margin.x, uv_margin.y)) / feather));
                // Pulled towards the middle of that span, so the margin is the same on both sides
                pt2 /= vec2<f32>(widthf, heightf);
                pt2 = ((pt2 - 0.5) * (1.0 - params.background_margin)) + 0.5;
                pt2 *= vec2<f32>(widthf, heightf);
            }
            if ((params.flags & 32) != 0) { // HAS_SOURCE_RECT
                uv_margin = vec2<f32>(
                    map_coord(uv_margin.x, 0.0, frame_size.x, f32(params.source_rect.x), f32(params.source_rect.x + params.source_rect.z)),
                    map_coord(uv_margin.y, 0.0, frame_size.y, f32(params.source_rect.y), f32(params.source_rect.y + params.source_rect.w))
                );
                pt2 = vec2<f32>(
                    map_coord(pt2.x, 0.0, frame_size.x, f32(params.source_rect.x), f32(params.source_rect.x + params.source_rect.z)),
                    map_coord(pt2.y, 0.0, frame_size.y, f32(params.source_rect.y), f32(params.source_rect.y + params.source_rect.w))
                );
            }
            let c1 = sample_source_px(uv_margin);
            let c2 = sample_source_px(pt2);
            pixel = c1 * alpha + c2 * (1.0 - alpha);
        } else {
            var keep = true;
            if (params.background_mode == 0) { // solid background outside of the source frame
                let bounds = source_bounds();
                if (uv.x < bounds.x || uv.y < bounds.y || uv.x > bounds.x + bounds.z - 1.0 || uv.y > bounds.y + bounds.w - 1.0) {
                    keep = false;
                }
            }
            if (keep) {
                pixel = sample_source_px(uv);
            }
        }
    }

    if (overlay.show_safe_area == 1u) {
        pixel = apply_safe_area(pixel, p);
    }
    return pixel;
}

// ---------------------------------------------------------------------------------------------
// Entry points: fullscreen triangle (3 vertices, no vertex buffer)
// ---------------------------------------------------------------------------------------------

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
    var positions = array<vec2<f32>, 3>(
        vec2<f32>(-1.0, -1.0),
        vec2<f32>( 3.0, -1.0),
        vec2<f32>(-1.0,  3.0),
    );
    return vec4<f32>(positions[vid], 0.0, 1.0);
}

@fragment
fn fs_main(@builtin(position) frag_pos: vec4<f32>) -> @location(0) vec4<f32> {
    let out_w = max(1.0, f32(params.output_width));
    let out_h = max(1.0, f32(params.output_height));
    let frag_norm_x = frag_pos.x / out_w;
    // Raw source mapping covers the whole output viewport
    let raw_uv = vec2<f32>(frag_pos.x / out_w, frag_pos.y / out_h);

    if (overlay.bypass == 1u) {
        return raw_sample(raw_uv);
    }

    if (overlay.split_ratio >= 0.0) {
        // Crisp 1px neutral hairline seam at the split position
        let split_col = i32(floor(overlay.split_ratio * out_w));
        let frag_col = i32(floor(frag_pos.x));
        if (split_col >= 0 && split_col < params.output_width && frag_col == split_col) {
            return vec4<f32>(0.78, 0.78, 0.78, 1.0);
        }
        if (frag_norm_x < overlay.split_ratio) {
            return raw_sample(raw_uv);
        }
    }

    // Fragment centres are at +0.5; the kernel takes output pixel coordinates with centres on
    // whole numbers (0 .. output_width-1), matching the CPU / OpenCL kernels.
    return render_stabilized(frag_pos.xy - vec2<f32>(0.5, 0.5));
}
