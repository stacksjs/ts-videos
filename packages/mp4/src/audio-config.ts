/**
 * The FLAC, ALAC and Opus decoder records, in the shape a decoder takes and
 * the shape an MP4 keeps them in.
 *
 * A track's `codecDescription` is what WebCodecs calls the description, and
 * what a Matroska file keeps as CodecPrivate:
 *
 * - FLAC: "fLaC" followed by the metadata blocks, STREAMINFO first. An MP4
 *   keeps the blocks in a `dfLa` box, after a version and flags, without the
 *   "fLaC" marker.
 * - ALAC: the 24-byte ALACSpecificConfig, the "magic cookie". An MP4 keeps it
 *   in an `alac` box inside the `alac` sample entry, after a version and flags.
 * - Opus: the OpusHead, as an Ogg file starts. An MP4 keeps the same fields in
 *   a `dOps` box, big-endian and without the "OpusHead" magic.
 *
 * The decoders read the description; the wrapping is this file's business and
 * the muxers'.
 */

import { parseAacAudioSpecificConfig } from 'ts-videos/codecs'
import { esdsPayloadFor } from './aac'

const FLAC_MARKER = [0x66, 0x4C, 0x61, 0x43] // "fLaC"
const OPUS_HEAD = [0x4F, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64] // "OpusHead"
const ALAC_CONFIG_LENGTH = 24

function startsWith(bytes: Uint8Array, prefix: number[]): boolean {
  return bytes.byteLength >= prefix.length && prefix.every((byte, i) => bytes[i] === byte)
}

/** A FLAC description from a `dfLa` box's contents: the metadata blocks after "fLaC". */
export function flacDescriptionFromDfla(payload: Uint8Array): Uint8Array | undefined {
  // Version and flags, then at least one block header.
  if (payload.byteLength < 8 || payload[0] !== 0)
    return undefined
  // The four bytes of version and flags make way for the four of the marker.
  const description = new Uint8Array(payload.byteLength)
  description.set(FLAC_MARKER)
  description.set(payload.subarray(4), 4)
  return description
}

/**
 * The description a sample entry's child box holds, for the FLAC, ALAC and
 * Opus boxes; undefined for any other box, or one too short to be whole.
 */
export function audioRecordFrom(type: string, payload: Uint8Array): Uint8Array | undefined {
  switch (type) {
    case 'dfLa': return flacDescriptionFromDfla(payload)
    case 'alac': return alacConfigFromAlacBox(payload)
    case 'dOps': return opusHeadFromDops(payload)
    default: return undefined
  }
}

/**
 * What a decoder record states about the sound: rate, channel count and bit
 * depth for FLAC and ALAC, the channel count for AAC. They outrank the sample
 * entry's. Apple writes AAC's and ALAC's entries as 2 channels whatever the
 * sound is, and ALAC's at 44.1 kHz; the entry has no room for rates above
 * 65535 Hz.
 */
export function audioFormatFromRecord(codec: string, record: Uint8Array | undefined): { sampleRate?: number, channels?: number, bitsPerSample?: number } | undefined {
  if (!record)
    return undefined
  // AAC's rate stays the entry's: with SBR the record names two, the core's and the output's.
  if (codec === 'aac') {
    try {
      const config = parseAacAudioSpecificConfig(record)
      // Parametric stereo makes two channels of a mono core.
      const channels = config.psPresentFlag ? 2 : config.channels
      return channels ? { channels } : undefined
    }
    catch {
      return undefined
    }
  }
  if (codec === 'alac' && record.byteLength >= ALAC_CONFIG_LENGTH) {
    const view = new DataView(record.buffer, record.byteOffset, record.byteLength)
    return { sampleRate: view.getUint32(20), channels: record[9], bitsPerSample: record[5] }
  }
  // "fLaC", a block header, then STREAMINFO, which the format puts first.
  if (codec === 'flac' && record.byteLength >= 8 + 18 && startsWith(record, FLAC_MARKER) && (record[4] & 0x7F) === 0) {
    const info = record.subarray(8)
    return {
      sampleRate: (info[10] << 12) | (info[11] << 4) | (info[12] >> 4),
      channels: ((info[12] >> 1) & 0x07) + 1,
      bitsPerSample: (((info[12] & 0x01) << 4) | (info[13] >> 4)) + 1,
    }
  }
  return undefined
}

