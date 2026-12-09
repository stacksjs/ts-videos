/**
 * MPEG Transport Stream (MPEG-TS) codec package for ts-videos
 * Implements demuxing/muxing with PAT/PMT parsing
 */

import type { Source, Target, VideoTrack, AudioTrack, Track, EncodedPacket, MediaMetadata, VideoCodec, AudioCodec } from 'ts-videos'
import { InputFormat, OutputFormat, Demuxer, Muxer, Reader, parseH264Sps, parseH265Sps, splitAnnexBNalUnits } from 'ts-videos'

// MPEG-TS constants
const TS_PACKET_SIZE = 188
const TS_SYNC_BYTE = 0x47
const PAT_PID = 0x0000
const _SDT_PID = 0x0011
const _NULL_PID = 0x1FFF

// Stream types
const STREAM_TYPE_MPEG1_VIDEO = 0x01
const STREAM_TYPE_MPEG2_VIDEO = 0x02
const STREAM_TYPE_MPEG1_AUDIO = 0x03
const STREAM_TYPE_MPEG2_AUDIO = 0x04
const _STREAM_TYPE_PRIVATE = 0x06
const STREAM_TYPE_AAC = 0x0F
const STREAM_TYPE_H264 = 0x1B
const STREAM_TYPE_H265 = 0x24
const STREAM_TYPE_AC3 = 0x81
const STREAM_TYPE_DTS = 0x82
const STREAM_TYPE_TRUEHD = 0x83

interface TsPacket {
  syncByte: number
  transportErrorIndicator: boolean
  payloadUnitStartIndicator: boolean
  transportPriority: boolean
  pid: number
  scramblingControl: number
  adaptationFieldControl: number
  continuityCounter: number
  adaptationField?: AdaptationField
  payload?: Uint8Array
}

interface AdaptationField {
  length: number
  discontinuityIndicator: boolean
  randomAccessIndicator: boolean
  elementaryStreamPriorityIndicator: boolean
  pcrFlag: boolean
  opcrFlag: boolean
  splicingPointFlag: boolean
  transportPrivateDataFlag: boolean
  adaptationFieldExtensionFlag: boolean
  pcr?: bigint
  opcr?: bigint
}

interface ProgramAssociationTable {
  transportStreamId: number
  programs: Map<number, number> // program_number -> PMT PID
}

interface ProgramMapTable {
  programNumber: number
  pcrPid: number
  streams: PmtStream[]
}

interface PmtStream {
  streamType: number
  elementaryPid: number
  esInfo: Uint8Array
}

interface ElementaryStream {
  pid: number
  streamType: number
  track: Track | null
  packets: TsElementaryPacket[]
  pesBuffer: Uint8Array[]
  pesLength: number
}

interface TsElementaryPacket {
  data: Uint8Array
  pts?: number
  dts?: number
  isKeyframe: boolean
}

function parsePacket(data: Uint8Array, offset: number): TsPacket | null {
  if (offset + TS_PACKET_SIZE > data.length) return null

  const syncByte = data[offset]
  if (syncByte !== TS_SYNC_BYTE) return null

  const b1 = data[offset + 1]
  const b2 = data[offset + 2]
  const b3 = data[offset + 3]

  const packet: TsPacket = {
    syncByte,
    transportErrorIndicator: (b1 & 0x80) !== 0,
    payloadUnitStartIndicator: (b1 & 0x40) !== 0,
    transportPriority: (b1 & 0x20) !== 0,
    pid: ((b1 & 0x1F) << 8) | b2,
    scramblingControl: (b3 >> 6) & 0x03,
    adaptationFieldControl: (b3 >> 4) & 0x03,
    continuityCounter: b3 & 0x0F,
  }

  let payloadStart = offset + 4

  // Parse adaptation field
  if (packet.adaptationFieldControl === 2 || packet.adaptationFieldControl === 3) {
    const afLength = data[payloadStart]
    payloadStart++

    if (afLength > 0) {
      const afFlags = data[payloadStart]
      packet.adaptationField = {
        length: afLength,
        discontinuityIndicator: (afFlags & 0x80) !== 0,
        randomAccessIndicator: (afFlags & 0x40) !== 0,
        elementaryStreamPriorityIndicator: (afFlags & 0x20) !== 0,
        pcrFlag: (afFlags & 0x10) !== 0,
        opcrFlag: (afFlags & 0x08) !== 0,
        splicingPointFlag: (afFlags & 0x04) !== 0,
        transportPrivateDataFlag: (afFlags & 0x02) !== 0,
        adaptationFieldExtensionFlag: (afFlags & 0x01) !== 0,
      }

      let afOffset = payloadStart + 1

      // Parse PCR
      if (packet.adaptationField.pcrFlag && afOffset + 6 <= payloadStart + afLength) {
        const pcrBase = (BigInt(data[afOffset]) << 25n) |
          (BigInt(data[afOffset + 1]) << 17n) |
          (BigInt(data[afOffset + 2]) << 9n) |
          (BigInt(data[afOffset + 3]) << 1n) |
          (BigInt(data[afOffset + 4]) >> 7n)
        const pcrExt = ((data[afOffset + 4] & 0x01) << 8) | data[afOffset + 5]
        packet.adaptationField.pcr = pcrBase * 300n + BigInt(pcrExt)
        afOffset += 6
      }
    }

    payloadStart += afLength
  }

  // Extract payload
  if (packet.adaptationFieldControl === 1 || packet.adaptationFieldControl === 3) {
    const payloadEnd = offset + TS_PACKET_SIZE
    if (payloadStart < payloadEnd) {
      packet.payload = data.subarray(payloadStart, payloadEnd)
    }
  }

  return packet
}

