/**
 * Container structural sanity checks (MP4/MOV ISOBMFF and WebM/Matroska EBML),
 * trailing-data / polyglot detection, and pre-demux malware scanning hooks
 * (Guardian P8.24, matching ts-images P8.19).
 */

export type EmbeddedPayloadType = 'zip' | 'html' | 'script' | 'pe' | 'elf'

export type MediaContainerFormat = 'mp4' | 'mov' | 'webm' | 'mkv'

export interface MediaInspection {
  /** Detected container format, or null if unrecognized. */
  format: MediaContainerFormat | null
  /** Total input size in bytes. */
  byteLength: number
  /** Offset immediately after the last valid top-level box/element, or null. */
  logicalEnd: number | null
  /** Bytes present after `logicalEnd`. */
  trailingLength: number
  /** True when `trailingLength > 0`. */
  hasTrailingData: boolean
  /** Embedded polyglot payload signatures found in trailing bytes. */
  embeddedTypes: EmbeddedPayloadType[]
  /** True when `embeddedTypes.length > 0`. */
  polyglot: boolean
  /** Container structural sanity errors (truncated/oversized boxes or EBML elements). */
  structureErrors: string[]
  /** True when `structureErrors.length === 0`. */
  validStructure: boolean
}

export type PreDecodeScanVerdict =
  | boolean
  | { clean: true }
  | { clean: false, signature?: string, reason?: string }

export type PreDecodeScanner = (
  buffer: Uint8Array,
  inspection: MediaInspection,
) => PreDecodeScanVerdict | Promise<PreDecodeScanVerdict>

/** Minimal structural type matching `@zig-utils/anti-virus`'s `ZavEngine`. */
export interface ZavEngineLike {
  scanBuffer: (bytes: Uint8Array) => { verdict: string, signature?: string | null }
}

/**
 * Structurally typed adapter over `@zig-utils/anti-virus` (`ZavEngine`).
 */
export function createZavScanner(engine: ZavEngineLike): PreDecodeScanner {
  return (buffer: Uint8Array): PreDecodeScanVerdict => {
    const res = engine.scanBuffer(buffer)
    if (res.verdict === 'clean')
      return { clean: true }

    const signature = res.signature ?? undefined
    return {
      clean: false,
      ...(signature ? { signature } : {}),
      reason: res.verdict === 'infected'
        ? `malware detected: ${signature ?? 'unknown'}`
        : `scan verdict: ${res.verdict}`,
    }
  }
}

const KNOWN_ISOBMFF_TOP_BOXES = new Set([
  'ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'pnot',
  'moof', 'mfra', 'styp', 'sidx', 'ssix', 'prft', 'pdin',
  'meta', 'uuid', 'mehd', 'emsg',
])

const ISOBMFF_CONTAINER_BOXES = new Set([
  'moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'udta', 'moof', 'traf', 'mfra',
])

const MAX_BOX_DEPTH = 16

function readU32BE(b: Uint8Array, off: number): number {
  return ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0
}

function readU32LE(b: Uint8Array, off: number): number {
  return (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0
}

function readFourCC(b: Uint8Array, off: number): string {
  return String.fromCharCode(b[off], b[off + 1], b[off + 2], b[off + 3])
}

function isPrintableFourCC(b: Uint8Array, off: number): boolean {
  for (let i = 0; i < 4; i++) {
    const c = b[off + i]
    if (c < 0x20 || c > 0x7E)
      return false
  }
  return true
}

function indexOfBytes(haystack: Uint8Array, needle: readonly number[]): number {
  const limit = haystack.length - needle.length
  outer: for (let i = 0; i <= limit; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j])
        continue outer
    }
    return i
  }
  return -1
}

