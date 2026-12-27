# Gyroflux Web

Gyroflux Web is a 100% client-side browser port of [Gyroflow](https://github.com/gyroflow/gyroflow)
for video stabilization using embedded or external gyroscope telemetry. Video files are
never uploaded: demuxing, gyro math, GPU undistortion, preview, and H.264/HEVC export all
run locally on the visitor's machine.

- **License:** GPL-3.0-or-later (see `LICENSE` and `NOTICE`)
- **Stack:** React 19 + Vite + TypeScript + Tailwind CSS v4, Rust compiled to WebAssembly,
  Browser WebGPU (`navigator.gpu`), and WebCodecs
- **Deployment:** Static assets only (Cloudflare Workers Static Assets / Pages, `wrangler.jsonc`), **$0 GPU server cost**

---

## Architecture (Zero-Upload Local Pipeline)

```text
Local MP4/MOV (never leaves the device)
  │
  ├─► Chunked File.slice() reader ──► Web Worker + Rust WASM (gyroflux-wasm)
  │                                      • telemetry-parser (DJI O4/O3, GoPro, Insta360, Sony, .bbl)
  │                                      • DJI O4 I469D gyro spike scrubber
  │                                      • lens profile matching + quaternion smoothing
  │                                      • per-frame KernelParams + rolling-shutter matrices
  │
  ├─► <video> + requestVideoFrameCallback ──► device.importExternalTexture()
  │       └─► WebGPU pipeline (undistort.wgsl port) ──► 60 fps live <canvas>
  │
  └─► Export: WebCodecs VideoDecoder → WebGPU stabilize offscreen
          → WebCodecs VideoEncoder (H.264/HEVC) → streaming MP4 muxer
          → showSaveFilePicker() direct-to-disk (Blob download fallback)
```

### Key components

| Layer | Location | Responsibility |
|---|---|---|
| Rust WASM engine | `crates/gyroflux-wasm/` + `src/core/` (upstream) | Chunked telemetry parsing, gyro integration/smoothing, lens database, `KernelParams` packing, O4 spike scrubbing |
| WebGPU renderer | `web/src/gpu/` | Port of `src/core/gpu/wgpu_undistort.wgsl`, preview and offscreen export passes |
| Media pipeline | `web/src/media/` | Local file probe, `rVFC` frame-accurate player, MP4 demux, WebCodecs export and muxing |
| UI | `web/src/components/`, `web/src/styles/` | Frosted-glass 3-column shell, inspector panels, split compare viewport, 60 fps gyro/trim canvas timeline |
| Lens profile bundle | `scripts/pack_lens_profiles.py` → `web/public/lens_profiles.json` | Curated subset of the official Gyroflow lens profile DB for instant browser startup |

The WASM build excludes desktop-only/optional heavy features (`use-burn`, `use-opencv`,
`use-opencl`, Qt/QML); pixel processing uses the browser's native WebGPU instead of
`wgpu`/`ash` inside WASM. Large clips are read through `File.slice()` chunks so multi-GB
DJI O4 files never need to be loaded into memory at once.

---

## Local Development

### Prerequisites

- Rust toolchain with the `wasm32-unknown-unknown` target and [`wasm-pack`](https://rustwasm.github.io/wasm-pack/)
- Node.js 20+ and npm
- Python 3.12+ (only needed to regenerate the lens profile JSON; no pip packages required)
- A WebGPU + WebCodecs capable Chromium-based browser for full preview/export

### Commands

```powershell
# 1. Regenerate the curated lens profile bundle (pure stdlib Python)
python scripts/pack_lens_profiles.py

# 2. Build the Rust WASM engine
wasm-pack build crates/gyroflux-wasm --target web

# 3. Install dependencies and start the Vite dev server
cd web
npm install
npm run dev        # http://localhost:5173 (COOP/COEP headers configured in vite.config.ts)
```

Useful checks:

```powershell
# Rust WASM unit tests
cargo test -p gyroflux-wasm

# Web unit tests / typecheck / production build
cd web
npm test
npm run typecheck
npm run build
```

### Lens Profile Bundle

`scripts/pack_lens_profiles.py` decodes `resources/camera_presets/profiles.cbor.gz`
(gzip-compressed CBOR array of `[key, profile]` pairs, matching
`src/core/lens_profile_database.rs`) with a small self-contained CBOR decoder and writes
`web/public/lens_profiles.json` (~293 curated profiles, ~596 KB raw / ~67 KB gzipped).

Each entry contains:

- `identifier` — exact database key (or profile identifier when present)
- `displayName`, `cameraBrand`, `cameraModel`, `lensModel`, `aspectRatio`, `isOfficial`
- `profile` — the full raw Gyroflow lens profile JSON object, loadable directly by
  `gyroflow_core::LensProfile::load_from_json_value` in Rust WASM

The selection prioritizes DJI O4/O4 Lite/Avata/Action/Pocket profiles, GoPro HERO 9–13
(16:9, 8:7, 4:3 incl. Wide/Linear/Max modes), Insta360 GO 2/3S, Ace/Ace Pro and ONE RS,
Sony FX3/FX30/A7S III/ZV-E1, and popular Caddx/Walksnail/RunCam FPV cameras.

---

## DJI O4 `I469D` Gyro Spike Scrubber

Some DJI O4-family recordings contain single-axis, high-frequency gyro impulse spikes
(~1.5–4° jumps followed by a ~12 s exponential pull-back decay, known as the `I469D`
artifact). Instead of waiting on slow optical-flow correction, Gyroflux includes a native
Rust filter in `gyroflux-wasm` (run inside the Web Worker, typically <20 ms):

- Detects impulse spikes per axis and their decay tails directly in raw gyro samples.
- Reports detected spike timestamps (`VideoSummary.o4SpikesDetected`,
  `GyroChartData.spikeTimestampsMs`) so the 3-axis gyro chart can draw amber `O4 SPIKES`
  markers.
- When **O4 I469D Spike Scrub** is enabled in the *Motion & DJI O4* panel, cleanly
  interpolates/scrubs the spikes before quaternion integration so smoothing and horizon
  lock stay stable.
- External telemetry is also supported: drop a Betaflight `.bbl` / `.gcsv` / JSON file in
  the same panel to override embedded gyro.

---

## Keyboard Shortcuts

Global transport shortcuts are ignored while focus is inside an input, textarea, select,
or contentEditable control.

| Key | Action |
|---|---|
| `Space` | Play / pause |
| `←` / `→` | Step back / forward 1 frame |
| `Shift` + `←` / `→` | Step back / forward 10 frames |
| `J` | Step backward 1 frame |
| `K` | Pause |
| `L` | Play, or increase speed (0.25× → 0.5× → 1× → 2×) while playing |
| `I` / `O` | Set trim In / Out at playhead |
| `S` | Toggle Before / After split compare |
| Hold `\` | Instant raw (bypass stabilization) preview |
| Drag split handle (or `←` / `→` while focused) | Move the Before/After wipe |

Gyro timeline: click or drag to scrub the playhead, `Ctrl`/`⌘` + scroll to zoom the
time axis, `Shift` + scroll to pan.

---

## Static Deployment (Cloudflare, Zero Server Cost)

The production build is a static SPA in `web/dist`. `wrangler.jsonc` serves it through
Cloudflare Workers Static Assets with SPA fallback:

```jsonc
{
  "name": "gyroflux",
  "compatibility_date": "2026-12-01",
  "assets": {
    "directory": "./web/dist",
    "not_found_handling": "single-page-application"
  }
}
```

Build and deploy:

```powershell
cd web
npm ci
npm run build
cd ..
npx wrangler deploy
```

Alternatively, deploy `web/dist` to Cloudflare Pages (build command
`npm --prefix web ci && npm --prefix web run build`, output directory `web/dist`).
`web/public/_headers` sets `Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: credentialless` for cross-origin isolation. There is no
backend, upload endpoint, or GPU server; video bytes remain on the user's device.

---

## License & Attribution

Gyroflux Web is a fork of Gyroflow and is licensed under **GPL-3.0-or-later**. Upstream
Gyroflow copyright notices (including Adrian <adrian.eddy@gmail.com>, Elvin Chen, and
other contributors) and section 7 additional permissions are preserved in `LICENSE` and
`NOTICE`. All original Gyroflow source files retain their `SPDX-License-Identifier:
GPL-3.0-or-later` headers and copyright lines.
