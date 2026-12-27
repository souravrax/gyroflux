// SPDX-License-Identifier: GPL-3.0-or-later
import {
  KERNEL_PARAMS_BYTE_SIZE,
  MATRIX_STRIDE_FLOATS,
  type FrameUniformPacket,
} from '../contracts/types';
import type {
  PreviewRenderOptions,
  WebGpuStabilizerApi,
  WebGpuSupportReport,
} from '../contracts/gpu';
import previewShaderCode from './undistort_preview.wgsl?raw';
import tex2dShaderCode from './undistort_tex2d.wgsl?raw';
import {
  baseSupportReport,
  requestWebGpuDevice,
  type WebGpuAdapterPreference,
} from './support';
import { compileShaderModule } from './selftest';

/** OverlayParams uniform: split_ratio (f32), bypass (u32), show_safe_area (u32), padding (u32). */
const OVERLAY_PARAM_BYTE_SIZE = 16;
/** Minimum storage buffer size: one rolling-shutter row of 16 floats = 64 bytes. */
const MIN_MATRIX_FLOATS = MATRIX_STRIDE_FLOATS;
const SOURCE_TEXTURE_FORMAT: GPUTextureFormat = 'rgba8unorm';

interface SourceDimensions {
  width: number;
  height: number;
}

function getSourceDimensions(source: HTMLVideoElement | VideoFrame | ImageBitmap): SourceDimensions {
  if (typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement) {
    return { width: source.videoWidth, height: source.videoHeight };
  }
  if (typeof VideoFrame !== 'undefined' && source instanceof VideoFrame) {
    const width = source.displayWidth > 0 ? source.displayWidth : source.codedWidth;
    const height = source.displayHeight > 0 ? source.displayHeight : source.codedHeight;
    return { width, height };
  }
  if (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) {
    return { width: source.width, height: source.height };
  }
  // Duck-typed fallbacks (cross-realm objects or test doubles).
  const candidate = source as unknown as Record<string, unknown>;
  if (typeof candidate.videoWidth === 'number' && typeof candidate.videoHeight === 'number') {
    return { width: candidate.videoWidth, height: candidate.videoHeight };
  }
  if (typeof candidate.displayWidth === 'number' && typeof candidate.displayHeight === 'number' && candidate.displayWidth > 0) {
    return { width: candidate.displayWidth, height: candidate.displayHeight as number };
  }
  if (typeof candidate.codedWidth === 'number' && typeof candidate.codedHeight === 'number') {
    return { width: candidate.codedWidth, height: candidate.codedHeight };
  }
  if (typeof candidate.width === 'number' && typeof candidate.height === 'number') {
    return { width: candidate.width, height: candidate.height };
  }
  return { width: 0, height: 0 };
}

function isImageBitmapSource(source: HTMLVideoElement | VideoFrame | ImageBitmap): boolean {
  return typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap;
}

function clampDimension(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(1, Math.round(value));
}

export class WebGpuStabilizer implements WebGpuStabilizerApi {
  private device: GPUDevice | null = null;
  private context: GPUCanvasContext | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private canvasFormat: GPUTextureFormat = 'bgra8unorm';
  private initialized = false;
  private initToken = 0;
  private report: WebGpuSupportReport = baseSupportReport();
  private pendingResize: SourceDimensions | null = null;

  private paramsBuffer: GPUBuffer | null = null;
  private overlayBuffer: GPUBuffer | null = null;
  private matricesBuffer: GPUBuffer | null = null;
  private matricesCapacityFloats = 0;
  private matricesGeneration = 0;
  private matrixScratch = new Float32Array(MIN_MATRIX_FLOATS);
  private overlayScratch = new ArrayBuffer(OVERLAY_PARAM_BYTE_SIZE);
  private overlayView = new DataView(this.overlayScratch);

  private sampler: GPUSampler | null = null;
  private previewPipeline: GPURenderPipeline | null = null;
  private tex2dPipeline: GPURenderPipeline | null = null;
  private previewBindGroupLayout: GPUBindGroupLayout | null = null;
  private tex2dBindGroupLayout: GPUBindGroupLayout | null = null;

  // Reusable texture_2d target for copyExternalImageToTexture (preview fallback + export input).
  private sourceTexture: GPUTexture | null = null;
  private sourceTextureView: GPUTextureView | null = null;
  private sourceTextureWidth = 0;
  private sourceTextureHeight = 0;
  private sourceTextureVersion = 0;
  private tex2dBindGroup: GPUBindGroup | null = null;
  private tex2dBindGroupSourceVersion = -1;
  private tex2dBindGroupMatricesGeneration = -1;

