# @ts-videos/ts

> MPEG-TS (transport stream) for [ts-videos][ts-videos]: reading and writing, in TypeScript. No ffmpeg.

## Install

```bash
bun add ts-videos @ts-videos/ts
```

Unlike the MP4 and WebM packages, it is not installed with `ts-videos`: add it when you need MPEG-TS.

## Read

```ts
import { TsInputFormat } from '@ts-videos/ts'
import { createSource, Input } from 'ts-videos'

const input = new Input({ source: createSource('segment.ts'), formats: [new TsInputFormat()] })

const tracks = await input.getTracks()
console.log(tracks.map(track => `${track.type}: ${track.codec}`), await input.getDuration()) // ['video: h264', 'audio: aac'] 0.98

await input.close()
```

## Write

```ts
import { MovInputFormat, Mp4InputFormat } from '@ts-videos/mp4'
import { TsOutputFormat } from '@ts-videos/ts'
import { Conversion, createSource, Input, Output } from 'ts-videos'

const input = new Input({ source: createSource('clip.mp4'), formats: [new Mp4InputFormat(), new MovInputFormat()] })
const output = new Output({ format: new TsOutputFormat() })

const conversion = await Conversion.init({ input, output })
await Bun.write('clip.ts', await conversion.execute())
await conversion.close()
```

The [ts-videos README][ts-videos] covers the rest: remuxing, streaming, metadata and decoding audio.

## License

MIT

[ts-videos]: https://github.com/stacksjs/ts-videos
