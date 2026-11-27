/**
 * MP4/MOV demuxer implementation
 */

import { audioSpecificConfigFromEsds } from './aac'
import { audioFormatFromRecord, audioRecordFrom } from './audio-config'
import type { Source } from 'ts-videos/reader'
import type { Track, VideoTrack, AudioTrack, Metadata, EncodedPacket, VideoCodec, AudioCodec, ColorSpace } from 'ts-videos/types'
import { Demuxer } from 'ts-videos/demuxer'
import { Reader } from 'ts-videos/reader'
import type {
  Box, FtypBox, MvhdBox, TkhdBox, MdhdBox, HdlrBox, StsdBox,
  SttsBox, CttsBox, StscBox, StszBox, StcoBox, Co64Box, StssBox,
  VideoSampleEntry, AudioSampleEntry, AvcCBox, HvcCBox, EsdsBox,
  MoofBox, TrafBox, TrunBox,
} from './boxes'
import {
  BOX_HEADER_SIZE, EXTENDED_BOX_HEADER_SIZE, CONTAINER_BOXES,
  readFourCC, parseLanguageCode, isVideoHandler, isAudioHandler,
  TIMESCALE_1904_TO_1970,
} from './boxes'

interface TrackInfo {
  id: number
  index: number
  type: 'video' | 'audio' | 'subtitle'
  timescale: number
  duration: bigint
  samples: SampleInfo[]
  currentSampleIndex: number
}

interface SampleInfo {
  offset: number
  size: number
  timestamp: number
  duration: number
  isKeyframe: boolean
  compositionTimeOffset: number
}

export class Mp4Demuxer extends Demuxer {
  private movieTimescale = 1000
  /** Apple's iTunSMPB, in the audio's own samples: priming at the start, and the samples that are real sound. */
  private gapless: { priming: number, samples: number } | null = null
  private movieDuration = 0n
  private trackInfos: TrackInfo[] = []
  private moovBox: Box | null = null
  private mdatOffset = 0
  private fragmented = false
  private _initialized = false
  private majorBrand = ''

  get formatName(): string {
    return this.majorBrand === 'qt  ' ? 'mov' : 'mp4'
  }

  get mimeType(): string {
    const videoTrack = this._tracks?.find(t => t.type === 'video')
    const audioTrack = this._tracks?.find(t => t.type === 'audio')

    let codecs = ''
    if (videoTrack && audioTrack) {
      codecs = `${this.getCodecString(videoTrack)}, ${this.getCodecString(audioTrack)}`
    }
    else if (videoTrack) {
      codecs = this.getCodecString(videoTrack)
    }
    else if (audioTrack) {
      codecs = this.getCodecString(audioTrack)
    }

    const type = this.majorBrand === 'qt  ' ? 'video/quicktime' : 'video/mp4'
    return codecs ? `${type}; codecs="${codecs}"` : type
  }

  private getCodecString(track: Track): string {
    if (track.type === 'video') {
      const vt = track as VideoTrack
      if (vt.codec === 'h264' && vt.codecDescription) {
        const desc = vt.codecDescription
        if (desc.length >= 4) {
          const profile = desc[1].toString(16).padStart(2, '0')
          const compat = desc[2].toString(16).padStart(2, '0')
          const level = desc[3].toString(16).padStart(2, '0')
          return `avc1.${profile}${compat}${level}`
        }
        return 'avc1'
      }
      if (vt.codec === 'h265') return 'hev1'
      if (vt.codec === 'vp9') return 'vp09'
      if (vt.codec === 'av1') return 'av01'
      return vt.codec
    }
    if (track.type === 'audio') {
      const at = track as AudioTrack
      if (at.codec === 'aac') return 'mp4a.40.2'
      if (at.codec === 'mp3') return 'mp4a.40.34'
      if (at.codec === 'opus') return 'opus'
      if (at.codec === 'flac') return 'flac'
      return at.codec
    }
    return 'unknown'
  }

  async init(): Promise<void> {
    if (this._initialized) return
    this._initialized = true

    await this.parseTopLevelBoxes()
    await this.buildTracks()
    await this.buildSampleTables()
  }

  private async parseTopLevelBoxes(): Promise<void> {
    const fileSize = await this.reader.getSize()
    let pos = 0

    while (fileSize === null || pos < fileSize) {
      this.reader.position = pos

      const sizeField = await this.reader.readU32BE()
      if (sizeField === null) break

      const type = await this.reader.readFourCC()
      if (!type) break

      let size = sizeField
      if (size === 1) {
        const extendedSize = await this.reader.readU64BE()
        if (extendedSize === null) break
        size = Number(extendedSize)
      }
      else if (size === 0) {
        size = (fileSize ?? 0) - pos
      }

      if (type === 'ftyp') {
        await this.parseFtyp(pos, size)
      }
      else if (type === 'moov') {
        this.moovBox = { type, size, offset: pos }
        await this.parseMoov(pos, size)
      }
      else if (type === 'mdat') {
        this.mdatOffset = pos + BOX_HEADER_SIZE
      }
      else if (type === 'moof') {
        this.fragmented = true
      }

      pos += size
    }
  }

