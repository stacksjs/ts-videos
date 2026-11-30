/**
 * Decoding audio to samples, on the server or anywhere else, without ffmpeg.
 *
 * `decodeAudio` reads a file's first audio track into planar float samples;
 * `decodeAudioToWav` also resamples, mixes down and writes a 16-bit WAV, the
 * shape a speech-to-text service takes (16 kHz mono by default).
 *
 * The decoding is ts-audio's (@ts-audio/core and its codec packages: AAC,
 * Opus, MP3, FLAC, PCM). Audio files (WAV, MP3, Ogg, ADTS AAC, FLAC) go to it
 * whole. The containers it does not read are read here: MP4, MOV and M4A
 * from @ts-videos/mp4, WebM and MKV from @ts-videos/webm, MPEG-TS from
 * @ts-videos/ts. Their audio track's packets go to ts-audio's decoders, so a
 * codec taught to it with `registerAudioDecoder` is decoded in both.
 */

import type { AudioTrack as DecoderTrack, DecodedAudio, DecodedWav, EncodedPacket as DecoderPacket } from '@ts-audio/core'
import type { InputFormat } from './demuxer'
import type { Source } from './reader'
import type { AudioTrack, EncodedPacket } from './types'
import { decodeAudio as decodeAudioFile, decodeAudioPackets, encodeWav, mixChannels, resampleAudio } from '@ts-audio/core'
import { Input } from './input'
import { createSource } from './source'

export {
  AudioTooLongError,
  canDecodeAudioCodec,
  decodeWav,
  deinterleavePcm,
  encodeWav,
  isWav,
  mixChannels,
  registerAudioDecoder,
  resampleAudio,
  UnsupportedAudioCodecError,
} from '@ts-audio/core'
export type {
  AudioDecoderFactory,
  AudioPacketDecoder,
  DecodedAudio,
  DecodedAudioChunk,
  DecodedWav,
  PcmEncoding,
} from '@ts-audio/core'

/**
 * The container readers that are installed: MP4 before MOV (both read ISO
 * BMFF, and MOV is the fallback), WebM before MKV, then MPEG-TS. The
 * packages are optional, so a missing one is skipped.
 */
export async function defaultInputFormats(): Promise<InputFormat[]> {
  const formats: InputFormat[] = []
  try {
    // @ts-ignore - optional dependency (may or may not be installed)
    const { Mp4InputFormat, MovInputFormat } = await import('@ts-videos/mp4')
    formats.push(new Mp4InputFormat(), new MovInputFormat())
  }
  catch {}
  try {
    // @ts-ignore - optional dependency (may or may not be installed)
    const { WebmInputFormat, MkvInputFormat } = await import('@ts-videos/webm')
    formats.push(new WebmInputFormat(), new MkvInputFormat())
  }
  catch {}
  try {
    // @ts-ignore - optional dependency (may or may not be installed)
    const { TsInputFormat } = await import('@ts-videos/ts')
    formats.push(new TsInputFormat())
  }
  catch {}
  return formats
}

export interface DecodeAudioOptions {
  /** Refuse input larger than this many bytes before reading it. */
  maxBytes?: number
  /** Refuse audio longer than this many seconds, as soon as the decoded part is longer. */
  maxDurationSeconds?: number
  /** The container readers to try; the installed defaults otherwise. */
  formats?: InputFormat[]
  signal?: AbortSignal
}

type AudioInput = Uint8Array | ArrayBuffer | Blob | string | Source

/** Decodes the first audio track of a file to planar float samples at its own rate and channel count. */
export async function decodeAudio(input: AudioInput, options: DecodeAudioOptions = {}): Promise<DecodedAudio> {
  options.signal?.throwIfAborted()
  const { maxBytes, maxDurationSeconds, signal } = options
  const bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : input
  if (maxBytes !== undefined && bytes instanceof Uint8Array && (bytes.length === 0 || bytes.length > maxBytes))
    throw new Error('Audio size exceeds the upload limit or is empty')

  const file = await audioFileInput(bytes, maxBytes)
  if (file)
    return await decodeAudioFile(file, { maxBytes, maxDurationSeconds, signal })

  const source = isSource(bytes) ? bytes : createSource(bytes as Uint8Array | Blob | string)
  const media = new Input({ source, formats: options.formats ?? await defaultInputFormats() })
  try {
    const track = await media.getPrimaryAudioTrack()
    if (!track)
      throw new Error('No audio track found')
    return await decodeAudioPackets(decoderTrack(track), decoderPackets(media.packets(track.id), track.id), { maxDurationSeconds, signal })
  }
  finally {
    await media.close()
  }
}

