/**
 * Rebuilds the Opus voice fixture with macOS's own speech synthesiser and
 * Apple's Opus encoder (afconvert, no ffmpeg), packed the way Chrome's
 * MediaRecorder packs it: CELT frames (64 kbit/s) in WebM. ref-voice-opus-celt.wav
 * is Apple's decode. The Ogg and SILK/hybrid fixtures live with the decoder,
 * in ts-audio.
 *
 *   bun test/fixtures/voice/make-opus-fixtures.ts
 */

import { WebmOutputFormat } from '@ts-videos/webm'
import { Output } from '../../../src/output'

const here = new URL('.', import.meta.url).pathname

async function run(...command: string[]): Promise<void> {
  const proc = Bun.spawn(command, { stdout: 'ignore', stderr: 'pipe' })
  if (await proc.exited !== 0)
    throw new Error(`${command.join(' ')}: ${await new Response(proc.stderr).text()}`)
}

/** The Opus packets of a CAF file, with its priming and length. */
async function readCaf(path: string): Promise<{ channels: number, priming: number, valid: number, packets: Uint8Array[] }> {
  const data = new Uint8Array(await Bun.file(path).arrayBuffer())
  const view = new DataView(data.buffer)
  const chunks = new Map<string, Uint8Array>()
  for (let at = 8; at + 12 <= data.length;) {
    const type = String.fromCharCode(...data.subarray(at, at + 4))
    const size = Number(view.getBigInt64(at + 4))
    const end = size < 0 ? data.length : at + 12 + size
    chunks.set(type, data.subarray(at + 12, end))
    at = end
  }
  const desc = chunks.get('desc')!
  const channels = new DataView(desc.buffer, desc.byteOffset).getUint32(24)
  const pakt = chunks.get('pakt')!
  const pv = new DataView(pakt.buffer, pakt.byteOffset)
  const count = Number(pv.getBigInt64(0))
  const valid = Number(pv.getBigInt64(8))
  const priming = pv.getInt32(16)
  const sizes: number[] = []
  let at = 24
  for (let i = 0; i < count; i++) {
    let value = 0
    let byte: number
    do {
      byte = pakt[at++]
      value = value * 128 + (byte & 0x7F)
    } while (byte & 0x80)
    sizes.push(value)
  }
  const body = chunks.get('data')!.subarray(4)
  const packets: Uint8Array[] = []
  let offset = 0
  for (const size of sizes) {
    packets.push(body.subarray(offset, offset + size))
    offset += size
  }
  return { channels, priming, valid, packets }
}

function opusHead(channels: number, preSkip: number): Uint8Array {
  const head = new Uint8Array(19)
  head.set(new TextEncoder().encode('OpusHead'))
  const view = new DataView(head.buffer)
  head[8] = 1
  head[9] = channels
  view.setUint16(10, preSkip, true)
  view.setUint32(12, 48000, true)
  return head
}

/** A packet's samples at 48 kHz, from its TOC byte and frame count (RFC 6716, section 3.1). */
function packetSamples(packet: Uint8Array): number {
  const config = packet[0] >> 3
  const milliseconds = config < 12 ? [10, 20, 40, 60][config % 4] : config < 16 ? [10, 20][config % 2] : [2.5, 5, 10, 20][config % 4]
  const code = packet[0] & 0x03
  const frames = code === 0 ? 1 : code < 3 ? 2 : packet[1] & 0x3F
  return milliseconds * 48 * frames
}

async function writeWebm(name: string, caf: Awaited<ReturnType<typeof readCaf>>): Promise<void> {
  const output = new Output(new WebmOutputFormat())
  const track = output.addAudioTrack({ codec: 'opus', sampleRate: 48000, channels: caf.channels, codecDescription: opusHead(caf.channels, caf.priming) })
  let time = 0
  for (const packet of caf.packets) {
    const duration = packetSamples(packet) / 48000
    await output.writeAudioPacket(track, { data: packet, timestamp: time, duration, isKeyframe: true })
    time += duration
  }
  await Bun.write(here + name, await output.finalize())
}

async function main(): Promise<void> {
  const tmp = (await Bun.$`mktemp -d`.text()).trim()
  await run('say', '-o', `${tmp}/speech.aiff`, 'Knee is fine.')
  await run('afconvert', '-f', 'WAVE', '-d', 'LEI16@48000', '-c', '1', `${tmp}/speech.aiff`, `${tmp}/speech.wav`)
  const caf = `${tmp}/celt.caf`
  await run('afconvert', '-f', 'caff', '-d', 'opus', '-b', '64000', `${tmp}/speech.wav`, caf)
  await run('afconvert', '-f', 'WAVE', '-d', 'LEI16', caf, `${here}ref-voice-opus-celt.wav`)
  await writeWebm('voice-opus-celt.webm', await readCaf(caf))
  await run('rm', '-rf', tmp)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