  private async parseFtyp(offset: number, size: number): Promise<void> {
    this.reader.position = offset + BOX_HEADER_SIZE
    this.majorBrand = await this.reader.readFourCC() ?? ''
    await this.reader.readU32BE()

    const brandsCount = (size - 16) / 4
    for (let i = 0; i < brandsCount; i++) {
      await this.reader.readFourCC()
    }
  }

  private async parseMoov(offset: number, size: number): Promise<void> {
    await this.parseContainerBox(offset + BOX_HEADER_SIZE, size - BOX_HEADER_SIZE)
  }

  private async parseContainerBox(offset: number, size: number): Promise<Box[]> {
    const boxes: Box[] = []
    let pos = offset
    const end = offset + size

    while (pos < end) {
      this.reader.position = pos

      const sizeField = await this.reader.readU32BE()
      if (sizeField === null) break

      const type = await this.reader.readFourCC()
      if (!type) break

      let boxSize = sizeField
      let headerSize = BOX_HEADER_SIZE

      if (boxSize === 1) {
        const extendedSize = await this.reader.readU64BE()
        if (extendedSize === null) break
        boxSize = Number(extendedSize)
        headerSize = EXTENDED_BOX_HEADER_SIZE
      }
      else if (boxSize === 0) {
        boxSize = end - pos
      }

      const box: Box = { type, size: boxSize, offset: pos }

      if (CONTAINER_BOXES.has(type)) {
        box.children = await this.parseContainerBox(pos + headerSize, boxSize - headerSize)
      }

      boxes.push(box)
      pos += boxSize
    }

    return boxes
  }

  private async buildTracks(): Promise<void> {
    if (!this.moovBox) {
      throw new Error('No moov box found')
    }

    const moovChildren = await this.parseContainerBox(
      this.moovBox.offset + BOX_HEADER_SIZE,
      this.moovBox.size - BOX_HEADER_SIZE,
    )

    const mvhdBox = moovChildren.find(b => b.type === 'mvhd')
    if (mvhdBox) {
      await this.parseMvhd(mvhdBox)
    }

    this.gapless = await this.parseGaplessInfo(moovChildren)

    const trakBoxes = moovChildren.filter(b => b.type === 'trak')
    this._tracks = []

    for (let i = 0; i < trakBoxes.length; i++) {
      const track = await this.parseTrack(trakBoxes[i], i)
      if (track) {
        this._tracks.push(track)
      }
    }

    this._metadata = await this.parseMetadata(moovChildren)
    this._duration = Number(this.movieDuration) / this.movieTimescale
  }

  private async parseMvhd(box: Box): Promise<void> {
    this.reader.position = box.offset + BOX_HEADER_SIZE
    const version = await this.reader.readU8()
    if (version === null) return

    await this.reader.skip(3)

    if (version === 1) {
      await this.reader.skip(16)
      this.movieTimescale = (await this.reader.readU32BE()) ?? 1000
      this.movieDuration = (await this.reader.readU64BE()) ?? 0n
    }
    else {
      await this.reader.skip(8)
      this.movieTimescale = (await this.reader.readU32BE()) ?? 1000
      this.movieDuration = BigInt((await this.reader.readU32BE()) ?? 0)
    }
  }

