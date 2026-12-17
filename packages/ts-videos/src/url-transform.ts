import { createHash } from 'node:crypto'

export type VideoUrlFormat = 'mp4' | 'webm' | 'hls' | 'm3u8'
export type VideoAudioExtractFormat = 'wav' | 'mp3' | 'ogg' | 'flac' | 'aac'

export interface VideoTransformSpec {
  metaOnly?: boolean
  poster?: boolean
  posterAtSeconds?: number
  posterWidth?: number
  posterHeight?: number
  posterFormat?: 'auto' | 'avif' | 'webp' | 'jpeg' | 'png'
  startSeconds?: number
  endSeconds?: number
  format?: VideoUrlFormat
  audioOnly?: boolean
  audioFormat?: VideoAudioExtractFormat
  waveform?: boolean
  waveformSamples?: number
  waveformFormat?: 'json' | 'svg'
  sprite?: boolean
  vtt?: boolean
}

function parseNum(raw: string | null): number | undefined {
  if (!raw) return undefined
  const n = Number.parseFloat(raw)
  return Number.isFinite(n) ? n : undefined
}

function parseBool(raw: string | null): boolean {
  if (!raw) return false
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase())
}

/**
 * Parse on-the-fly video URL query parameters (`?meta=1`, `?poster=1&at=2.5&w=640&f=webp`,
 * `?t=10..25`, `?f=hls`, `?audio=1&f=wav`, `?waveform=1&f=svg`, `?sprite=1`, `?vtt=1`).
 */
export function parseVideoTransformQuery(
  input: URLSearchParams | string | Record<string, string | undefined>,
): VideoTransformSpec {
  const params = input instanceof URLSearchParams
    ? input
    : typeof input === 'string'
      ? new URLSearchParams(input.startsWith('?') ? input.slice(1) : input)
      : new URLSearchParams(
          Object.entries(input)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => [k, String(v)]),
        )

  const poster = parseBool(params.get('poster')) || undefined
  const audioOnly = parseBool(params.get('audio')) || undefined
  const waveform = parseBool(params.get('waveform')) || undefined

  let startSeconds = parseNum(params.get('start'))
  let endSeconds = parseNum(params.get('end'))
  const tParam = params.get('t')
  if (tParam) {
    if (tParam.includes('..')) {
      const [s, e] = tParam.split('..').map(v => Number.parseFloat(v))
      if (Number.isFinite(s) && s! >= 0) startSeconds = s
      if (Number.isFinite(e) && e! > (startSeconds ?? 0)) endSeconds = e
    }
    else if (poster) {
      const at = Number.parseFloat(tParam)
      if (Number.isFinite(at) && at >= 0) startSeconds = at
    }
  }

  const atParam = parseNum(params.get('at')) ?? (poster ? startSeconds : undefined)
  const fRaw = (params.get('f') ?? params.get('format') ?? '').toLowerCase()

  let format: VideoUrlFormat | undefined
  let posterFormat: VideoTransformSpec['posterFormat']
  let audioFormat: VideoAudioExtractFormat | undefined
  let waveformFormat: 'json' | 'svg' | undefined

  if (waveform) {
    waveformFormat = fRaw === 'svg' ? 'svg' : 'json'
  }
  else if (poster) {
    posterFormat = (['auto', 'avif', 'webp', 'jpeg', 'png'].includes(fRaw) ? fRaw : 'webp') as VideoTransformSpec['posterFormat']
  }
  else if (audioOnly) {
    audioFormat = (['wav', 'mp3', 'ogg', 'flac', 'aac'].includes(fRaw) ? fRaw : 'wav') as VideoAudioExtractFormat
  }
  else if (['mp4', 'webm', 'hls', 'm3u8'].includes(fRaw)) {
    format = fRaw as VideoUrlFormat
  }

  const w = parseNum(params.get('w') ?? params.get('width'))
  const h = parseNum(params.get('h') ?? params.get('height'))
  const samples = parseNum(params.get('samples'))

  return {
    metaOnly: parseBool(params.get('meta')) || undefined,
    poster,
    posterAtSeconds: atParam !== undefined ? Math.max(0, atParam) : undefined,
    posterWidth: w !== undefined ? Math.min(2048, Math.max(32, Math.round(w))) : undefined,
    posterHeight: h !== undefined ? Math.min(2048, Math.max(32, Math.round(h))) : undefined,
    posterFormat,
    startSeconds: !poster && startSeconds !== undefined ? Math.max(0, startSeconds) : undefined,
    endSeconds: !poster && endSeconds !== undefined ? Math.max(0, endSeconds) : undefined,
    format,
    audioOnly,
    audioFormat,
    waveform,
    waveformSamples: samples !== undefined ? Math.min(1024, Math.max(16, Math.round(samples))) : (waveform ? 160 : undefined),
    waveformFormat,
    sprite: parseBool(params.get('sprite')) || undefined,
    vtt: parseBool(params.get('vtt')) || undefined,
  }
}

export function canonicalVideoTransformKey(sourceEtag: string, spec: VideoTransformSpec): string {
  return createHash('sha256').update(JSON.stringify({ e: sourceEtag, ...spec })).digest('hex')
}

/**
 * Render normalized audio/video amplitude peaks (0..1) into a crisp SSR-safe SVG waveform.
 */
export function renderVideoWaveformSvg(
  peaks: readonly number[],
  options: { width?: number, height?: number, color?: string, barGap?: number, title?: string } = {},
): string {
  const width = options.width ?? 640
  const height = options.height ?? 96
  const color = options.color ?? 'var(--stx-accent, #0284c7)'
  const gap = options.barGap ?? 2
  const count = Math.max(1, peaks.length)
  const barW = Math.max(1, (width - gap * (count - 1)) / count)
  const mid = height / 2

  const rects = peaks.map((p, i) => {
    const amp = Math.min(1, Math.max(0.04, Math.abs(p)))
    const h = Math.max(2, amp * (height - 8))
    const x = Math.round(i * (barW + gap) * 100) / 100
    const y = Math.round((mid - h / 2) * 100) / 100
    return `<rect x="${x}" y="${y}" width="${Math.round(barW * 100) / 100}" height="${Math.round(h * 100) / 100}" rx="${Math.min(2, Math.round((barW / 2) * 100) / 100)}" fill="${color}"/>`
  })

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${options.title ?? 'Audio Waveform'}" style="display:block;width:100%;height:auto">${rects.join('')}</svg>`
}
