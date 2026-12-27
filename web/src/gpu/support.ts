// SPDX-License-Identifier: GPL-3.0-or-later
import type { WebGpuSupportReport } from '../contracts/gpu';

export interface WebGpuAcquisition {
  report: WebGpuSupportReport;
  adapter: GPUAdapter | null;
  device: GPUDevice | null;
}

export function detectWebCodecsSupport(): boolean {
  if (typeof globalThis === 'undefined') return false;
  const scope = globalThis as { VideoEncoder?: unknown; VideoDecoder?: unknown };
  return typeof scope.VideoEncoder === 'function' && typeof scope.VideoDecoder === 'function';
}

export function detectFileSystemAccessSupport(): boolean {
  return typeof window !== 'undefined' && 'showSaveFilePicker' in window;
}

export function baseSupportReport(): WebGpuSupportReport {
  return {
    supported: false,
    hasAdapter: false,
    adapterName: null,
    supportsExternalTexture: false,
    supportsWebCodecs: detectWebCodecsSupport(),
    supportsFileSystemAccess: detectFileSystemAccessSupport(),
  };
}

function describeError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

export type WebGpuAdapterPreference = 'high-performance' | 'low-power' | 'fallback';

export function adapterOptionsForPreference(
  preference: WebGpuAdapterPreference = 'high-performance'
): GPURequestAdapterOptions {
  if (preference === 'fallback') {
    return { forceFallbackAdapter: true };
  }
  return { powerPreference: preference };
}

function formatAdapterName(adapter: GPUAdapter): string {
  const info = adapter.info;
  if (!info) return 'WebGPU Adapter';
  if (info.description && info.description.trim()) return info.description.trim();
  const parts = [info.vendor, info.architecture, info.device]
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : 'WebGPU Adapter';
}

/**
 * Requests a WebGPU adapter and device for the chosen preference, returning them together with a
 * capability report. Never throws: failures are reported in `report.reason` with `device === null`.
 */
export async function requestWebGpuDevice(
  preference: WebGpuAdapterPreference = 'high-performance'
): Promise<WebGpuAcquisition> {
  const base = baseSupportReport();
  const gpu = typeof navigator !== 'undefined' ? navigator.gpu : undefined;
  if (!gpu || typeof gpu.requestAdapter !== 'function') {
    return {
      report: {
        ...base,
        reason: 'WebGPU is not available in this browser (navigator.gpu is missing).',
      },
      adapter: null,
      device: null,
    };
  }

  let adapter: GPUAdapter | null = null;
  try {
    adapter = await gpu.requestAdapter(adapterOptionsForPreference(preference));
  } catch (error) {
    return {
      report: { ...base, reason: `Failed to request a WebGPU adapter: ${describeError(error)}` },
      adapter: null,
      device: null,
    };
  }

  if (!adapter) {
    return {
      report: { ...base, reason: 'No WebGPU adapter is available on this device.' },
      adapter: null,
      device: null,
    };
  }

  const adapterName = formatAdapterName(adapter);

  let device: GPUDevice | null = null;
  try {
    device = await adapter.requestDevice();
  } catch (error) {
    return {
      report: {
        ...base,
        hasAdapter: true,
        adapterName,
        reason: `Failed to create a WebGPU device: ${describeError(error)}`,
      },
      adapter,
      device: null,
    };
  }

  const supportsExternalTexture = typeof device.importExternalTexture === 'function';
  const report: WebGpuSupportReport = {
    supported: supportsExternalTexture,
    hasAdapter: true,
    adapterName,
    supportsExternalTexture,
    supportsWebCodecs: base.supportsWebCodecs,
    supportsFileSystemAccess: base.supportsFileSystemAccess,
  };
  if (!supportsExternalTexture) {
    report.reason = 'WebGPU external texture import is not available on this device.';
  }
  return { report, adapter, device };
}

/**
 * Capability probe for the UI readiness badge. Safe to call anywhere: never throws when WebGPU
 * is unavailable. Releases its temporary adapter/device before resolving.
 */
export async function checkWebGpuSupport(): Promise<WebGpuSupportReport> {
  try {
    const acquisition = await requestWebGpuDevice();
    acquisition.device?.destroy();
    return acquisition.report;
  } catch (error) {
    return { ...baseSupportReport(), reason: describeError(error) };
  }
}

export interface WebGpuRenderingDevice {
  id: WebGpuAdapterPreference;
  label: string;
  adapterName: string;
  isFallback: boolean;
}

/**
 * Enumerates available WebGPU adapters (high-performance, low-power, and fallback) live from
 * `navigator.gpu.requestAdapter` for the "Device for rendering" selector in Export Settings.
 */
export async function listWebGpuRenderingDevices(): Promise<WebGpuRenderingDevice[]> {
  const gpu = typeof navigator !== 'undefined' ? navigator.gpu : undefined;
  if (!gpu || typeof gpu.requestAdapter !== 'function') return [];

  const probes: Array<{ id: WebGpuAdapterPreference; tag: string }> = [
    { id: 'high-performance', tag: 'High performance' },
    { id: 'low-power', tag: 'Low power' },
    { id: 'fallback', tag: 'Software fallback' },
  ];

  const seenNames = new Set<string>();
  const devices: WebGpuRenderingDevice[] = [];

  for (const probe of probes) {
    try {
      const adapter = await gpu.requestAdapter(adapterOptionsForPreference(probe.id));
      if (!adapter) continue;
      const adapterName = formatAdapterName(adapter);
      const isFallback = Boolean((adapter as GPUAdapter & { isFallbackAdapter?: boolean }).isFallbackAdapter) || probe.id === 'fallback';
      const dedupeKey = `${adapterName.toLowerCase()}::${isFallback ? 'sw' : 'hw'}`;
      if (seenNames.has(dedupeKey)) continue;
      seenNames.add(dedupeKey);
      devices.push({
        id: probe.id,
        label: `${adapterName} (${probe.tag})`,
        adapterName,
        isFallback,
      });
    } catch {
      /* ignore unavailable adapter mode */
    }
  }

  return devices;
}