  private async parseTrack(trakBox: Box, index: number): Promise<Track | null> {
    const children = trakBox.children ?? []

    const tkhdBox = children.find(b => b.type === 'tkhd')
    const mdiaBox = children.find(b => b.type === 'mdia')

    if (!tkhdBox || !mdiaBox) return null

    const tkhd = await this.parseTkhd(tkhdBox)
    const mdiaChildren = mdiaBox.children ?? []

    const mdhdBox = mdiaChildren.find(b => b.type === 'mdhd')
    const hdlrBox = mdiaChildren.find(b => b.type === 'hdlr')
    const minfBox = mdiaChildren.find(b => b.type === 'minf')

    if (!mdhdBox || !hdlrBox || !minfBox) return null

    const mdhd = await this.parseMdhd(mdhdBox)
    const hdlr = await this.parseHdlr(hdlrBox)

    const minfChildren = minfBox.children ?? []
    const stblBox = minfChildren.find(b => b.type === 'stbl')
    if (!stblBox) return null

    const stblChildren = stblBox.children ?? []
    const stsdBox = stblChildren.find(b => b.type === 'stsd')
    if (!stsdBox) return null

    const stsd = await this.parseStsd(stsdBox, hdlr.handlerType)

    const trackInfo: TrackInfo = {
      id: tkhd.trackId,
      index,
      type: isVideoHandler(hdlr.handlerType) ? 'video' : isAudioHandler(hdlr.handlerType) ? 'audio' : 'subtitle',
      timescale: mdhd.timescale,
      duration: mdhd.duration,
      samples: [],
      currentSampleIndex: 0,
    }
    this.trackInfos.push(trackInfo)

    if (isVideoHandler(hdlr.handlerType) && stsd.entries.length > 0) {
      const entry = stsd.entries[0] as VideoSampleEntry
      const track: VideoTrack = {
        type: 'video',
        id: tkhd.trackId,
        index,
        codec: this.getVideoCodec(entry.type),
        width: entry.width,
        height: entry.height,
        profile: this.getVideoProfile(entry.type),
        frameRate: await this.calculateFrameRate(stblChildren, mdhd.timescale),
        isDefault: (tkhd.flags & 0x1) !== 0,
        language: mdhd.language,
        codecDescription: this.extractCodecDescription(entry),
        colorSpace: this.extractColorSpace(entry),
        rotation: this.getRotation(tkhd.matrix),
      }
      return track
    }

    if (isAudioHandler(hdlr.handlerType) && stsd.entries.length > 0) {
      const entry = stsd.entries[0] as AudioSampleEntry
      // An edit list says where the sound starts; Apple's encoders say it in iTunSMPB instead.
      let edit = await this.parseFirstEdit(children, mdhd.timescale)
      if (!edit.trimStart && this.gapless && mdhd.timescale) {
        edit = {
          trimStart: this.gapless.priming / mdhd.timescale,
          ...(this.gapless.samples ? { trimmedDuration: this.gapless.samples / mdhd.timescale } : {}),
        }
      }
      const codec = this.getAudioCodec(entry.type)
      const codecDescription = this.extractCodecDescription(entry)
      // FLAC's and ALAC's own records say what the sound is; the sample entry may not.
      const format = audioFormatFromRecord(codec, codecDescription)
      const track: AudioTrack = {
        type: 'audio',
        id: tkhd.trackId,
        index,
        codec,
        sampleRate: format?.sampleRate || entry.sampleRate,
        channels: format?.channels || entry.channelCount,
        bitsPerSample: format?.bitsPerSample || entry.sampleSize,
        isDefault: (tkhd.flags & 0x1) !== 0,
        language: mdhd.language,
        codecDescription,
        ...edit,
      }
      return track
    }

    return null
  }

  /**
   * Apple's gapless playback record (the iTunes 'iTunSMPB' tag in
   * moov/udta): hex fields, the second the priming samples, the fourth the
   * real samples. Found by its name and the 'data' atom after it, so the
   * metadata box's QuickTime and ISO layouts both read.
   */
  private async parseGaplessInfo(moovChildren: Box[]): Promise<{ priming: number, samples: number } | null> {
    const udta = moovChildren.find(b => b.type === 'udta')
    if (!udta || udta.size > 1024 * 1024)
      return null
    this.reader.position = udta.offset
    const bytes = await this.reader.readBytes(udta.size)
    if (!bytes)
      return null
    const text = new TextDecoder('latin1').decode(bytes)
    const name = text.indexOf('iTunSMPB')
    const data = name < 0 ? -1 : text.indexOf('data', name)
    if (data < 0)
      return null
    const size = new DataView(bytes.buffer, bytes.byteOffset).getUint32(data - 4)
    const fields = text.slice(data + 12, data - 4 + size).trim().split(/\s+/)
    const priming = Number.parseInt(fields[1] ?? '', 16)
    const samples = Number.parseInt(fields[3] ?? '', 16)
    if (!Number.isFinite(priming) || priming < 0 || priming > 1_000_000)
      return null
    return { priming, samples: Number.isFinite(samples) && samples > 0 ? samples : 0 }
  }

