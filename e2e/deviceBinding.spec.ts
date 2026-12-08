import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { networkInterfaces } from 'node:os'
import { connect as connectTls } from 'node:tls'
import { expect, test } from '@playwright/test'
import { connectRoute, deviceBindingSupported } from '../src/main/network/deviceBinding'

// Lychee's connections are pinned to their network's interface by connectRoute
// (src/main/network/deviceBinding.ts). These tests dial through the real network stack, so they
// need internet access: Cloudflare's resolver answers HTTPS at a fixed address.
const HTTPS = { address: '1.1.1.1', port: 443, servername: 'one.one.one.one' }
const NONEXISTENT = 'Lychee nonexistent test adapter'
// lychee-netd's TUN addresses (native/netd/internal/tun/tun.go). A pinned connection must never
// take one of them as its source while the helper is combining connections.
const TUN_ADDRESSES = ['198.18.0.1', 'fd6e:6d65:7267::1']

function addressesOf(device: string): string[] {
  return (networkInterfaces()[device] ?? []).map((addr) => addr.address)
}

function deviceOwning(address: string): string {
  const match = Object.entries(networkInterfaces()).find(([, addresses]) =>
    addresses?.some((addr) => addr.address === address)
  )
  if (!match) throw new Error(`No interface owns ${address}`)
  return match[0]
}

/** A pinned IPv4 connection, as the download code makes one. */
function dial(
  device: string,
  localAddress: string,
  remoteAddress = HTTPS.address,
  port = HTTPS.port
): Socket {
  return connectRoute({ device, family: 4, localAddress, remoteAddress }, port)
}

/** A pinned IPv6 connection to Cloudflare's resolver, for reading the socket's options back. */
function dial6(device: string): Socket {
  return connectRoute(
    { device, family: 6, localAddress: '::', remoteAddress: '2606:4700:4700::1111' },
    HTTPS.port
  )
}

/** Destroys a pinned connection once its connect is under way, and waits for it to close. */
async function cancel(socket: Socket): Promise<boolean> {
  expect(socket.connecting).toBe(true)
  // The connect itself starts on the next tick.
  await new Promise(setImmediate)
  const closed = once(socket, 'close')
  socket.destroy()
  const [hadError] = await closed
  return hadError
}

/** Completes a TLS handshake with the HTTPS host over `socket`, then closes it. Resolves to the
 * address the connection left from. */
async function reachHttps(socket: Socket): Promise<string> {
  const tls = connectTls({ socket, servername: HTTPS.servername })
  try {
    await once(tls, 'secureConnect')
    return socket.localAddress ?? ''
  } finally {
    tls.destroy()
  }
}

/** The loopback device, where the kernel refuses a pinned connection to the internet at once: it
 * has no route out on macOS or Windows. Linux has no such device: it sends the connection out lo,
 * where it goes unanswered. */
function refusingDevice(): string | null {
  if (process.platform === 'darwin') return 'lo0'
  if (process.platform === 'win32') return deviceOwning('127.0.0.1')
  return null
}

/** The kernel's file descriptor behind a pinned socket (Unix only). */
function fdOf(socket: Socket): number {
  return (socket as unknown as { _handle: { fd: number } })._handle.fd
}

// The default network: the one the kernel would send to the HTTPS host through, asked of it
// without sending a packet.
let defaultDevice: string
let defaultAddress: string

test.beforeAll(async () => {
  // A failed probe falls back to plain localAddress, which would make every test below
  // meaningless, so it must pass here.
  expect(await deviceBindingSupported()).toBe(true)

  const udp = createSocket('udp4')
  try {
    udp.connect(HTTPS.port, HTTPS.address)
    await once(udp, 'connect')
    defaultAddress = udp.address().address
    defaultDevice = deviceOwning(defaultAddress)
  } finally {
    udp.close()
  }
})

test.describe('pinning a connection to its network', () => {
  test('a connection pinned to the default network reaches an HTTPS host', async () => {
    expect(await reachHttps(dial(defaultDevice, defaultAddress))).toBe(defaultAddress)
  })

  test('a network that does not exist fails the connection, not the caller', async () => {
    const socket = dial(NONEXISTENT, '0.0.0.0')
    const [error] = await once(socket, 'error')
    expect(error.message).toContain(NONEXISTENT)
    expect(socket.destroyed).toBe(true)
  })

  test('a pinned connection cancelled mid-connect closes cleanly', async () => {
    expect(await cancel(dial(defaultDevice, defaultAddress))).toBe(false)
  })

  test('failed and cancelled connections leave pinning working', async () => {
    const refusing = refusingDevice()
    for (let attempt = 0; attempt < 20; attempt++) {
      await once(dial(NONEXISTENT, '0.0.0.0'), 'error')
      if (refusing) await once(dial(refusing, '0.0.0.0', '1.1.1.1', 80), 'error')
      expect(await cancel(dial(defaultDevice, defaultAddress))).toBe(false)
    }
    expect(await reachHttps(dial(defaultDevice, defaultAddress))).toBe(defaultAddress)
  })
})

