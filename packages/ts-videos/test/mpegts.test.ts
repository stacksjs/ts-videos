import { describe, expect, test } from 'bun:test'
import { readMp3Frames } from '@ts-audio/mp3'
import { MovInputFormat, Mp4InputFormat } from '../../mp4/src'
import { TsInputFormat, TsOutputFormat } from '../../ts/src'
import { decodeAudio } from '../src/audio-decode'
import { avccToAnnexB, splitAnnexBNalUnits } from '../src/codecs'
import { Conversion } from '../src/conversion'
import { Input } from '../src/input'
import { Output } from '../src/output'
import { createSource } from '../src/source'

const fixture = (name: string): string => new URL(`fixtures/${name}`, import.meta.url).pathname

async function primaryTrack(source: string | Uint8Array, formats: any[], type: 'audio' | 'video'): Promise<{ track: any, packets: any[] }> {
  const input = new Input(source)
  input.setFormats(formats)
  try {
    const track = type === 'audio' ? (await input.getPrimaryAudioTrack())! : (await input.getPrimaryVideoTrack())!
    const packets: any[] = []
    for await (const packet of input.packets(track.id)) packets.push({ ...packet, data: packet.data.slice() })
    return { track, packets }
  }
  finally {
    await input.close()
  }
}

/** The parameter sets and NAL length size of an avcC record. */
function avcC(record: Uint8Array): { lengthSize: number, sets: Uint8Array[] } {
  const lengthSize = (record[4] & 0x03) + 1
  const sets: Uint8Array[] = []
  let at = 5
  for (const countMask of [0x1F, 0xFF]) {
    const count = record[at++] & countMask
    for (let i = 0; i < count; i++) {
      const length = (record[at] << 8) | record[at + 1]
      sets.push(record.subarray(at + 2, at + 2 + length))
      at += 2 + length
    }
  }
  return { lengthSize, sets }
}

/** An MPEG-TS of an MP4's H.264, as broadcasters and HLS carry it: start codes, parameter sets before each keyframe. */
async function transportStreamOf(name: string): Promise<Uint8Array> {
  const { track, packets } = await primaryTrack(fixture(name), [new Mp4InputFormat(), new MovInputFormat()], 'video')
  const { lengthSize, sets } = avcC(track.codecDescription)
  const startCode = [0, 0, 0, 1]
  const parameterSets = sets.flatMap(set => [...startCode, ...set])
  const output = new Output(new TsOutputFormat())
  const id = output.addVideoTrack({ codec: 'h264', width: track.width, height: track.height }).id
  for (const packet of packets) {
    const frame = avccToAnnexB(packet.data, lengthSize)
    await output.writePacket(id, { ...packet, data: packet.isKeyframe ? new Uint8Array([...parameterSets, ...frame]) : frame })
  }
  return await output.finalize()
}

describe('MPEG-TS video', () => {
  test('takes its picture size from the stream\'s sequence parameter set', async () => {
    for (const [name, width, height] of [['landscape-video.mp4', 320, 180], ['portrait-video.mp4', 180, 320]] as const) {
      const ts = await primaryTrack(await transportStreamOf(name), [new TsInputFormat()], 'video')
      expect(ts.track).toMatchObject({ codec: 'h264', width, height })
    }
  })
})

/** An MP4 copied into MPEG-TS with Conversion, as the README shows. */
async function convertToTs(name: string): Promise<Uint8Array> {
  const input = new Input({ source: createSource(fixture(name)), formats: [new Mp4InputFormat(), new MovInputFormat()] })
  const conversion = await Conversion.init({ input, output: new Output({ format: new TsOutputFormat() }) })
  const bytes = await conversion.execute()
  await conversion.close()
  return bytes
}

/** The NAL unit types of an Annex B H.264 or H.265 access unit, in order. */
function nalTypes(data: Uint8Array, codec: 'h264' | 'h265'): number[] {
  return splitAnnexBNalUnits(data).map(nal => codec === 'h264' ? nal[0] & 0x1F : (nal[0] >> 1) & 0x3F)
}