  /**
   * The part of a track's media meant to be played, from its edit list: the
   * first edit that holds media (an empty one, media time -1, only delays the
   * start). Seconds to skip at the start of the media, and how long to play.
   */
  private async parseFirstEdit(trakChildren: Box[], mediaTimescale: number): Promise<{ trimStart?: number, trimmedDuration?: number }> {
    const elstBox = trakChildren.find(b => b.type === 'edts')?.children?.find(b => b.type === 'elst')
    if (!elstBox || !mediaTimescale)
      return {}
    this.reader.position = elstBox.offset + BOX_HEADER_SIZE
    const version = await this.reader.readU8()
    await this.reader.skip(3)
    const count = (await this.reader.readU32BE()) ?? 0
    for (let i = 0; i < count; i++) {
      let segmentDuration: number
      let mediaTime: number
      if (version === 1) {
        segmentDuration = Number((await this.reader.readU64BE()) ?? 0n)
        mediaTime = Number(BigInt.asIntN(64, (await this.reader.readU64BE()) ?? 0n))
      }
      else {
        segmentDuration = (await this.reader.readU32BE()) ?? 0
        mediaTime = ((await this.reader.readU32BE()) ?? 0) | 0
      }
      await this.reader.skip(4)
      if (mediaTime === -1)
        continue
      const edit: { trimStart?: number, trimmedDuration?: number } = {}
      if (mediaTime > 0)
        edit.trimStart = mediaTime / mediaTimescale
      if (segmentDuration > 0 && this.movieTimescale)
        edit.trimmedDuration = segmentDuration / this.movieTimescale
      return edit
    }
    return {}
  }

  private async parseTkhd(box: Box): Promise<{ trackId: number, flags: number, width: number, height: number, matrix: number[] }> {
    this.reader.position = box.offset + BOX_HEADER_SIZE
    const version = await this.reader.readU8()
    const flags = ((await this.reader.readU8()) ?? 0) << 16 |
                  ((await this.reader.readU8()) ?? 0) << 8 |
                  ((await this.reader.readU8()) ?? 0)

    let trackId = 0

    if (version === 1) {
      await this.reader.skip(16)
      trackId = (await this.reader.readU32BE()) ?? 0
      await this.reader.skip(4 + 8)
    }
    else {
      await this.reader.skip(8)
      trackId = (await this.reader.readU32BE()) ?? 0
      await this.reader.skip(4 + 4)
    }

    // reserved[2], then layer, alternate_group, volume and reserved (2 bytes
    // each): 16 bytes before the matrix. Skipping 8 read the matrix from the
    // middle of them, so every rotation came back 0 (#1006).
    await this.reader.skip(16)
    const matrix: number[] = []
    for (let i = 0; i < 9; i++) {
      matrix.push((await this.reader.readI32BE()) ?? 0)
    }

    const width = ((await this.reader.readU32BE()) ?? 0) / 65536
    const height = ((await this.reader.readU32BE()) ?? 0) / 65536

    return { trackId, flags, width, height, matrix }
  }

  private async parseMdhd(box: Box): Promise<{ timescale: number, duration: bigint, language: string }> {
    this.reader.position = box.offset + BOX_HEADER_SIZE
    const version = await this.reader.readU8()
    await this.reader.skip(3)

    let timescale = 1000
    let duration = 0n

    if (version === 1) {
      await this.reader.skip(16)
      timescale = (await this.reader.readU32BE()) ?? 1000
      duration = (await this.reader.readU64BE()) ?? 0n
    }
    else {
      await this.reader.skip(8)
      timescale = (await this.reader.readU32BE()) ?? 1000
      duration = BigInt((await this.reader.readU32BE()) ?? 0)
    }

    const langCode = (await this.reader.readU16BE()) ?? 0
    const language = parseLanguageCode(langCode)

    return { timescale, duration, language }
  }

  private async parseHdlr(box: Box): Promise<{ handlerType: string, name: string }> {
    this.reader.position = box.offset + BOX_HEADER_SIZE
    await this.reader.skip(4 + 4)
    const handlerType = await this.reader.readFourCC() ?? ''
    await this.reader.skip(12)

    const remainingSize = box.size - BOX_HEADER_SIZE - 24
    const name = remainingSize > 0 ? await this.reader.readString(remainingSize) ?? '' : ''

    return { handlerType, name: name.replace(/\0/g, '') }
  }

