// SPDX-License-Identifier: GPL-3.0-or-later

declare module 'mp4box' {
  export interface MP4Sample {
    number: number;
    track_id: number;
    timescale: number;
    description_index: number;
    size: number;
    alreadyRead: number;
    duration: number;
    cts: number;
    dts: number;
    is_sync: boolean;
    offset: number;
    data?: Uint8Array | null;
  }

  export interface MP4Descriptor {
    tag: number;
    size: number;
    data?: Uint8Array;
    descs?: MP4Descriptor[];
    findDescriptor?: (tag: number) => MP4Descriptor | null;
    getOTI?: () => number;
    getAudioConfig?: () => number | null;
  }

  export interface MP4CodecConfigBox {
    write(stream: DataStream): void;
    [key: string]: unknown;
  }

  export interface MP4EsdsBox {
    esd?: MP4Descriptor;
    [key: string]: unknown;
  }

  export interface MP4SampleEntry {
    type: string;
    avcC?: MP4CodecConfigBox;
    hvcC?: MP4CodecConfigBox;
    esds?: MP4EsdsBox;
    wave?: { esds?: MP4EsdsBox; [key: string]: unknown };
    samplerate?: number;
    channel_count?: number;
    samplesize?: number;
    [key: string]: unknown;
  }

  export interface MP4Trak {
    tkhd: {
      track_id: number;
      width: number;
      height: number;
      matrix?: ArrayLike<number>;
      [key: string]: unknown;
    };
    mdia: {
      mdhd: { timescale: number; duration: number; [key: string]: unknown };
      hdlr: { handler: string; [key: string]: unknown };
      minf: {
        stbl: {
          stsd: { entries: MP4SampleEntry[]; [key: string]: unknown };
          [key: string]: unknown;
        };
        [key: string]: unknown;
      };
      [key: string]: unknown;
    };
    samples: MP4Sample[];
    [key: string]: unknown;
  }

  export interface MP4TrackInfo {
    id: number;
    type: string;
    codec: string;
    timescale: number;
    duration: number;
    samples_duration: number;
    nb_samples: number;
    size: number;
    bitrate: number;
    track_width: number;
    track_height: number;
    movie_duration: number;
    movie_timescale: number;
    matrix?: ArrayLike<number>;
    video?: { width: number; height: number };
    audio?: { sample_rate: number; channel_count: number; sample_size: number };
    edits?: Array<{
      segment_duration: number;
      media_time: number;
      media_rate_integer?: number;
      media_rate_fraction?: number;
    }>;
    [key: string]: unknown;
  }

  export interface MP4Info {
    hasMoov: boolean;
    duration: number;
    timescale: number;
    isFragmented: boolean;
    isProgressive: boolean;
    tracks: MP4TrackInfo[];
    videoTracks: MP4TrackInfo[];
    audioTracks: MP4TrackInfo[];
    [key: string]: unknown;
  }

  export interface MP4File {
    onReady: ((info: MP4Info) => void) | null;
    onError: ((error: unknown) => void) | null;
    onSamples: ((id: number, user: unknown, samples: MP4Sample[]) => void) | null;
    moov?: { traks: MP4Trak[]; mvhd: { timescale: number; duration: number } };
    appendBuffer(buffer: ArrayBuffer & { fileStart: number }, last?: boolean): number | undefined;
    getInfo(): MP4Info;
    getTrackById(id: number): MP4Trak | null;
    setExtractionOptions(id: number, user: unknown, options?: { nbSamples?: number }): void;
    unsetExtractionOptions(id: number): void;
    start(): void;
    stop(): void;
    flush(): void;
    releaseUsedSamples(id: number, sampleNum: number): void;
  }

  export class DataStream {
    constructor(buffer?: ArrayBuffer | ArrayBufferView | number, byteOffset?: number, endianness?: boolean);
    static readonly BIG_ENDIAN: boolean;
    static readonly LITTLE_ENDIAN: boolean;
    readonly byteLength: number;
    readonly buffer: ArrayBuffer;
    readonly byteOffset: number;
    position: number;
    endianness: boolean;
    seek(pos: number): void;
    getPosition(): number;
  }

  export function createFile(keepMdatData?: boolean, stream?: unknown): MP4File;
  export const BoxParser: unknown;
  export const Log: unknown;
  export const ISOFile: unknown;
  export const MultiBufferStream: unknown;
}
