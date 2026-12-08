import { connect, Socket, type SocketConstructorOpts } from 'node:net'
import { networkInterfaces } from 'node:os'
import type { NetworkRoute } from './routes'

// Binding a socket to an interface's IP (Node's `localAddress`) picks its source address, not
// always the interface its packets leave through. Linux and Windows choose that from the routing
// table, so with two default routes every connection leaves through one network, which drops the
// ones whose source address it doesn't own. While lychee-netd is combining connections, its routes
// can also pull a socket into its TUN. So each socket is pinned to its interface before Node gets
// it: SO_BINDTODEVICE on Linux (unprivileged since 5.7), IP_BOUND_IF or IPV6_BOUND_IF on macOS,
// and IP_UNICAST_IF or IPV6_UNICAST_IF on Windows, the options lychee-netd sets on its own sockets
// (native/netd/internal/nics/egress_*.go). Node has no setsockopt, so koffi makes the socket and
// Node adopts it.

const AF_INET = 2
const SOCK_STREAM = 1

const LINUX_AF_INET6 = 10
const LINUX_SOCK_CLOEXEC = 0o2000000
const LINUX_SOL_SOCKET = 1
const LINUX_SO_BINDTODEVICE = 25

const DARWIN_AF_INET6 = 30
const DARWIN_F_SETFD = 2
const DARWIN_FD_CLOEXEC = 1
const DARWIN_IPPROTO_IP = 0
const DARWIN_IP_BOUND_IF = 25
const DARWIN_IPPROTO_IPV6 = 41
const DARWIN_IPV6_BOUND_IF = 125

const WINDOWS_AF_INET6 = 23
const WINDOWS_IPPROTO_TCP = 6
const WINDOWS_IPPROTO_IP = 0
const WINDOWS_IPPROTO_IPV6 = 41
const WINDOWS_UNICAST_IF = 31
const WSA_FLAG_OVERLAPPED = 0x01
const WSA_FLAG_NO_HANDLE_INHERIT = 0x80

type Koffi = typeof import('koffi')
/** A TCP socket pinned to `device` and not yet connected. Throws if it can't be pinned. */
type OpenSocket = (device: string, family: 4 | 6) => Socket

/** Set once the support check below passes; until then everything falls back to localAddress. */
let openSocket: OpenSocket | null = null
let support: Promise<boolean> | null = null

/** Hands a socket made through libc to Node, and closes it if Node won't take it. manualStart: a
 * socket wrapped around an fd starts reading at once, before it's connected. */
function adoptFd(fd: number, close: (fd: number) => number): Socket {
  try {
    return new Socket({ fd, manualStart: true } as SocketConstructorOpts)
  } catch (error) {
    close(fd)
    throw error
  }
}

function linuxSocketFactory(koffi: Koffi): OpenSocket {
  const libc = koffi.load('libc.so.6')
  const socket = libc.func('int socket(int, int, int)')
  const setOption = libc.func('int setsockopt(int, int, int, const char *, uint32_t)')
  const close = libc.func('int close(int)')

  return (device, family) => {
    const domain = family === 6 ? LINUX_AF_INET6 : AF_INET
    const fd: number = socket(domain, SOCK_STREAM | LINUX_SOCK_CLOEXEC, 0)
    if (fd < 0) throw new Error(`socket() failed (errno ${koffi.errno()})`)
    const length = Buffer.byteLength(device) + 1
    if (setOption(fd, LINUX_SOL_SOCKET, LINUX_SO_BINDTODEVICE, device, length) !== 0) {
      const errno = koffi.errno()
      close(fd)
      throw new Error(`Couldn't bind a socket to ${device} (errno ${errno})`)
    }
    return adoptFd(fd, close)
  }
}

function darwinSocketFactory(koffi: Koffi): OpenSocket {
  const libSystem = koffi.load('/usr/lib/libSystem.B.dylib')
  const socket = libSystem.func('int socket(int, int, int)')
  const setOption = libSystem.func('int setsockopt(int, int, int, const void *, uint32_t)')
  const indexOf = libSystem.func('unsigned int if_nametoindex(const char *)')
  const fcntl = libSystem.func('int fcntl(int, int, ...)')
  const close = libSystem.func('int close(int)')

  return (device, family) => {
    const index: number = indexOf(device)
    if (index === 0) throw new Error(`Interface ${device} vanished`)
    const fd: number = socket(family === 6 ? DARWIN_AF_INET6 : AF_INET, SOCK_STREAM, 0)
    if (fd < 0) throw new Error(`socket() failed (errno ${koffi.errno()})`)
    try {
      // macOS has no SOCK_CLOEXEC; without close-on-exec, any process Lychee starts would inherit
      // the socket.
      if (fcntl(fd, DARWIN_F_SETFD, 'int', DARWIN_FD_CLOEXEC) === -1) {
        throw new Error(`fcntl() failed (errno ${koffi.errno()})`)
      }
      // Both options take the interface index as a host-order int.
      const [level, name] =
        family === 6
          ? [DARWIN_IPPROTO_IPV6, DARWIN_IPV6_BOUND_IF]
          : [DARWIN_IPPROTO_IP, DARWIN_IP_BOUND_IF]
      const value = Int32Array.of(index)
      if (setOption(fd, level, name, value, value.byteLength) !== 0) {
        throw new Error(`Couldn't bind a socket to ${device} (errno ${koffi.errno()})`)
      }
    } catch (error) {
      close(fd)
      throw error
    }
    return adoptFd(fd, close)
  }
}

interface TcpHandle {
  open(socket: number): number
  close(): void
}

