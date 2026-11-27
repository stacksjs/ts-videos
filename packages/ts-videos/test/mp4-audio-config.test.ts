import { describe, expect, test } from 'bun:test'
import { Mp4InputFormat, Mp4OutputFormat } from '../../mp4/src'
import { dopsPayloadFor, opusHeadFromDops } from '../../mp4/src/audio-config'
import { MkvInputFormat, WebmInputFormat } from '../../webm/src'
import { Input } from '../src/input'
import { Output } from '../src/output'

const fixture = (name: string): string => new URL(`fixtures/voice/${name}`, import.meta.url).pathname

async function audioOf(source: string | Uint8Array, formats = [new Mp4InputFormat()]): Promise<{ track: any, packets: Uint8Array[] }> {
  const input = new Input(source)
  input.setFormats(formats)
  try {
    const track = (await input.getPrimaryAudioTrack())!
    const packets: Uint8Array[] = []
    for await (const packet of input.packets(track.id)) packets.push(packet.data.slice())
    return { track, packets }
  }
  finally {
    await input.close()
  }
}

/** Every packet of a track, copied into a new MP4 with the record the reader found. */
async function remux(track: any, packets: Uint8Array[]): Promise<Uint8Array> {
  const output = new Output(new Mp4OutputFormat())
  const id = output.addAudioTrack({ codec: track.codec, sampleRate: track.sampleRate, channels: track.channels, codecDescription: track.codecDescription }).id
  const duration = 1 / 50
  for (const [i, data] of packets.entries())
    await output.writePacket(id, { data, timestamp: i * duration, duration, isKeyframe: true })
  return await output.finalize()
}

describe('AAC in MP4', () => {
  test('counts channels from the AudioSpecificConfig, not Apple\'s sample entry, which always says two', async () => {
    // Apple's mono voice note's mp4a entry says 2 channels; its record and afinfo say 1.
    for (const [name, channels, sampleRate] of [['voice-aac-lc.m4a', 1, 44100], ['voice-he-aac.m4a', 1, 22050], ['voice-aac-stereo.m4a', 2, 48000]] as const) {
      const { track } = await audioOf(fixture(name))
      expect(track).toMatchObject({ codec: 'aac', channels, sampleRate })
    }
  })
})

describe('the decoder records of lossless audio in MP4', () => {
  // voice-alac.m4a and voice-flac.m4a are Apple's own encodes (make-voice-fixtures.sh):
  // 16 kHz, mono, 16-bit, 0.83 s.

  test('hands on ALAC\'s 24-byte config, the "magic cookie"', async () => {
    const { track } = await audioOf(fixture('voice-alac.m4a'))
    expect(track).toMatchObject({ codec: 'alac', sampleRate: 16000, channels: 1, bitsPerSample: 16 })
    const config: Uint8Array = track.codecDescription
    expect(config.byteLength).toBe(24)
    const view = new DataView(config.buffer, config.byteOffset, config.byteLength)
    expect(view.getUint32(0)).toBe(4096) // frames per packet, as afinfo reports
    expect(config[5]).toBe(16) // bit depth
    expect(config[9]).toBe(1) // channels
    expect(view.getUint32(20)).toBe(16000)
  })

  test('hands on FLAC\'s "fLaC" and metadata blocks, STREAMINFO first', async () => {
    const { track } = await audioOf(fixture('voice-flac.m4a'))
    expect(track).toMatchObject({ codec: 'flac', sampleRate: 16000, channels: 1, bitsPerSample: 16 })
    const description: Uint8Array = track.codecDescription
    expect(String.fromCharCode(...description.subarray(0, 4))).toBe('fLaC')
    // A STREAMINFO block header: type 0, 34 bytes long.
    expect(description[4] & 0x7F).toBe(0)
    expect((description[5] << 16) | (description[6] << 8) | description[7]).toBe(34)
    const info = description.subarray(8)
    expect((info[10] << 12) | (info[11] << 4) | (info[12] >> 4)).toBe(16000)
    expect(((info[12] >> 1) & 0x07) + 1).toBe(1)
    expect((((info[12] & 0x01) << 4) | (info[13] >> 4)) + 1).toBe(16)
  })

  for (const name of ['voice-alac.m4a', 'voice-flac.m4a']) {
    test(`writes ${name.includes('alac') ? 'ALAC' : 'FLAC'} back under its own boxes, record and packets intact`, async () => {
      const original = await audioOf(fixture(name))
      const copy = await audioOf(await remux(original.track, original.packets))
      expect(copy.track.codec).toBe(original.track.codec)
      expect(copy.track.codecDescription).toEqual(original.track.codecDescription)
      expect(copy.packets).toEqual(original.packets)
    })
  }
})

describe('Opus in MP4', () => {
  test('dOps and OpusHead are the same fields, in each other\'s byte order', () => {
    // An OpusHead: version 1, stereo, 312 samples of pre-skip, 48 kHz, -3 dB of gain, family 0.
    const head = new Uint8Array([0x4F, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64, 1, 2, 0x38, 0x01, 0x80, 0xBB, 0x00, 0x00, 0x00, 0xFD, 0])
    const dops = dopsPayloadFor(head)!
    expect([...dops]).toEqual([0, 2, 0x01, 0x38, 0x00, 0x00, 0xBB, 0x80, 0xFD, 0x00, 0])
    expect(opusHeadFromDops(dops)).toEqual(head)
  })

  test('a WebM\'s Opus track goes into an MP4 and comes back with the same OpusHead', async () => {
    const original = await audioOf(fixture('voice-opus-celt.webm'), [new WebmInputFormat(), new MkvInputFormat()])
    expect(original.track.codec).toBe('opus')
    const copy = await audioOf(await remux(original.track, original.packets))
    expect(copy.track.codec).toBe('opus')
    expect(copy.track.codecDescription).toEqual(original.track.codecDescription)
    expect(copy.packets).toEqual(original.packets)
  })
})