function parsePat(payload: Uint8Array): ProgramAssociationTable | null {
  if (payload.length < 8) return null

  // Skip pointer field if present
  let offset = payload[0] + 1

  const tableId = payload[offset]
  if (tableId !== 0x00) return null

  const sectionLength = ((payload[offset + 1] & 0x0F) << 8) | payload[offset + 2]
  const transportStreamId = (payload[offset + 3] << 8) | payload[offset + 4]

  const pat: ProgramAssociationTable = {
    transportStreamId,
    programs: new Map(),
  }

  // Parse program entries
  const entriesEnd = offset + 3 + sectionLength - 4 // -4 for CRC
  for (let i = offset + 8; i < entriesEnd && i + 4 <= payload.length; i += 4) {
    const programNumber = (payload[i] << 8) | payload[i + 1]
    const pid = ((payload[i + 2] & 0x1F) << 8) | payload[i + 3]
    pat.programs.set(programNumber, pid)
  }

  return pat
}

function parsePmt(payload: Uint8Array): ProgramMapTable | null {
  if (payload.length < 12) return null

  // Skip pointer field if present
  let offset = payload[0] + 1

  const tableId = payload[offset]
  if (tableId !== 0x02) return null

  const sectionLength = ((payload[offset + 1] & 0x0F) << 8) | payload[offset + 2]
  const programNumber = (payload[offset + 3] << 8) | payload[offset + 4]
  const pcrPid = ((payload[offset + 8] & 0x1F) << 8) | payload[offset + 9]
  const programInfoLength = ((payload[offset + 10] & 0x0F) << 8) | payload[offset + 11]

  const pmt: ProgramMapTable = {
    programNumber,
    pcrPid,
    streams: [],
  }

  // Parse stream entries
  let streamOffset = offset + 12 + programInfoLength
  const sectionEnd = offset + 3 + sectionLength - 4 // -4 for CRC

  while (streamOffset + 5 <= sectionEnd && streamOffset + 5 <= payload.length) {
    const streamType = payload[streamOffset]
    const elementaryPid = ((payload[streamOffset + 1] & 0x1F) << 8) | payload[streamOffset + 2]
    const esInfoLength = ((payload[streamOffset + 3] & 0x0F) << 8) | payload[streamOffset + 4]

    const esInfo = payload.subarray(streamOffset + 5, streamOffset + 5 + esInfoLength)

    pmt.streams.push({ streamType, elementaryPid, esInfo })
    streamOffset += 5 + esInfoLength
  }

  return pmt
}

/** The 33-bit 90 kHz clock's span in seconds: it goes round after about 26.5 hours. */
const CLOCK_WRAP = 2 ** 33 / 90000

/** How long a stream's frames last: the usual step between its times, in order. */
function frameLengthOf(sortedTimes: number[]): number {
  const steps = sortedTimes.slice(1).map((time, i) => time - sortedTimes[i]).filter(step => step > 0).sort((a, b) => a - b)
  return steps.length === 0 ? 0 : steps[Math.floor(steps.length / 2)]
}

function parsePes(data: Uint8Array): { pts?: number, dts?: number, payload: Uint8Array } | null {
  if (data.length < 9) return null

  // Check PES start code
  if (data[0] !== 0x00 || data[1] !== 0x00 || data[2] !== 0x01) {
    return null
  }

  const _streamId = data[3]
  const _pesPacketLength = (data[4] << 8) | data[5]
  const headerDataLength = data[8]

  let pts: number | undefined
  let dts: number | undefined

  const ptsDtsFlags = (data[7] >> 6) & 0x03

  if (ptsDtsFlags >= 2 && data.length >= 14) {
    // PTS present: 33 bits, the top three worth 2^30 each step
    pts = (((data[9] >> 1) & 0x07) * 0x40000000) +
          ((data[10] << 22) | ((data[11] >> 1) << 15) | (data[12] << 7) | (data[13] >> 1))
    pts = pts / 90000 // Convert to seconds
  }

  if (ptsDtsFlags === 3 && data.length >= 19) {
    // DTS present, laid out as the PTS
    dts = (((data[14] >> 1) & 0x07) * 0x40000000) +
          ((data[15] << 22) | ((data[16] >> 1) << 15) | (data[17] << 7) | (data[18] >> 1))
    dts = dts / 90000 // Convert to seconds
  }

  const payloadStart = 9 + headerDataLength
  const payload = data.subarray(payloadStart)

  return { pts, dts, payload }
}

function streamTypeToCodec(streamType: number): string {
  switch (streamType) {
    case STREAM_TYPE_MPEG1_VIDEO: return 'mpeg1'
    case STREAM_TYPE_MPEG2_VIDEO: return 'mpeg2'
    case STREAM_TYPE_MPEG1_AUDIO: return 'mp3'
    case STREAM_TYPE_MPEG2_AUDIO: return 'mp3'
    case STREAM_TYPE_AAC: return 'aac'
    case STREAM_TYPE_H264: return 'h264'
    case STREAM_TYPE_H265: return 'h265'
    case STREAM_TYPE_AC3: return 'ac3'
    case STREAM_TYPE_DTS: return 'dts'
    case STREAM_TYPE_TRUEHD: return 'truehd'
    default: return 'unknown'
  }
}

function isVideoStreamType(streamType: number): boolean {
  return streamType === STREAM_TYPE_MPEG1_VIDEO ||
    streamType === STREAM_TYPE_MPEG2_VIDEO ||
    streamType === STREAM_TYPE_H264 ||
    streamType === STREAM_TYPE_H265
}

const AAC_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350]

