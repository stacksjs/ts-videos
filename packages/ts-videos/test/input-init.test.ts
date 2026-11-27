import type { Source } from '../src/reader'
import type { EncodedPacket, Track } from '../src/types'
import { describe, expect, test } from 'bun:test'
import { Demuxer, InputFormat } from '../src/demuxer'
import { Input } from '../src/input'
import { createSource } from '../src/source'

/** A demuxer whose init waits for `open`, and which, like the MPEG-TS one, marks itself started before it has read anything. */
class SlowDemuxer extends Demuxer {
  private started = false

  constructor(source: Source, private readonly opened: Promise<void>) {
    super(source)
  }

  get formatName(): string { return 'slow' }
  get mimeType(): string { return 'video/x-slow' }

  async init(): Promise<void> {
    if (this.started)
      return
    this.started = true
    await this.opened
    this._tracks = [{ type: 'audio', id: 1, index: 0, codec: 'opus', sampleRate: 48000, channels: 1 } as Track]
    this._duration = 1
  }

  async readPacket(): Promise<EncodedPacket | null> { return null }
  async seek(): Promise<void> {}
}

class SlowFormat extends InputFormat {
  constructor(private readonly opened: Promise<void>) {
    super()
  }

  get name(): string { return 'slow' }
  get mimeType(): string { return 'video/x-slow' }
  get extensions(): string[] { return [] }
  async canRead(): Promise<boolean> { return true }
  createDemuxer(source: Source): Demuxer { return new SlowDemuxer(source, this.opened) }
}

describe('Input', () => {
  test('a caller that arrives while the file is still being read waits for it, rather than finding no tracks', async () => {
    let open!: () => void
    const opened = new Promise<void>((resolve) => { open = resolve })
    const input = new Input({ source: createSource(new Uint8Array(16)), formats: [new SlowFormat(opened)] })

    const first = input.getDuration()
    // Let the first caller get as far as the demuxer's init, which then waits.
    await new Promise(resolve => setTimeout(resolve, 0))
    const second = input.getTracks()
    // Give the second caller time to answer before the file is read: with the race it answers [] now.
    await new Promise(resolve => setTimeout(resolve, 5))
    open()

    expect(await first).toBe(1)
    expect(await second).toHaveLength(1)
  })
})
