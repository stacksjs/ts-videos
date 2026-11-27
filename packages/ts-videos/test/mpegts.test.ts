import { describe, expect, test } from 'bun:test'
import { MovInputFormat, Mp4InputFormat } from '../../mp4/src'
import { TsInputFormat, TsOutputFormat } from '../../ts/src'
import { avccToAnnexB } from '../src/codecs'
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
