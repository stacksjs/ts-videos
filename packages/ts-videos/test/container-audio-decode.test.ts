import { describe, expect, test } from 'bun:test'
import { readMp3Frames } from '@ts-audio/mp3'
import { MkvOutputFormat } from '@ts-videos/webm'
import { decodeAudio, decodeAudioToWav, decodeWav, resampleAudio } from '../src/audio-decode'
import { Output } from '../src/output'

// ts-audio decodes; these check the containers ts-videos reads for it (M4A,
// WebM, Matroska) and that audio files are handed over whole. The fixtures
// are Apple's encodes and decodes (fixtures/voice/make-*-fixtures).

const fixture = (path: string): string => new URL(`fixtures/voice/${path}`, import.meta.url).pathname
const bytes = async (path: string): Promise<Uint8Array> => new Uint8Array(await Bun.file(fixture(path)).arrayBuffer())

/** Signal to error, in decibels, of `actual` against `expected`, over `expected`'s channels and length. */
function snr(expected: Float32Array[], actual: Float32Array[]): number {
  let signal = 0
  let error = 0
  expected.forEach((channel, c) => {
    for (let i = 0; i < channel.length; i++) {
      signal += channel[i] ** 2
      error += (channel[i] - (actual[c]?.[i] ?? 0)) ** 2
    }
  })
  return 10 * Math.log10(signal / error)
}

async function apple(name: string): Promise<Float32Array[]> {
  return decodeWav(await bytes(name)).channels
}

describe('AAC in M4A', () => {
  test('decodes a phone voice note (mono AAC-LC) as Apple does, without the priming', async () => {
    const [ours, reference] = await Promise.all([decodeAudio(fixture('voice-aac-lc.m4a')), apple('ref-voice-aac-lc.wav')])
    expect(ours).toMatchObject({ codec: 'aac', sampleRate: 44100 })
    expect(ours.channels).toHaveLength(1)
    // The edit list drops Apple's 2112 samples of priming, and the padding at the end.
    expect(ours.channels[0].length).toBe(reference[0].length)
    expect(snr(reference, ours.channels)).toBeGreaterThan(80)
  })

  test('decodes stereo 48 kHz AAC as Apple does', async () => {
    const [ours, reference] = await Promise.all([decodeAudio(fixture('voice-aac-stereo.m4a')), apple('ref-voice-aac-stereo.wav')])
    expect(ours).toMatchObject({ codec: 'aac', sampleRate: 48000 })
    expect(ours.channels).toHaveLength(2)
    expect(ours.channels[0].length).toBe(reference[0].length)
    expect(snr(reference, ours.channels)).toBeGreaterThan(80)
  })

  test('decodes the AAC core of HE-AAC: the voice, at half the rate', async () => {
    const [he, lc] = await Promise.all([decodeAudio(fixture('voice-he-aac.m4a')), decodeAudio(fixture('voice-aac-lc.m4a'))])
    expect(he.sampleRate).toBe(22050)
    expect(he.duration).toBeCloseTo(lc.duration, 2)
    // Two encodings of the same words: below 11 kHz they sound the same.
    const [low] = resampleAudio(lc.channels, 44100, 22050)
    let dot = 0
    let a = 0
    let b = 0
    for (let i = 0; i < Math.min(low.length, he.channels[0].length); i++) {
      dot += low[i] * he.channels[0][i]
      a += low[i] ** 2
      b += he.channels[0][i] ** 2
    }
    expect(dot / Math.sqrt(a * b)).toBeGreaterThan(0.95)
  })

  test('turns a voice note into the 16 kHz mono WAV speech-to-text takes', async () => {
    const wav = await decodeAudioToWav(fixture('voice-aac-stereo.m4a'), { maxDurationSeconds: 300 })
    const reference = await apple('ref-voice-aac-stereo.wav')
    expect(wav).toMatchObject({ mimeType: 'audio/wav', sampleRate: 16000, channels: 1 })
    expect(wav.durationSeconds).toBeCloseTo(reference[0].length / 48000, 3)
    expect(decodeWav(wav.audio).channels[0].length).toBe(Math.floor(reference[0].length / 3))
  })
})

describe('FLAC in M4A', () => {
  test('decodes Apple\'s lossless voice note to exactly Apple\'s samples, configured from the dfLa record', async () => {
    const [ours, reference] = await Promise.all([decodeAudio(fixture('voice-flac.m4a')), apple('ref-voice-flac.wav')])
    expect(ours).toMatchObject({ codec: 'flac', sampleRate: 16000 })
    expect(ours.channels).toHaveLength(1)
    expect(ours.channels[0].length).toBe(reference[0].length)
    // Lossless and 16-bit: every sample the same integer.
    expect(Array.from(ours.channels[0], sample => Math.round(sample * 32768))).toEqual(Array.from(reference[0], sample => Math.round(sample * 32768)))
  })
})

describe('Opus in WebM', () => {
  test('decodes CELT as Chrome records it, as Apple does', async () => {
    const [ours, reference] = await Promise.all([decodeAudio(fixture('voice-opus-celt.webm')), apple('ref-voice-opus-celt.wav')])
    expect(ours).toMatchObject({ codec: 'opus', sampleRate: 48000 })
    // The pre-skip goes; WebM marks no padding at the end, so up to a frame stays.
    expect(ours.channels[0].length - reference[0].length).toBeGreaterThanOrEqual(0)
    expect(ours.channels[0].length - reference[0].length).toBeLessThan(960)
    expect(snr(reference, ours.channels)).toBeGreaterThan(75)
  })
})

describe('MP3', () => {
  test('a file is handed to ts-audio whole, from its path as from its bytes', async () => {
    const [fromPath, fromBytes] = await Promise.all([decodeAudio(fixture('voice-mp3-mono.mp3')), decodeAudio(await bytes('voice-mp3-mono.mp3'))])
    expect(fromPath).toMatchObject({ codec: 'mp3', sampleRate: 44100 })
    expect(fromPath.channels[0]).toEqual(fromBytes.channels[0])
  })

  test('a track inside Matroska decodes frame for frame', async () => {
    const file = await bytes('voice-mp3-mono.mp3')
    const { frames, header } = readMp3Frames(file)
    const output = new Output(new MkvOutputFormat())
    const track = output.addAudioTrack({ codec: 'mp3', sampleRate: header.sampleRate, channels: header.channels })
    for (const [i, frame] of frames.entries())
      await output.writeAudioPacket(track, { data: frame, timestamp: i * header.samples / header.sampleRate, duration: header.samples / header.sampleRate, isKeyframe: true })
    const ours = await decodeAudio(await output.finalize())
    expect(ours.codec).toBe('mp3')
    // The container carries no gapless numbers: every sample, the encoder's delay and the filterbank's included.
    expect(ours.channels[0].length).toBe(frames.length * header.samples)
    const plain = (await decodeAudio(file)).channels[0]
    expect(ours.channels[0].subarray(576 + 529, 576 + 529 + plain.length)).toEqual(plain)
  })
})
