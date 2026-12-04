//! A bounded NDJSON line reader for the sidecar's stdout.
//!
//! A line is buffered up to the cap. When a line grows past the cap, the buffered part is dropped
//! and the rest of the line is skipped as it arrives, so an oversized message is never held in
//! memory whole.

use std::io::{self, Read};

/// Maximum size of one sidecar line (8 MiB).
pub const MAX_LINE_BYTES: usize = 8 * 1024 * 1024;

const CHUNK_BYTES: usize = 64 * 1024;

/// One frame read from the stream.
#[derive(Debug, PartialEq, Eq)]
pub enum Frame {
    /// A complete line, without its line terminator.
    Line(Vec<u8>),
    /// A line longer than the cap; its content was discarded.
    Oversized {
        /// Number of bytes in the discarded line.
        len: u64,
    },
}

/// Reads newline-delimited frames with a per-line size cap.
pub struct BoundedLineReader<R> {
    inner: R,
    cap: usize,
    chunk: Box<[u8]>,
    pos: usize,
    filled: usize,
    line: Vec<u8>,
    /// Length of the line being discarded, if the current line went over the cap.
    discarding: Option<u64>,
    peak_buffered: usize,
}

impl<R: Read> BoundedLineReader<R> {
    /// A reader with the default 8 MiB cap.
    pub fn new(inner: R) -> Self {
        Self::with_cap(inner, MAX_LINE_BYTES)
    }

    /// A reader with a custom cap.
    pub fn with_cap(inner: R, cap: usize) -> Self {
        Self {
            inner,
            cap,
            chunk: vec![0; CHUNK_BYTES].into_boxed_slice(),
            pos: 0,
            filled: 0,
            line: Vec::new(),
            discarding: None,
            peak_buffered: 0,
        }
    }

    /// The largest capacity the line buffer ever reached (for tests and diagnostics).
    pub fn peak_buffered(&self) -> usize {
        self.peak_buffered
    }

    /// Returns the next non-empty frame, or `None` at end of stream.
    ///
    /// # Errors
    ///
    /// Returns read errors from the underlying stream (interrupted reads are retried).
    pub fn next_frame(&mut self) -> io::Result<Option<Frame>> {
        loop {
            if self.pos == self.filled {
                match self.inner.read(&mut self.chunk) {
                    Ok(0) => return Ok(self.finish()),
                    Ok(n) => {
                        self.pos = 0;
                        self.filled = n;
                    }
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(error) => return Err(error),
                }
            }

            let available = self.pos..self.filled;
            let newline = self.chunk[available.clone()]
                .iter()
                .position(|&byte| byte == b'\n');
            let end = newline.map_or(self.filled, |offset| self.pos + offset);
            let (start, piece_len) = (self.pos, end - self.pos);
            self.pos = newline.map_or(self.filled, |_| end + 1);
            self.push(start, piece_len);

            if newline.is_some()
                && let Some(frame) = self.take_frame()
            {
                return Ok(Some(frame));
            }
        }
    }

    /// Appends `chunk[start..start + len]` to the current line, or switches to discarding.
    fn push(&mut self, start: usize, len: usize) {
        if let Some(discarded) = self.discarding.as_mut() {
            *discarded += len as u64;
            return;
        }
        let needed = self.line.len() + len;
        if needed > self.cap {
            self.discarding = Some(needed as u64);
            self.line = Vec::new();
            return;
        }
        if needed > self.line.capacity() {
            // Grow geometrically, but never past the cap.
            let target = needed.max(self.line.capacity() * 2).min(self.cap);
            self.line.reserve_exact(target - self.line.len());
        }
        self.line.extend_from_slice(&self.chunk[start..start + len]);
        self.peak_buffered = self.peak_buffered.max(self.line.capacity());
    }

    /// Completes the current line. Empty lines are skipped.
    fn take_frame(&mut self) -> Option<Frame> {
        if let Some(len) = self.discarding.take() {
            return Some(Frame::Oversized { len });
        }
        if self.line.last() == Some(&b'\r') {
            self.line.pop();
        }
        if self.line.iter().all(u8::is_ascii_whitespace) {
            self.line.clear();
            return None;
        }
        let line = std::mem::take(&mut self.line);
        Some(Frame::Line(line))
    }

    /// End of stream: a trailing line without a terminator still counts.
    fn finish(&mut self) -> Option<Frame> {
        self.take_frame()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A stream that produces `len` bytes of `x`, then a newline, then `tail`.
    struct Generated {
        remaining: usize,
        tail: std::io::Cursor<Vec<u8>>,
    }

    impl Read for Generated {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if self.remaining > 0 {
                let n = buf.len().min(self.remaining);
                buf[..n].fill(b'x');
                self.remaining -= n;
                return Ok(n);
            }
            self.tail.read(buf)
        }
    }

    fn frames(input: &[u8], cap: usize) -> Vec<Frame> {
        let mut reader = BoundedLineReader::with_cap(input, cap);
        let mut out = Vec::new();
        while let Some(frame) = reader.next_frame().unwrap() {
            out.push(frame);
        }
        out
    }

    #[test]
    fn splits_lines_and_skips_blank_ones() {
        assert_eq!(
            frames(b"{\"a\":1}\n\n  \r\n{\"b\":2}\r\n{\"c\":3}", 64),
            vec![
                Frame::Line(b"{\"a\":1}".to_vec()),
                Frame::Line(b"{\"b\":2}".to_vec()),
                Frame::Line(b"{\"c\":3}".to_vec()),
            ]
        );
    }

    #[test]
    fn a_line_at_the_cap_is_kept_and_one_byte_more_is_discarded() {
        let mut input = vec![b'a'; 8];
        input.push(b'\n');
        input.extend_from_slice(&[b'b'; 9]);
        input.extend_from_slice(b"\nok\n");
        assert_eq!(
            frames(&input, 8),
            vec![
                Frame::Line(vec![b'a'; 8]),
                Frame::Oversized { len: 9 },
                Frame::Line(b"ok".to_vec()),
            ]
        );
    }

    #[test]
    fn a_line_over_8_mib_is_discarded_without_being_buffered_whole() {
        let oversized = MAX_LINE_BYTES + 3 * CHUNK_BYTES + 17;
        let mut reader = BoundedLineReader::new(Generated {
            remaining: oversized,
            tail: std::io::Cursor::new(b"\n{\"next\":true}\n".to_vec()),
        });

        assert_eq!(
            reader.next_frame().unwrap(),
            Some(Frame::Oversized {
                len: oversized as u64
            })
        );
        assert_eq!(
            reader.next_frame().unwrap(),
            Some(Frame::Line(b"{\"next\":true}".to_vec()))
        );
        assert_eq!(reader.next_frame().unwrap(), None);
        assert!(
            reader.peak_buffered() <= MAX_LINE_BYTES,
            "buffered {} bytes",
            reader.peak_buffered()
        );
    }
}
