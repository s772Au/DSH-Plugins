/**
 * Read-only Zstandard helpers for DSH's concatenated-frame session logs.
 *
 * DSH appends one independent Zstandard frame per durable write batch. Some
 * Node zstd entry points decode only the first frame of a concatenation (and
 * on Node 24.20 the whole-buffer and streaming entry points return nothing for
 * a multi-frame input), so frames are located explicitly and decoded either in
 * one verified native call or frame by frame.
 */

import * as zlib from 'node:zlib'
import { RecallError, errorText } from './recall-error.mjs'

const ZSTD_MAGIC = 0xFD2FB528
const ZSTD_SKIPPABLE_MAGIC_MASK = 0xFFFFFFF0
const ZSTD_SKIPPABLE_MAGIC = 0x184D2A50

/**
 * Split a buffer that starts at a frame boundary into complete frames.
 * Skippable frames are skipped; an incomplete trailing frame is returned as
 * `tail` and never included in `frames`.
 * @param {Buffer|Uint8Array} input
 * @returns {{frames: Buffer[], tail: Buffer, ignoredTailBytes: number}}
 */
export function splitZstdFrames(input) {
  let buffer = Buffer.isBuffer(input) ? input : Buffer.from(input)
  const frames = []
  let offset = 0
  while (offset + 4 <= buffer.length) {
    const magic = buffer.readUInt32LE(offset)
    if ((magic & ZSTD_SKIPPABLE_MAGIC_MASK) === ZSTD_SKIPPABLE_MAGIC) {
      if (offset + 8 > buffer.length) break
      const frameSize = buffer.readUInt32LE(offset + 4)
      const end = offset + 8 + frameSize
      if (end > buffer.length) break
      offset = end
      continue
    }
    if (magic !== ZSTD_MAGIC) {
      throw new RecallError('INVALID_ZSTD', `invalid Zstandard frame magic at byte ${offset}`)
    }
    const end = zstdFrameEnd(buffer, offset)
    if (end === null) break
    frames.push(buffer.subarray(offset, end))
    offset = end
  }
  return { frames, tail: buffer.subarray(offset), ignoredTailBytes: buffer.length - offset }
}

/** Return the byte offset just after one complete Zstandard frame, or null when truncated. */
function zstdFrameEnd(buffer, start) {
  let cursor = start + 4
  if (cursor >= buffer.length) return null
  const descriptor = buffer[cursor]
  cursor += 1
  if ((descriptor & 0x18) !== 0) {
    throw new RecallError('INVALID_ZSTD', `reserved Zstandard frame-header bit at byte ${cursor - 1}`)
  }
  const contentSizeFlag = descriptor >>> 6
  const singleSegment = (descriptor & 0x20) !== 0
  const checksumFlag = (descriptor & 0x04) !== 0
  const dictionaryIdFlag = descriptor & 0x03

  if (!singleSegment) {
    cursor += 1 // Window_Descriptor
    if (cursor > buffer.length) return null
  }
  const dictionaryIdBytes = [0, 1, 2, 4][dictionaryIdFlag]
  cursor += dictionaryIdBytes
  let contentSizeBytes = 0
  if (contentSizeFlag === 0) contentSizeBytes = singleSegment ? 1 : 0
  else if (contentSizeFlag === 1) contentSizeBytes = 2
  else if (contentSizeFlag === 2) contentSizeBytes = 4
  else contentSizeBytes = 8
  cursor += contentSizeBytes
  if (cursor > buffer.length) return null

  while (true) {
    if (cursor + 3 > buffer.length) return null
    const blockHeader = buffer[cursor] | (buffer[cursor + 1] << 8) | (buffer[cursor + 2] << 16)
    cursor += 3
    const lastBlock = (blockHeader & 1) !== 0
    const blockType = (blockHeader >>> 1) & 0x03
    const blockSize = blockHeader >>> 3
    if (blockType === 3) {
      throw new RecallError('INVALID_ZSTD', `reserved Zstandard block type at byte ${cursor - 3}`)
    }
    cursor += blockType === 1 ? 1 : blockSize // RLE carries one literal byte
    if (cursor > buffer.length) return null
    if (lastBlock) break
  }
  if (checksumFlag) {
    cursor += 4
    if (cursor > buffer.length) return null
  }
  return cursor
}