export interface DecodeAudioToWavOptions extends DecodeAudioOptions {
  /** Default 16000, what speech-to-text services take. */
  sampleRate?: number
  /** 1 (mono, the default) or 2. */
  channels?: 1 | 2
}

/**
 * Decodes any supported file to a 16-bit WAV at the given rate and channel
 * count: 16 kHz mono unless asked otherwise, ready for speech-to-text.
 */
export async function decodeAudioToWav(input: AudioInput, options: DecodeAudioToWavOptions = {}): Promise<DecodedWav> {
  const decoded = await decodeAudio(input, options)
  const sampleRate = options.sampleRate ?? 16000
  const channelCount = options.channels ?? 1
  const mixed = mixChannels(decoded.channels, channelCount)
  const samples = resampleAudio(mixed, decoded.sampleRate, sampleRate)
  const durationSeconds = (samples[0]?.length ?? 0) / sampleRate
  if (durationSeconds <= 0)
    throw new Error('Audio duration exceeds the recording limit or is empty')
  return { audio: encodeWav(samples, sampleRate), mimeType: 'audio/wav', durationSeconds, sampleRate, channels: channelCount }
}

/** The largest file read whole to hand to ts-audio; anything bigger goes to the container readers. */
const AUDIO_FILE_LIMIT = 256 * 1024 * 1024

/**
 * The input as ts-audio takes it when it is an audio file rather than a
 * container read here; null otherwise. Bytes, paths and Blobs pass as they
 * are, a Source is read whole.
 */
async function audioFileInput(input: Uint8Array | Blob | string | Source, maxBytes?: number): Promise<Uint8Array | Blob | string | null> {
  if (input instanceof Uint8Array)
    return isAudioFile(input) ? input : null
  const owned = !isSource(input)
  const source = owned ? createSource(input as Blob | string) : input as Source
  try {
    const size = await source.getSize()
    if (maxBytes !== undefined && size !== null && (size === 0 || size > maxBytes))
      throw new Error('Audio size exceeds the upload limit or is empty')
    if (size === null || size === 0 || size > AUDIO_FILE_LIMIT)
      return null
    const head = (await source.readSlice(0, Math.min(size, 12)))?.bytes
    if (!head || !isAudioFile(head))
      return null
    if (owned)
      return input as Blob | string
    return (await source.readSlice(0, size))?.bytes ?? null
  }
  finally {
    if (owned)
      await source.close?.()
  }
}

/** Whether the first bytes are an Ogg page, a RIFF or RF64 WAV, an ID3 tag, FLAC's marker or an MPEG audio or ADTS sync word. */
function isAudioFile(head: Uint8Array): boolean {
  return startsWithText(head, 'OggS') || startsWithText(head, 'RIFF') || startsWithText(head, 'RF64')
    || startsWithText(head, 'ID3') || startsWithText(head, 'fLaC')
    || (head[0] === 0xFF && (head[1] & 0xE0) === 0xE0)
}

function startsWithText(bytes: Uint8Array, text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (bytes[i] !== text.charCodeAt(i))
      return false
  }
  return true
}

function isSource(value: unknown): value is Source {
  return typeof value === 'object' && value !== null && typeof (value as Source).readSlice === 'function' && !(typeof Blob !== 'undefined' && value instanceof Blob)
}

/** A track as ts-audio's decoders read it: the codec, its record, the rate and channels, and the trim. */
function decoderTrack(track: AudioTrack): DecoderTrack {
  return {
    type: 'audio',
    id: track.id,
    index: track.index,
    codec: track.codec,
    sampleRate: track.sampleRate,
    channels: track.channels,
    bitDepth: track.bitsPerSample,
    codecDescription: track.codecDescription,
    trimStart: track.trimStart,
    trimmedDuration: track.trimmedDuration,
  }
}

/** The packets, each marked with the track it belongs to, as ts-audio's packets are. */
async function* decoderPackets(packets: AsyncIterable<EncodedPacket>, trackId: number): AsyncGenerator<DecoderPacket> {
  for await (const packet of packets)
    yield { ...packet, trackId }
}
