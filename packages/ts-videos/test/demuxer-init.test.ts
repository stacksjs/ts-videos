import type { InputFormat } from '../src/demuxer'
import type { Source } from '../src/reader'
import { describe, expect, test } from 'bun:test'
import { Mp4InputFormat } from '../../mp4/src'
import { TsInputFormat } from '../../ts/src'
import { WebmInputFormat } from '../../webm/src'
import { createSource } from '../src/source'

const fixture = (name: string): string => new URL(`fixtures/${name}`, import.meta.url).pathname
/** A fixture's bytes, in memory: no file handle left for the garbage collector to find open. */
const bytesOf = async (name: string): Promise<Uint8Array> => new Uint8Array(await Bun.file(fixture(name)).arrayBuffer())

/** A source whose reads wait until `open` is called: a slow disk or network, held still. */
function gated(source: Source): { source: Source, open: () => void } {
  let open!: () => void
  const opened = new Promise<void>((resolve) => { open = resolve })
  return {
    open,
    source: {
      getSize: () => source.getSize(),
      readSlice: async (offset, length) => {
        await opened
        return source.readSlice(offset, length)
      },
    },
  }
}

/** A source that cannot be read: every read fails. */
function failing(source: Source): Source {
  return {
    getSize: () => source.getSize(),
    readSlice: async () => { throw new Error('the disk went away') },
  }
}

const formats: [string, string, () => InputFormat][] = [
  ['MP4', 'landscape.mp4', () => new Mp4InputFormat()],
  ['WebM', 'voice/voice-opus-celt.webm', () => new WebmInputFormat()],
]

/** An MPEG-TS of the landscape clip, so the TS reader has a file to read. */
async function transportStream(): Promise<Uint8Array> {
  const { TsOutputFormat } = await import('../../ts/src')
  const { Conversion } = await import('../src/conversion')
  const { Input } = await import('../src/input')
  const { Output } = await import('../src/output')
  const input = new Input({ source: createSource(await bytesOf('landscape.mp4')), formats: [new Mp4InputFormat()] })
  const conversion = await Conversion.init({ input, output: new Output({ format: new TsOutputFormat() }) })
  const bytes = await conversion.execute()
  await conversion.close()
  return bytes
}

describe('a demuxer read twice at once', () => {
  for (const [name, file, format] of [...formats, ['MPEG-TS', '', () => new TsInputFormat()] as [string, string, () => InputFormat]]) {
    test(`${name}: a second init that arrives mid-read waits for the read, and finds the tracks`, async () => {
      const bytes = file ? await bytesOf(file) : await transportStream()
      const { source, open } = gated(createSource(bytes))
      const demuxer = format().createDemuxer(source)

      const first = demuxer.init()
      const second = demuxer.init()
      // What the second caller would see if it were let go before the file is read.
      let tracksWhenSettled: number | null = null
      second.then(() => { tracksWhenSettled = (demuxer as any)._tracks?.length ?? 0 })
      await new Promise(resolve => setTimeout(resolve, 5))
      expect(tracksWhenSettled).toBeNull()

      open()
      await Promise.all([first, second])
      expect(tracksWhenSettled).toBeGreaterThan(0)
    })

    test(`${name}: a read that failed fails again, rather than handing back an empty demuxer`, async () => {
      const bytes = file ? await bytesOf(file) : await transportStream()
      const demuxer = format().createDemuxer(failing(createSource(bytes)))
      await expect(demuxer.init()).rejects.toThrow('the disk went away')
      await expect(demuxer.init()).rejects.toThrow('the disk went away')
    })
  }
})
