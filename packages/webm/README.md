# @ts-videos/webm

> WebM and MKV (Matroska) for [ts-videos][ts-videos]: reading and writing, in TypeScript. No ffmpeg.

## Install

```bash
bun add ts-videos @ts-videos/webm
```

It is an optional dependency of `ts-videos`, so installing `ts-videos` usually brings it along.

## Read

```ts
import { MkvInputFormat, WebmInputFormat } from '@ts-videos/webm'
import { createSource, Input } from 'ts-videos'

const input = new Input({ source: createSource('recording.webm'), formats: [new WebmInputFormat(), new MkvInputFormat()] })

const audio = await input.getPrimaryAudioTrack()
console.log(audio?.codec, audio?.sampleRate, audio?.channels) // 'opus' 48000 1, as Chrome records it

await input.close()
```

Each track's CodecPrivate comes through as `codecDescription`, the record its decoder is configured with.

## Write

| Output format | Writes |
| --- | --- |
| `WebmOutputFormat()` | WebM |
| `MkvOutputFormat()` | MKV (Matroska) |

```ts
import { MovInputFormat, Mp4InputFormat } from '@ts-videos/mp4'
import { MkvOutputFormat } from '@ts-videos/webm'
import { Conversion, createSource, Input, Output } from 'ts-videos'

const input = new Input({ source: createSource('clip.mov'), formats: [new Mp4InputFormat(), new MovInputFormat()] })
const output = new Output({ format: new MkvOutputFormat() })

const conversion = await Conversion.init({ input, output })
await Bun.write('clip.mkv', await conversion.execute())
await conversion.close()
```

The [ts-videos README][ts-videos] covers the rest: remuxing, streaming, metadata and decoding audio.

## License

MIT

[ts-videos]: https://github.com/stacksjs/ts-videos
