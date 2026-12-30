// SPDX-License-Identifier: GPL-3.0-or-later

/** The wasm-bindgen engine surface exposed by `crates/gyroflux-wasm`. */
export interface WasmGyroEngineHandle {
  load_lens_profiles_json?(json: string): unknown;
  load_telemetry_from_file(
    file: File,
    width: number,
    height: number,
    fps: number,
    durationMs: number,
    frameCount: number,
    codec: string
  ): unknown;
  load_external_gyro_from_file(file: File): unknown;
  load_custom_lens_profile_json?(jsonStr: string): unknown;
  clear_lens_profile?(): unknown;
  search_lens_profiles(query: string): unknown;
  select_lens_profile(identifier: string): unknown;
  update_params(patchJson: string): unknown;
  compute_frame_uniforms(timestampMs: number, outW: number, outH: number): unknown;
  export_gyroflow_project_json(): unknown;
  begin_auto_sync?(settingsJson: string, trimStartMs: number, trimEndMs: number): string;
  feed_auto_sync_frame?(
    frameNo: number,
    timestampUs: number,
    width: number,
    height: number,
    luma: Uint8Array
  ): void;
  finish_auto_sync?(): string;
  clear_sync_points?(): void;
  set_sync_point_offset?(timestampMs: number, offsetMs: number): void;
  get_o4_diagnostics?(): unknown;
  begin_optical_correction?(
    tracked_w: number,
    tracked_h: number,
    trim_start_ms: number,
    trim_end_ms: number
  ): void;
  feed_optical_pair?(
    frame_a: number,
    ts_a_ms: number,
    frame_b: number,
    ts_b_ms: number,
    ids: Uint32Array,
    coords: Float32Array
  ): void;
  finish_optical_correction?(strength: number, per_frame: boolean): unknown;
  update_optical_correction?(enabled: boolean, strength: number, per_frame: boolean): unknown;
  clear_optical_correction?(): unknown;
  get_optical_correction_info?(): unknown;
  free?(): void;
}

export interface WasmModule {
  default: (moduleOrPath?: unknown) => Promise<unknown> | unknown;
  init_panic_hook?: () => void;
  GyrofluxWasmEngine: new () => WasmGyroEngineHandle;
}

const WASM_RELATIVE_PATH = '../wasm-pkg/gyroflux_wasm.js';

// Eager glob resolves to an empty object while `web/src/wasm-pkg/` has not been generated yet and
// becomes a bundled static import as soon as wasm-pack output lands. Avoids static-resolution
// failures in `tsc`/Vite and keeps the worker bundle free of un-analyzable dynamic imports.
const wasmModules = import.meta.glob('../wasm-pkg/*.js', { eager: true }) as Record<
  string,
  unknown
>;

function findStaticModule(): unknown {
  for (const [path, moduleValue] of Object.entries(wasmModules)) {
    if (path.replace(/\\/g, '/').endsWith('/gyroflux_wasm.js')) {
      return moduleValue;
    }
  }
  return null;
}

const REQUIRED_ENGINE_METHODS = [
  'load_telemetry_from_file',
  'load_external_gyro_from_file',
  'search_lens_profiles',
  'select_lens_profile',
  'update_params',
  'compute_frame_uniforms',
  'export_gyroflow_project_json',
] as const;

/**
 * Loads the wasm-pack `--target web` glue module. Throws with a descriptive message when the
 * package has not been built or the browser refuses to load it; callers fall back to
 * `MockGyroEngine` so the app never crashes.
 */
export async function loadWasmModule(): Promise<WasmModule> {
  let rawModule = findStaticModule();
  if (!rawModule) {
    // Runtime-only fallback for dev servers where `wasm-pkg` appeared after the worker module
    // was transformed. Kept behind Function() so bundlers do not rewrite the specifier.
    const wasmPath = WASM_RELATIVE_PATH;
    try {
      const dynamicImport = new Function(
        'specifier',
        'return import(specifier);'
      ) as (specifier: string) => Promise<unknown>;
      rawModule = await dynamicImport(wasmPath);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Unable to load "${WASM_RELATIVE_PATH}": ${detail}`);
    }
  }

  if (typeof rawModule !== 'object' || rawModule === null) {
    throw new Error('The gyroflux WASM module did not export a module object.');
  }

  const candidate = rawModule as Record<string, unknown>;
  const defaultExport =
    typeof candidate.default === 'function'
      ? candidate.default
      : typeof candidate.Init === 'function'
        ? candidate.Init
        : null;
  if (defaultExport === null || typeof candidate.GyrofluxWasmEngine !== 'function') {
    throw new Error(
      'The gyroflux WASM module is missing its init function or GyrofluxWasmEngine class.'
    );
  }

  return {
    ...candidate,
    default: defaultExport as WasmModule['default'],
    GyrofluxWasmEngine: candidate.GyrofluxWasmEngine as WasmModule['GyrofluxWasmEngine'],
  } as WasmModule;
}

/** Verifies that a constructed WASM engine exposes the expected RPC surface. */
export function assertWasmEngineSurface(engine: unknown): asserts engine is WasmGyroEngineHandle {
  if (typeof engine !== 'object' || engine === null) {
    throw new Error('The gyroflux WASM engine instance is not an object.');
  }
  const record = engine as Record<string, unknown>;
  for (const method of REQUIRED_ENGINE_METHODS) {
    if (typeof record[method] !== 'function') {
      throw new Error(`The gyroflux WASM engine does not implement "${method}".`);
    }
  }
}