describe('writing MPEG-TS from MP4', () => {
  // Apple's AVFoundation decodes every one of these files' frames (checked by hand: macOS only, so not here).
  test('rewrites H.264 as Annex B, each picture delimited, the SPS and PPS before each keyframe', async () => {
    for (const [name, width, height] of [['landscape.mp4', 320, 180], ['portrait-video.mp4', 180, 320]] as const) {
      const mp4 = await primaryTrack(fixture(name), [new Mp4InputFormat(), new MovInputFormat()], 'video')
      const ts = await primaryTrack(await convertToTs(name), [new TsInputFormat()], 'video')
      expect(ts.track).toMatchObject({ codec: 'h264', width, height })
      expect(ts.packets).toHaveLength(mp4.packets.length)
      for (const packet of ts.packets) {
        const types = nalTypes(packet.data, 'h264')
        // An access unit delimiter (9) first; a keyframe then its SPS (7) and PPS (8), then its IDR slice (5).
        expect(types[0]).toBe(9)
        if (packet.isKeyframe)
          expect(types.slice(1, 3)).toEqual([7, 8])
      }
      // Presentation times as the MP4's, its decode times plus composition offsets, counted from the stream's start.
      const expected = mp4.packets.map(packet => packet.timestamp + packet.compositionTimeOffset).sort((a, b) => a - b)
      const actual = ts.packets.map(packet => packet.timestamp).sort((a, b) => a - b)
      expect(actual.map(time => time - actual[0])).toEqual(expected.map(time => expect.closeTo(time - expected[0], 4)))
    }
  })

  test('labels H.265 as H.265, with the VPS, SPS and PPS before each keyframe', async () => {
    const ts = await primaryTrack(await convertToTs('hdr-video.mp4'), [new TsInputFormat()], 'video')
    expect(ts.track).toMatchObject({ codec: 'h265', width: 320, height: 180 })
    const keyframe = ts.packets.find(packet => packet.isKeyframe)!
    expect(nalTypes(keyframe.data, 'h265').slice(0, 4)).toEqual([35, 32, 33, 34])
  })

  test('wraps AAC in ADTS, which decodes to the M4A\'s own samples', async () => {
    const output = new Output(new TsOutputFormat())
    const m4a = await primaryTrack(fixture('voice/voice-aac-lc.m4a'), [new Mp4InputFormat()], 'audio')
    const id = output.addAudioTrack({ codec: 'aac', sampleRate: m4a.track.sampleRate, channels: m4a.track.channels, codecDescription: m4a.track.codecDescription }).id
    for (const packet of m4a.packets) await output.writePacket(id, packet)
    const bytes = await output.finalize()

    const ts = await primaryTrack(bytes, [new TsInputFormat()], 'audio')
    expect(ts.track).toMatchObject({ codec: 'aac', sampleRate: 44100, channels: 1 })
    expect(ts.packets.every(packet => packet.data[0] === 0xFF && (packet.data[1] & 0xF6) === 0xF0)).toBe(true)
    // MPEG-TS has no place for the encoder's priming, so its 2112 samples stay; after them, the same sound to the sample.
    const [fromTs, fromM4a] = await Promise.all([decodeAudio(bytes, { formats: [new TsInputFormat()] }), decodeAudio(fixture('voice/voice-aac-lc.m4a'))])
    expect(fromTs.sampleRate).toBe(44100)
    expect(fromTs.channels[0].subarray(2112, 2112 + fromM4a.channels[0].length)).toEqual(fromM4a.channels[0])
  })

  test('carries MP3 frames as they are', async () => {
    const file = new Uint8Array(await Bun.file(fixture('voice/voice-mp3-mono.mp3')).arrayBuffer())
    const { frames, header } = readMp3Frames(file)
    const output = new Output(new TsOutputFormat())
    const id = output.addAudioTrack({ codec: 'mp3', sampleRate: header.sampleRate, channels: header.channels }).id
    for (const [i, frame] of frames.entries())
      await output.writePacket(id, { data: frame, timestamp: i * header.samples / header.sampleRate, isKeyframe: true })
    const ts = await primaryTrack(await output.finalize(), [new TsInputFormat()], 'audio')
    expect(ts.track).toMatchObject({ codec: 'mp3', sampleRate: 44100, channels: 1 })
    expect(ts.packets.map(packet => packet.data)).toEqual(frames.map(frame => frame.slice()))
  })

  test('refuses what MPEG-TS output does not carry, by name', () => {
    const output = new Output(new TsOutputFormat())
    expect(() => output.addAudioTrack({ codec: 'opus', sampleRate: 48000, channels: 1 })).toThrow('MPEG-TS output carries H.264, H.265, AAC and MP3, not opus')
  })
})