/** Detect embedded polyglot signatures (zip, html, script, pe, elf) in trailing data. */
export function detectEmbeddedPayloads(bytes: Uint8Array): EmbeddedPayloadType[] {
  if (bytes.length === 0)
    return []

  const found: EmbeddedPayloadType[] = []

  if (
    indexOfBytes(bytes, [0x50, 0x4B, 0x03, 0x04]) !== -1
    || indexOfBytes(bytes, [0x50, 0x4B, 0x05, 0x06]) !== -1
    || indexOfBytes(bytes, [0x50, 0x4B, 0x07, 0x08]) !== -1
  ) {
    found.push('zip')
  }

  if (indexOfBytes(bytes, [0x7F, 0x45, 0x4C, 0x46]) !== -1)
    found.push('elf')

  let isPe = false
  for (let i = 0; i + 64 <= bytes.length; i++) {
    if (bytes[i] === 0x4D && bytes[i + 1] === 0x5A) {
      const peOff = readU32LE(bytes, i + 60)
      if (
        peOff >= 64
        && i + peOff + 4 <= bytes.length
        && bytes[i + peOff] === 0x50
        && bytes[i + peOff + 1] === 0x45
        && bytes[i + peOff + 2] === 0x00
        && bytes[i + peOff + 3] === 0x00
      ) {
        isPe = true
        break
      }
    }
  }
  if (!isPe && indexOfBytes(bytes, [0x50, 0x45, 0x00, 0x00]) !== -1 && indexOfBytes(bytes, [0x4D, 0x5A]) !== -1)
    isPe = true
  if (isPe)
    found.push('pe')

  const sampleLen = Math.min(bytes.length, 64 * 1024)
  let lower = ''
  for (let i = 0; i < sampleLen; i++) {
    const c = bytes[i]
    lower += (c >= 0x41 && c <= 0x5A) ? String.fromCharCode(c + 32) : String.fromCharCode(c)
  }

  if (
    lower.includes('<!doctype html')
    || lower.includes('<html')
    || lower.includes('<head')
    || lower.includes('<body')
    || lower.includes('<iframe')
    || lower.includes('<svg')
  ) {
    found.push('html')
  }

  if (
    lower.includes('<script')
    || lower.includes('javascript:')
    || lower.includes('<?php')
    || lower.includes('#!/')
  ) {
    found.push('script')
  }

  return found
}

function isIsoBmff(buffer: Uint8Array): 'mp4' | 'mov' | null {
  if (buffer.length < 8)
    return null
  const firstType = readFourCC(buffer, 4)
  if (firstType === 'ftyp') {
    if (buffer.length >= 12) {
      const major = readFourCC(buffer, 8)
      if (major === 'qt  ')
        return 'mov'
    }
    return 'mp4'
  }
  if (firstType === 'moov' || firstType === 'mdat' || firstType === 'wide' || firstType === 'free') {
    const size = readU32BE(buffer, 0)
    if (size === 0 || size === 1 || size >= 8)
      return 'mov'
  }
  return null
}

function isEbml(buffer: Uint8Array): boolean {
  return (
    buffer.length >= 4
    && buffer[0] === 0x1A
    && buffer[1] === 0x45
    && buffer[2] === 0xDF
    && buffer[3] === 0xA3
  )
}

function walkIsoBmffBoxes(
  buffer: Uint8Array,
  start: number,
  end: number,
  depth: number,
  isTopLevel: boolean,
  errors: string[],
): number {
  if (depth > MAX_BOX_DEPTH) {
    errors.push(`MP4/MOV box nesting depth exceeds ${MAX_BOX_DEPTH}`)
    return start
  }

  let offset = start
  let count = 0
  while (offset < end) {
    if (offset + 8 > end) {
      if (isTopLevel && count > 0)
        return offset
      errors.push(`truncated MP4/MOV box header at offset ${offset}`)
      return offset
    }

    const rawSize = readU32BE(buffer, offset)
    const printable = isPrintableFourCC(buffer, offset + 4)
    const type = printable ? readFourCC(buffer, offset + 4) : ''

    if (isTopLevel && count > 0 && (!printable || !KNOWN_ISOBMFF_TOP_BOXES.has(type)))
      return offset

    if (!printable) {
      errors.push(`invalid non-ASCII MP4/MOV box type at offset ${offset}`)
      return offset
    }

    let boxSize = rawSize
    let headerSize = 8
    if (rawSize === 1) {
      if (offset + 16 > end) {
        errors.push(`truncated 64-bit box header for '${type}' at offset ${offset}`)
        return offset
      }
      const hi = readU32BE(buffer, offset + 8)
      const lo = readU32BE(buffer, offset + 12)
      boxSize = hi * 0x1_0000_0000 + lo
      headerSize = 16
    }
    else if (rawSize === 0) {
      boxSize = end - offset
    }

    if (!Number.isSafeInteger(boxSize) || boxSize < headerSize) {
      if (isTopLevel && count > 0)
        return offset
      errors.push(`invalid size ${boxSize} for MP4/MOV box '${type}' at offset ${offset}`)
      return offset
    }

    if (offset + boxSize > end) {
      errors.push(`MP4/MOV box '${type}' at offset ${offset} extends past container end (${offset + boxSize} > ${end})`)
      return offset
    }

    if (ISOBMFF_CONTAINER_BOXES.has(type)) {
      walkIsoBmffBoxes(buffer, offset + headerSize, offset + boxSize, depth + 1, false, errors)
    }

    offset += boxSize
    count++
  }

  return offset
}