/** The ADTS frames a PES payload holds, each with its header; null when it does not start with one. */
function adtsFramesOf(payload: Uint8Array): { data: Uint8Array, sampleRate: number }[] | null {
  const frames: { data: Uint8Array, sampleRate: number }[] = []
  let at = 0
  while (at + 7 <= payload.length && payload[at] === 0xFF && (payload[at + 1] & 0xF6) === 0xF0) {
    const length = ((payload[at + 3] & 0x03) << 11) | (payload[at + 4] << 3) | (payload[at + 5] >> 5)
    const sampleRate = AAC_SAMPLE_RATES[(payload[at + 2] >> 2) & 0x0F]
    if (length < 7 || at + length > payload.length || !sampleRate)
      break
    frames.push({ data: payload.subarray(at, at + length), sampleRate })
    at += length
  }
  return frames.length && at === payload.length ? frames : null
}

const MPEG_AUDIO_RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] }

/**
 * An audio stream's rate and channel count from its first frame header, and
 * for AAC the AudioSpecificConfig its ADTS header implies, which decoders
 * are configured with.
 */
function audioFormatOf(streamType: number, packets: { data: Uint8Array }[]): { sampleRate: number, channels: number, config?: Uint8Array } | null {
  const data = packets[0]?.data
  if (!data || data.length < 7 || data[0] !== 0xFF)
    return null
  if (streamType === STREAM_TYPE_AAC && (data[1] & 0xF6) === 0xF0) {
    const objectType = ((data[2] >> 6) & 0x03) + 1
    const rateIndex = (data[2] >> 2) & 0x0F
    const channels = ((data[2] & 0x01) << 2) | (data[3] >> 6)
    const sampleRate = AAC_SAMPLE_RATES[rateIndex]
    if (!sampleRate || !channels)
      return null
    const config = new Uint8Array([(objectType << 3) | (rateIndex >> 1), ((rateIndex & 0x01) << 7) | (channels << 3)])
    return { sampleRate, channels, config }
  }
  if ((streamType === STREAM_TYPE_MPEG1_AUDIO || streamType === STREAM_TYPE_MPEG2_AUDIO) && (data[1] & 0xE0) === 0xE0) {
    const sampleRate = MPEG_AUDIO_RATES[(data[1] >> 3) & 0x03]?.[(data[2] >> 2) & 0x03]
    if (!sampleRate)
      return null
    return { sampleRate, channels: (data[3] >> 6) === 3 ? 1 : 2 }
  }
  return null
}

/** How many of a stream's first packets to search for its sequence parameter set. */
const SPS_SEARCH_PACKETS = 120

/**
 * An H.264 or H.265 stream's picture size, cropped, from the first sequence
 * parameter set its packets carry; null when there is none, or none parses.
 */
function videoSizeOf(streamType: number, packets: { data: Uint8Array }[]): { width: number, height: number } | null {
  if (streamType !== STREAM_TYPE_H264 && streamType !== STREAM_TYPE_H265)
    return null
  // The SPS travels with each keyframe; a stream cut mid-GOP reaches one a few packets in.
  for (const packet of packets.slice(0, SPS_SEARCH_PACKETS)) {
    for (const nal of splitAnnexBNalUnits(packet.data)) {
      const isSps = streamType === STREAM_TYPE_H264 ? (nal[0] & 0x1F) === 7 : ((nal[0] >> 1) & 0x3F) === 33
      if (!isSps)
        continue
      try {
        const sps = streamType === STREAM_TYPE_H264 ? parseH264Sps(nal) : parseH265Sps(nal)
        if (sps.width > 0 && sps.height > 0)
          return { width: sps.width, height: sps.height }
      }
      catch {
        // A damaged SPS: the next keyframe brings another.
      }
    }
  }
  return null
}

function isAudioStreamType(streamType: number): boolean {
  return streamType === STREAM_TYPE_MPEG1_AUDIO ||
    streamType === STREAM_TYPE_MPEG2_AUDIO ||
    streamType === STREAM_TYPE_AAC ||
    streamType === STREAM_TYPE_AC3 ||
    streamType === STREAM_TYPE_DTS ||
    streamType === STREAM_TYPE_TRUEHD
}

export class TsDemuxer extends Demuxer {
  private pat: ProgramAssociationTable | null = null
  private pmts: Map<number, ProgramMapTable> = new Map()
  private streams: Map<number, ElementaryStream> = new Map()
  private currentPacketIndex: Map<number, number> = new Map()
  /** The last time read, on any stream, carried past the clock's wraps: the next is read as the nearest to it. */
  private lastClock: number | undefined
  /** The stream's first time on its own clock. Broadcast and HLS clocks start anywhere; times are given from here. */
  private startTime = 0

  get formatName(): string {
    return 'mpegts'
  }

  get mimeType(): string {
    return 'video/mp2t'
  }

  async init(): Promise<void> {
    await this.initOnce(async () => {
      await this.parseStream()
      this.buildTracks()
    })
  }

