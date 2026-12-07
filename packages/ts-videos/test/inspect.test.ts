import { Buffer } from 'node:buffer'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'bun:test'
import { createSource, createZavScanner, GuardedSource, inspect, inspectMedia, StreamSource } from '../src'

const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}

function makeBox(type: string, payload: Uint8Array): Uint8Array {
  const size = 8 + payload.length
  const out = new Uint8Array(size)
  new DataView(out.buffer).setUint32(0, size)
  for (let i = 0; i < 4; i++)
    out[4 + i] = type.charCodeAt(i)
  out.set(payload, 8)
  return out
}

function makeCleanMp4(brand = 'isom'): Uint8Array {
  const ftypPayload = new Uint8Array(12)
  for (let i = 0; i < 4; i++)
    ftypPayload[i] = brand.charCodeAt(i)
  for (let i = 0; i < 4; i++)
    ftypPayload[8 + i] = brand.charCodeAt(i)
  const ftyp = makeBox('ftyp', ftypPayload)
  const moov = makeBox('moov', makeBox('mvhd', new Uint8Array(16)))
  const mdat = makeBox('mdat', new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))
  return concat(ftyp, moov, mdat)
}

function makeCleanWebm(docType = 'webm'): Uint8Array {
  const docBytes = new TextEncoder().encode(docType)
  // DocType element: ID 0x42 0x82, 1-byte VINT size (0x80 | len), data
  const docEl = concat(new Uint8Array([0x42, 0x82, 0x80 | docBytes.length]), docBytes)
  // EBML header: ID 0x1A 0x45 0xDF 0xA3, 1-byte VINT size, children
  const ebmlHeader = concat(new Uint8Array([0x1A, 0x45, 0xDF, 0xA3, 0x80 | docEl.length]), docEl)
  // Segment: ID 0x18 0x53 0x80 0x67, 1-byte VINT size (4), payload
  const segment = new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x84, 0x01, 0x02, 0x03, 0x04])
  return concat(ebmlHeader, segment)
}

function makeZavLike() {
  return {
    scanBuffer(bytes: Uint8Array) {
      return Buffer.from(bytes).toString('utf8').includes(EICAR)
        ? { verdict: 'infected', signature: 'Eicar-Test-Signature' }
        : { verdict: 'clean', signature: null }
    },
  }
}