function windowsSocketFactory(koffi: Koffi): OpenSocket {
  const ws = koffi.load('ws2_32.dll')
  const ip = koffi.load('iphlpapi.dll')
  const socket = ws.func('intptr_t __stdcall WSASocketW(int, int, int, void *, uint32_t, uint32_t)')
  const setOption = ws.func('int __stdcall setsockopt(intptr_t, int, int, const void *, int)')
  const close = ws.func('int __stdcall closesocket(intptr_t)')
  const lastError = ws.func('int __stdcall WSAGetLastError()')
  const toLuid = ip.func('uint32_t __stdcall ConvertInterfaceAliasToLuid(const char16_t *, void *)')
  const toIndex = ip.func('uint32_t __stdcall ConvertInterfaceLuidToIndex(const void *, void *)')
  // Node's fd option can't wrap a Winsock SOCKET, so the socket is adopted through the internal
  // tcp_wrap binding instead. process.binding is deprecated (DEP0111, documentation only): if a
  // later Electron drops it, the support probe fails and Lychee falls back to localAddress.
  const { TCP, constants } = (
    process as NodeJS.Process & {
      binding(name: 'tcp_wrap'): {
        TCP: new (type: number) => TcpHandle
        constants: { SOCKET: number }
      }
    }
  ).binding('tcp_wrap')

  return (device, family) => {
    // The device is the adapter's alias, the name Node's networkInterfaces() lists it under.
    const luid = Buffer.alloc(8)
    const index = Buffer.alloc(4)
    const status = toLuid(device, luid) || toIndex(luid, index)
    if (status) throw new Error(`Couldn't resolve adapter ${device} (Windows ${status})`)
    // IPv6 takes the native ULONG; IPv4 takes the same index in network byte order.
    if (family === 4) index.writeUInt32BE(index.readUInt32LE())
    const raw: number | bigint = socket(
      family === 6 ? WINDOWS_AF_INET6 : AF_INET,
      SOCK_STREAM,
      WINDOWS_IPPROTO_TCP,
      null,
      0,
      WSA_FLAG_OVERLAPPED | WSA_FLAG_NO_HANDLE_INHERIT
    )
    if (raw === -1 || raw === -1n) throw new Error(`WSASocketW failed (WSA ${lastError()})`)
    let handle: TcpHandle | undefined
    let adopted = false
    try {
      if (raw < 0 || raw > 0x7fffffff) {
        throw new Error('SOCKET exceeds the signed int range of TCP.open')
      }
      const level = family === 6 ? WINDOWS_IPPROTO_IPV6 : WINDOWS_IPPROTO_IP
      if (setOption(raw, level, WINDOWS_UNICAST_IF, index, index.length) !== 0) {
        throw new Error(`Couldn't bind a socket to ${device} (WSA ${lastError()})`)
      }
      handle = new TCP(constants.SOCKET)
      const err = handle.open(Number(raw))
      if (err) throw new Error(`TCP.open failed (${err})`)
      adopted = true
      return new Socket({ handle, manualStart: true } as SocketConstructorOpts)
    } catch (error) {
      if (!adopted) close(raw)
      handle?.close()
      throw error
    }
  }
}

/** The interface Node lists `address` under. */
function deviceFor(address: string): string | undefined {
  for (const [device, addresses] of Object.entries(networkInterfaces())) {
    if (addresses?.some((addr) => addr.address === address)) return device
  }
  return undefined
}

/** This platform's socket factory, and the loopback device to probe it on. */
function platformBinding(koffi: Koffi): { open: OpenSocket; loopback: string } {
  switch (process.platform) {
    case 'linux':
      return { open: linuxSocketFactory(koffi), loopback: 'lo' }
    case 'darwin':
      return { open: darwinSocketFactory(koffi), loopback: 'lo0' }
    case 'win32': {
      const open = windowsSocketFactory(koffi)
      const loopback = deviceFor('127.0.0.1')
      if (!loopback) throw new Error('No adapter owns 127.0.0.1')
      return { open, loopback }
    }
    default:
      throw new Error(`No socket pinning on ${process.platform}`)
  }
}

/** Whether each network can carry its own connections. Always true on platforms other than
 * Linux, macOS and Windows, where nothing is pinned. */
export function deviceBindingSupported(): Promise<boolean> {
  support ??= (async () => {
    if (!['linux', 'darwin', 'win32'].includes(process.platform)) return true
    try {
      const { default: koffi } = await import('koffi')
      const { open, loopback } = platformBinding(koffi)
      // Loopback always exists, so this only fails when the system refuses: EPERM on Linux before
      // 5.7, or an Electron without the tcp_wrap binding on Windows.
      open(loopback, 4).destroy()
      openSocket = open
      return true
    } catch (error) {
      console.warn('Per-network binding unavailable, using the default route:', error)
      return false
    }
  })()
  return support
}

/** A TCP connection through the already chosen device, to a numeric remote address. */
export function connectRoute(route: NetworkRoute, port: number): Socket {
  const { device, localAddress, remoteAddress, family } = route
  const loopback = remoteAddress === '::1' || remoteAddress.startsWith('127.')
  if (!openSocket || loopback) {
    return connect({ host: remoteAddress, port, localAddress, family })
  }

  let socket: Socket | undefined
  try {
    socket = openSocket(device, family)
    // Bind both the device and source address: an interface may have several IPv6 addresses.
    return socket.connect({ host: remoteAddress, port, localAddress, family })
  } catch (error) {
    // Usually the interface vanished since it was listed. Surface it like any other connect
    // error, and never retry unpinned: that connection would leave through whichever network the
    // routing table picks, which is the TUN while lychee-netd is combining connections.
    const failed = socket ?? new Socket()
    process.nextTick(() => failed.destroy(error as Error))
    return failed
  }
}