  private async parseStream(): Promise<void> {
    this.reader.position = 0
    const fileSize = await this.reader.getSize() ?? 0

    // Read in chunks for efficiency
    const chunkSize = TS_PACKET_SIZE * 1000
    const pmtPids: Set<number> = new Set()

    while (this.reader.position < fileSize) {
      const chunk = await this.reader.readBytes(Math.min(chunkSize, fileSize - this.reader.position))
      if (!chunk) break

      let offset = 0

      // Find sync byte
      while (offset < chunk.length && chunk[offset] !== TS_SYNC_BYTE) {
        offset++
      }

      while (offset + TS_PACKET_SIZE <= chunk.length) {
        const packet = parsePacket(chunk, offset)
        if (!packet) {
          offset++
          continue
        }

        if (packet.pid === PAT_PID && packet.payload) {
          const pat = parsePat(packet.payload)
          if (pat) {
            this.pat = pat
            for (const [progNum, pmtPid] of pat.programs) {
              if (progNum !== 0) { // Skip NIT
                pmtPids.add(pmtPid)
              }
            }
          }
        }
        else if (pmtPids.has(packet.pid) && packet.payload) {
          const pmt = parsePmt(packet.payload)
          if (pmt) {
            this.pmts.set(packet.pid, pmt)
            for (const stream of pmt.streams) {
              if (!this.streams.has(stream.elementaryPid)) {
                this.streams.set(stream.elementaryPid, {
                  pid: stream.elementaryPid,
                  streamType: stream.streamType,
                  track: null,
                  packets: [],
                  pesBuffer: [],
                  pesLength: 0,
                })
              }
            }
          }
        }
        else if (this.streams.has(packet.pid) && packet.payload) {
          const stream = this.streams.get(packet.pid)!

          if (packet.payloadUnitStartIndicator) {
            // Flush previous PES packet
            if (stream.pesBuffer.length > 0) {
              this.flushPesPacket(stream)
            }
          }

          stream.pesBuffer.push(packet.payload)
          stream.pesLength += packet.payload.length
        }

        offset += TS_PACKET_SIZE
      }
    }

    // Flush remaining PES packets
    for (const stream of this.streams.values()) {
      if (stream.pesBuffer.length > 0) {
        this.flushPesPacket(stream)
      }
    }
  }

  private flushPesPacket(stream: ElementaryStream): void {
    const totalLength = stream.pesBuffer.reduce((sum, buf) => sum + buf.length, 0)
    const pesData = new Uint8Array(totalLength)
    let offset = 0
    for (const buf of stream.pesBuffer) {
      pesData.set(buf, offset)
      offset += buf.length
    }

    stream.pesBuffer = []
    stream.pesLength = 0

    const parsed = parsePes(pesData)
    const pes = parsed && this.unwrapClock(parsed)
    if (pes && pes.payload.length > 0) {
      const isKeyframe = isVideoStreamType(stream.streamType)
        ? this.detectKeyframe(pes.payload, stream.streamType)
        : true

      const frames = stream.streamType === STREAM_TYPE_AAC ? adtsFramesOf(pes.payload) : null
      if (frames) {
        // A PES may carry several ADTS frames; each is a packet of its own, 1024 samples after the last.
        frames.forEach((frame, i) => {
          const offset = i * 1024 / frame.sampleRate
          stream.packets.push({
            data: frame.data,
            pts: pes.pts === undefined ? undefined : pes.pts + offset,
            dts: pes.dts === undefined ? undefined : pes.dts + offset,
            isKeyframe: true,
          })
        })
      }
      else {
        stream.packets.push({
          data: pes.payload,
          pts: pes.pts,
          dts: pes.dts,
          isKeyframe,
        })
      }
    }
  }

  /** A PES's times carried past the 33-bit clock's wraps, each the nearest to the last time read. */
  private unwrapClock<T extends { pts?: number, dts?: number }>(pes: T): T {
    const near = (time: number | undefined, previous: number | undefined): number | undefined =>
      time === undefined || previous === undefined ? time : time + Math.round((previous - time) / CLOCK_WRAP) * CLOCK_WRAP
    const pts = near(pes.pts, this.lastClock)
    const dts = near(pes.dts, pts ?? this.lastClock)
    this.lastClock = pts ?? dts ?? this.lastClock
    return { ...pes, pts, dts }
  }