  // Lazily created OffscreenCanvas + webgpu context for renderExportFrame().
  private exportCanvas: OffscreenCanvas | null = null;
  private exportContext: GPUCanvasContext | null = null;

  get isInitialized(): boolean {
    return this.initialized;
  }

  get supportReport(): WebGpuSupportReport {
    return this.report;
  }

  async init(
    canvas: HTMLCanvasElement,
    preference: WebGpuAdapterPreference = 'high-performance'
  ): Promise<WebGpuSupportReport> {
    this.dispose();
    const token = ++this.initToken;

    const acquisition = await requestWebGpuDevice(preference);
    if (token !== this.initToken) {
      acquisition.device?.destroy();
      throw new Error('WebGpuStabilizer initialization was cancelled.');
    }

    this.report = acquisition.report;
    const device = acquisition.device;
    if (!device) {
      throw new Error(acquisition.report.reason ?? 'WebGPU is not available on this device.');
    }

    const context = canvas.getContext('webgpu');
    if (!context) {
      device.destroy();
      throw new Error('Unable to acquire a WebGPU context from the canvas.');
    }
    const format = navigator.gpu.getPreferredCanvasFormat();

    this.device = device;
    this.canvas = canvas;
    this.context = context;
    this.canvasFormat = format;

    try {
      if (this.pendingResize) {
        canvas.width = this.pendingResize.width;
        canvas.height = this.pendingResize.height;
        this.pendingResize = null;
      }
      context.configure({ device, format, alphaMode: 'opaque' });

      const previewModule = await compileShaderModule(device, 'gyroflux-undistort-preview', previewShaderCode);
      if (token !== this.initToken) {
        throw new Error('WebGpuStabilizer initialization was cancelled.');
      }
      const tex2dModule = await compileShaderModule(device, 'gyroflux-undistort-tex2d', tex2dShaderCode);
      if (token !== this.initToken) {
        throw new Error('WebGpuStabilizer initialization was cancelled.');
      }

      const previewPipeline = device.createRenderPipeline({
        label: 'gyroflux-preview-pipeline',
        layout: 'auto',
        vertex: { module: previewModule, entryPoint: 'vs_main' },
        fragment: {
          module: previewModule,
          entryPoint: 'fs_main',
          targets: [{ format }],
        },
        primitive: { topology: 'triangle-list' },
      });

      const tex2dPipeline = device.createRenderPipeline({
        label: 'gyroflux-tex2d-pipeline',
        layout: 'auto',
        vertex: { module: tex2dModule, entryPoint: 'vs_main' },
        fragment: {
          module: tex2dModule,
          entryPoint: 'fs_main',
          targets: [{ format }],
        },
        primitive: { topology: 'triangle-list' },
      });

      const paramsBuffer = device.createBuffer({
        label: 'gyroflux-kernel-params',
        size: KERNEL_PARAMS_BYTE_SIZE,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const overlayBuffer = device.createBuffer({
        label: 'gyroflux-overlay-params',
        size: OVERLAY_PARAM_BYTE_SIZE,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const matricesBuffer = device.createBuffer({
        label: 'gyroflux-matrices',
        size: MIN_MATRIX_FLOATS * Float32Array.BYTES_PER_ELEMENT,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      const sampler = device.createSampler({
        label: 'gyroflux-linear-clamp-sampler',
        magFilter: 'linear',
        minFilter: 'linear',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
      });

      this.paramsBuffer = paramsBuffer;
      this.overlayBuffer = overlayBuffer;
      this.matricesBuffer = matricesBuffer;
      this.matricesCapacityFloats = MIN_MATRIX_FLOATS;
      this.matricesGeneration++;
      this.sampler = sampler;
      this.previewPipeline = previewPipeline;
      this.tex2dPipeline = tex2dPipeline;
      this.previewBindGroupLayout = previewPipeline.getBindGroupLayout(0);
      this.tex2dBindGroupLayout = tex2dPipeline.getBindGroupLayout(0);
      this.initialized = true;
      return this.report;
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  resize(width: number, height: number): void {
    const w = clampDimension(width);
    const h = clampDimension(height);
    if (this.canvas) {
      if (this.canvas.width !== w) this.canvas.width = w;
      if (this.canvas.height !== h) this.canvas.height = h;
      this.pendingResize = null;
    } else {
      this.pendingResize = { width: w, height: h };
    }
  }

  renderPreviewFrame(
    videoSource: HTMLVideoElement | VideoFrame | ImageBitmap,
    uniforms: FrameUniformPacket,
    options: PreviewRenderOptions
  ): void {
    const device = this.device;
    const context = this.context;
    const previewPipeline = this.previewPipeline;
    const previewLayout = this.previewBindGroupLayout;
    const tex2dPipeline = this.tex2dPipeline;
    const paramsBuffer = this.paramsBuffer;
    const overlayBuffer = this.overlayBuffer;
    const sampler = this.sampler;
    if (
      !this.initialized ||
      !device ||
      !context ||
      !previewPipeline ||
      !previewLayout ||
      !tex2dPipeline ||
      !paramsBuffer ||
      !overlayBuffer ||
      !this.matricesBuffer ||
      !sampler
    ) {
      throw new Error('WebGpuStabilizer is not initialized. Call init(canvas) first.');
    }

    const dims = getSourceDimensions(videoSource);
    if (dims.width <= 0 || dims.height <= 0) {
      // Source frame is not ready yet (metadata loading or no decoded frame).
      return;
    }

    this.uploadUniforms(device, uniforms);
    this.uploadOverlay(device, options);

    // Zero-copy path: importExternalTexture() for HTMLVideoElement and VideoFrame.
    let externalTexture: GPUExternalTexture | null = null;
    if (!isImageBitmapSource(videoSource)) {
      try {
        externalTexture = device.importExternalTexture({
          source: videoSource as HTMLVideoElement | VideoFrame,
        });
      } catch {
        externalTexture = null;
      }
    }

    if (externalTexture) {
      const matricesBuffer = this.matricesBuffer;
      if (!matricesBuffer) return;
      const bindGroup = device.createBindGroup({
        label: 'gyroflux-preview-bind-group',
        layout: previewLayout,
        entries: [
          { binding: 0, resource: { buffer: paramsBuffer } },
          { binding: 1, resource: { buffer: matricesBuffer } },
          { binding: 2, resource: { buffer: overlayBuffer } },
          { binding: 3, resource: externalTexture },
          { binding: 4, resource: sampler },
        ],
      });
      const targetView = context.getCurrentTexture().createView({ label: 'gyroflux-preview-target' });
      this.renderPass(device, previewPipeline, bindGroup, targetView);
      return;
    }

    // Fallback: copy into a texture_2d and render with the tex2d pipeline.
    try {
      const sourceTexture = this.ensureSourceTexture(device, dims.width, dims.height);
      device.queue.copyExternalImageToTexture(
        { source: videoSource, flipY: false },
        { texture: sourceTexture },
        [dims.width, dims.height]
      );
      const bindGroup = this.getTex2dBindGroup(device);
      if (!bindGroup) return;
      const targetView = context.getCurrentTexture().createView({ label: 'gyroflux-preview-fallback-target' });
      this.renderPass(device, tex2dPipeline, bindGroup, targetView);
    } catch {
      // The source has no decodable frame yet (e.g. video seeking); skip this tick gracefully.
      return;
    }
  }

  async renderExportFrame(
    inputFrame: VideoFrame,
    uniforms: FrameUniformPacket,
    outWidth: number,
    outHeight: number
  ): Promise<VideoFrame> {
    const device = this.device;
    const tex2dPipeline = this.tex2dPipeline;
    if (!this.initialized || !device || !tex2dPipeline) {
      throw new Error('WebGpuStabilizer is not initialized. Call init(canvas) first.');
    }

    const width = clampDimension(outWidth);
    const height = clampDimension(outHeight);
    const dims = getSourceDimensions(inputFrame);
    if (dims.width <= 0 || dims.height <= 0) {
      throw new Error('renderExportFrame received a VideoFrame with zero dimensions.');
    }

    this.uploadUniforms(device, uniforms);
    // Export always renders bypass=false, split disabled, safe-area overlay off.
    this.uploadOverlay(device, null);

    const sourceTexture = this.ensureSourceTexture(device, dims.width, dims.height);
    device.queue.copyExternalImageToTexture(
      { source: inputFrame, flipY: false },
      { texture: sourceTexture },
      [dims.width, dims.height]
    );

    const bindGroup = this.getTex2dBindGroup(device);
    if (!bindGroup) {
      throw new Error('Failed to create the tex2d bind group for export.');
    }

    const exportContext = this.ensureExportContext(device, width, height);
    const targetView = exportContext.getCurrentTexture().createView({ label: 'gyroflux-export-target' });
    this.renderPass(device, tex2dPipeline, bindGroup, targetView);

    // Wait for the submitted GPU work so the offscreen canvas holds the finished frame before
    // snapshotting it into a VideoFrame.
    await device.queue.onSubmittedWorkDone();
    if (!this.initialized || this.device !== device || !this.exportCanvas) {
      throw new Error('WebGpuStabilizer was disposed while rendering an export frame.');
    }

    const init: VideoFrameInit = { timestamp: inputFrame.timestamp };
    if (typeof inputFrame.duration === 'number') {
      init.duration = inputFrame.duration;
    }
    return new VideoFrame(this.exportCanvas, init);
  }

  dispose(): void {
    this.initToken++;
    this.initialized = false;

    try {
      this.context?.unconfigure();
    } catch {
      // Ignore teardown failures on an already-lost device.
    }
    try {
      this.exportContext?.unconfigure();
    } catch {
      // Ignore teardown failures on an already-lost device.
    }

    this.paramsBuffer?.destroy();
    this.overlayBuffer?.destroy();
    this.matricesBuffer?.destroy();
    this.sourceTexture?.destroy();
    this.device?.destroy();

    this.device = null;
    this.context = null;
    this.canvas = null;
    this.paramsBuffer = null;
    this.overlayBuffer = null;
    this.matricesBuffer = null;
    this.matricesCapacityFloats = 0;
    this.matrixScratch = new Float32Array(MIN_MATRIX_FLOATS);
    this.sampler = null;
    this.previewPipeline = null;
    this.tex2dPipeline = null;
    this.previewBindGroupLayout = null;
    this.tex2dBindGroupLayout = null;
    this.sourceTexture = null;
    this.sourceTextureView = null;
    this.sourceTextureWidth = 0;
    this.sourceTextureHeight = 0;
    this.tex2dBindGroup = null;
    this.tex2dBindGroupSourceVersion = -1;
    this.tex2dBindGroupMatricesGeneration = -1;
    this.exportCanvas = null;
    this.exportContext = null;
  }

  // -------------------------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------------------------

  private uploadUniforms(device: GPUDevice, uniforms: FrameUniformPacket): void {
    const paramsBuffer = this.paramsBuffer;
    const overlayBuffer = this.overlayBuffer;
    if (!paramsBuffer || !overlayBuffer) {
      throw new Error('WebGpuStabilizer is not initialized. Call init(canvas) first.');
    }

    const kernelBuffer = uniforms.kernelParamsBuffer;
    if (!(kernelBuffer instanceof ArrayBuffer) || kernelBuffer.byteLength < KERNEL_PARAMS_BYTE_SIZE) {
      throw new Error(
        `uniforms.kernelParamsBuffer must be an ArrayBuffer of at least ${KERNEL_PARAMS_BYTE_SIZE} bytes.`
      );
    }
    device.queue.writeBuffer(
      paramsBuffer,
      0,
      new Uint8Array(kernelBuffer, 0, KERNEL_PARAMS_BYTE_SIZE)
    );

    const matrices = uniforms.matrices;
    if (!(matrices instanceof Float32Array)) {
      throw new Error('uniforms.matrices must be a Float32Array.');
    }
    const matrixCount = Number.isFinite(uniforms.matrixCount)
      ? Math.max(1, Math.floor(uniforms.matrixCount))
      : 1;
    const neededFloats = Math.max(
      MIN_MATRIX_FLOATS,
      matrices.length,
      matrixCount * MATRIX_STRIDE_FLOATS
    );
    const matricesBuffer = this.ensureMatricesCapacity(device, neededFloats);

    if (this.matrixScratch.length < neededFloats) {
      this.matrixScratch = new Float32Array(neededFloats);
    }
    this.matrixScratch.fill(0, 0, neededFloats);
    this.matrixScratch.set(matrices, 0);
    device.queue.writeBuffer(
      matricesBuffer,
      0,
      this.matrixScratch.subarray(0, neededFloats)
    );
  }

  private uploadOverlay(device: GPUDevice, options: PreviewRenderOptions | null): void {
    const overlayBuffer = this.overlayBuffer;
    if (!overlayBuffer) {
      throw new Error('WebGpuStabilizer is not initialized. Call init(canvas) first.');
    }
    const splitRatio = options && options.splitRatio !== null ? options.splitRatio : -1;
    this.overlayView.setFloat32(0, splitRatio, true);
    this.overlayView.setUint32(4, options?.bypass ? 1 : 0, true);
    this.overlayView.setUint32(8, options?.showSafeArea ? 1 : 0, true);
    this.overlayView.setUint32(12, 0, true);
    device.queue.writeBuffer(overlayBuffer, 0, new Uint8Array(this.overlayScratch));
  }

  private ensureMatricesCapacity(device: GPUDevice, neededFloats: number): GPUBuffer {
    let buffer = this.matricesBuffer;
    if (!buffer || this.matricesCapacityFloats < neededFloats) {
      const capacityFloats = Math.max(
        MIN_MATRIX_FLOATS,
        Math.ceil(neededFloats / MATRIX_STRIDE_FLOATS) * MATRIX_STRIDE_FLOATS
      );
      buffer?.destroy();
      buffer = device.createBuffer({
        label: 'gyroflux-matrices',
        size: capacityFloats * Float32Array.BYTES_PER_ELEMENT,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      this.matricesBuffer = buffer;
      this.matricesCapacityFloats = capacityFloats;
      this.matricesGeneration++;
      // Bind groups referencing the old storage buffer are now invalid.
      this.tex2dBindGroup = null;
      this.tex2dBindGroupSourceVersion = -1;
      this.tex2dBindGroupMatricesGeneration = -1;
    }
    return buffer;
  }

  private ensureSourceTexture(device: GPUDevice, width: number, height: number): GPUTexture {
    const existing = this.sourceTexture;
    if (existing && this.sourceTextureWidth === width && this.sourceTextureHeight === height) {
      return existing;
    }
    existing?.destroy();
    const texture = device.createTexture({
      label: 'gyroflux-source-copy',
      size: { width, height, depthOrArrayLayers: 1 },
      format: SOURCE_TEXTURE_FORMAT,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.sourceTexture = texture;
    this.sourceTextureView = texture.createView({ label: 'gyroflux-source-copy-view' });
    this.sourceTextureWidth = width;
    this.sourceTextureHeight = height;
    this.sourceTextureVersion++;
    this.tex2dBindGroup = null;
    return texture;
  }

  private getTex2dBindGroup(device: GPUDevice): GPUBindGroup | null {
    const layout = this.tex2dBindGroupLayout;
    const view = this.sourceTextureView;
    const paramsBuffer = this.paramsBuffer;
    const overlayBuffer = this.overlayBuffer;
    const matricesBuffer = this.matricesBuffer;
    const sampler = this.sampler;
    if (!layout || !view || !paramsBuffer || !overlayBuffer || !matricesBuffer || !sampler) {
      return null;
    }
    if (
      this.tex2dBindGroup &&
      this.tex2dBindGroupSourceVersion === this.sourceTextureVersion &&
      this.tex2dBindGroupMatricesGeneration === this.matricesGeneration
    ) {
      return this.tex2dBindGroup;
    }
    const bindGroup = device.createBindGroup({
      label: 'gyroflux-tex2d-bind-group',
      layout,
      entries: [
        { binding: 0, resource: { buffer: paramsBuffer } },
        { binding: 1, resource: { buffer: matricesBuffer } },
        { binding: 2, resource: { buffer: overlayBuffer } },
        { binding: 3, resource: view },
        { binding: 4, resource: sampler },
      ],
    });
    this.tex2dBindGroup = bindGroup;
    this.tex2dBindGroupSourceVersion = this.sourceTextureVersion;
    this.tex2dBindGroupMatricesGeneration = this.matricesGeneration;
    return bindGroup;
  }

  private ensureExportContext(device: GPUDevice, width: number, height: number): GPUCanvasContext {
    if (
      this.exportCanvas &&
      this.exportContext &&
      this.exportCanvas.width === width &&
      this.exportCanvas.height === height
    ) {
      return this.exportContext;
    }
    try {
      this.exportContext?.unconfigure();
    } catch {
      // Ignore teardown failures on an already-lost device.
    }
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('webgpu');
    if (!context) {
      throw new Error('Unable to create a WebGPU OffscreenCanvas context for export.');
    }
    context.configure({ device, format: this.canvasFormat, alphaMode: 'opaque' });
    this.exportCanvas = canvas;
    this.exportContext = context;
    return context;
  }

  private renderPass(
    device: GPUDevice,
    pipeline: GPURenderPipeline,
    bindGroup: GPUBindGroup,
    targetView: GPUTextureView
  ): void {
    const encoder = device.createCommandEncoder({ label: 'gyroflux-render-encoder' });
    const pass = encoder.beginRenderPass({
      label: 'gyroflux-render-pass',
      colorAttachments: [
        {
          view: targetView,
          clearValue: { r: 0.03, g: 0.03, b: 0.04, a: 1.0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3, 1, 0, 0);
    pass.end();
    device.queue.submit([encoder.finish()]);
  }
}