interface VintResult {
  value: number
  length: number
  unknown: boolean
}

function readEbmlId(buffer: Uint8Array, offset: number, end: number): { id: number, length: number } | null {
  if (offset >= end)
    return null
  const first = buffer[offset]
  if (first === 0)
    return null
  let length = 1
  let mask = 0x80
  while ((first & mask) === 0 && length <= 4) {
    mask >>= 1
    length++
  }
  if (length > 4 || offset + length > end)
    return null
  let id = 0
  for (let i = 0; i < length; i++)
    id = id * 256 + buffer[offset + i]
  return { id, length }
}

function readEbmlSize(buffer: Uint8Array, offset: number, end: number): VintResult | null {
  if (offset >= end)
    return null
  const first = buffer[offset]
  if (first === 0)
    return null
  let length = 1
  let mask = 0x80
  while ((first & mask) === 0 && length <= 8) {
    mask >>= 1
    length++
  }
  if (length > 8 || offset + length > end)
    return null

  let value = first & (mask - 1)
  let allOnes = value === (mask - 1)
  for (let i = 1; i < length; i++) {
    const byte = buffer[offset + i]
    if (byte !== 0xFF)
      allOnes = false
    value = value * 256 + byte
  }
  return { value, length, unknown: allOnes }
}

const EBML_TOP_LEVEL_IDS = new Set([
  0x1A45DFA3, // EBML header
  0x18538067, // Segment
])

function inspectEbml(buffer: Uint8Array): MediaInspection {
  const errors: string[] = []
  let format: 'webm' | 'mkv' = 'mkv'
  let offset = 0
  let elementCount = 0

  while (offset < buffer.length) {
    const idRes = readEbmlId(buffer, offset, buffer.length)
    if (!idRes) {
      if (elementCount > 0)
        break
      errors.push(`invalid EBML element ID at offset ${offset}`)
      break
    }

    if (elementCount > 0 && !EBML_TOP_LEVEL_IDS.has(idRes.id)) {
      // Non-EBML trailing bytes after valid top-level EBML header / Segment
      break
    }

    const sizeRes = readEbmlSize(buffer, offset + idRes.length, buffer.length)
    if (!sizeRes) {
      errors.push(`truncated EBML element size at offset ${offset}`)
      break
    }

    const dataStart = offset + idRes.length + sizeRes.length
    if (sizeRes.unknown) {
      // Unknown-size Segment extends to EOF; validate child element headers inside it
      if (idRes.id === 0x18538067) {
        let childOff = dataStart
        while (childOff < buffer.length) {
          const cid = readEbmlId(buffer, childOff, buffer.length)
          if (!cid)
            break
          const csz = readEbmlSize(buffer, childOff + cid.length, buffer.length)
          if (!csz) {
            errors.push(`truncated EBML child element size at offset ${childOff}`)
            break
          }
          const cDataStart = childOff + cid.length + csz.length
          if (csz.unknown) {
            childOff = buffer.length
            break
          }
          if (cDataStart + csz.value > buffer.length) {
            errors.push(`EBML child element 0x${cid.id.toString(16)} at offset ${childOff} exceeds EOF`)
            break
          }
          childOff = cDataStart + csz.value
        }
        offset = childOff
      }
      else {
        errors.push(`unexpected unknown-size EBML element 0x${idRes.id.toString(16)} at offset ${offset}`)
      }
      elementCount++
      break
    }

    const dataEnd = dataStart + sizeRes.value
    if (!Number.isSafeInteger(dataEnd) || dataEnd > buffer.length) {
      errors.push(`EBML element 0x${idRes.id.toString(16)} at offset ${offset} extends past EOF (${dataEnd} > ${buffer.length})`)
      break
    }

    // Parse EBML Header children to identify webm vs matroska DocType
    if (idRes.id === 0x1A45DFA3) {
      let c = dataStart
      while (c < dataEnd) {
        const cid = readEbmlId(buffer, c, dataEnd)
        if (!cid) {
          errors.push(`malformed EBML header child ID at offset ${c}`)
          break
        }
        const csz = readEbmlSize(buffer, c + cid.length, dataEnd)
        if (!csz || csz.unknown) {
          errors.push(`malformed EBML header child size at offset ${c}`)
          break
        }
        const cStart = c + cid.length + csz.length
        const cEnd = cStart + csz.value
        if (cEnd > dataEnd) {
          errors.push(`EBML header child 0x${cid.id.toString(16)} exceeds EBML header`)
          break
        }
        if (cid.id === 0x4282) {
          // DocType
          let docType = ''
          for (let i = cStart; i < cEnd; i++) {
            if (buffer[i] !== 0)
              docType += String.fromCharCode(buffer[i])
          }
          if (docType.toLowerCase() === 'webm')
            format = 'webm'
        }
        c = cEnd
      }
    }

    offset = dataEnd
    elementCount++
  }

  const logicalEnd = offset > 0 ? offset : null
  const trailingLength = logicalEnd !== null && buffer.length > logicalEnd ? buffer.length - logicalEnd : 0
  const embeddedTypes = trailingLength > 0 && logicalEnd !== null
    ? detectEmbeddedPayloads(buffer.subarray(logicalEnd))
    : []

  return {
    format,
    byteLength: buffer.length,
    logicalEnd,
    trailingLength,
    hasTrailingData: trailingLength > 0,
    embeddedTypes,
    polyglot: embeddedTypes.length > 0,
    structureErrors: errors,
    validStructure: errors.length === 0,
  }
}