test.describe('macOS: IP_BOUND_IF', () => {
  test.skip(process.platform !== 'darwin', 'macOS only')

  const IPPROTO_IP = 0
  const IP_BOUND_IF = 25
  const IPPROTO_IPV6 = 41
  const IPV6_BOUND_IF = 125

  test('a connection pinned to lo0 cannot reach the internet', async () => {
    const [error] = await once(dial(refusingDevice()!, '0.0.0.0', '1.1.1.1', 80), 'error')
    expect(['EHOSTUNREACH', 'ENETUNREACH']).toContain(error.code)
  })

  test('a pinned socket carries its interface index, for IPv4 and IPv6', async () => {
    const { default: koffi } = await import('koffi')
    const libSystem = koffi.load('/usr/lib/libSystem.B.dylib')
    const getOption = libSystem.func(
      'int getsockopt(int, int, int, _Out_ void *, _Inout_ uint32_t *)'
    )
    const indexOf = libSystem.func('unsigned int if_nametoindex(const char *)')
    const boundIndex = (socket: Socket, level: number, name: number): number => {
      const value = new Int32Array(1)
      const length = [value.byteLength]
      expect(getOption(fdOf(socket), level, name, value, length)).toBe(0)
      return value[0]
    }

    // Read before the connect starts (it waits for the next tick), so no packet is sent.
    const v4 = dial(defaultDevice, defaultAddress)
    const v6 = dial6(defaultDevice)
    try {
      expect(boundIndex(v4, IPPROTO_IP, IP_BOUND_IF)).toBe(indexOf(defaultDevice))
      expect(boundIndex(v6, IPPROTO_IPV6, IPV6_BOUND_IF)).toBe(indexOf(defaultDevice))
    } finally {
      v4.destroy()
      v6.destroy()
    }
  })
})

test.describe('Linux: SO_BINDTODEVICE', () => {
  test.skip(process.platform !== 'linux', 'Linux only')

  const SOL_SOCKET = 1
  const SO_BINDTODEVICE = 25
  const IFNAMSIZ = 16

  test('a pinned socket carries its interface name, for IPv4 and IPv6', async () => {
    const { default: koffi } = await import('koffi')
    const libc = koffi.load('libc.so.6')
    const getOption = libc.func('int getsockopt(int, int, int, _Out_ void *, _Inout_ uint32_t *)')
    const boundDevice = (socket: Socket): string => {
      const value = Buffer.alloc(IFNAMSIZ)
      const length = [value.length]
      expect(getOption(fdOf(socket), SOL_SOCKET, SO_BINDTODEVICE, value, length)).toBe(0)
      return value.subarray(0, value.indexOf(0)).toString()
    }

    // Read before the connect starts (it waits for the next tick), so no packet is sent.
    const v4 = dial(defaultDevice, defaultAddress)
    const v6 = dial6(defaultDevice)
    try {
      expect(boundDevice(v4)).toBe(defaultDevice)
      expect(boundDevice(v6)).toBe(defaultDevice)
    } finally {
      v4.destroy()
      v6.destroy()
    }
  })
})

test.describe('Windows: IP_UNICAST_IF', () => {
  test.skip(process.platform !== 'win32', 'Winsock only')

  test('a connection pinned to loopback cannot reach the internet', async () => {
    const [error] = await once(dial(refusingDevice()!, '0.0.0.0', '1.1.1.1', 80), 'error')
    expect(error).toMatchObject({ code: 'ENETUNREACH' })
  })
})

// The plan's manual check, run with lychee-netd combining connections over two uplinks:
// LYCHEE_E2E_PIN_DEVICE=en0 npx playwright test e2e/deviceBinding.spec.ts
test.describe('pinned connections while combining', () => {
  const device = process.env.LYCHEE_E2E_PIN_DEVICE
  test.skip(!device, 'Set LYCHEE_E2E_PIN_DEVICE to an interface to run this check')

  test('every pinned HTTPS connection leaves from its own interface, never the TUN', async () => {
    const own = addressesOf(device!)
    expect(own.length).toBeGreaterThan(0)
    // The source is left for the kernel to pick from the pinned interface. An unpinned socket
    // would take the TUN's address while lychee-netd's routes are up.
    const sources = await Promise.all(
      Array.from({ length: 8 }, () => reachHttps(dial(device!, '0.0.0.0')))
    )
    for (const source of sources) {
      expect(own).toContain(source)
      expect(TUN_ADDRESSES).not.toContain(source)
    }
  })
})
