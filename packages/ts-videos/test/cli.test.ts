import type { DecodedAudio } from '@ts-audio/core'
import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeAudio as decodeAudioFile } from '@ts-audio/core'
import { decodeAudio } from '../src/audio-decode'

const cli = new URL('../bin/cli.ts', import.meta.url).pathname
const fixture = (name: string): string => new URL(`fixtures/${name}`, import.meta.url).pathname

async function info(name: string): Promise<{ format: string, tracks: { type: string, codec: string }[] }> {
  const proc = Bun.spawn(['bun', cli, 'info', fixture(name), '--json'], { stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  expect(stderr).toBe('')
  expect(exitCode).toBe(0)
  return JSON.parse(stdout)
}

describe('ts-videos CLI', () => {
  // The container readers live in @ts-videos/mp4 and @ts-videos/webm; the CLI
  // has to hand them to Input, or every file reads as an unknown format.
  test('info reads an MP4', async () => {
    const result = await info('landscape.mp4')
    expect(result.format).toBe('mp4')
    expect(result.tracks.map(track => `${track.type}:${track.codec}`)).toEqual(['video:h264', 'audio:aac'])
  })

  test('info reads a QuickTime MOV', async () => {
    const result = await info('hlg-portrait.mov')
    expect(result.format).toBe('mov')
    expect(result.tracks.map(track => `${track.type}:${track.codec}`)).toEqual(['video:h265', 'audio:aac'])
  })
})

/** Runs `convert` into a fresh folder; returns the written file's decoded sound, or the error the CLI printed. */
async function convert(name: string, extension: string): Promise<{ audio?: DecodedAudio, error?: string }> {
  const folder = await mkdtemp(join(tmpdir(), 'ts-videos-cli-'))
  try {
    const output = join(folder, `out.${extension}`)
    const proc = Bun.spawn(['bun', cli, 'convert', fixture(name), output], { stdout: 'pipe', stderr: 'pipe' })
    const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
    if (exitCode !== 0)
      return { error: stderr.trim() }
    return { audio: await decodeAudioFile(new Uint8Array(await Bun.file(output).arrayBuffer())) }
  }
  finally {
    await rm(folder, { recursive: true, force: true })
  }
}

describe('ts-videos convert to audio', () => {
  // Audio-only output is ts-audio's to write; the CLI hands it the audio, as a file of its own.
  test('copies a container\'s audio when the output carries its codec', async () => {
    const m4a = await decodeAudio(fixture('voice/voice-aac-lc.m4a'))
    const { audio } = await convert('voice/voice-aac-lc.m4a', 'aac')
    // ADTS has no place for the encoder's priming: its 2112 samples stay, then the same sound to the sample.
    expect(audio!.channels).toHaveLength(1)
    expect(audio!.channels[0].subarray(2112, 2112 + m4a.channels[0].length)).toEqual(m4a.channels[0])

    const webm = await decodeAudio(fixture('voice/voice-opus-celt.webm'))
    expect((await convert('voice/voice-opus-celt.webm', 'ogg')).audio!.channels).toEqual(webm.channels)
  })

  test('decodes a container\'s audio for WAV and FLAC, the priming trimmed', async () => {
    const reference = await decodeAudioFile(new Uint8Array(await Bun.file(fixture('voice/ref-voice-flac.wav')).arrayBuffer()))
    for (const extension of ['wav', 'flac'])
      expect((await convert('voice/voice-flac.m4a', extension)).audio!.channels).toEqual(reference.channels)

    const m4a = await decodeAudio(fixture('voice/voice-aac-lc.m4a'))
    const { audio } = await convert('voice/voice-aac-lc.m4a', 'wav')
    expect(audio!.channels[0]).toHaveLength(m4a.channels[0].length)
    // Within one step of the 16-bit WAV it went through.
    const worst = audio!.channels[0].reduce((most, sample, i) => Math.max(most, Math.abs(sample - m4a.channels[0][i])), 0)
    expect(worst).toBeLessThanOrEqual(1 / 32768)
  })

  test('hands an audio file to ts-audio as it is', async () => {
    const mp3 = await decodeAudioFile(new Uint8Array(await Bun.file(fixture('voice/voice-mp3-mono.mp3')).arrayBuffer()))
    const { audio } = await convert('voice/voice-mp3-mono.mp3', 'flac')
    expect(audio!.channels[0]).toHaveLength(mp3.channels[0].length)
  })

  test('says what it cannot do', async () => {
    expect((await convert('landscape-video.mp4', 'wav')).error).toEndWith('has no audio track')
    expect((await convert('voice/voice-aac-lc.m4a', 'mp3')).error).toContain('ts-audio has no mp3 encoder')
  })
})