  private async parseStsd(box: Box, handlerType: string): Promise<{ entries: (VideoSampleEntry | AudioSampleEntry)[] }> {
    this.reader.position = box.offset + BOX_HEADER_SIZE
    await this.reader.skip(4)
    const entryCount = (await this.reader.readU32BE()) ?? 0

    const entries: (VideoSampleEntry | AudioSampleEntry)[] = []

    for (let i = 0; i < entryCount; i++) {
      const entrySize = (await this.reader.readU32BE()) ?? 0
      const entryType = await this.reader.readFourCC() ?? ''
      const startPos = this.reader.position

      await this.reader.skip(6)
      const dataReferenceIndex = (await this.reader.readU16BE()) ?? 0

      if (isVideoHandler(handlerType)) {
        await this.reader.skip(16)
        const width = (await this.reader.readU16BE()) ?? 0
        const height = (await this.reader.readU16BE()) ?? 0
        const horizResolution = (await this.reader.readU32BE()) ?? 0
        const vertResolution = (await this.reader.readU32BE()) ?? 0
        await this.reader.skip(4)
        const frameCount = (await this.reader.readU16BE()) ?? 1
        const compressorNameLen = (await this.reader.readU8()) ?? 0
        const compressorName = await this.reader.readString(31) ?? ''
        const depth = (await this.reader.readU16BE()) ?? 24
        await this.reader.skip(2)

        const extensions = await this.parseExtensions(startPos + entrySize - 8)

        entries.push({
          type: entryType,
          dataReferenceIndex,
          width,
          height,
          horizResolution,
          vertResolution,
          frameCount,
          compressorName: compressorName.slice(0, compressorNameLen),
          depth,
          extensions,
          data: new Uint8Array(0),
        })
      }
      else if (isAudioHandler(handlerType)) {
        // A QuickTime sound description states its version: 0 is the plain one
        // an MP4 has, 1 and 2 carry more fields before any box.
        const soundVersion = (await this.reader.readU16BE()) ?? 0
        await this.reader.skip(6)
        let channelCount = (await this.reader.readU16BE()) ?? 2
        const sampleSize = (await this.reader.readU16BE()) ?? 16
        await this.reader.skip(4)
        // Unsigned: 48000 in 16.16 has its top bit set, and `>> 16` read it as -17536.
        let sampleRate = ((await this.reader.readU32BE()) ?? 44100 * 65536) >>> 16
        if (soundVersion === 1) {
          await this.reader.skip(16)
        }
        else if (soundVersion === 2) {
          // sizeOfStructOnly, a 64-bit float rate, the channel count, then five more fields.
          await this.reader.skip(4)
          const rate = await this.reader.readBytes(8)
          if (rate) sampleRate = Math.round(new DataView(rate.buffer, rate.byteOffset, 8).getFloat64(0)) || sampleRate
          channelCount = (await this.reader.readU32BE()) ?? channelCount
          await this.reader.skip(20)
        }

        const extensions = await this.parseExtensions(startPos + entrySize - 8)
        // QuickTime keeps the decoder's record one level down, in a `wave` box.
        // Read flat, an iPhone clip's sound had no record at all.
        for (const wave of extensions.filter(box => box.type === 'wave' && box.data)) {
          const data = wave.data!
          const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
          for (let at = 0; at + 8 <= data.byteLength;) {
            const size = view.getUint32(at)
            if (size < 8 || at + size > data.byteLength) break
            const type = String.fromCharCode(data[at + 4], data[at + 5], data[at + 6], data[at + 7])
            if (type === 'esds' || type === 'alac') extensions.push({ type, size, offset: wave.offset + 8 + at, data: data.subarray(at + 8, at + size) })
            at += size
          }
        }

        entries.push({
          type: entryType,
          dataReferenceIndex,
          channelCount,
          sampleSize,
          sampleRate,
          extensions,
          data: new Uint8Array(0),
        })
      }

      this.reader.position = startPos + entrySize - 8
    }

    return { entries }
  }

  private async parseExtensions(endPos: number): Promise<Box[]> {
    const extensions: Box[] = []

    while (this.reader.position < endPos) {
      const size = (await this.reader.readU32BE()) ?? 0
      if (size < 8) break

      const type = await this.reader.readFourCC() ?? ''
      const data = await this.reader.readBytes(size - 8)

      extensions.push({
        type,
        size,
        offset: this.reader.position - size,
        data: data ?? undefined,
      })
    }

    return extensions
  }

  private getVideoCodec(type: string): VideoCodec {
    switch (type) {
      case 'avc1':
      case 'avc3':
        return 'h264'
      case 'hev1':
      case 'hvc1':
        return 'h265'
      case 'vp08':
        return 'vp8'
      case 'vp09':
        return 'vp9'
      case 'av01':
        return 'av1'
      case 'mp4v':
        return 'mpeg4'
      case 'apco':
      case 'apcs':
      case 'apcn':
      case 'apch':
      case 'ap4h':
      case 'ap4x':
        return 'prores'
      default:
        return 'unknown'
    }
  }

  private getVideoProfile(type: string): string | undefined {
    switch (type) {
      case 'apco': return 'proxy'
      case 'apcs': return 'lt'
      case 'apcn': return '422'
      case 'apch': return 'hq'
      case 'ap4h': return '4444'
      case 'ap4x': return '4444-xq'
      default: return undefined
    }
  }