/**
 * Inspect a media container buffer (MP4/MOV or WebM/Matroska) for structural
 * sanity, trailing data past the logical container end, and embedded polyglot
 * payloads (zip, html, script, pe, elf).
 */
export function inspectMedia(buffer: Uint8Array): MediaInspection {
  if (isEbml(buffer))
    return inspectEbml(buffer)

  const isoFmt = isIsoBmff(buffer)
  if (isoFmt) {
    const errors: string[] = []
    const logicalEnd = walkIsoBmffBoxes(buffer, 0, buffer.length, 0, true, errors)
    const trailingLength = buffer.length > logicalEnd ? buffer.length - logicalEnd : 0
    const embeddedTypes = trailingLength > 0
      ? detectEmbeddedPayloads(buffer.subarray(logicalEnd))
      : []

    return {
      format: isoFmt,
      byteLength: buffer.length,
      logicalEnd: logicalEnd > 0 ? logicalEnd : null,
      trailingLength,
      hasTrailingData: trailingLength > 0,
      embeddedTypes,
      polyglot: embeddedTypes.length > 0,
      structureErrors: errors,
      validStructure: errors.length === 0,
    }
  }

  return {
    format: null,
    byteLength: buffer.length,
    logicalEnd: null,
    trailingLength: 0,
    hasTrailingData: false,
    embeddedTypes: [],
    polyglot: false,
    structureErrors: [],
    validStructure: true,
  }
}

export { inspectMedia as inspect }

/** Run an optional pre-demux scan hook and throw on rejection. */
export async function runPreDecodeScan(
  buffer: Uint8Array,
  inspection: MediaInspection,
  scanner: PreDecodeScanner,
): Promise<void> {
  const verdict = await scanner(buffer, inspection)
  const clean = typeof verdict === 'boolean' ? verdict : verdict.clean
  if (!clean) {
    const detail = typeof verdict === 'object' && verdict !== null && !verdict.clean
      ? (verdict.reason ?? (verdict.signature ? `malware detected: ${verdict.signature}` : 'rejected by scanner'))
      : 'rejected by scanner'
    throw new Error(`ts-videos: pre-demux scan rejected ${inspection.format ?? 'media'}: ${detail}`)
  }
}
