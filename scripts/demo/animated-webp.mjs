// Animated WebP muxer (RIFF container, https://developers.google.com/speed/webp/docs/riff_container).
// Each frame is a still WebP (as a browser's canvas encoder writes it) placed at an offset on the
// canvas; the frames are wrapped in ANMF chunks after a VP8X and an ANIM chunk. No dependencies.

/** Chunks of a still WebP file: `[{ fourcc, data }]`. */
function chunks(webp) {
  if (webp.toString('ascii', 0, 4) !== 'RIFF' || webp.toString('ascii', 8, 12) !== 'WEBP') {
    throw new Error('not a WebP file');
  }
  const list = [];
  let offset = 12;
  while (offset + 8 <= webp.length) {
    const fourcc = webp.toString('ascii', offset, offset + 4);
    const size = webp.readUInt32LE(offset + 4);
    list.push({ fourcc, data: webp.subarray(offset + 8, offset + 8 + size) });
    offset += 8 + size + (size % 2);
  }
  return list;
}

function chunk(fourcc, data) {
  const header = Buffer.alloc(8);
  header.write(fourcc, 0, 'ascii');
  header.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, data, data.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}

function uint24(value) {
  const buffer = Buffer.alloc(3);
  buffer.writeUIntLE(value, 0, 3);
  return buffer;
}

/**
 * Builds an animated WebP that loops forever.
 * @param {{ width: number, height: number, frames: { x: number, y: number, width: number,
 *   height: number, duration: number, webp: Buffer }[] }} animation `x` and `y` must be even;
 *   each frame replaces its rectangle (no blending) and stays on the canvas (no disposal).
 * @returns {Buffer}
 */
export function animatedWebp({ width, height, frames }) {
  if (frames.length === 0) throw new Error('no frames');
  let alpha = false;
  const anmf = frames.map((frame) => {
    if (frame.x % 2 !== 0 || frame.y % 2 !== 0) throw new Error('frame offsets must be even');
    const image = chunks(frame.webp).filter((part) =>
      ['ALPH', 'VP8 ', 'VP8L'].includes(part.fourcc),
    );
    if (!image.some((part) => part.fourcc === 'VP8 ' || part.fourcc === 'VP8L')) {
      throw new Error('a frame has no image data');
    }
    alpha ||= image.some((part) => part.fourcc === 'ALPH' || part.fourcc === 'VP8L');
    const header = Buffer.concat([
      uint24(frame.x / 2),
      uint24(frame.y / 2),
      uint24(frame.width - 1),
      uint24(frame.height - 1),
      uint24(Math.max(1, Math.min(0xffffff, Math.round(frame.duration)))),
      // Bit 1: do not blend (the rectangle replaces what is there); bit 0: no disposal.
      Buffer.from([0b10]),
    ]);
    return chunk(
      'ANMF',
      Buffer.concat([header, ...image.map((part) => chunk(part.fourcc, part.data))]),
    );
  });
  const vp8x = Buffer.concat([
    // Flags: animation (0x02), alpha (0x10) when a frame carries it.
    Buffer.from([0x02 | (alpha ? 0x10 : 0), 0, 0, 0]),
    uint24(width - 1),
    uint24(height - 1),
  ]);
  // Background colour (BGRA, opaque black) and loop count 0 (forever).
  const anim = Buffer.from([0, 0, 0, 0xff, 0, 0]);
  const body = Buffer.concat([
    Buffer.from('WEBP', 'ascii'),
    chunk('VP8X', vp8x),
    chunk('ANIM', anim),
    ...anmf,
  ]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}