  private detectKeyframe(data: Uint8Array, streamType: number): boolean {
    if (streamType === STREAM_TYPE_H264) {
      // Look for IDR NAL unit (type 5)
      for (let i = 0; i < data.length - 4; i++) {
        if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
          const nalType = data[i + 3] & 0x1F
          if (nalType === 5) return true
        }
        if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) {
          const nalType = data[i + 4] & 0x1F
          if (nalType === 5) return true
        }
      }
      return false
    }

    if (streamType === STREAM_TYPE_H265) {
      // Look for IDR NAL units (types 19, 20)
      for (let i = 0; i < data.length - 5; i++) {
        if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
          const nalType = (data[i + 3] >> 1) & 0x3F
          if (nalType === 19 || nalType === 20) return true
        }
        if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) {
          const nalType = (data[i + 4] >> 1) & 0x3F
          if (nalType === 19 || nalType === 20) return true
        }
      }
      return false
    }

    // MPEG-1/2 video: look for picture start code with I-frame type
    if (streamType === STREAM_TYPE_MPEG1_VIDEO || streamType === STREAM_TYPE_MPEG2_VIDEO) {
      for (let i = 0; i < data.length - 5; i++) {
        if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1 && data[i + 3] === 0x00) {
          const pictureType = (data[i + 5] >> 3) & 0x07
          if (pictureType === 1) return true // I-frame
        }
      }
      return false
    }

    return true
  }

  private buildTracks(): void {
    this._tracks = []
    let trackId = 1

    for (const stream of this.streams.values()) {
      const codec = streamTypeToCodec(stream.streamType)

      if (isVideoStreamType(stream.streamType)) {
        const size = videoSizeOf(stream.streamType, stream.packets)
        const track: VideoTrack = {
          type: 'video',
          id: trackId++,
          index: this._tracks.length,
          codec: codec as VideoCodec,
          width: size?.width ?? 0,
          height: size?.height ?? 0,
          isDefault: this._tracks.filter(t => t.type === 'video').length === 0,
        }
        stream.track = track
        this._tracks.push(track)
      }
      else if (isAudioStreamType(stream.streamType)) {
        const format = audioFormatOf(stream.streamType, stream.packets)
        const track: AudioTrack = {
          type: 'audio',
          id: trackId++,
          index: this._tracks.length,
          codec: codec as AudioCodec,
          // What the stream's first frame header says; 48 kHz stereo only when there is none to read.
          sampleRate: format?.sampleRate ?? 48000,
          channels: format?.channels ?? 2,
          ...(format?.config ? { codecDescription: format.config } : {}),
          isDefault: this._tracks.filter(t => t.type === 'audio').length === 0,
        }
        stream.track = track
        this._tracks.push(track)
      }

      this.currentPacketIndex.set(stream.pid, 0)
    }

    // From the first time on any stream to the end of the last frame to show.
    let start = Number.POSITIVE_INFINITY
    let end = Number.NEGATIVE_INFINITY
    for (const stream of this.streams.values()) {
      const times = stream.packets.flatMap(packet => packet.pts ?? packet.dts ?? []).sort((a, b) => a - b)
      if (times.length === 0) continue
      start = Math.min(start, times[0])
      end = Math.max(end, times[times.length - 1] + frameLengthOf(times))
    }
    this.startTime = Number.isFinite(start) ? start : 0
    this._duration = Number.isFinite(end) ? end - this.startTime : 0

    this._metadata = {}
  }

  async readPacket(trackId: number): Promise<EncodedPacket | null> {
    const track = this._tracks?.find(t => t.id === trackId)
    if (!track) return null

    for (const stream of this.streams.values()) {
      if (stream.track?.id === trackId) {
        const index = this.currentPacketIndex.get(stream.pid) ?? 0
        if (index >= stream.packets.length) return null

        const packet = stream.packets[index]
        this.currentPacketIndex.set(stream.pid, index + 1)

        const fromStart = (time: number | undefined): number | undefined => time === undefined ? undefined : time - this.startTime
        return {
          data: packet.data,
          timestamp: fromStart(packet.pts) ?? 0,
          duration: undefined,
          isKeyframe: packet.isKeyframe,
          trackId,
          pts: fromStart(packet.pts),
          dts: fromStart(packet.dts),
        }
      }
    }

    return null
  }

  async seek(timeInSeconds: number): Promise<void> {
    for (const stream of this.streams.values()) {
      for (let i = 0; i < stream.packets.length; i++) {
        const packet = stream.packets[i]
        if (packet.pts !== undefined && packet.pts - this.startTime >= timeInSeconds) {
          // Find nearest keyframe
          for (let j = i; j >= 0; j--) {
            if (stream.packets[j].isKeyframe) {
              this.currentPacketIndex.set(stream.pid, j)
              break
            }
          }
          break
        }
      }
    }
  }
}

/** One track as the writer puts it into the stream. */
interface TsOutputStream {
  pid: number
  streamType: number
  /** What a PES header calls the stream: 0xE0 for video, 0xC0 for audio. */
  streamId: number
  codec: string
  /** H.264 or H.265 from MP4 or Matroska: the NAL length size, and the parameter sets as Annex B. */
  nal?: { lengthSize: number, parameterSets: Uint8Array }
  /** AAC from MP4 or Matroska: the ADTS header fields its AudioSpecificConfig gives. */
  adts?: { profile: number, rateIndex: number, channels: number }
}

interface TsQueuedPes {
  stream: TsOutputStream
  payload: Uint8Array
  pts: number
  dts: number
  isKeyframe: boolean
}

const PMT_PID = 0x1000
const FIRST_STREAM_PID = 0x100
const START_CODE = new Uint8Array([0, 0, 0, 1])
/** Access unit delimiters, which start each picture in a transport stream. */
const H264_AUD = new Uint8Array([0, 0, 0, 1, 0x09, 0xF0])
const H265_AUD = new Uint8Array([0, 0, 0, 1, 0x46, 0x01, 0x50])

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

/** The NAL length size and the parameter sets (Annex B) of an avcC or hvcC record; null when it is not one. */
function parameterSetsOf(codec: string, record: Uint8Array): { lengthSize: number, parameterSets: Uint8Array } | null {
  if (record.length < 7 || record[0] !== 1)
    return null
  const sets: Uint8Array[] = []
  const read = (at: number): number | null => {
    if (at + 2 > record.length)
      return null
    const length = (record[at] << 8) | record[at + 1]
    if (at + 2 + length > record.length)
      return null
    sets.push(START_CODE, record.subarray(at + 2, at + 2 + length))
    return at + 2 + length
  }
  let at: number | null
  let lengthSize: number
  if (codec === 'h264') {
    // Version, profile, compatibility, level, length size; then the SPS count and SPSs, the PPS count and PPSs.
    lengthSize = (record[4] & 0x03) + 1
    at = 5
    for (const countMask of [0x1F, 0xFF]) {
      const count = record[at!] & countMask
      at = at! + 1
      for (let i = 0; i < count && at !== null; i++) at = read(at)
      if (at === null)
        return null
    }
  }
  else {
    // 22 bytes of profile and format, the length size in the last; then arrays of VPS, SPS and PPS.
    if (record.length < 23)
      return null
    lengthSize = (record[21] & 0x03) + 1
    const arrays = record[22]
    at = 23
    for (let a = 0; a < arrays && at !== null; a++) {
      if (at + 3 > record.length)
        return null
      const count = (record[at + 1] << 8) | record[at + 2]
      at += 3
      for (let i = 0; i < count && at !== null; i++) at = read(at)
    }
    if (at === null)
      return null
  }
  return lengthSize === 3 ? null : { lengthSize, parameterSets: concatBytes(sets) }
}