  private extractColorSpace(entry: VideoSampleEntry): ColorSpace | undefined {
    const data = entry.extensions.find(extension => extension.type === 'colr')?.data
    if (!data || data.length < 10) return undefined

    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    // 'nclx' (ISO BMFF) and 'nclc' (QuickTime, so every iPhone clip) carry the
    // same three code points; only 'nclx' adds the full-range flag (#1007).
    const kind = readFourCC(view, 0)
    if (kind !== 'nclx' && kind !== 'nclc') return undefined
    if (kind === 'nclx' && data.length < 11) return undefined
    const primaries = new Map<number, NonNullable<ColorSpace['primaries']>>([
      [1, 'bt709'], [4, 'bt470m'], [5, 'bt470bg'], [6, 'smpte170m'],
      [7, 'smpte240m'], [8, 'film'], [9, 'bt2020'], [10, 'smpte428'],
      [11, 'smpte431'], [12, 'smpte432'], [22, 'ebu3213'],
    ]).get(view.getUint16(4))
    const transfer = new Map<number, NonNullable<ColorSpace['transfer']>>([
      [1, 'bt709'], [4, 'bt470m'], [5, 'bt470bg'], [6, 'smpte170m'],
      [7, 'smpte240m'], [8, 'linear'], [9, 'log100'], [10, 'log316'],
      [11, 'iec61966-2-4'], [12, 'bt1361e'], [13, 'iec61966-2-1'],
      [14, 'bt2020-10'], [15, 'bt2020-12'], [16, 'smpte2084'],
      [17, 'smpte428'], [18, 'arib-std-b67'],
    ]).get(view.getUint16(6))
    const matrix = new Map<number, NonNullable<ColorSpace['matrix']>>([
      [0, 'rgb'], [1, 'bt709'], [4, 'fcc'], [5, 'bt470bg'],
      [6, 'smpte170m'], [7, 'smpte240m'], [8, 'ycocg'], [9, 'bt2020nc'],
      [10, 'bt2020c'], [11, 'smpte2085'], [12, 'chroma-derived-nc'],
      [13, 'chroma-derived-c'], [14, 'ictcp'],
    ]).get(view.getUint16(8))

    if (!primaries && !transfer && !matrix) return undefined

    return {
      primaries,
      transfer,
      matrix,
      range: kind === 'nclx' ? ((data[10]! & 0x80) !== 0 ? 'full' : 'limited') : undefined,
    }
  }

  private getAudioCodec(type: string): AudioCodec {
    switch (type) {
      case 'mp4a':
        return 'aac'
      case '.mp3':
      case 'mp3 ':
        return 'mp3'
      case 'Opus':
        return 'opus'
      case 'fLaC':
        return 'flac'
      case 'alac':
        return 'alac'
      case 'ac-3':
        return 'ac3'
      case 'ec-3':
        return 'eac3'
      default:
        return 'unknown'
    }
  }

  private extractCodecDescription(entry: VideoSampleEntry | AudioSampleEntry): Uint8Array | undefined {
    for (const ext of entry.extensions) {
      if (ext.type === 'avcC' || ext.type === 'hvcC' || ext.type === 'av1C') {
        return ext.data
      }
      // The decoder's own record, not the box around it: what WebCodecs and a
      // Matroska file take, and what the muxers wrap again.
      if (ext.type === 'esds' && ext.data) {
        return audioSpecificConfigFromEsds(ext.data) ?? ext.data
      }
      const record = ext.data && audioRecordFrom(ext.type, ext.data)
      if (record) {
        return record
      }
    }
    return undefined
  }

  private getRotation(matrix: number[]): 0 | 90 | 180 | 270 {
    const a = matrix[0] / 65536
    const b = matrix[1] / 65536
    const c = matrix[3] / 65536
    const d = matrix[4] / 65536

    if (Math.abs(a - 1) < 0.01 && Math.abs(d - 1) < 0.01) return 0
    if (Math.abs(b - 1) < 0.01 && Math.abs(c + 1) < 0.01) return 90
    if (Math.abs(a + 1) < 0.01 && Math.abs(d + 1) < 0.01) return 180
    if (Math.abs(b + 1) < 0.01 && Math.abs(c - 1) < 0.01) return 270

    return 0
  }

  /**
   * Average frames per second: the samples in `stts` over the time they span.
   * This was a stub returning undefined, so no MP4 or MOV track had a frame
   * rate (#1008).
   */
  private async calculateFrameRate(stblChildren: Box[], timescale: number): Promise<number | undefined> {
    const sttsBox = stblChildren.find(box => box.type === 'stts')
    if (!sttsBox || !timescale) return undefined
    let samples = 0
    let ticks = 0
    for (const { sampleCount, sampleDelta } of await this.parseStts(sttsBox)) {
      samples += sampleCount
      ticks += sampleCount * sampleDelta
    }
    if (samples === 0 || ticks === 0) return undefined
    return Math.round((samples * timescale / ticks) * 1000) / 1000
  }

  private async parseMetadata(_boxes: Box[]): Promise<Metadata> {
    return {}
  }

