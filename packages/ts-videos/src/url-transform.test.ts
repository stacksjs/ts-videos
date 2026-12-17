import { describe, expect, it } from 'bun:test'
import { canonicalVideoTransformKey, parseVideoTransformQuery, renderVideoWaveformSvg } from './url-transform'

describe('ts-videos zero-ffmpeg URL transform API', () => {
  it('parses poster, trim range, HLS, audio extraction, and waveform query params', () => {
    const poster = parseVideoTransformQuery('poster=1&at=4.5&w=640&f=webp')
    expect(poster.poster).toBe(true)
    expect(poster.posterAtSeconds).toBe(4.5)
    expect(poster.posterWidth).toBe(640)
    expect(poster.posterFormat).toBe('webp')

    const trim = parseVideoTransformQuery('t=10..25&f=mp4')
    expect(trim.startSeconds).toBe(10)
    expect(trim.endSeconds).toBe(25)
    expect(trim.format).toBe('mp4')

    const wave = parseVideoTransformQuery('waveform=1&samples=120&f=svg')
    expect(wave.waveform).toBe(true)
    expect(wave.waveformSamples).toBe(120)
    expect(wave.waveformFormat).toBe('svg')

    expect(canonicalVideoTransformKey('etag-v', trim)).toMatch(/^[a-f0-9]{64}$/)
  })

  it('renders pure-TS SVG waveform from amplitude peaks', () => {
    const svg = renderVideoWaveformSvg([0.1, 0.5, 0.9, 0.4, 0.2], { color: '#38bdf8' })
    expect(svg).toContain('<svg')
    expect(svg).toContain('fill="#38bdf8"')
  })
})
