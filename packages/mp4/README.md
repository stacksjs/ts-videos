# @ts-videos/mp4

> MP4, M4A and MOV for [ts-videos][ts-videos]: reading, writing and fragmented MP4, in TypeScript. No ffmpeg.

## Install

```bash
bun add ts-videos @ts-videos/mp4
```

It is an optional dependency of `ts-videos`, so installing `ts-videos` usually brings it along.

## Read

```ts
import { MovInputFormat, Mp4InputFormat } from '@ts-videos/mp4'
import { createSource, Input } from 'ts-videos'

const input = new Input({ source: createSource('voice-note.m4a'), formats: [new Mp4InputFormat(), new MovInputFormat()] })

const audio = await input.getPrimaryAudioTrack()
console.log(audio?.codec, audio?.sampleRate, audio?.channels)

await input.close()
```

Each track comes with its decoder's record as `codecDescription`: H.264, H.265 and AV1 configurations, AAC's AudioSpecificConfig, FLAC's metadata blocks, ALAC's config and Opus's OpusHead. Edit lists and Apple's gapless numbers say where the sound starts and ends.

## Write

| Output format | Writes |
| --- | --- |
| `Mp4OutputFormat({ fastStart })` | MP4, with the index first when `fastStart` is set |
| `MovOutputFormat()` | QuickTime MOV |
| `FragmentedMp4OutputFormat({ fragmentDuration })` | Fragmented MP4, for streaming |
| `CmafOutputFormat()` | CMAF, for HLS and DASH |

```ts
import { MovInputFormat, Mp4InputFormat, Mp4OutputFormat } from '@ts-videos/mp4'
import { Conversion, createSource, Input, Output } from 'ts-videos'

const input = new Input({ source: createSource('clip.mov'), formats: [new Mp4InputFormat(), new MovInputFormat()] })
const output = new Output({ format: new Mp4OutputFormat({ fastStart: true }) })

const conversion = await Conversion.init({ input, output })
await Bun.write('clip.mp4', await conversion.execute())
await conversion.close()
```

The [ts-videos README][ts-videos] covers the rest: remuxing, streaming, metadata and decoding audio.

## License

MIT

[ts-videos]: https://github.com/stacksjs/ts-videos