/**
 * The child box an audio sample entry carries its decoder record in, or null
 * when there is no record to write. AAC always gets a well-formed `esds`,
 * built from whatever record the track came with.
 */
export function audioConfigBox(config: { codec: string, codecDescription?: Uint8Array, sampleRate: number, channels: number, bitrate?: number }): { type: string, payload: Uint8Array } | null {
  if (config.codec === 'aac')
    return { type: 'esds', payload: esdsPayloadFor(config) }
  const description = config.codecDescription
  if (!description?.byteLength)
    return null
  if (config.codec === 'flac')
    return { type: 'dfLa', payload: dflaPayloadFor(description) }
  if (config.codec === 'alac')
    return { type: 'alac', payload: alacBoxPayloadFor(description) }
  // A description that is not an OpusHead is taken to be a `dOps` payload already.
  if (config.codec === 'opus')
    return { type: 'dOps', payload: dopsPayloadFor(description) ?? description }
  return { type: 'esds', payload: description }
}

/** A `dfLa` box's contents from a FLAC description, with or without its "fLaC" marker. */
export function dflaPayloadFor(description: Uint8Array): Uint8Array {
  const blocks = startsWith(description, FLAC_MARKER) ? description.subarray(4) : description
  const payload = new Uint8Array(4 + blocks.byteLength)
  payload.set(blocks, 4)
  return payload
}

/** The ALACSpecificConfig inside an `alac` box's contents. */
export function alacConfigFromAlacBox(payload: Uint8Array): Uint8Array | undefined {
  if (payload.byteLength < 4 + ALAC_CONFIG_LENGTH)
    return undefined
  return payload.slice(4, 4 + ALAC_CONFIG_LENGTH)
}

/** An `alac` box's contents from an ALACSpecificConfig: version and flags, then the config. */
export function alacBoxPayloadFor(config: Uint8Array): Uint8Array {
  const payload = new Uint8Array(4 + config.byteLength)
  payload.set(config, 4)
  return payload
}

/** An OpusHead from a `dOps` box's contents. */
export function opusHeadFromDops(payload: Uint8Array): Uint8Array | undefined {
  // Version 0, channels, pre-skip, input rate, gain, mapping family: 11 bytes.
  if (payload.byteLength < 11 || payload[0] !== 0)
    return undefined
  const family = payload[10]
  const channels = payload[1]
  // Family 0 stops here; the others add stream counts and a channel mapping.
  const mappingLength = family === 0 ? 0 : 2 + channels
  if (payload.byteLength < 11 + mappingLength)
    return undefined
  const source = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const head = new Uint8Array(19 + mappingLength)
  const view = new DataView(head.buffer)
  head.set(OPUS_HEAD)
  head[8] = 1
  head[9] = channels
  view.setUint16(10, source.getUint16(2), true)
  view.setUint32(12, source.getUint32(4), true)
  view.setInt16(16, source.getInt16(8), true)
  head[18] = family
  head.set(payload.subarray(11, 11 + mappingLength), 19)
  return head
}

/** A `dOps` box's contents from an OpusHead, or undefined when the bytes are not one. */
export function dopsPayloadFor(head: Uint8Array): Uint8Array | undefined {
  if (head.byteLength < 19 || !startsWith(head, OPUS_HEAD))
    return undefined
  const family = head[18]
  const channels = head[9]
  const mappingLength = family === 0 ? 0 : 2 + channels
  if (head.byteLength < 19 + mappingLength)
    return undefined
  const source = new DataView(head.buffer, head.byteOffset, head.byteLength)
  const payload = new Uint8Array(11 + mappingLength)
  const view = new DataView(payload.buffer)
  payload[0] = 0
  payload[1] = channels
  view.setUint16(2, source.getUint16(10, true))
  view.setUint32(4, source.getUint32(12, true))
  view.setInt16(8, source.getInt16(16, true))
  payload[10] = family
  payload.set(head.subarray(19, 19 + mappingLength), 11)
  return payload
}