describe('ts-videos: container sanity checks, polyglots, and scan hook (Guardian P8.24)', () => {
  it('validates clean MP4, MOV, WebM, and Matroska containers with zero trailing bytes', () => {
    const cases: Array<['mp4' | 'mov' | 'webm' | 'mkv', Uint8Array]> = [
      ['mp4', makeCleanMp4('isom')],
      ['mov', makeCleanMp4('qt  ')],
      ['webm', makeCleanWebm('webm')],
      ['mkv', makeCleanWebm('matroska')],
    ]

    for (const [fmt, bytes] of cases) {
      const info = inspectMedia(bytes)
      expect(info.format, fmt).toBe(fmt)
      expect(info.validStructure, fmt).toBe(true)
      expect(info.structureErrors, fmt).toEqual([])
      expect(info.logicalEnd, fmt).toBe(bytes.length)
      expect(info.trailingLength, fmt).toBe(0)
      expect(info.hasTrailingData, fmt).toBe(false)
      expect(info.polyglot, fmt).toBe(false)
    }
  })

  it('rejects truncated and oversized MP4/MOV boxes before demuxing', async () => {
    const mp4 = makeCleanMp4()
    // Make mdat box claim a huge size past EOF
    const oversized = new Uint8Array(mp4)
    new DataView(oversized.buffer).setUint32(mp4.length - 16, 999999)

    const info = inspect(oversized)
    expect(info.format).toBe('mp4')
    expect(info.validStructure).toBe(false)
    expect(info.structureErrors.some(e => e.includes('extends past container end'))).toBe(true)

    const src = createSource(oversized, { validateContainer: true })
    await expect(src.readSlice(0, 16)).rejects.toThrow('invalid mp4 structure')

    // Truncated moov box (header declares full moov size, buffer ends mid-box)
    const truncated = mp4.subarray(0, 28)
    const truncInfo = inspect(truncated)
    expect(truncInfo.validStructure).toBe(false)
    const truncSrc = createSource(truncated, { validateContainer: true })
    await expect(truncSrc.getSize()).rejects.toThrow('invalid mp4 structure')
  })

  it('rejects truncated and oversized WebM/Matroska EBML elements before demuxing', async () => {
    const webm = makeCleanWebm('webm')
    // Truncate inside the Segment payload so declared size runs past EOF
    const truncated = webm.subarray(0, webm.length - 2)
    const info = inspectMedia(truncated)
    expect(info.format).toBe('webm')
    expect(info.validStructure).toBe(false)
    expect(info.structureErrors.some(e => e.includes('extends past EOF'))).toBe(true)

    const src = createSource(truncated, { validateContainer: true })
    await expect(src.readSlice(0, 16)).rejects.toThrow('invalid webm structure')
  })

  it('detects trailing polyglot payloads on MP4 and WebM and enforces strict mode', async () => {
    const mp4 = makeCleanMp4()
    const zip = new Uint8Array([0x50, 0x4B, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x00, 0x00])
    const mp4Zip = concat(mp4, zip)

    const mp4Info = inspectMedia(mp4Zip)
    expect(mp4Info.format).toBe('mp4')
    expect(mp4Info.validStructure).toBe(true)
    expect(mp4Info.logicalEnd).toBe(mp4.length)
    expect(mp4Info.trailingLength).toBe(zip.length)
    expect(mp4Info.embeddedTypes).toContain('zip')
    expect(mp4Info.polyglot).toBe(true)

    // Strict rejects trailing data
    const strictSrc = createSource(mp4Zip, { strict: true })
    await expect(strictSrc.readSlice(0, 16)).rejects.toThrow('trailing bytes')

    // WebM + HTML/script polyglot
    const webm = makeCleanWebm('webm')
    const html = new TextEncoder().encode('<html><body><script>alert(1)</script></body></html>')
    const webmHtml = concat(webm, html)
    const webmInfo = inspectMedia(webmHtml)
    expect(webmInfo.format).toBe('webm')
    expect(webmInfo.validStructure).toBe(true)
    expect(webmInfo.trailingLength).toBe(html.length)
    expect(webmInfo.embeddedTypes).toContain('html')
    expect(webmInfo.embeddedTypes).toContain('script')
    expect(webmInfo.polyglot).toBe(true)
  })

  it('runs the optional scan hook on buffer, file, and URL sources before demuxing', async () => {
    const cleanMp4 = makeCleanMp4()
    const eicarMp4 = concat(cleanMp4, new TextEncoder().encode(EICAR))
    const scan = createZavScanner(makeZavLike())

    // 1. Buffer source
    const badBufSrc = createSource(eicarMp4, { scan })
    await expect(badBufSrc.readSlice(0, 16)).rejects.toThrow('Eicar-Test-Signature')

    const goodBufSrc = createSource(cleanMp4, { scan }) as GuardedSource
    const slice = await goodBufSrc.readSlice(0, 8)
    expect(slice?.bytes.length).toBe(8)
    expect(goodBufSrc.getInspection()?.format).toBe('mp4')

    // 2. File source
    const dir = mkdtempSync(join(tmpdir(), 'ts-videos-scan-'))
    try {
      const badFile = join(dir, 'bad.mp4')
      const goodFile = join(dir, 'good.mp4')
      writeFileSync(badFile, eicarMp4)
      writeFileSync(goodFile, cleanMp4)

      await expect(createSource(badFile, { scan }).readSlice(0, 16)).rejects.toThrow('Eicar-Test-Signature')
      const fileSlice = await createSource(goodFile, { scan }).readSlice(0, 8)
      expect(fileSlice?.bytes.length).toBe(8)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }

    // 3. URL source: downloads and scans before serving slices
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === '/bad.mp4')
          return new Response(Buffer.from(eicarMp4))
        return new Response(Buffer.from(cleanMp4))
      },
    })
    try {
      const badUrlSrc = createSource(`http://127.0.0.1:${server.port}/bad.mp4`, { scan })
      await expect(badUrlSrc.readSlice(0, 16)).rejects.toThrow('Eicar-Test-Signature')

      const goodUrlSrc = createSource(`http://127.0.0.1:${server.port}/good.mp4`, { scan })
      const urlSlice = await goodUrlSrc.readSlice(0, 8)
      expect(urlSlice?.bytes.length).toBe(8)
    }
    finally {
      server.stop(true)
    }

    // 4. Streaming source remains unscanned (documented)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(cleanMp4)
        controller.close()
      },
    })
    const streamSrc = createSource(stream, { scan })
    expect(streamSrc).toBeInstanceOf(StreamSource)
  })
})