/** NAL units with a length before each, as MP4 and Matroska hold them, rewritten with a start code before each. */
function lengthPrefixedToAnnexB(data: Uint8Array, lengthSize: number): Uint8Array {
  const parts: Uint8Array[] = []
  let at = 0
  while (at + lengthSize <= data.length) {
    let length = 0
    for (let i = 0; i < lengthSize; i++) length = length * 256 + data[at + i]
    at += lengthSize
    if (length === 0 || at + length > data.length)
      throw new Error('An H.264 or H.265 packet\'s NAL lengths do not match its size')
    parts.push(START_CODE, data.subarray(at, at + length))
    at += length
  }
  return concatBytes(parts)
}

/** ADTS's profile, rate index and channel configuration from an AudioSpecificConfig; null when ADTS cannot say them. */
function adtsFieldsOf(config: Uint8Array): { profile: number, rateIndex: number, channels: number } | null {
  let position = 0
  const read = (bits: number): number => {
    let value = 0
    for (let i = 0; i < bits; i++, position++) value = value * 2 + ((config[position >> 3] >> (7 - (position & 7))) & 1)
    return value
  }
  if (config.length < 2)
    return null
  const objectType = (): number => {
    const type = read(5)
    return type === 31 ? 32 + read(6) : type
  }
  let type = objectType()
  const rateIndex = read(4)
  // A rate given outright, rather than by index, has no ADTS equivalent.
  if (rateIndex === 15)
    return null
  const channels = read(4)
  // SBR and PS signalled outright: the core's type follows the output rate. ADTS names the core; decoders find SBR themselves.
  if (type === 5 || type === 29) {
    if (read(4) === 15)
      read(24)
    type = objectType()
  }
  // ADTS's two bits of profile reach AAC Main, LC, SSR and LTP; channel configuration 0 points at a table it cannot carry.
  if (type < 1 || type > 4 || channels < 1 || channels > 7)
    return null
  return { profile: type - 1, rateIndex, channels }
}

function adtsHeader(fields: { profile: number, rateIndex: number, channels: number }, payloadLength: number): Uint8Array {
  const frameLength = 7 + payloadLength
  if (frameLength > 0x1FFF)
    throw new Error('An AAC frame is too long for an ADTS header')
  return new Uint8Array([
    0xFF,
    0xF1, // MPEG-4, layer 0, no CRC
    (fields.profile << 6) | (fields.rateIndex << 2) | (fields.channels >> 2),
    ((fields.channels & 0x03) << 6) | (frameLength >> 11),
    (frameLength >> 3) & 0xFF,
    ((frameLength & 0x07) << 5) | 0x1F,
    0xFC, // buffer fullness 0x7FF (variable rate), one raw data block
  ])
}

/** Seconds on MPEG-TS's 90 kHz clock, wrapped to its 33 bits. */
function clock90k(seconds: number): number {
  const wrap = 2 ** 33
  return ((Math.round(seconds * 90000) % wrap) + wrap) % wrap
}

/** A PES timestamp: four bits of prefix, then 33 bits split 3/15/15 with a marker bit after each part. */
function writeClock(bytes: Uint8Array, at: number, prefix: number, value: number): void {
  bytes[at] = (prefix << 4) | ((Math.floor(value / 2 ** 30) & 0x07) << 1) | 1
  bytes[at + 1] = Math.floor(value / 2 ** 22) & 0xFF
  bytes[at + 2] = ((Math.floor(value / 2 ** 15) & 0x7F) << 1) | 1
  bytes[at + 3] = Math.floor(value / 2 ** 7) & 0xFF
  bytes[at + 4] = ((value % 128) << 1) | 1
}

/** A program clock reference: the 33-bit 90 kHz base, six reserved bits, and a 27 MHz extension of 0. */
function pcrBytes(base: number): number[] {
  return [
    Math.floor(base / 2 ** 25) & 0xFF,
    Math.floor(base / 2 ** 17) & 0xFF,
    Math.floor(base / 2 ** 9) & 0xFF,
    Math.floor(base / 2) & 0xFF,
    ((base % 2) << 7) | 0x7E,
    0x00,
  ]
}

/**
 * Writes MPEG-TS as players and HLS expect it, from packets as any reader
 * hands them over: H.264 and H.265 in Annex B form with their parameter sets
 * before each keyframe, AAC in ADTS frames, a PCR on the video, and PAT and
 * PMT again before each keyframe so a cut segment starts readable. A track
 * added without a decoder record is taken to be in Annex B or ADTS form
 * already, as another transport stream's packets are, and passes through.
 */
export class TsMuxer extends Muxer {
  private outputStreams: Map<number, TsOutputStream> = new Map()
  private queue: TsQueuedPes[] = []
  private continuityCounters: Map<number, number> = new Map()

  get formatName(): string {
    return 'mpegts'
  }

  get mimeType(): string {
    return 'video/mp2t'
  }

