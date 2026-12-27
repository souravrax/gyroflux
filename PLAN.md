# Gyroflux Web — Architecture & Parallel Multi-Agent Execution Plan

> **Fork of:** [`gyroflow/gyroflow`](https://github.com/gyroflow/gyroflow) (`upstream`)
> **Repository:** `souravrax/gyroflux`
> **License:** GPL-3.0-or-later (preserving all upstream Gyroflow copyright notices and license terms; replacing trademarks/branding with original Gyroflux assets)
> **Target:** **100% Client-Side Modern Web App** (`React + Vite + TypeScript + Tailwind v4` + `Rust WASM` + `Browser WebGPU` + `WebCodecs`), deployable statically on Cloudflare Pages for **\$0 GPU server cost**

---

## 1. Vision & Design Goals

**Gyroflux** brings Gyroflow’s pure-Rust stabilization engine to the browser with **zero installs and zero file uploads**—all video decoding, gyro math, GPU stabilization, and 4K MP4 encoding run locally on the visitor’s own hardware.

### Visual & UX Targets (Modern Glass Web UI)
1. **Ultra-Modern Translucent Dark Glass UI:** Floating frosted-glass panels (`backdrop-blur`, subtle 1px hairline borders, deep obsidian canvas behind the video so colors stay accurate, electric cyan/indigo flux accents, crisp monospace `tabular-nums` readouts, smooth micro-interactions) + optional Light Glass mode.
2. **Custom Frameless Floating Header:** Compact 48 px translucent top bar with the original **Gyroflux** emblem, active clip pill (resolution / FPS / camera badge), 1-click Stabilization Bypass toggle, and primary Export button.
3. **Drop-and-Stabilize Workflow:** Drag any MP4/MOV onto the page (zero upload, instant local read via `File.slice()`), auto-match lens profile, live 60fps WebGPU preview with draggable **Before / After split wipe**, 60fps 3-axis gyro waveform + trim timeline, and local hardware-accelerated MP4 export.
4. **First-Class DJI O4 / O4 Pro Support:** Built-in **10 ms native Rust `I469D` gyro spike scrubber** (fixes 2026 DJI O4 "Gyrogate" impulse spikes + 12s drift tails right in WASM without waiting minutes for full-video optical tracking) + optional **Betaflight `.bbl`** Blackbox drag-and-drop.
5. **Lean, Fast Core:** Explicitly **excludes** `use-burn` (AI Optical Flow / 50+ patched `burn`/`cubecl`/`cubek` crates), `use-opencv` (C++ OpenCV), Qt/QML, and `ffmpeg-next` from the WASM build—yielding a compact ~1–2 MB `.wasm` bundle.

---

## 2. Codebase Ground Truth (Verified in This Repo)

Key discoveries from inspecting `src/core/`:
* **`src/core/gpu/wgpu_undistort.wgsl` (896 lines):** Already a pure **WGSL** shader implementing Gyroflow’s exact `KernelParams` uniform struct, lens distortion models, rolling-shutter per-row rotation matrices, and high-quality interpolation!
* **Why we split Rust WASM (math) + Browser WebGPU (pixels):**
  * `src/core/gpu/wgpu.rs` uses native `pollster::block_on` and desktop `wgpu` adapters that cannot block on the browser main thread.
  * By running **pure-CPU math in Rust WASM** (`telemetry-parser` + `gyroflow-core` quaternion integration, smoothing, horizon lock, dynamic zoom, lens DB → emits `KernelParams` + per-row `matrices` `Float32Array`) and executing **Gyroflow’s WGSL shader directly on Browser WebGPU (`navigator.gpu`)** with `device.importExternalTexture({ source: videoOrFrame })`, we get **true zero-copy 60fps 4K preview** and **zero `wgpu`/`ash`/`libloading` inside WASM**!
* **Large File Safety (Multi-GB DJI O4 Clips):**
  * Never call `file.arrayBuffer()` on a 4 GB MP4!
  * Parse telemetry in WASM via a **chunked JS `File.slice()` reader** (reads only the MP4 box headers + ~2–10 MB telemetry track).
  * Stream exported MP4 bytes straight to disk via the **File System Access API (`showSaveFilePicker`)**, falling back to `Blob` download for smaller clips/browsers without it.
* **`src/core/Cargo.toml` WASM Gating Needed in Phase 0:**
  * `use-burn`, `use-opencv`, `use-opencl` are already optional (`default = []`).
  * Native-only unconditional deps (`wgpu`, `ash`, `libloading`, `app_dirs2`, `whoami`, `pollster`, `stabilize_spirv`) and `std::fs` paths in `src/core/filesystem/mod.rs` only need clean `#[cfg(not(target_arch = "wasm32"))]` gating—leaving desktop/upstream builds 100% intact.

---

## 3. Target Repository Layout & Data Flow

```text
gyroflux/
├── Cargo.toml                      # Workspace root (keeps upstream [patch] & desktop intact)
├── src/
│   ├── core/                       # UPSTREAM gyroflow-core (minimal wasm32 cfg-gates only)
│   └── ...                         # UPSTREAM Qt/QML files (untouched)
├── crates/
│   └── gyroflux-wasm/              # Agent 1: wasm-bindgen pure-Rust math, telemetry & O4 scrubber
├── web/                            # React + Vite + TypeScript + Tailwind v4 web app
│   ├── package.json
│   ├── vite.config.ts              # vite-plugin-wasm + COOP/COEP dev headers
│   ├── index.html
│   ├── public/                     # Static favicon, lens_profiles_bundle.json
│   └── src/
│       ├── contracts/              # Phase 0 LOCKED TS interfaces + MockEngine (DO NOT EDIT in Phase 1)
│       ├── worker/                 # Phase 2: Web Worker hosting gyroflux-wasm
│       ├── gpu/                    # Agent 2: Browser WebGPU pipeline + ported wgpu_undistort.wgsl
│       ├── media/                  # Agent 3: Chunked MP4 reader, rVFC playback, WebCodecs 4K export
│       ├── styles/                 # Agent 4: Tailwind v4 glass theme tokens & animations
│       ├── assets/                 # Agent 4: Original Gyroflux SVG logo, icons, favicon
│       └── components/
│           ├── layout/             # Agent 4: Floating glass header, responsive 3-column shell
│           ├── panels/             # Agent 4: Left (Info/Lens/Motion+O4) & Right (Stab/Horizon/Export)
│           ├── controls/           # Agent 4: Precision drag sliders, toggles, searchable dropdowns
│           ├── viewport/           # Agent 5: WebGPU canvas host, split wipe, safe-area overlay
│           ├── timeline/           # Agent 5: Transport bar, keyboard shortcuts, trim handles
│           └── charts/             # Agent 5: 60fps Canvas 3-axis gyro waveform (X/Y/Z raw+smooth)
├── wrangler.jsonc                  # Static Cloudflare Pages / Workers Assets config
└── PLAN.md                         # This plan
```

### Runtime Architecture (Zero-Upload Local Pipeline)

```text
Local MP4 / MOV (stays on user's machine)
  │
  ├──► [Chunked File.slice()] ──► [Web Worker: gyroflux-wasm]
  │                                  • telemetry-parser (DJI O4, GoPro, Insta360, Sony, .bbl)
  │                                  • DJI O4 I469D spike/drift scrubber (o4fix algorithm)
  │                                  • LensProfileDatabase matching + quaternion smoothing
  │                                  • Per-timestamp KernelParams + rolling-shutter matrices
  │
  ├──► [Preview: <video> + requestVideoFrameCallback]
  │       └──► device.importExternalTexture() ──► [WebGPU: wgpu_undistort.wgsl] ──► 60fps <canvas>
  │
  └──► [Export: mediabunny / mp4box.js + WebCodecs VideoDecoder]
          └──► [WebGPU Stabilize Offscreen] ──► [WebCodecs VideoEncoder (HW H.264/HEVC)]
                  └──► [Streaming MP4 Muxer] ──► showSaveFilePicker() directly to disk
```

---

## 4. Shared Contracts (`web/src/contracts/`) — Phase 0 Deliverable

Before spawning parallel agents, the **Coordinator** MUST create `web/src/contracts/` with locked TypeScript types and a `MockGyroEngine` so UI, WebGPU, and Media agents compile and run independently from minute 1.

```ts
// web/src/contracts/types.ts (locked Phase 0 contract)

export interface VideoSummary {
  filename: string;
  sizeBytes: number;
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  frameCount: number;
  codec: string;
  cameraModel: string | null;
  hasEmbeddedGyro: boolean;
  suspectedO4I469d: boolean;
  o4SpikesDetected: number;
}

export interface StabilizationParams {
  enabled: boolean;
  smoothingMethod: 'default' | 'plain3d' | 'fixed' | 'per_axis';
  smoothness: number;             // 0.0 .. 1.0
  fov: number;                    // 0.3 .. 2.0
  lensCorrectionAmount: number;   // 0.0 .. 1.0
  adaptiveZoom: number;           // seconds (0 = off/static)
  zoomingMethod: 'dynamic' | 'static' | 'disabled';
  horizonLockEnabled: boolean;
  horizonLockAmount: number;      // 0 .. 100 (%)
  horizonRollDeg: number;         // -180 .. 180
  frameReadoutTimeMs: number;     // rolling shutter ms
  o4GyroScrubEnabled: boolean;    // 10ms Rust I469D impulse+drift filter
  backgroundMode: 'solid' | 'repeat' | 'mirror';
}

export interface FrameUniformPacket {
  /** Packed KernelParams matching wgpu_undistort.wgsl layout (bytes) */
  kernelParamsBuffer: ArrayBuffer;
  /** Packed rolling-shutter matrices (matrix_count * 14 floats) */
  matrices: Float32Array;
  matrixCount: number;
  /** Optional distortion mesh LUT */
  meshData?: Float32Array;
}

export interface GyroChartData {
  timestampsMs: Float64Array;
  rawX: Float32Array; rawY: Float32Array; rawZ: Float32Array;
  smoothX: Float32Array; smoothY: Float32Array; smoothZ: Float32Array;
  spikeTimestampsMs: Float64Array; // highlighted red ticks for O4 I469D spikes
  syncOffsetsMs: Array<{ timestampMs: number; offsetMs: number }>;
}

export interface LensProfileSummary {
  identifier: string;
  displayName: string;
  cameraBrand: string;
  cameraModel: string;
  lensModel: string;
  aspectRatio: string;
  isOfficial: boolean;
}

export interface ExportOptions {
  codec: 'avc' | 'hevc';
  width: number;
  height: number;
  bitrateMbps: number;
  includeAudio: boolean;
  trimStartMs: number;
  trimEndMs: number;
}

export interface ExportProgress {
  frame: number;
  totalFrames: number;
  percent: number;
  fps: number;
  etaSeconds: number;
  stage: 'preparing' | 'encoding' | 'muxing' | 'done' | 'cancelled' | 'error';
  error?: string;
}

export interface GyroEngineApi {
  init(): Promise<void>;
  loadTelemetryFromFile(file: File): Promise<VideoSummary>;
  loadExternalGyroFile(file: File): Promise<void>; // .bbl / .gcsv / .json
  searchLensProfiles(query: string): Promise<LensProfileSummary[]>;
  selectLensProfile(identifier: string): Promise<void>;
  updateParams(patch: Partial<StabilizationParams>): Promise<{
    params: StabilizationParams;
    chart: GyroChartData;
  }>;
  computeFrameUniforms(timestampMs: number, outW: number, outH: number): Promise<FrameUniformPacket>;
  exportGyroflowProjectJson(): Promise<string>;
}
```

---

## 5. Phase-by-Phase Execution Plan

### Phase 0 — Coordinator Setup (Sequential, ~45–60 min)
**Owner:** Coordinator agent (MUST finish before Phase 1 fan-out)

1. **Minimal `wasm32` Readiness Check in `src/core/`:**
   * Gate desktop-only dependencies in `src/core/Cargo.toml` under `[target.'cfg(not(target_arch = "wasm32"))'.dependencies]` (`wgpu`, `ash`, `libloading`, `app_dirs2`, `whoami`, `pollster`, `stabilize_spirv`, `ocl*`, `opencv`, `burn*`).
   * Keep `default = []` (no `use-burn`, no `use-opencv`, no `use-opencl`).
   * Add `crates/gyroflux-wasm` (`crate-type = ["cdylib", "rlib"]`) with `wasm-bindgen`, `js-sys`, `serde-wasm-bindgen`, `console_error_panic_hook`.
   * Verify `cargo check -p gyroflux-wasm --target wasm32-unknown-unknown` passes green (note: stub/gate `std::fs` calls in `src/core/filesystem` for `wasm32`).
2. **Scaffold `web/` (React 19 + Vite + TypeScript + Tailwind v4):**
   * Configure `vite.config.ts` with `vite-plugin-wasm`, `vite-plugin-top-level-await`, and clean path aliases (`@/`).
   * Create `web/src/contracts/` with locked TypeScript interfaces (`types.ts`, `gpu.ts`, `media.ts`) + `mockEngine.ts` (synthetic 3-axis gyro curves with simulated O4 `I469D` spikes so every UI agent can develop & test visually right away).
   * Verify `cd web && npm install && npm run build` passes green.
3. **Commit Phase 0 Baseline:** All 5 Phase 1 agents work concurrently off this green baseline.

---

### Phase 1 — Parallel Multi-Agent Fan-Out (5 Agents Simultaneously)

> **Strict Ownership Rule:** Each agent ONLY modifies files inside its owned paths. Nobody edits `web/src/contracts/` or root config files unilaterally during Phase 1.

| Agent | Exclusive Owned Paths | Focus |
|---|---|---|
| **Agent 1: `wasm-engine`** | `crates/gyroflux-wasm/**` *(+ any `#[cfg(target_arch = "wasm32")]` tweaks in `src/core/`)* | Pure-Rust WASM telemetry parser, lens DB, quaternion math, `KernelParams` packer, O4 `I469D` spike scrubber |
| **Agent 2: `webgpu-renderer`** | `web/src/gpu/**` | Browser WebGPU pipeline porting `wgpu_undistort.wgsl`, zero-copy `importExternalTexture`, split-wipe & overlays |
| **Agent 3: `webcodecs-media`** | `web/src/media/**` | Chunked `File.slice()` MP4 reader, `rVFC` preview sync, WebCodecs HW 4K export + streaming disk muxer |
| **Agent 4: `ui-shell-panels`** | `web/src/styles/**`, `web/src/assets/**`, `web/src/components/{layout,panels,controls}/**` | Modern frosted-glass React UI, Gyroflux brand SVG/icon, Left & Right inspector panels, Export drawer |
| **Agent 5: `ui-viewport-timeline`** | `web/src/components/{viewport,timeline,charts}/**` | WebGPU canvas viewport host, draggable Before/After split compare, transport bar, 60fps Canvas gyro chart & trim timeline |

---

#### Agent 1 — `wasm-engine` (`crates/gyroflux-wasm/**`)
**Deliverables:**
* **Chunked Reader Bridge:** Implement `std::io::Read + std::io::Seek` backed by JS `File.slice()` / `FileReaderSync` (inside Web Worker!) so `telemetry-parser` reads metadata from multi-GB DJI O4 / GoPro / Sony / Insta360 MP4s using <20 MB RAM.
* **Core Stabilization Wrapper:** Wrap `gyroflow_core::StabilizationManager` (pure CPU math path), expose:
  * `load_telemetry(...)` → returns `VideoSummary` + auto-matched lens profile.
  * `load_external_gyro(...)` → supports Betaflight `.bbl` / `.gcsv` / Gyroflow JSON.
  * `search_lens_profiles(query)` & `select_lens_profile(id)` using a compact bundled lens profile index JSON (generated at build time from `resources/camera_presets/`).
  * `recompute(params)` → returns downsampled `GyroChartData` (`Float32Array` zero-copy views!).
  * `compute_frame_uniforms(timestamp_ms, out_w, out_h)` → packs exact `KernelParams` bytes + rolling-shutter `matrices` `Float32Array` matching `src/core/gpu/wgpu_undistort.wgsl` byte layout!
* **Native Rust DJI O4 `I469D` Scrubber:** Detect single-axis high-frequency impulse spikes (~1.5–4° jumps followed by ~12s exponential pull-back decay) in raw gyro samples, expose `spikeTimestampsMs` for UI highlighting, and cleanly scrub/interpolate them when `o4GyroScrubEnabled` is on (<20 ms execution in WASM!).
* **Tests:** `cargo test -p gyroflux-wasm` covering `KernelParams` struct alignment (`bytemuck` size/offset assertions matching WGSL), O4 spike detection/scrubbing on synthetic `I469D` signal, and `wasm-pack build --target web` green build.

---

#### Agent 2 — `webgpu-renderer` (`web/src/gpu/**`)
**Deliverables:**
* **WGSL Shader Port (`undistort.wgsl`):** Adapt `src/core/gpu/wgpu_undistort.wgsl` for Browser WebGPU (`texture_external` binding for zero-copy preview + `texture_2d<f32>` binding for WebCodecs `VideoFrame` offscreen export, exact `KernelParams` uniform struct + `array<vec4<f32>>` / storage buffer for rolling-shutter matrices, distortion models: OpenCV Fisheye, OpenCV Standard, Poly3/5, DJI/GoPro rectilinear).
* **`WebGpuStabilizer` Class (`web/src/gpu/stabilizer.ts`):**
  * Initializes `navigator.gpu` adapter/device with graceful capability report (`checkWebGpuSupport()`).
  * `renderPreviewFrame(videoSource: HTMLVideoElement | VideoFrame, uniforms: FrameUniformPacket, options: { splitRatio: number | null; showSafeArea: boolean; bypass: boolean })`: renders straight to the onscreen `<canvas>` at 60fps via `device.importExternalTexture`.
  * `renderExportFrame(inputFrame: VideoFrame, uniforms: FrameUniformPacket, outWidth: number, outHeight: number): Promise<VideoFrame>`: renders stabilized frame into an offscreen `GPUTexture` / `OffscreenCanvas` and returns a GPU-backed `VideoFrame` ready for `VideoEncoder`!
* **Tests / Demo:** `web/src/gpu/selftest.ts` validating WGSL shader compilation (`getCompilationInfo()` zero errors), uniform buffer alignment check against `KernelParams` byte offsets, and live synthetic checkerboard distortion test.

---

#### Agent 3 — `webcodecs-media` (`web/src/media/**`)
**Deliverables:**
* **Local Media Probe (`probe.ts`):** Extracts exact video metadata (`width`, `height`, `fps`, `durationMs`, `frameCount`, `codec`) cleanly from local `File` using `mediabunny` / `mp4box.js` + `<video>` fallback without reading the full file into memory.
* **Frame-Accurate Preview Controller (`player.ts`):** Wraps an off-DOM `HTMLVideoElement` using `requestVideoFrameCallback` (`rVFC`) for crisp timestamp sync, clean play/pause/seek/frame-step, and playback speed control (`0.25×`–`2×`), notifying the WebGPU viewport on every frame with exact media time.
* **Zero-Upload 4K Hardware Export Pipeline (`exporter.ts`):**
  * Demuxes source MP4 video (+ audio track if enabled) within `[trimStartMs, trimEndMs]` using `mediabunny` (or `mp4box.js` + `mp4-muxer`).
  * Decodes via WebCodecs `VideoDecoder` (`hardwareAcceleration: 'prefer-hardware'`).
  * For each decoded `VideoFrame`, calls `engine.computeFrameUniforms(ts)` → `gpu.renderExportFrame(frame, uniforms)` → `VideoEncoder` (`avc1` H.264 / `hvc1` HEVC) with proper backpressure (`encodeQueueSize` throttling so browser RAM stays flat!).
  * Streams encoded chunks directly to disk via `window.showSaveFilePicker()` (`FileSystemWritableFileStream`), with automatic `Blob` download fallback when File System Access API is unavailable.
  * Emits real-time `ExportProgress` (percent, encode FPS, ETA) and supports instant cancellation (`AbortSignal`).
* **Tests:** Unit tests for timestamp/trim math, codec config string builder (`avc1`/`hvc1` level selection for 1080p/4K), and backpressure queue logic.

---

#### Agent 4 — `ui-shell-panels` (`web/src/styles/**`, `web/src/assets/**`, `web/src/components/{layout,panels,controls}/**`)
**Deliverables:**
* **Original Gyroflux Branding (`web/src/assets/`):**
  * Sleek vector `gyroflux-logo.svg` & `favicon.svg` (modern geometric dual-axis gyroscope flux ring, cyan → indigo gradient, crisp at 16px and 512px).
  * Consistent minimal Lucide-style icons.
* **Modern Glass Design System (`web/src/styles/theme.css`):**
  * Obsidian translucent dark glass default + crisp frosted light mode, subtle ambient radial mesh glow behind the floating panels (never washing out the video canvas!), 1px glass borders, `Inter` + `JetBrains Mono` (`tabular-nums`).
* **Floating Header & Responsive 3-Column App Shell (`components/layout/`):**
  * 48 px floating glass header: Gyroflux emblem + wordmark, active clip pill, Quick **Stabilize On/Off** pill, Left/Right panel collapse buttons, Dark/Light toggle, primary glowing **Export** button.
  * Gorgeous empty-state **Drag-and-Drop Hero** ("Drop DJI O4, GoPro, or FPV MP4 — 100% local on your GPU, zero uploads") + "Try Sample Clip" button + browser WebGPU/WebCodecs readiness badge.
* **Reusable Precision Controls (`components/controls/`):**
  * Custom scrub-able glass slider (double-click reset, `Shift` fine-adjust, inline editable number readout), segmented controls, frosted accordion sections, searchable lens-profile combobox, toast notifications.
* **Left & Right Inspector Panels (`components/panels/`):**
  * **Left:** *Clip Info*, *Lens Profile* (instant search), *Motion & DJI O4 Fix* (shows embedded gyro status, detected `I469D` spike count badge + 1-click **O4 Gyro Scrub** toggle, load external `.bbl` button).
  * **Right:** *Stabilization* (algorithm, smoothness, FOV, lens correction %, rolling shutter ms, dynamic/static zoom), *Horizon Lock* (toggle, strength %, roll angle), *Export Drawer / Modal* (H.264 / HEVC, 1080p / 4K / Source, bitrate Mbps, audio toggle, live progress bar + FPS + ETA + Cancel).

---

#### Agent 5 — `ui-viewport-timeline` (`web/src/components/{viewport,timeline,charts}/**`)
**Deliverables:**
* **Interactive Viewport (`components/viewport/`):**
  * Hosts the WebGPU `<canvas>` inside a color-neutral `#090A0F` stage with automatic aspect-ratio fit, wheel zoom/pan inspect, and crisp rounded-glass framing.
  * Draggable **Before / After Split Compare** vertical glass handle (plus hold-`\` key for instant raw toggle).
  * Optional **Safe Area / Crop Overlay** toggle and subtle floating HUD pill (current FPS / resolution / bypass indicator).
* **Transport Bar & Hotkeys (`components/timeline/TransportBar.tsx`):**
  * Play/Pause (`Space`), Step Back/Forward (`←` / `→`), Reverse/Pause/Forward (`J` / `K` / `L`), Set Trim In/Out (`I` / `O`), Speed selector (`0.5×`, `1×`, `2×`), monospaced `MM:SS.mmm` timecode, Split Compare & Fullscreen buttons.
* **60fps High-DPI Canvas 3-Axis Gyro Waveform & Trim Timeline (`components/charts/GyroTimeline.tsx`):**
  * Renders directly on an HTML `<canvas>` (zero React re-renders during scrubbing!) with DPR scaling for Retina sharpness.
  * Draws **X (Pitch - Rose), Y (Roll - Emerald), Z (Yaw - Cyan)** raw (thin translucent) & smoothed (bright crisp) curves, plus **amber/red tick markers** wherever `o4SpikesDetected` flagged DJI O4 `I469D` glitches!
  * Axis toggles (`X`, `Y`, `Z`), horizontal zoom (`Cmd/Ctrl + Wheel` or pinch) & pan around cursor, draggable playhead scrubbing, and draggable **Trim In / Out** brackets with dimmed excluded regions.

---

### Phase 2 — Integration, Worker Wiring & Cloudflare Deployment
**Owner:** Coordinator (after Agents 1–5 finish Phase 1)

1. **Web Worker Bridge (`web/src/worker/engine.worker.ts`):**
   * Instantiate `gyroflux-wasm` inside a dedicated Web Worker (using `FileReaderSync` for zero-copy chunked MP4 telemetry parsing) so heavy recomputes never stutter the 60fps UI/WebGPU preview.
   * Wire `GyroEngineApi` + `WebGpuStabilizer` + `MediaPlayer` + `WebCodecsExporter` into `web/src/App.tsx`, replacing `MockGyroEngine`.
2. **Lens Profile Bundle Generation:**
   * Add a tiny build script (`scripts/pack_lens_profiles.py`) that bundles the top camera presets (DJI O4 Pro / O4 Lite / O4 Wide, DJI Action/Avata, GoPro Hero 8–13, Insta360, Sony, Caddx/Walksnail) into `web/public/lens_profiles.json` (~300 KB gzipped) for instant browser startup, with lazy on-demand fetch for the full catalog.
3. **End-to-End Browser Verification Checklist (Chrome & Safari on macOS):**
   * [ ] Drag-and-drop a real 4K DJI O4 Pro MP4 (including >1 GB file) — parses telemetry in <1 second with low RAM.
   * [ ] Auto-matches DJI O4 Pro lens profile and renders live 60fps WebGPU stabilized preview.
   * [ ] Dragging Smoothness / FOV / Horizon Lock / Split Compare updates preview smoothly at 60fps.
   * [ ] Toggling **O4 `I469D` Gyro Scrub** visibly removes impulse spikes on the 3-axis gyro chart and stabilizes cleanly.
   * [ ] Exporting 4K H.264/HEVC streams straight to disk via `showSaveFilePicker`, completes without RAM bloat, and outputs a valid playable MP4 with synced audio.
4. **Zero-Cost Static Deployment (`wrangler.jsonc` / Cloudflare Pages):**
   * Deploy `web/dist/` statically to Cloudflare Pages / Workers Static Assets (`npm run build` → `npx wrangler deploy` or GitHub auto-deploy), with `README_GYROFLUX.md` and GPLv3 `NOTICE`.

---

## 6. Rules for Parallel Agents (Read Before Starting)

1. **Strict directory isolation:** Only edit files inside your owned directory from the Phase 1 table. Need a contract change in `web/src/contracts/`? Request it from the Coordinator instead of editing it directly.
2. **Zero server uploads, zero full-file RAM loads:** Never upload user video files anywhere, and never call `file.arrayBuffer()` on whole video files—always use `File.slice()` chunking and streaming export.
3. **Keep 60fps rendering outside React state:** Never drive playhead animation frames or WebGPU renders through React `useState` ticks—use refs, imperative canvas/WebGPU loops, and throttled UI timecode updates (~15–30 Hz).
4. **No `use-burn`, no `use-opencv`, no Qt:** Keep `gyroflux-wasm` lean and pure Rust (`default-features = false`).
5. **Preserve GPLv3 headers & attribution:** Every new Rust/WGSL/TS file starts with `// SPDX-License-Identifier: GPL-3.0-or-later`.
6. **Verify independently before finishing:**
   * Rust agent: `cargo test -p gyroflux-wasm` + `wasm-pack build crates/gyroflux-wasm --target web`
   * Web agents: `cd web && npx tsc --noEmit && npm run build` (and visual verification against `MockGyroEngine`).
