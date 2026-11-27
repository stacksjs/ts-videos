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

`TsOutputFormat` writes the packets it is given as they are, so give it what a transport stream carries: H.264 in Annex B form (start codes, with the SPS and PPS before each keyframe) and AAC in ADTS frames, as another MPEG-TS file holds them. It does not yet convert MP4's length-prefixed H.264 or bare AAC frames, and it labels every video track H.264, so copying an MP4 straight into MPEG-TS gives a file players cannot decode.

The [ts-videos README][ts-videos] covers the rest: remuxing, streaming, metadata and decoding audio.

## License

MIT

[ts-videos]: https://github.com/stacksjs/ts-videos