describe('reading MPEG-TS audio', () => {
  test('splits a PES of several ADTS frames into one packet each, 1024 samples apart', async () => {
    // Broadcasters pack several AAC frames into one PES; build such a stream from single frames.
    const single = new Output(new TsOutputFormat())
    const m4a = await primaryTrack(fixture('voice/voice-aac-lc.m4a'), [new Mp4InputFormat()], 'audio')
    const id = single.addAudioTrack({ codec: 'aac', sampleRate: 44100, channels: 1, codecDescription: m4a.track.codecDescription }).id
    for (const packet of m4a.packets) await single.writePacket(id, packet)
    const adts = (await primaryTrack(await single.finalize(), [new TsInputFormat()], 'audio')).packets

    const packed = new Output(new TsOutputFormat())
    const packedId = packed.addAudioTrack({ codec: 'aac', sampleRate: 44100, channels: 1 }).id
    for (let i = 0; i < adts.length; i += 3) {
      const group = adts.slice(i, i + 3)
      await packed.writePacket(packedId, { data: new Uint8Array(group.flatMap(packet => [...packet.data])), timestamp: group[0].timestamp, isKeyframe: true })
    }
    const read = await primaryTrack(await packed.finalize(), [new TsInputFormat()], 'audio')
    expect(read.packets.map(packet => packet.data)).toEqual(adts.map(packet => packet.data))
    read.packets.forEach((packet, i) => expect(packet.timestamp).toBeCloseTo(adts[0].timestamp + i * 1024 / 44100, 4))
  })
})

/** landscape.mp4 copied into MPEG-TS with every clock moved to begin at `start` seconds, as broadcast and HLS streams begin. */
async function transportStreamStartingAt(start: number): Promise<Uint8Array> {
  const input = new Input({ source: createSource(fixture('landscape.mp4')), formats: [new Mp4InputFormat()] })
  const output = new Output(new TsOutputFormat())
  try {
    const tracks = await input.getTracks()
    const ids = new Map(tracks.map(track => [track.id, track.type === 'video'
      ? output.addVideoTrack({ codec: track.codec, width: track.width, height: track.height, codecDescription: track.codecDescription }).id
      : output.addAudioTrack({ codec: (track as any).codec, sampleRate: (track as any).sampleRate, channels: (track as any).channels, codecDescription: track.codecDescription }).id]))
    for (const track of tracks) {
      for await (const packet of input.packets(track.id)) {
        const dts = start + packet.timestamp
        await output.writePacket(ids.get(track.id)!, { ...packet, data: packet.data.slice(), dts, pts: dts + (packet.compositionTimeOffset ?? 0) })
      }
    }
  }
  finally {
    await input.close()
  }
  return await output.finalize()
}

describe('timing MPEG-TS', () => {
  // The sound starts at 0; the last picture shows at 2.033 s, for 1/30 s.
  const length = 2.033 + 1 / 30
  // A clock of 33 bits at 90 kHz goes round after 26.5 hours; a long broadcast capture crosses it.
  const beforeTheWrap = 2 ** 33 / 90000 - 1
  // Three and a third hours in, at 2^30 ticks, the clock starts on its top three bits.
  const intoTheTopBits = 2 ** 30 / 90000 - 1

  test('measures a stream from its first timestamp, wherever its clock starts', async () => {
    for (const start of [0, 10, intoTheTopBits, beforeTheWrap]) {
      const input = new Input({ source: createSource(await transportStreamStartingAt(start)), formats: [new TsInputFormat()] })
      try {
        expect(await input.getDuration()).toBeCloseTo(length, 2)
        const first = async (type: 'audio' | 'video'): Promise<number> => {
          const track = type === 'audio' ? (await input.getPrimaryAudioTrack())! : (await input.getPrimaryVideoTrack())!
          return (await input.packets(track.id).next()).value!.timestamp
        }
        // Times run from the start of the stream, as the duration does, whatever the clock read.
        expect(await first('audio')).toBeCloseTo(0, 4)
        expect(await first('video')).toBeCloseTo(2 / 30, 4)
      }
      finally {
        await input.close()
      }
    }
  })

  test('trims a stream that starts late from its own start', async () => {
    const input = new Input({ source: createSource(await transportStreamStartingAt(10)), formats: [new TsInputFormat()] })
    const conversion = await Conversion.init({ input, output: new Output({ format: new TsOutputFormat() }), options: { startTime: 1, endTime: 1.5 } })
    const trimmed = await conversion.execute()
    await conversion.close()

    const read = new Input({ source: createSource(trimmed), formats: [new TsInputFormat()] })
    try {
      expect(await read.getDuration()).toBeCloseTo(0.5, 1)
    }
    finally {
      await read.close()
    }
  })
})
