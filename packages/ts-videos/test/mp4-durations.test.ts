import { describe, expect, test } from 'bun:test'
import { FragmentedMp4OutputFormat, Mp4InputFormat, Mp4OutputFormat } from '../../mp4/src'
import { MkvInputFormat, WebmInputFormat } from '../../webm/src'
import { Input } from '../src/input'
import { Output } from '../src/output'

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

/** Copies the WebM recording's Opus packets, as they come (no durations), into an MP4. */
async function opusIntoMp4(format: Mp4OutputFormat | FragmentedMp4OutputFormat): Promise<{ bytes: Uint8Array, packets: any[] }> {
  const webm = await primaryTrack(fixture('voice/voice-opus-celt.webm'), [new WebmInputFormat(), new MkvInputFormat()], 'audio')
  const output = new Output(format)
  const id = output.addAudioTrack({ codec: 'opus', sampleRate: 48000, channels: webm.track.channels, codecDescription: webm.track.codecDescription }).id
  for (const packet of webm.packets) await output.writePacket(id, packet)
  return { bytes: await output.finalize(), packets: webm.packets }
}

/** Each fragment's baseMediaDecodeTime (tfdt), in the track's timescale. */
function fragmentStarts(bytes: Uint8Array): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const starts: number[] = []
  for (let at = 4; at + 12 <= bytes.length; at++) {
    if (bytes[at] === 0x74 && bytes[at + 1] === 0x66 && bytes[at + 2] === 0x64 && bytes[at + 3] === 0x74) // "tfdt"
      starts.push(bytes[at + 4] === 1 ? Number(view.getBigUint64(at + 8)) : view.getUint32(at + 8))
  }
  return starts
}

describe('packets that come without a duration', () => {
  // Chrome's WebM recording: SimpleBlocks, which carry a time but no duration.
  test('last until the next one starts when copied from WebM into an MP4', async () => {
    const { bytes, packets } = await opusIntoMp4(new Mp4OutputFormat({ fastStart: true }))
    expect(packets.every(packet => packet.duration === undefined)).toBe(true)
    const mp4 = await primaryTrack(bytes, [new Mp4InputFormat()], 'audio')
    // Every packet keeps its time, and lasts the 20 ms to the next one, the last included.
    expect(mp4.packets.map(packet => packet.timestamp)).toEqual(packets.map(packet => expect.closeTo(packet.timestamp, 3)))
    for (const packet of mp4.packets) expect(packet.duration).toBeCloseTo(0.02, 3)
  })

  test('move each fragment of a fragmented MP4 on by the length of the one before', async () => {
    const { bytes, packets } = await opusIntoMp4(new FragmentedMp4OutputFormat({ fragmentDuration: 0.25 }))
    const starts = fragmentStarts(bytes)
    expect(starts.length).toBeGreaterThan(2)
    // Without durations every fragment began at 0. Each now starts where the last ended, in 20 ms (960-sample) steps.
    expect(starts[0]).toBe(0)
    for (let i = 1; i < starts.length; i++) {
      expect(starts[i]).toBeGreaterThan(starts[i - 1])
      expect(starts[i] % 960).toBe(0)
    }
    expect(starts.at(-1)!).toBeLessThan(packets.length * 960)
  })
})
