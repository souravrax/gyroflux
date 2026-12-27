// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Minimal standard OpenEXR 2.0 uncompressed half-float (IEEE 754 binary16) RGBA scanline writer.
 * Produces valid `.exr` files readable by DaVinci Resolve, Nuke, Blender, After Effects, and FFmpeg.
 */

const float32Scratch = new Float32Array(1);
const uint32Scratch = new Uint32Array(float32Scratch.buffer);

/** Converts an IEEE 754 float32 into an IEEE 754 binary16 (half-float) bit pattern. */
export function float32ToFloat16(value: number): number {
  float32Scratch[0] = value;
  const bits = uint32Scratch[0];
  const sign = (bits >>> 16) & 0x8000;
  let exponent = ((bits >>> 23) & 0xff) - 127 + 15;
  let mantissa = bits & 0x7fffff;

  if (exponent <= 0) {
    if (exponent < -10) return sign;
    mantissa = (mantissa | 0x800000) >>> (1 - exponent);
    return sign | ((mantissa + 0x1000) >>> 13);
  }
  if (exponent >= 31) {
    return sign | 0x7c00;
  }
  return sign | (exponent << 10) | ((mantissa + 0x1000) >>> 13);
}

// Precomputed sRGB u8 -> linear scene-referred IEEE 754 half-float LUT.
const SRGB_U8_TO_LINEAR_HALF = (() => {
  const lut = new Uint16Array(256);
  for (let i = 0; i < 256; i += 1) {
    const c = i / 255;
    const linear = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    lut[i] = float32ToFloat16(linear);
  }
  return lut;
})();

const LINEAR_U8_TO_HALF = (() => {
  const lut = new Uint16Array(256);
  for (let i = 0; i < 256; i += 1) {
    lut[i] = float32ToFloat16(i / 255);
  }
  return lut;
})();

const TEXT_ENCODER = new TextEncoder();

function writeNullTerminated(bytes: number[], text: string): void {
  const encoded = TEXT_ENCODER.encode(text);
  for (let i = 0; i < encoded.length; i += 1) bytes.push(encoded[i]);
  bytes.push(0);
}

function writeInt32LE(bytes: number[], value: number): void {
  bytes.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
}

function writeFloat32LE(bytes: number[], value: number): void {
  float32Scratch[0] = value;
  writeInt32LE(bytes, uint32Scratch[0]);
}

function writeAttribute(bytes: number[], name: string, type: string, payload: number[]): void {
  writeNullTerminated(bytes, name);
  writeNullTerminated(bytes, type);
  writeInt32LE(bytes, payload.length);
  for (let i = 0; i < payload.length; i += 1) bytes.push(payload[i]);
}

/**
 * Encodes an 8-bit sRGB RGBA image buffer into a valid uncompressed 16-bit half-float OpenEXR file.
 */
export function encodeRgbaToExr(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  comment?: string
): Uint8Array {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  if (rgba.length < w * h * 4) {
    throw new Error('RGBA buffer is smaller than the specified EXR dimensions.');
  }

  const header: number[] = [];
  // OpenEXR magic number (0x01312f76) + version 2 (single-part scanline)
  writeInt32LE(header, 20000630);
  writeInt32LE(header, 2);

  // channels attribute (alphabetical order: A, B, G, R; pixel_type 1 = HALF)
  const channelsPayload: number[] = [];
  for (const ch of ['A', 'B', 'G', 'R']) {
    writeNullTerminated(channelsPayload, ch);
    writeInt32LE(channelsPayload, 1); // HALF
    channelsPayload.push(0, 0, 0, 0); // pLinear=0 + 3 reserved bytes
    writeInt32LE(channelsPayload, 1); // xSampling
    writeInt32LE(channelsPayload, 1); // ySampling
  }
  channelsPayload.push(0); // channel list terminator
  writeAttribute(header, 'channels', 'chlist', channelsPayload);

  if (comment && comment.trim().length > 0) {
    const encodedComment = Array.from(TEXT_ENCODER.encode(comment.trim()));
    writeAttribute(header, 'comments', 'string', encodedComment);
  }

  // compression: NO_COMPRESSION = 0
  writeAttribute(header, 'compression', 'compression', [0]);

  const box2i: number[] = [];
  writeInt32LE(box2i, 0);
  writeInt32LE(box2i, 0);
  writeInt32LE(box2i, w - 1);
  writeInt32LE(box2i, h - 1);
  writeAttribute(header, 'dataWindow', 'box2i', box2i);
  writeAttribute(header, 'displayWindow', 'box2i', box2i);

  // lineOrder: INCREASING_Y = 0
  writeAttribute(header, 'lineOrder', 'lineOrder', [0]);

  const aspectPayload: number[] = [];
  writeFloat32LE(aspectPayload, 1.0);
  writeAttribute(header, 'pixelAspectRatio', 'float', aspectPayload);

  const centerPayload: number[] = [];
  writeFloat32LE(centerPayload, 0.0);
  writeFloat32LE(centerPayload, 0.0);
  writeAttribute(header, 'screenWindowCenter', 'v2f', centerPayload);

  const widthPayload: number[] = [];
  writeFloat32LE(widthPayload, 1.0);
  writeAttribute(header, 'screenWindowWidth', 'float', widthPayload);

  // End of header
  header.push(0);

  const headerSize = header.length;
  const offsetTableSize = h * 8;
  const channelRowBytes = w * 2;
  const scanlineDataBytes = channelRowBytes * 4;
  const scanlineBlockBytes = 8 + scanlineDataBytes; // y (int32) + dataSize (int32) + planar ABGR
  const totalBytes = headerSize + offsetTableSize + h * scanlineBlockBytes;

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  out.set(header, 0);

  let tablePos = headerSize;
  let dataPos = headerSize + offsetTableSize;

  for (let y = 0; y < h; y += 1) {
    // 64-bit little-endian scanline offset
    view.setUint32(tablePos, dataPos >>> 0, true);
    view.setUint32(tablePos + 4, Math.floor(dataPos / 0x100000000), true);
    tablePos += 8;

    view.setInt32(dataPos, y, true);
    view.setInt32(dataPos + 4, scanlineDataBytes, true);
    const aBase = dataPos + 8;
    const bBase = aBase + channelRowBytes;
    const gBase = bBase + channelRowBytes;
    const rBase = gBase + channelRowBytes;
    const rowSrc = y * w * 4;

    for (let x = 0; x < w; x += 1) {
      const src = rowSrc + x * 4;
      const dst = x * 2;
      view.setUint16(aBase + dst, LINEAR_U8_TO_HALF[rgba[src + 3]], true);
      view.setUint16(bBase + dst, SRGB_U8_TO_LINEAR_HALF[rgba[src + 2]], true);
      view.setUint16(gBase + dst, SRGB_U8_TO_LINEAR_HALF[rgba[src + 1]], true);
      view.setUint16(rBase + dst, SRGB_U8_TO_LINEAR_HALF[rgba[src]], true);
    }

    dataPos += scanlineBlockBytes;
  }

  return out;
}