  protected onTrackAdded(track: { id: number, type: string, config: unknown }): void {
    const pid = FIRST_STREAM_PID + this.outputStreams.size
    const config = track.config as { codec: string, sampleRate?: number, codecDescription?: Uint8Array }
    const description = config.codecDescription?.length ? config.codecDescription : undefined
    let stream: TsOutputStream
    if (track.type === 'video' && (config.codec === 'h264' || config.codec === 'h265')) {
      const nal = description ? parameterSetsOf(config.codec, description) : null
      if (description && !nal)
        throw new Error(`The ${config.codec} track's decoder record could not be read, so its packets cannot be written as MPEG-TS`)
      stream = { pid, streamType: config.codec === 'h264' ? STREAM_TYPE_H264 : STREAM_TYPE_H265, streamId: 0xE0, codec: config.codec, ...(nal ? { nal } : {}) }
    }
    else if (track.type === 'audio' && config.codec === 'aac') {
      const adts = description ? adtsFieldsOf(description) : null
      if (description && !adts)
        throw new Error('This AAC track\'s configuration has no ADTS equivalent, so it cannot be written as MPEG-TS')
      stream = { pid, streamType: STREAM_TYPE_AAC, streamId: 0xC0, codec: 'aac', ...(adts ? { adts } : {}) }
    }
    else if (track.type === 'audio' && config.codec === 'mp3') {
      // MPEG-1 audio runs at 32 kHz and above; below that it is MPEG-2's half rates.
      stream = { pid, streamType: (config.sampleRate ?? 44100) >= 32000 ? STREAM_TYPE_MPEG1_AUDIO : STREAM_TYPE_MPEG2_AUDIO, streamId: 0xC0, codec: 'mp3' }
    }
    else {
      throw new Error(`MPEG-TS output carries H.264, H.265, AAC and MP3, not ${track.type === 'subtitle' ? 'subtitles' : config.codec}`)
    }
    this.outputStreams.set(track.id, stream)
  }

  protected async writeHeader(): Promise<void> {
    // The tables and packets are written in the trailer, once every track is known.
  }

  protected async writeVideoPacket(track: { id: number }, packet: EncodedPacket): Promise<void> {
    const stream = this.outputStreams.get(track.id)!
    let payload = packet.data
    // A track with an avcC or hvcC record is length-prefixed throughout. Its first bytes cannot say otherwise:
    // a 256 to 511-byte NAL's length, 00 00 01 xx, reads as a start code.
    if (stream.nal) {
      const frame = lengthPrefixedToAnnexB(payload, stream.nal.lengthSize)
      const delimiter = stream.codec === 'h264' ? H264_AUD : H265_AUD
      payload = concatBytes(packet.isKeyframe ? [delimiter, stream.nal.parameterSets, frame] : [delimiter, frame])
    }
    this.enqueue(stream, payload, packet)
  }

  protected async writeAudioPacket(track: { id: number }, packet: EncodedPacket): Promise<void> {
    const stream = this.outputStreams.get(track.id)!
    let payload = packet.data
    // A track with an AudioSpecificConfig holds bare frames, as MP4 and Matroska do; one without should already be ADTS.
    if (stream.adts) {
      payload = concatBytes([adtsHeader(stream.adts, payload.length), payload])
    }
    else if (stream.codec === 'aac' && !(payload.length >= 7 && payload[0] === 0xFF && (payload[1] & 0xF6) === 0xF0)) {
      throw new Error('AAC frames without an ADTS header need the track\'s AudioSpecificConfig to be written as MPEG-TS')
    }
    this.enqueue(stream, payload, packet)
  }

  protected async writeSubtitlePacket(): Promise<void> {
    throw new Error('MPEG-TS output carries H.264, H.265, AAC and MP3, not subtitles')
  }

  /** Decode time is the packet's timestamp, presentation time that plus its composition offset, unless the packet gives both. */
  private enqueue(stream: TsOutputStream, payload: Uint8Array, packet: EncodedPacket): void {
    const dts = packet.dts ?? packet.timestamp
    const pts = packet.pts ?? (packet.timestamp + (packet.compositionTimeOffset ?? 0))
    this.queue.push({ stream, payload, pts: clock90k(pts), dts: clock90k(dts), isKeyframe: packet.isKeyframe })
  }

  protected async writeTrailer(): Promise<void> {
    const streams = [...this.outputStreams.values()]
    const pcrPid = (streams.find(stream => stream.streamId === 0xE0) ?? streams[0])?.pid ?? FIRST_STREAM_PID
    await this.writeTables(pcrPid)
    for (const [index, item] of this.queue.entries()) {
      const carriesPcr = item.stream.pid === pcrPid
      // The tables again at each keyframe, so a player joining there, or a segment cut there, finds them.
      if (carriesPcr && item.isKeyframe && index > 0)
        await this.writeTables(pcrPid)
      await this.writePes(item, carriesPcr)
    }
  }

  private async writeTables(pcrPid: number): Promise<void> {
    await this.writePat()
    await this.writePmt(pcrPid)
  }

  private async writePat(): Promise<void> {
    const section = [
      0x00, // table id
      0xB0, 0x0D, // section length 13
      0x00, 0x01, // transport stream id
      0xC1, // version 0, current
      0x00, 0x00, // section number, last section number
      0x00, 0x01, // program number 1
      0xE0 | (PMT_PID >> 8), PMT_PID & 0xFF,
    ]
    await this.writeSection(PAT_PID, section)
  }

  private async writePmt(pcrPid: number): Promise<void> {
    const entries: number[] = []
    for (const stream of this.outputStreams.values())
      entries.push(stream.streamType, 0xE0 | (stream.pid >> 8), stream.pid & 0xFF, 0xF0, 0x00)
    const sectionLength = 9 + entries.length + 4
    const section = [
      0x02, // table id
      0xB0 | (sectionLength >> 8), sectionLength & 0xFF,
      0x00, 0x01, // program number
      0xC1,
      0x00, 0x00,
      0xE0 | (pcrPid >> 8), pcrPid & 0xFF,
      0xF0, 0x00, // no program descriptors
      ...entries,
    ]
    await this.writeSection(PMT_PID, section)
  }

