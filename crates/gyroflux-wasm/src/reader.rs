// SPDX-License-Identifier: GPL-3.0-or-later

//! Chunked, zero-full-file-RAM reader over a JS `File` inside a Web Worker.
//! Uses `File::slice_with_f64_and_f64` + `FileReaderSync::read_as_array_buffer`
//! with a small sliding read-ahead cache so `telemetry-parser` only fetches
//! MP4 box headers and metadata tracks (< 10 MB RAM even on 4 GB+ clips).

#![cfg(target_arch = "wasm32")]

use std::io::{self, ErrorKind, Read, Seek, SeekFrom};

use js_sys::Uint8Array;
use wasm_bindgen::JsValue;
use web_sys::{File, FileReaderSync};

const READ_AHEAD_BYTES: usize = 256 * 1024; // 256 KiB sliding window

pub struct JsFileReader {
    file: File,
    reader: FileReaderSync,
    size: u64,
    pos: u64,
    cache_start: u64,
    cache: Vec<u8>,
}

impl JsFileReader {
    pub fn new(file: File) -> Result<Self, JsValue> {
        let reader = FileReaderSync::new()?;
        let size = file.size().max(0.0) as u64;
        Ok(Self {
            file,
            reader,
            size,
            pos: 0,
            cache_start: 0,
            cache: Vec::new(),
        })
    }

    pub fn size(&self) -> u64 {
        self.size
    }

    fn js_err(err: JsValue) -> io::Error {
        let msg = err
            .as_string()
            .unwrap_or_else(|| format!("{err:?}"));
        io::Error::new(ErrorKind::Other, msg)
    }

    fn read_slice_into(
        file: &File,
        reader: &FileReaderSync,
        size: u64,
        start: u64,
        len: usize,
        dst: &mut [u8],
    ) -> io::Result<usize> {
        if start >= size || len == 0 {
            return Ok(0);
        }
        let clamped_len = ((size - start).min(len as u64)) as usize;
        let end = start + clamped_len as u64;
        let blob = file
            .slice_with_f64_and_f64(start as f64, end as f64)
            .map_err(Self::js_err)?;
        let array_buf = reader
            .read_as_array_buffer(&blob)
            .map_err(Self::js_err)?;
        let view = Uint8Array::new(&array_buf);
        let actual = (view.length() as usize).min(clamped_len).min(dst.len());
        if actual == 0 {
            return Ok(0);
        }
        if actual == view.length() as usize {
            view.copy_to(&mut dst[..actual]);
        } else {
            view.subarray(0, actual as u32).copy_to(&mut dst[..actual]);
        }
        Ok(actual)
    }

    fn refill_cache(&mut self, start: u64) -> io::Result<usize> {
        let to_read = (self.size.saturating_sub(start)).min(READ_AHEAD_BYTES as u64) as usize;
        if to_read == 0 {
            self.cache.clear();
            self.cache_start = start;
            return Ok(0);
        }
        if self.cache.len() < to_read {
            self.cache.resize(to_read, 0);
        }
        let n = Self::read_slice_into(
            &self.file,
            &self.reader,
            self.size,
            start,
            to_read,
            &mut self.cache[..to_read],
        )?;
        self.cache.truncate(n);
        self.cache_start = start;
        Ok(n)
    }
}

impl Read for JsFileReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() || self.pos >= self.size {
            return Ok(0);
        }

        // Serve directly from sliding read-ahead cache when possible.
        let cache_end = self.cache_start + self.cache.len() as u64;
        if !self.cache.is_empty() && self.pos >= self.cache_start && self.pos < cache_end {
            let offset = (self.pos - self.cache_start) as usize;
            let avail = self.cache.len() - offset;
            let take = avail.min(buf.len());
            buf[..take].copy_from_slice(&self.cache[offset..offset + take]);
            self.pos += take as u64;
            return Ok(take);
        }

        // Bypass cache for large direct reads so RAM stays flat.
        if buf.len() >= READ_AHEAD_BYTES {
            let n = Self::read_slice_into(
                &self.file,
                &self.reader,
                self.size,
                self.pos,
                buf.len(),
                buf,
            )?;
            self.pos += n as u64;
            return Ok(n);
        }

        let filled = self.refill_cache(self.pos)?;
        if filled == 0 {
            return Ok(0);
        }
        let take = filled.min(buf.len());
        buf[..take].copy_from_slice(&self.cache[..take]);
        self.pos += take as u64;
        Ok(take)
    }
}

impl Seek for JsFileReader {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        let next = match pos {
            SeekFrom::Start(offset) => Some(offset),
            SeekFrom::Current(delta) => self.pos.checked_add_signed(delta),
            SeekFrom::End(delta) => self.size.checked_add_signed(delta),
        };
        match next {
            Some(p) => {
                self.pos = p;
                Ok(p)
            }
            None => Err(io::Error::new(
                ErrorKind::InvalidInput,
                "seek position overflow or negative offset",
            )),
        }
    }
}
