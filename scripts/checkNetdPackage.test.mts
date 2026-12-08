import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { PE_SUBSYSTEM, readPeHeader } from './check-netd-package.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const windowsHelper = join(root, 'build', 'netd', 'win-x64', 'lychee-netd.exe')

interface Image {
  subsystem: number
  magic?: number
  machine?: number
  security?: [number, number]
}

// The smallest image readPeHeader accepts: a DOS header pointing at a PE signature, a COFF header
// and an optional header with all 16 data directories.
function peImage({ subsystem, magic = 0x20b, machine = 0x8664, security = [0, 0] }: Image): Buffer {
  const peOffset = 0x80
  const directoriesAt = magic === 0x20b ? 112 : 96
  const optionalSize = directoriesAt + 16 * 8
  const image = Buffer.alloc(peOffset + 24 + optionalSize)
  image.write('MZ', 0, 'latin1')
  image.writeUInt32LE(peOffset, 60)
  image.writeUInt32LE(0x00004550, peOffset)
  image.writeUInt16LE(machine, peOffset + 4)
  image.writeUInt16LE(optionalSize, peOffset + 20)
  const optional = peOffset + 24
  image.writeUInt16LE(magic, optional)
  image.writeUInt16LE(subsystem, optional + 68)
  image.writeUInt32LE(16, optional + directoriesAt - 4)
  image.writeUInt32LE(security[0], optional + directoriesAt + 32)
  image.writeUInt32LE(security[1], optional + directoriesAt + 36)
  return image
}

test(
  'the built Windows helper is a GUI-subsystem, unsigned x64 image',
  { skip: existsSync(windowsHelper) ? false : `${windowsHelper} is not built` },
  () => {
    const pe = readPeHeader(readFileSync(windowsHelper), windowsHelper)
    assert.equal(pe.subsystem, PE_SUBSYSTEM.gui)
    assert.equal(pe.subsystem, 2)
    assert.equal(pe.machine, 0x8664)
    assert.deepEqual(pe.security, { offset: 0, size: 0 })
  }
)

test('a console-subsystem image reads as subsystem 3', () => {
  const pe = readPeHeader(peImage({ subsystem: PE_SUBSYSTEM.console }))
  assert.equal(pe.subsystem, 3)
  assert.equal(pe.machine, 0x8664)
  assert.deepEqual(pe.security, { offset: 0, size: 0 })
})

test('the security directory of a signed image is read from PE32+ and PE32 headers', () => {
  for (const magic of [0x20b, 0x10b]) {
    const pe = readPeHeader(peImage({ subsystem: 2, magic, security: [0x4000, 0x2a8] }))
    assert.equal(pe.subsystem, PE_SUBSYSTEM.gui)
    assert.deepEqual(pe.security, { offset: 0x4000, size: 0x2a8 })
  }
})

test('a file that is not a whole PE header is refused', () => {
  const image = peImage({ subsystem: 2 })
  assert.throws(() => readPeHeader(Buffer.from('\x7fELF'), 'elf'), /elf is not a PE binary/)
  assert.throws(() => readPeHeader(image.subarray(0, 0x80 + 30)), /truncated optional header/)
  const noSignature = Buffer.from(image)
  noSignature.writeUInt32LE(0, 0x80)
  assert.throws(() => readPeHeader(noSignature), /has no PE signature/)
})
