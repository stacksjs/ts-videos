import { describe, expect, test } from 'bun:test'
import { WebmInputFormat } from '../../webm/src'
import { decodeAudio } from '../src/audio-decode'
import { Input } from '../src/input'
import { createSource } from '../src/source'

const fixture = (name: string): string => new URL(`fixtures/browser/${name}`, import.meta.url).pathname

// Recorded by Chromium's MediaRecorder, one chunk a second. Written live, each
// file gives no Duration and no Cluster its size: a cluster ends where the next
// begins. Each one's end, counted by walking its bytes: the last block's time
// plus its track's usual step (60 ms of Opus, 33 ms of VP8 at 30 frames a second).
const recordings = [
  { name: 'mediarecorder-opus.webm', end: 2.219 + 0.06 },
  { name: 'mediarecorder-vp8-opus.webm', end: 4.918 + 0.06 },
]

function open(name: string): Input {
  return new Input({ source: createSource(fixture(name)), formats: [new WebmInputFormat()] })
}

describe('reading a browser\'s WebM recording', () => {
  test('reads every cluster, and measures the recording from its blocks', async () => {
    for (const { name, end } of recordings) {
      const input = open(name)
      try {
        expect(await input.getDuration()).toBeCloseTo(end, 3)
        for (const track of await input.getTracks()) {
          const times: number[] = []
          for await (const packet of input.packets(track.id)) times.push(packet.timestamp)
          // To the end, in order: the last block falls within a frame of the end.
          expect(times).toEqual([...times].sort((a, b) => a - b))
          expect(end - times[times.length - 1]).toBeLessThan(0.07)
        }
      }
      finally {
        await input.close()
      }
    }
  })

  test('decodes the whole recording\'s sound', async () => {
    const input = open('mediarecorder-opus.webm')
    const duration = await input.getDuration()
    await input.close()
    const audio = await decodeAudio(fixture('mediarecorder-opus.webm'))
    expect(audio.channels[0].length / audio.sampleRate).toBeCloseTo(duration, 1)
  })

  test('seeks to the cluster that holds the time', async () => {
    // Clusters begin at 0, 1.019 and 2.037 s.
    const input = open('mediarecorder-opus.webm')
    try {
      await input.seek(1.5)
      const track = (await input.getPrimaryAudioTrack())!
      const first = (await input.packets(track.id).next()).value!
      expect(first.timestamp).toBeCloseTo(1.019, 3)
    }
    finally {
      await input.close()
    }
  })
})