function assertNotAborted(signal) {
  if (signal?.aborted) {
    const error = new Error('The operation was aborted')
    error.name = 'AbortError'
    throw error
  }
}

/** Decode one frame, or an empty Buffer for a frame with no content. */
function decompressFrame(frame) {
  if (frame.length === 0) return Buffer.alloc(0)
  return zlib.zstdDecompressSync(frame)
}

/**
 * Decode a frame concatenation that starts at a frame boundary.
 * @param {Buffer} buffer
 * @param {{signal?: AbortSignal, recoverTornTail?: boolean}} [options]
 * @returns {{buffer: Buffer, ignoredTailBytes: number, recoveredTailBytes: number, frames: number}}
 */
export function decompressZstdFrames(buffer, options = {}) {
  const signal = options.signal
  const { frames, tail, ignoredTailBytes } = splitZstdFrames(buffer)
  if (frames.length === 0) {
    throw new RecallError('INVALID_ZSTD', 'Zstandard log contains no complete frame')
  }
  const recoveredTailBytes = (complete) => {
    let recovered = Buffer.alloc(0)
    if (options.recoverTornTail !== false && ignoredTailBytes > 0 && tail.length > 0) {
      try {
        // Mirrors DSH's recovery: flush decoding returns plaintext from
        // complete blocks already present in the torn final frame. A final
        // partial JSON line is skipped by the line parser.
        recovered = zlib.zstdDecompressSync(tail, { finishFlush: zlib.constants.ZSTD_e_flush })
      } catch {
        recovered = Buffer.alloc(0)
      }
    }
    return {
      buffer: recovered.length > 0 ? Buffer.concat([complete, recovered]) : complete,
      ignoredTailBytes,
      recoveredTailBytes: recovered.length,
      frames: frames.length,
    }
  }
  if (frames.length === 1) {
    try {
      return recoveredTailBytes(decompressFrame(frames[0]))
    } catch (error) {
      throw new RecallError('INVALID_ZSTD', `cannot decompress Zstandard frame (${errorText(error)})`, { cause: error })
    }
  }
  // Newer runtimes (for example Electron's Node 24.22) decode the complete
  // concatenation in one native call and are much faster that way. Earlier
  // Node 24 releases return nothing for a multi-frame input; verify both ends
  // before trusting the one-shot result and otherwise decode each frame.
  try {
    const first = decompressFrame(frames[0])
    const last = decompressFrame(frames[frames.length - 1])
    const whole = zlib.zstdDecompressSync(buffer)
    if (
      first.length > 0
      && last.length > 0
      && whole.length >= first.length + last.length
      && whole.subarray(0, first.length).equals(first)
      && whole.subarray(whole.length - last.length).equals(last)
    ) {
      return recoveredTailBytes(whole)
    }
  } catch {
    // Fall through to explicit per-frame decoding for a precise error.
  }
  const parts = []
  for (let index = 0; index < frames.length; index += 1) {
    assertNotAborted(signal)
    try {
      // DSH writes one small independent frame per durable batch; synchronous
      // per-frame decoding avoids hundreds of thousands of promises and yields
      // between files at the caller's async boundary.
      parts.push(decompressFrame(frames[index]))
    } catch (error) {
      throw new RecallError('INVALID_ZSTD', `cannot decompress Zstandard frame ${index + 1} (${errorText(error)})`, { cause: error })
    }
  }
  return recoveredTailBytes(Buffer.concat(parts))
}

/** True when this runtime can compress Zstandard data. */
export function hasZstdCompressor() {
  return typeof zlib.zstdCompressSync === 'function'
}

/** Compress one chunk into a single Zstandard frame at a fast level. */
export function compressZstdFrame(chunk) {
  if (typeof zlib.zstdCompressSync !== 'function') {
    throw new RecallError('UNSUPPORTED_FORMAT', 'this Node.js runtime has no Zstandard compressor')
  }
  const levelKey = zlib.constants.ZSTD_c_compressionLevel ?? 100
  return zlib.zstdCompressSync(chunk, { params: { [levelKey]: 1 } })
}