  /** A table section in one TS packet: pointer field, section, CRC-32, then 0xFF to the end. */
  private async writeSection(pid: number, section: number[]): Promise<void> {
    const crc = this.calculateCrc32(new Uint8Array(section))
    const packet = new Uint8Array(TS_PACKET_SIZE).fill(0xFF)
    packet[0] = TS_SYNC_BYTE
    packet[1] = 0x40 | (pid >> 8)
    packet[2] = pid & 0xFF
    packet[3] = 0x10 | this.getNextContinuityCounter(pid)
    packet[4] = 0x00 // pointer field
    packet.set(section, 5)
    packet.set([(crc >>> 24) & 0xFF, (crc >>> 16) & 0xFF, (crc >>> 8) & 0xFF, crc & 0xFF], 5 + section.length)
    await this.writer.writeBytes(packet)
  }

  /** One PES packet, split across TS packets: a PCR and the random-access flag in the first, stuffing in the last. */
  private async writePes(item: TsQueuedPes, carriesPcr: boolean): Promise<void> {
    const isAudio = item.stream.streamId === 0xC0
    const header = this.pesHeader(item, isAudio ? item.payload.length : null)
    const data = concatBytes([header, item.payload])
    const pid = item.stream.pid
    let offset = 0
    let first = true
    while (offset < data.length) {
      const packet = new Uint8Array(TS_PACKET_SIZE)
      packet[0] = TS_SYNC_BYTE
      packet[1] = (first ? 0x40 : 0x00) | (pid >> 8)
      packet[2] = pid & 0xFF
      // The adaptation field, past its length byte: flags, then the PCR if there is one.
      const field: number[] = []
      if (first && (carriesPcr || item.isKeyframe)) {
        field.push((item.isKeyframe ? 0x40 : 0x00) | (carriesPcr ? 0x10 : 0x00))
        if (carriesPcr)
          field.push(...pcrBytes(item.dts))
      }
      let hasField = field.length > 0
      let room = TS_PACKET_SIZE - 4 - (hasField ? 1 + field.length : 0)
      const remaining = data.length - offset
      if (remaining < room) {
        // The last piece: the adaptation field grows to fill the packet.
        let stuffing = room - remaining
        if (!hasField) {
          hasField = true
          stuffing -= 1 // its length byte
          if (stuffing > 0) {
            field.push(0x00) // its flags
            stuffing -= 1
          }
        }
        for (; stuffing > 0; stuffing--) field.push(0xFF)
        room = remaining
      }
      packet[3] = (hasField ? 0x30 : 0x10) | this.getNextContinuityCounter(pid)
      let at = 4
      if (hasField) {
        packet[at++] = field.length
        packet.set(field, at)
        at += field.length
      }
      packet.set(data.subarray(offset, offset + room), at)
      await this.writer.writeBytes(packet)
      offset += room
      first = false
    }
  }

  /** A PES header with the presentation time, and the decode time when it differs. Audio states its length; video may not. */
  private pesHeader(item: TsQueuedPes, payloadLength: number | null): Uint8Array {
    const hasDts = item.dts !== item.pts
    const headerDataLength = hasDts ? 10 : 5
    const header = new Uint8Array(9 + headerDataLength)
    const pesLength = payloadLength === null ? 0 : 3 + headerDataLength + payloadLength
    header.set([0x00, 0x00, 0x01, item.stream.streamId])
    header[4] = pesLength > 0xFFFF ? 0 : pesLength >> 8
    header[5] = pesLength > 0xFFFF ? 0 : pesLength & 0xFF
    header[6] = 0x84 // MPEG-2 PES, data aligned: each PES starts a frame
    header[7] = hasDts ? 0xC0 : 0x80
    header[8] = headerDataLength
    writeClock(header, 9, hasDts ? 0x3 : 0x2, item.pts)
    if (hasDts)
      writeClock(header, 14, 0x1, item.dts)
    return header
  }

  private getNextContinuityCounter(pid: number): number {
    const current = this.continuityCounters.get(pid) ?? 0
    this.continuityCounters.set(pid, (current + 1) & 0x0F)
    return current
  }

  private calculateCrc32(data: Uint8Array): number {
    let crc = 0xFFFFFFFF
    for (const byte of data) {
      for (let i = 0; i < 8; i++) {
        if (((crc >>> 31) ^ ((byte >> (7 - i)) & 1)) & 1)
          crc = ((crc << 1) ^ 0x04C11DB7) >>> 0
        else
          crc = (crc << 1) >>> 0
      }
    }
    return crc >>> 0
  }
}

export class TsInputFormat extends InputFormat {
  get name(): string { return 'mpegts' }
  get mimeType(): string { return 'video/mp2t' }
  get extensions(): string[] { return ['ts', 'mts', 'm2ts', 'mts'] }

  async canRead(source: Source): Promise<boolean> {
    const reader = Reader.fromSource(source)
    reader.position = 0
    const sync = await reader.readU8()
    return sync === TS_SYNC_BYTE
  }

  createDemuxer(source: Source): Demuxer {
    return new TsDemuxer(source)
  }
}

export class TsOutputFormat extends OutputFormat {
  get name(): string { return 'mpegts' }
  get mimeType(): string { return 'video/mp2t' }
  get extension(): string { return 'ts' }

  createMuxer(target: Target): Muxer {
    return new TsMuxer(target)
  }
}

export const MPEGTS: TsInputFormat = new TsInputFormat()
export const MPEGTS_OUTPUT: TsOutputFormat = new TsOutputFormat()

// Export types
export type { TsPacket, AdaptationField, ProgramAssociationTable, ProgramMapTable, PmtStream, ElementaryStream, TsElementaryPacket }