  private async buildSampleTables(): Promise<void> {
    if (!this.moovBox) return

    const moovChildren = await this.parseContainerBox(
      this.moovBox.offset + BOX_HEADER_SIZE,
      this.moovBox.size - BOX_HEADER_SIZE,
    )

    const trakBoxes = moovChildren.filter(b => b.type === 'trak')

    for (let i = 0; i < trakBoxes.length && i < this.trackInfos.length; i++) {
      await this.buildSampleTable(trakBoxes[i], this.trackInfos[i])
    }
  }

  private async buildSampleTable(trakBox: Box, trackInfo: TrackInfo): Promise<void> {
    const children = trakBox.children ?? []
    const mdiaBox = children.find(b => b.type === 'mdia')
    if (!mdiaBox?.children) return

    const minfBox = mdiaBox.children.find(b => b.type === 'minf')
    if (!minfBox?.children) return

    const stblBox = minfBox.children.find(b => b.type === 'stbl')
    if (!stblBox?.children) return

    const stblChildren = stblBox.children

    const sttsBox = stblChildren.find(b => b.type === 'stts')
    const cttsBox = stblChildren.find(b => b.type === 'ctts')
    const stscBox = stblChildren.find(b => b.type === 'stsc')
    const stszBox = stblChildren.find(b => b.type === 'stsz')
    const stcoBox = stblChildren.find(b => b.type === 'stco')
    const co64Box = stblChildren.find(b => b.type === 'co64')
    const stssBox = stblChildren.find(b => b.type === 'stss')

    if (!sttsBox || !stscBox || !stszBox || (!stcoBox && !co64Box)) return

    const stts = await this.parseStts(sttsBox)
    const ctts = cttsBox ? await this.parseCtts(cttsBox) : null
    const stsc = await this.parseStsc(stscBox)
    const stsz = await this.parseStsz(stszBox)
    const chunkOffsets = stcoBox ? await this.parseStco(stcoBox) : await this.parseCo64(co64Box!)
    const keyframes = stssBox ? new Set(await this.parseStss(stssBox)) : null

    let sampleIndex = 0
    let timestamp = 0
    let sttsIndex = 0
    let sttsRemaining = stts.length > 0 ? stts[0].sampleCount : 0
    let cttsIndex = 0
    let cttsRemaining = ctts && ctts.length > 0 ? ctts[0].sampleCount : 0

    for (let chunkIndex = 0; chunkIndex < chunkOffsets.length; chunkIndex++) {
      const chunkOffset = chunkOffsets[chunkIndex]
      const samplesInChunk = this.getSamplesPerChunk(stsc, chunkIndex + 1)
      let offsetInChunk = 0

      for (let j = 0; j < samplesInChunk; j++) {
        const size = stsz.sampleSize > 0 ? stsz.sampleSize : (stsz.entrySizes[sampleIndex] ?? 0)
        const duration = stts[sttsIndex]?.sampleDelta ?? 0
        const cto = ctts && ctts[cttsIndex] ? ctts[cttsIndex].sampleOffset : 0
        const isKeyframe = keyframes === null || keyframes.has(sampleIndex + 1)

        trackInfo.samples.push({
          offset: chunkOffset + offsetInChunk,
          size,
          timestamp: timestamp / trackInfo.timescale,
          duration: duration / trackInfo.timescale,
          isKeyframe,
          compositionTimeOffset: cto / trackInfo.timescale,
        })

        offsetInChunk += size
        timestamp += duration
        sampleIndex++

        sttsRemaining--
        if (sttsRemaining === 0 && sttsIndex < stts.length - 1) {
          sttsIndex++
          sttsRemaining = stts[sttsIndex].sampleCount
        }

        if (ctts) {
          cttsRemaining--
          if (cttsRemaining === 0 && cttsIndex < ctts.length - 1) {
            cttsIndex++
            cttsRemaining = ctts[cttsIndex].sampleCount
          }
        }
      }
    }
  }

  private async parseStts(box: Box): Promise<{ sampleCount: number, sampleDelta: number }[]> {
    this.reader.position = box.offset + BOX_HEADER_SIZE
    await this.reader.skip(4)
    const entryCount = (await this.reader.readU32BE()) ?? 0
    const entries: { sampleCount: number, sampleDelta: number }[] = []

    for (let i = 0; i < entryCount; i++) {
      const sampleCount = (await this.reader.readU32BE()) ?? 0
      const sampleDelta = (await this.reader.readU32BE()) ?? 0
      entries.push({ sampleCount, sampleDelta })
    }

    return entries
  }

