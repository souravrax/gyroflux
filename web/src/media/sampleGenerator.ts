// SPDX-License-Identifier: GPL-3.0-or-later
import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import { DEFAULT_EXPORT_OPTIONS } from '../contracts/types';
import { buildVideoEncoderConfig } from './codecConfig';

const SAMPLE_WIDTH = 1280;
const SAMPLE_HEIGHT = 720;
const SAMPLE_FPS = 30;
const SAMPLE_SECONDS = 6;
const SAMPLE_FRAMES = SAMPLE_FPS * SAMPLE_SECONDS;

type TwoDContext = CanvasRenderingContext2D;
type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function createCanvas(width: number, height: number): AnyCanvas {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(width, height);
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  throw new Error('Canvas is not available in this environment.');
}

function get2dContext(canvas: AnyCanvas): TwoDContext {
  const ctx = (canvas as HTMLCanvasElement).getContext('2d') as
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null;
  if (!ctx) throw new Error('Unable to create a 2D canvas context.');
  return ctx as unknown as TwoDContext;
}

function roundedRectPath(
  ctx: TwoDContext,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

/**
 * Draws a simulated FPV camera frame: tilted horizon, perspective ground grid,
 * skyline blocks, motion gates and HUD telemetry, with strong deterministic shake.
 */
export function drawSyntheticSampleFrame(
  ctx: TwoDContext,
  frameIndex: number,
  totalFrames: number = SAMPLE_FRAMES,
  width: number = SAMPLE_WIDTH,
  height: number = SAMPLE_HEIGHT
): void {
  const t = frameIndex / SAMPLE_FPS;
  const progress = totalFrames > 1 ? frameIndex / (totalFrames - 1) : 0;
  const twoPi = Math.PI * 2;

  // Simulated camera shake (roll in radians, yaw/pitch in px) + slow bank/turn.
  const roll =
    0.105 * Math.sin(t * twoPi * 0.72) +
    0.05 * Math.sin(t * twoPi * 2.35 + 1.1) +
    0.02 * Math.sin(t * twoPi * 5.3 + 0.4) +
    0.035 * Math.sin(t * 1.25);
  const yaw =
    58 * Math.sin(t * twoPi * 0.55 + 0.3) +
    22 * Math.sin(t * twoPi * 1.95) +
    7 * Math.sin(t * twoPi * 4.4 + 1.9) +
    24 * Math.sin(t * 0.9);
  const pitch =
    26 * Math.sin(t * twoPi * 0.82 + 1.7) +
    10 * Math.sin(t * twoPi * 2.65 + 0.2);

  const horizonY = height * 0.43;

  // ---------- Scene (shakes with the camera) ----------
  ctx.save();
  ctx.translate(width / 2 + yaw, height / 2 + pitch);
  ctx.rotate(roll);
  ctx.translate(-width / 2, -height / 2);

  // Sky
  const sky = ctx.createLinearGradient(0, -260, 0, horizonY);
  sky.addColorStop(0, '#07162e');
  sky.addColorStop(0.55, '#1f4f86');
  sky.addColorStop(0.86, '#5e97c4');
  sky.addColorStop(1, '#f2a45f');
  ctx.fillStyle = sky;
  ctx.fillRect(-400, -400, width + 800, horizonY + 400);

  // Sun glow
  const sunX = width * 0.71;
  const sunY = horizonY - 74;
  const glow = ctx.createRadialGradient(sunX, sunY, 4, sunX, sunY, 210);
  glow.addColorStop(0, 'rgba(255, 235, 185, 0.95)');
  glow.addColorStop(0.18, 'rgba(255, 196, 120, 0.55)');
  glow.addColorStop(1, 'rgba(255, 150, 80, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(sunX - 220, sunY - 220, 440, 440);

  // Distant ridge line
  ctx.beginPath();
  ctx.moveTo(-420, horizonY + 4);
  for (let x = -420; x <= width + 420; x += 28) {
    const ridge =
      horizonY -
      28 -
      20 * Math.sin(x * 0.007 + 1.3) -
      12 * Math.sin(x * 0.019 + 0.4) -
      6 * Math.sin(x * 0.047);
    ctx.lineTo(x, ridge);
  }
  ctx.lineTo(width + 420, horizonY + 4);
  ctx.closePath();
  ctx.fillStyle = '#1b2f45';
  ctx.fill();

  // Skyline of architectural blocks on the horizon (scrolls with the turn)
  const blockSpan = width + 900;
  const scroll = (t * 110) % blockSpan;
  for (let k = 0; k < 11; k += 1) {
    const bx = ((k * 173 + 40 - scroll) % blockSpan + blockSpan) % blockSpan - 420;
    const bh = 44 + ((k * 53) % 92);
    const bw = 36 + ((k * 29) % 34);
    ctx.fillStyle = k % 2 === 0 ? '#152638' : '#1c3148';
    ctx.fillRect(bx, horizonY - bh, bw, bh);
    ctx.fillStyle = 'rgba(125, 211, 252, 0.36)';
    for (let wy = horizonY - bh + 8; wy < horizonY - 8; wy += 12) {
      for (let wx = bx + 5; wx < bx + bw - 6; wx += 10) {
        if (((wx + wy + k) | 0) % 3 !== 0) {
          ctx.fillRect(wx, wy, 5, 5);
        }
      }
    }
  }

  // Ground
  const ground = ctx.createLinearGradient(0, horizonY, 0, height + 260);
  ground.addColorStop(0, '#13271f');
  ground.addColorStop(0.35, '#0c1a17');
  ground.addColorStop(1, '#050b0c');
  ctx.fillStyle = ground;
  ctx.fillRect(-400, horizonY, width + 800, height + 700);

  // Perspective ground grid (neon architectural grid)
  const vanishX = width * 0.5 + 30 * Math.sin(t * 1.1 + 0.4);
  ctx.save();
  ctx.beginPath();
  ctx.rect(-400, horizonY, width + 800, height + 700);
  ctx.clip();

  ctx.lineWidth = 1.4;
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.42)';
  for (let i = -14; i <= 14; i += 1) {
    const spread = i * 195;
    ctx.beginPath();
    ctx.moveTo(vanishX + i * 6, horizonY);
    ctx.lineTo(vanishX + spread, height + 320);
    ctx.stroke();
  }

  // Horizontal lines accelerating toward the camera to sell forward motion.
  const flow = (t * 0.85) % 1;
  ctx.strokeStyle = 'rgba(103, 232, 249, 0.5)';
  for (let i = 0; i < 18; i += 1) {
    const p = (i + flow) / 18;
    const y = horizonY + 10 + Math.pow(p, 2.25) * (height * 0.86);
    ctx.globalAlpha = 0.2 + 0.72 * p;
    ctx.lineWidth = 1 + 2.4 * p;
    ctx.beginPath();
    ctx.moveTo(-400, y);
    ctx.lineTo(width + 400, y);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;

  // Flying gates / track markers rushing toward the camera
  for (let k = 0; k < 5; k += 1) {
    const phase = ((k * 0.2 + t * 0.19) % 1 + 1) % 1;
    const depth = 0.06 + phase * 0.94;
    const scale = 1 / depth;
    const side = k % 2 === 0 ? -1 : 1;
    const gx = width / 2 + side * (58 + k * 14) * scale;
    const gy = horizonY + 30 * scale;
    const radius = Math.min(180, 20 * scale);
    const alpha = Math.min(1, phase * 5) * (1 - Math.pow(phase, 6));
    if (alpha <= 0.02 || radius < 4) continue;

    ctx.save();
    ctx.globalAlpha = alpha * 0.92;
    ctx.strokeStyle = k % 2 === 0 ? '#fb923c' : '#22d3ee';
    ctx.lineWidth = Math.max(2, 4.5 * Math.min(2.6, scale * 0.5));
    ctx.shadowColor = ctx.strokeStyle;
    ctx.shadowBlur = 16;
    ctx.strokeRect(gx - radius, gy - radius * 0.72, radius * 2, radius * 1.44);
    ctx.shadowBlur = 0;
    ctx.fillStyle = 'rgba(251, 146, 60, 0.1)';
    ctx.fillRect(gx - radius, gy - radius * 0.72, radius * 2, radius * 1.44);
    ctx.restore();
  }
  ctx.restore();

  // Center horizon reference line (world-locked)
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
  ctx.lineWidth = 1.5;
  ctx.setLineDash([16, 12]);
  ctx.beginPath();
  ctx.moveTo(-400, horizonY);
  ctx.lineTo(width + 400, horizonY);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.restore();

  // ---------- HUD overlay (screen-locked) ----------
  // Vignette
  const vignette = ctx.createRadialGradient(
    width / 2,
    height / 2,
    height * 0.28,
    width / 2,
    height / 2,
    height * 0.82
  );
  vignette.addColorStop(0, 'rgba(0, 0, 0, 0)');
  vignette.addColorStop(1, 'rgba(0, 0, 0, 0.46)');
  ctx.fillStyle = vignette;
  ctx.fillRect(0, 0, width, height);

  // Corner brackets
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.85)';
  ctx.lineWidth = 3;
  const m = 34;
  const len = 46;
  const corners: Array<[number, number, number, number]> = [
    [m, m, 1, 1],
    [width - m, m, -1, 1],
    [m, height - m, 1, -1],
    [width - m, height - m, -1, -1],
  ];
  for (const [cx, cy, sx, sy] of corners) {
    ctx.beginPath();
    ctx.moveTo(cx + sx * len, cy);
    ctx.lineTo(cx, cy);
    ctx.lineTo(cx, cy + sy * len);
    ctx.stroke();
  }

  // Center reticle
  ctx.strokeStyle = 'rgba(248, 250, 252, 0.9)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(width / 2, height / 2, 16, 0, twoPi);
  ctx.moveTo(width / 2 - 34, height / 2);
  ctx.lineTo(width / 2 - 12, height / 2);
  ctx.moveTo(width / 2 + 12, height / 2);
  ctx.lineTo(width / 2 + 34, height / 2);
  ctx.moveTo(width / 2, height / 2 - 34);
  ctx.lineTo(width / 2, height / 2 - 12);
  ctx.moveTo(width / 2, height / 2 + 12);
  ctx.lineTo(width / 2, height / 2 + 34);
  ctx.stroke();

  // Top-left title plate
  ctx.fillStyle = 'rgba(2, 6, 23, 0.62)';
  roundedRectPath(ctx, 58, 58, 344, 66, 10);
  ctx.fill();
  ctx.fillStyle = '#f8fafc';
  ctx.font = 'bold 22px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.textBaseline = 'middle';
  ctx.fillText('GYROFLUX // SIM FPV', 76, 82);
  ctx.fillStyle = '#7dd3fc';
  ctx.font = '14px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.fillText('SYNTHETIC HORIZON + TRACK TEST', 76, 105);

  // Top-right timecode
  ctx.fillStyle = 'rgba(2, 6, 23, 0.62)';
  roundedRectPath(ctx, width - 300, 58, 242, 48, 10);
  ctx.fill();
  ctx.fillStyle = '#fbbf24';
  ctx.font = 'bold 22px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.fillText(`REC  T+${t.toFixed(2).padStart(4, '0')}s`, width - 284, 83);

  // Moving target markers (telemetry pips)
  for (let k = 0; k < 3; k += 1) {
    const px = width * (0.22 + 0.28 * k) + 70 * Math.sin(t * 0.9 + k * 1.9);
    const py = height * 0.62 + 54 * Math.cos(t * 1.3 + k * 1.4);
    ctx.strokeStyle = k === 1 ? '#f97316' : '#facc15';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(px, py, 18 + 3 * Math.sin(t * 3 + k), 0, twoPi);
    ctx.moveTo(px - 26, py);
    ctx.lineTo(px - 12, py);
    ctx.moveTo(px + 12, py);
    ctx.lineTo(px + 26, py);
    ctx.stroke();
    ctx.fillStyle = 'rgba(2, 6, 23, 0.66)';
    roundedRectPath(ctx, px + 22, py - 28, 92, 24, 6);
    ctx.fill();
    ctx.fillStyle = '#e2e8f0';
    ctx.font = '13px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.fillText(`TGT-0${k + 1}`, px + 30, py - 15);
  }

  // Bottom telemetry strip
  ctx.fillStyle = 'rgba(2, 6, 23, 0.66)';
  roundedRectPath(ctx, 58, height - 114, 440, 58, 10);
  ctx.fill();
  const altitude = (118 + 14 * Math.sin(t * 0.8) + progress * 22).toFixed(1);
  const speed = (64 + 9 * Math.sin(t * 1.2 + 0.7)).toFixed(1);
  ctx.fillStyle = '#e2e8f0';
  ctx.font = 'bold 20px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.fillText(`ALT ${altitude}m   SPD ${speed}km/h`, 76, height - 85);

  // Shake level meter
  const shakeLevel = Math.min(
    1,
    (Math.abs(roll) * 3.2 + Math.abs(yaw) / 180 + Math.abs(pitch) / 90) * 0.55
  );
  ctx.fillStyle = '#94a3b8';
  ctx.font = '14px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.fillText('CAM SHAKE', width - 280, height - 100);
  ctx.fillStyle = 'rgba(148, 163, 184, 0.28)';
  roundedRectPath(ctx, width - 280, height - 86, 214, 12, 6);
  ctx.fill();
  ctx.fillStyle = shakeLevel > 0.66 ? '#f97316' : '#38bdf8';
  roundedRectPath(ctx, width - 280, height - 86, Math.max(12, 214 * shakeLevel), 12, 6);
  ctx.fill();
}

async function tryGenerateWithWebCodecs(): Promise<File | null> {
  if (
    typeof VideoEncoder === 'undefined' ||
    typeof VideoFrame === 'undefined' ||
    typeof EncodedVideoChunk === 'undefined' ||
    (typeof OffscreenCanvas === 'undefined' && typeof document === 'undefined')
  ) {
    return null;
  }

  let encoder: VideoEncoder | null = null;
  try {
    const canvas = createCanvas(SAMPLE_WIDTH, SAMPLE_HEIGHT);
    const ctx = get2dContext(canvas);

    const preferred = buildVideoEncoderConfig(
      {
        ...DEFAULT_EXPORT_OPTIONS,
        codec: 'avc',
        width: SAMPLE_WIDTH,
        height: SAMPLE_HEIGHT,
        bitrateMbps: 6,
        useGpu: true,
        includeAudio: false,
      },
      SAMPLE_FPS
    );
    const candidates: VideoEncoderConfig[] = [
      preferred,
      { ...preferred, codec: 'avc1.42001f' }, // Baseline fallback for encoders without High profile
    ];

    let chosen: VideoEncoderConfig | null = null;
    for (const candidate of candidates) {
      try {
        if (typeof VideoEncoder.isConfigSupported === 'function') {
          const support = await VideoEncoder.isConfigSupported(candidate);
          if (!support.supported) continue;
        }
        chosen = candidate;
        break;
      } catch {
        /* try next candidate */
      }
    }
    if (!chosen) return null;

    const target = new ArrayBufferTarget();
    const muxer = new Muxer({
      target,
      video: {
        codec: 'avc',
        width: SAMPLE_WIDTH,
        height: SAMPLE_HEIGHT,
        frameRate: SAMPLE_FPS,
      },
      fastStart: 'in-memory',
    });

    let encodeError: Error | null = null;
    encoder = new VideoEncoder({
      output: (chunk, meta) => {
        try {
          muxer.addVideoChunk(chunk, meta);
        } catch (err) {
          encodeError ??= err instanceof Error ? err : new Error(String(err));
        }
      },
      error: (err) => {
        encodeError ??= err instanceof Error ? err : new Error(String(err));
      },
    });
    encoder.configure(chosen);

    const frameDurationUs = Math.round(1_000_000 / SAMPLE_FPS);
    for (let i = 0; i < SAMPLE_FRAMES; i += 1) {
      if (encodeError) throw encodeError;
      drawSyntheticSampleFrame(ctx, i, SAMPLE_FRAMES, SAMPLE_WIDTH, SAMPLE_HEIGHT);
      const frame = new VideoFrame(canvas, {
        timestamp: Math.round((i * 1_000_000) / SAMPLE_FPS),
        duration: frameDurationUs,
      });
      try {
        encoder.encode(frame, { keyFrame: i % (SAMPLE_FPS * 2) === 0 });
      } finally {
        frame.close();
      }
      while (encoder.encodeQueueSize > 8) {
        if (encodeError) throw encodeError;
        await sleep(2);
      }
    }

    await encoder.flush();
    if (encodeError) throw encodeError;
    encoder.close();
    encoder = null;

    muxer.finalize();
    if (!target.buffer) return null;

    return new File([target.buffer], 'gyroflux-synthetic-fpv.mp4', {
      type: 'video/mp4',
      lastModified: Date.now(),
    });
  } catch {
    try {
      if (encoder && encoder.state !== 'closed') encoder.close();
    } catch {
      /* ignore */
    }
    return null;
  }
}

async function generateWithMediaRecorder(): Promise<File> {
  if (typeof document === 'undefined' || typeof MediaRecorder === 'undefined') {
    throw new Error(
      'This browser cannot generate the synthetic sample video offline (WebCodecs H.264 and MediaRecorder are unavailable).'
    );
  }

  const canvas = document.createElement('canvas');
  canvas.width = SAMPLE_WIDTH;
  canvas.height = SAMPLE_HEIGHT;
  const ctx = get2dContext(canvas);

  if (typeof canvas.captureStream !== 'function') {
    throw new Error('Canvas captureStream is unavailable; cannot generate the synthetic sample video.');
  }
  const stream = canvas.captureStream(0);

  const mimeCandidates = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  const mimeType = mimeCandidates.find((candidate) => MediaRecorder.isTypeSupported(candidate)) ?? '';
  const recorder = new MediaRecorder(
    stream,
    mimeType ? { mimeType, videoBitsPerSecond: 6_000_000 } : { videoBitsPerSecond: 6_000_000 }
  );

  const chunks: Blob[] = [];
  recorder.ondataavailable = (event: BlobEvent) => {
    if (event.data && event.data.size > 0) chunks.push(event.data);
  };
  const stopped = new Promise<void>((resolve, reject) => {
    recorder.onstop = () => resolve();
    recorder.onerror = () => reject(new Error('MediaRecorder failed while generating the sample video.'));
  });

  const track = stream.getVideoTracks()[0] as
    | (MediaStreamTrack & { requestFrame?: () => void })
    | undefined;

  recorder.start();
  try {
    for (let i = 0; i < SAMPLE_FRAMES; i += 1) {
      drawSyntheticSampleFrame(ctx, i, SAMPLE_FRAMES, SAMPLE_WIDTH, SAMPLE_HEIGHT);
      track?.requestFrame?.();
      await sleep(1000 / SAMPLE_FPS);
    }
    recorder.stop();
    await stopped;
  } finally {
    for (const t of stream.getTracks()) t.stop();
  }

  const type = recorder.mimeType || mimeType || 'video/webm';
  const extension = type.includes('mp4') ? 'mp4' : 'webm';
  return new File(chunks, `gyroflux-synthetic-fpv.${extension}`, {
    type,
    lastModified: Date.now(),
  });
}

/**
 * Generates a ~6 second 1280x720 30 fps synthetic FPV test clip locally in the browser.
 * Prefers a hardware-encoded H.264 MP4 (WebCodecs + mp4-muxer) and falls back to WebM via MediaRecorder.
 */
export async function generateSyntheticSampleVideo(): Promise<File> {
  const mp4 = await tryGenerateWithWebCodecs();
  if (mp4) return mp4;
  return generateWithMediaRecorder();
}
