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

const video = await input.getPrimaryVideoTrack()
console.log(video?.codec, video?.width, video?.height) // 'h264' 1280 720, from the stream's own SPS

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

It carries H.264, H.265, AAC and MP3, as players and HLS expect them. H.264 and H.265 from an MP4 or MKV are rewritten with start codes, a delimiter before each picture and the parameter sets before each keyframe; AAC gets an ADTS header on each frame. The tables come again before each keyframe, so a segment cut there starts readable. A track added without its decoder record is taken to be in that form already, as another transport stream's packets are. MPEG-TS has nowhere to say how much of the start is encoder priming, so that stays.

The [ts-videos README][ts-videos] covers the rest: remuxing, streaming, metadata and decoding audio.

## License

MIT

[ts-videos]: https://github.com/stacksjs/ts-videos
