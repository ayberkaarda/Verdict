//! A bounded NDJSON line reader for the sidecar's stdout.
//!
//! A line is buffered up to the cap. As soon as a line grows past the cap, the buffered part is
//! dropped and one [`Frame::Oversized`] is returned at once, without waiting for the line to end;
//! the rest of that line is then skipped as it arrives, up to and including its delimiter, without
//! a second report. An oversized message is never held in memory whole.

use std::io::{self, Read};

/// Maximum size of one sidecar line (8 MiB).
pub const MAX_LINE_BYTES: usize = 8 * 1024 * 1024;

const CHUNK_BYTES: usize = 64 * 1024;

const NEWLINE: u8 = 0x0A;
const CARRIAGE_RETURN: u8 = 0x0D;

/// One frame read from the stream.
#[derive(Debug, PartialEq, Eq)]
pub enum Frame {
    /// A complete line, without its line terminator.
    Line(Vec<u8>),
    /// A line grew past the cap. Reported once, as soon as the cap is crossed; the rest of the
    /// line is discarded.
    Oversized,
}

/// Reads newline-delimited frames with a per-line size cap.
pub struct BoundedLineReader<R> {
    inner: R,
    cap: usize,
    chunk: Box<[u8]>,
    pos: usize,
    filled: usize,
    line: Vec<u8>,
    /// Set while the rest of an already reported oversized line is skipped.
    discarding: bool,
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
            discarding: false,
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

            let newline = self.chunk[self.pos..self.filled]
                .iter()
                .position(|&byte| byte == NEWLINE);
            let end = newline.map_or(self.filled, |offset| self.pos + offset);
            let (start, piece_len) = (self.pos, end - self.pos);
            self.pos = newline.map_or(self.filled, |_| end + 1);

            if self.discarding {
                // The line was already reported; skip through its delimiter.
                if newline.is_some() {
                    self.discarding = false;
                }
                continue;
            }
            if self.line.len() + piece_len > self.cap {
                self.line = Vec::new();
                self.discarding = newline.is_none();
                return Ok(Some(Frame::Oversized));
            }
            self.push(start, piece_len);

            if newline.is_some()
                && let Some(frame) = self.take_frame()
            {
                return Ok(Some(frame));
            }
        }
    }

    /// Appends `chunk[start..start + len]` to the current line (the caller checked the cap).
    fn push(&mut self, start: usize, len: usize) {
        let needed = self.line.len() + len;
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
        if self.line.last() == Some(&CARRIAGE_RETURN) {
            self.line.pop();
        }
        if self.line.iter().all(u8::is_ascii_whitespace) {
            self.line.clear();
            return None;
        }
        let line = std::mem::take(&mut self.line);
        Some(Frame::Line(line))
    }

    /// End of stream: a trailing line without a terminator still counts; the tail of an
    /// oversized line was already reported.
    fn finish(&mut self) -> Option<Frame> {
        if std::mem::take(&mut self.discarding) {
            return None;
        }
        self.take_frame()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A stream that produces `remaining` bytes of `x`, then `tail`. Once `tail` is used up it
    /// either ends (`Ok(0)`) or, with `stall`, panics: a stand-in for a sidecar that never
    /// finishes its line, so a test proves the reader did not wait for more input.
    struct Generated {
        remaining: usize,
        tail: std::io::Cursor<Vec<u8>>,
        stall: bool,
    }

    impl Generated {
        fn new(remaining: usize, tail: &[u8]) -> Self {
            Self {
                remaining,
                tail: std::io::Cursor::new(tail.to_vec()),
                stall: false,
            }
        }

        fn stalling(remaining: usize) -> Self {
            Self {
                stall: true,
                ..Self::new(remaining, b"")
            }
        }
    }

    impl Read for Generated {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if self.remaining > 0 {
                let n = buf.len().min(self.remaining);
                buf[..n].fill(b'x');
                self.remaining -= n;
                return Ok(n);
            }
            let n = self.tail.read(buf)?;
            assert!(
                n > 0 || !self.stall,
                "the reader waited for the end of an oversized line"
            );
            Ok(n)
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
                Frame::Oversized,
                Frame::Line(b"ok".to_vec()),
            ]
        );
    }

    #[test]
    fn a_line_over_8_mib_is_discarded_without_being_buffered_whole() {
        let oversized = MAX_LINE_BYTES + 3 * CHUNK_BYTES + 17;
        let mut reader = BoundedLineReader::new(Generated::new(oversized, b"\n{\"next\":true}\n"));

        assert_eq!(reader.next_frame().unwrap(), Some(Frame::Oversized));
        assert_eq!(
            reader.next_frame().unwrap(),
            Some(Frame::Line(b"{\"next\":true}".to_vec())),
            "the rest of the oversized line is skipped without a second report"
        );
        assert_eq!(reader.next_frame().unwrap(), None);
        assert!(
            reader.peak_buffered() <= MAX_LINE_BYTES,
            "buffered {} bytes",
            reader.peak_buffered()
        );
    }

    #[test]
    fn an_oversized_line_is_reported_as_soon_as_it_crosses_the_cap() {
        // The sidecar never ends the line: the report must not wait for a delimiter or EOF.
        let mut reader = BoundedLineReader::new(Generated::stalling(MAX_LINE_BYTES + 1));
        assert_eq!(reader.next_frame().unwrap(), Some(Frame::Oversized));

        let mut small = BoundedLineReader::with_cap(Generated::stalling(9), 8);
        assert_eq!(small.next_frame().unwrap(), Some(Frame::Oversized));
    }

    #[test]
    fn an_oversized_line_cut_off_by_end_of_stream_is_reported_once() {
        assert_eq!(frames(&[b'x'; 20], 8), vec![Frame::Oversized]);
        let mut input = vec![b'x'; 20];
        input.extend_from_slice(b"\n\n{\"a\":1}\n");
        assert_eq!(
            frames(&input, 8),
            vec![Frame::Oversized, Frame::Line(b"{\"a\":1}".to_vec())]
        );
    }
}
