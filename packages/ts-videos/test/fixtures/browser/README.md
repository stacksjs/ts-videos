# Browser recordings

`MediaRecorder` output from Chromium 156 (the Claude desktop app's browser,
WritingApp "Chrome"), recorded by `record.html`:

- `mediarecorder-opus.webm`: a 440 Hz tone, `audio/webm;codecs=opus`. The page
  records for five seconds, but the file holds 2.28 s: 38 Opus blocks of 60 ms
  in 3 clusters.
- `mediarecorder-vp8-opus.webm`: the same tone with a 160×90 canvas changing
  colour 30 times a second, `video/webm;codecs=vp8,opus`: 4.98 s, 150 VP8
  frames (in BlockGroups) and 83 Opus blocks in 6 clusters.

Both were recorded with `recorder.start(1000)`, one chunk a second, as web apps
record. Chromium writes them live: the Segment and every Cluster have an unknown
size, and Info has no Duration.

To record them again, serve `record.html` from a local server that saves the
body of `POST /upload?name=<name>` as `<name>.webm`, open it in Chromium and
click Record.