  private async parseCtts(box: Box): Promise<{ sampleCount: number, sampleOffset: number }[]> {
    this.reader.position = box.offset + BOX_HEADER_SIZE
    const version = (await this.reader.readU8()) ?? 0
    await this.reader.skip(3)
    const entryCount = (await this.reader.readU32BE()) ?? 0
    const entries: { sampleCount: number, sampleOffset: number }[] = []

    for (let i = 0; i < entryCount; i++) {
      const sampleCount = (await this.reader.readU32BE()) ?? 0
      const sampleOffset = version === 1
        ? ((await this.reader.readI32BE()) ?? 0)
        : ((await this.reader.readU32BE()) ?? 0)
      entries.push({ sampleCount, sampleOffset })
    }

    return entries
  }

  private async parseStsc(box: Box): Promise<{ firstChunk: number, samplesPerChunk: number, sampleDescriptionIndex: number }[]> {
    this.reader.position = box.offset + BOX_HEADER_SIZE
    await this.reader.skip(4)
    const entryCount = (await this.reader.readU32BE()) ?? 0
    const entries: { firstChunk: number, samplesPerChunk: number, sampleDescriptionIndex: number }[] = []

    for (let i = 0; i < entryCount; i++) {
      const firstChunk = (await this.reader.readU32BE()) ?? 0
      const samplesPerChunk = (await this.reader.readU32BE()) ?? 0
      const sampleDescriptionIndex = (await this.reader.readU32BE()) ?? 0
      entries.push({ firstChunk, samplesPerChunk, sampleDescriptionIndex })
    }

    return entries
  }

  private async parseStsz(box: Box): Promise<{ sampleSize: number, sampleCount: number, entrySizes: number[] }> {
    this.reader.position = box.offset + BOX_HEADER_SIZE
    await this.reader.skip(4)
    const sampleSize = (await this.reader.readU32BE()) ?? 0
    const sampleCount = (await this.reader.readU32BE()) ?? 0
    const entrySizes: number[] = []

    if (sampleSize === 0) {
      for (let i = 0; i < sampleCount; i++) {
        entrySizes.push((await this.reader.readU32BE()) ?? 0)
      }
    }

    return { sampleSize, sampleCount, entrySizes }
  }

  private async parseStco(box: Box): Promise<number[]> {
    this.reader.position = box.offset + BOX_HEADER_SIZE
    await this.reader.skip(4)
    const entryCount = (await this.reader.readU32BE()) ?? 0
    const offsets: number[] = []

    for (let i = 0; i < entryCount; i++) {
      offsets.push((await this.reader.readU32BE()) ?? 0)
    }

    return offsets
  }

  private async parseCo64(box: Box): Promise<number[]> {
    this.reader.position = box.offset + BOX_HEADER_SIZE
    await this.reader.skip(4)
    const entryCount = (await this.reader.readU32BE()) ?? 0
    const offsets: number[] = []

    for (let i = 0; i < entryCount; i++) {
      offsets.push(Number((await this.reader.readU64BE()) ?? 0n))
    }

    return offsets
  }

  private async parseStss(box: Box): Promise<number[]> {
    this.reader.position = box.offset + BOX_HEADER_SIZE
    await this.reader.skip(4)
    const entryCount = (await this.reader.readU32BE()) ?? 0
    const samples: number[] = []

    for (let i = 0; i < entryCount; i++) {
      samples.push((await this.reader.readU32BE()) ?? 0)
    }

    return samples
  }

  private getSamplesPerChunk(stsc: { firstChunk: number, samplesPerChunk: number }[], chunkNumber: number): number {
    for (let i = stsc.length - 1; i >= 0; i--) {
      if (chunkNumber >= stsc[i].firstChunk) {
        return stsc[i].samplesPerChunk
      }
    }
    return 1
  }

  async readPacket(trackId: number): Promise<EncodedPacket | null> {
    const trackInfo = this.trackInfos.find(t => t.id === trackId)
    if (!trackInfo || trackInfo.currentSampleIndex >= trackInfo.samples.length) {
      return null
    }

    const sample = trackInfo.samples[trackInfo.currentSampleIndex]
    trackInfo.currentSampleIndex++

    this.reader.position = sample.offset
    const data = await this.reader.readBytes(sample.size)
    if (!data) return null

    return {
      data,
      timestamp: sample.timestamp,
      duration: sample.duration,
      isKeyframe: sample.isKeyframe,
      trackId,
      compositionTimeOffset: sample.compositionTimeOffset,
    }
  }

  async seek(timeInSeconds: number): Promise<void> {
    for (const trackInfo of this.trackInfos) {
      let targetIndex = 0

      for (let i = 0; i < trackInfo.samples.length; i++) {
        if (trackInfo.samples[i].timestamp > timeInSeconds) {
          break
        }
        if (trackInfo.samples[i].isKeyframe) {
          targetIndex = i
        }
      }

      trackInfo.currentSampleIndex = targetIndex
    }
  }
}
