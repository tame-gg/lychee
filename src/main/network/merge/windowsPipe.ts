import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { IKoffiLib } from 'koffi'

const execFileAsync = promisify(execFile)

type KoffiFunction = ReturnType<IKoffiLib['func']>

const GENERIC_READ = 0x80000000
const GENERIC_WRITE = 0x40000000
const OPEN_EXISTING = 3
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const TOKEN_QUERY = 0x0008
const TOKEN_USER = 1
const INVALID_HANDLE = BigInt.asUintN(64, -1n)
const ADMINISTRATORS_SID = 'S-1-5-32-544'
const STILL_ACTIVE = 259
// QueryFullProcessImageNameW takes the buffer size in characters; 32767 is the longest path.
const IMAGE_PATH_CHARS = 32768
// How long pipeServerIdentity waits for a busy pipe to offer an instance before its one retry.
const PIPE_BUSY_WAIT_MS = 2000

export const ERROR_FILE_NOT_FOUND = 2
export const ERROR_ACCESS_DENIED = 5
export const ERROR_PIPE_BUSY = 231

export class WindowsError extends Error {
  readonly code: number

  constructor(code: number, message: string) {
    super(`${message} (Windows error ${code})`)
    this.name = 'WindowsError'
    this.code = code
  }
}

interface Native {
  address: (handle: unknown) => bigint
  decodePointer: (buffer: Buffer) => unknown
  decodeWide: (pointer: unknown) => string
  createFile: KoffiFunction
  getLastError: KoffiFunction
  closeHandle: KoffiFunction
  openProcess: KoffiFunction
  getNamedPipeServerProcessId: KoffiFunction
  waitNamedPipe: KoffiFunction
  queryFullProcessImageName: KoffiFunction
  getExitCodeProcess: KoffiFunction
  localFree: KoffiFunction
  openProcessToken: KoffiFunction
  getTokenInformation: KoffiFunction
  convertSidToStringSid: KoffiFunction
}

let native: Promise<Native> | null = null

function load(): Promise<Native> {
  native ??= (async () => {
    const { default: koffi } = await import('koffi')
    const kernel32 = koffi.load('kernel32.dll')
    const advapi32 = koffi.load('advapi32.dll')
    return {
      address: (handle) => koffi.address(handle),
      decodePointer: (buffer) => koffi.decode(buffer, 'void *'),
      // The NUL-terminated UTF-16 string at `pointer`. Decoding it as 'char16_t *' instead reads the
      // string's first bytes as another pointer and follows it, which crashes the process.
      decodeWide: (pointer) => String(koffi.decode(pointer, 'char16_t', -1)),
      createFile: kernel32.func(
        'void * __stdcall CreateFileW(const char16_t *name, uint32_t access, uint32_t share, void *security, uint32_t disposition, uint32_t flags, void *template)'
      ),
      getLastError: kernel32.func('uint32_t __stdcall GetLastError()'),
      closeHandle: kernel32.func('int __stdcall CloseHandle(void *handle)'),
      openProcess: kernel32.func(
        'void * __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)'
      ),
      getNamedPipeServerProcessId: kernel32.func(
        'int __stdcall GetNamedPipeServerProcessId(void *pipe, _Out_ uint32_t *pid)'
      ),
      waitNamedPipe: kernel32.func(
        'int __stdcall WaitNamedPipeW(const char16_t *name, uint32_t timeout)'
      ),
      queryFullProcessImageName: kernel32.func(
        'int __stdcall QueryFullProcessImageNameW(void *process, uint32_t flags, void *name, _Inout_ uint32_t *size)'
      ),
      getExitCodeProcess: kernel32.func(
        'int __stdcall GetExitCodeProcess(void *process, _Out_ uint32_t *code)'
      ),
      localFree: kernel32.func('void * __stdcall LocalFree(void *memory)'),
      openProcessToken: advapi32.func(
        'int __stdcall OpenProcessToken(void *process, uint32_t access, _Out_ void **token)'
      ),
      // `info` is a Buffer Windows fills in place. Marked _Out_, koffi would hand Windows a
      // temporary sized for `void` (nothing) and copy it back, so the TOKEN_USER written into it
      // overran the heap and killed the process.
      getTokenInformation: advapi32.func(
        'int __stdcall GetTokenInformation(void *token, int kind, void *info, uint32_t size, _Out_ uint32_t *needed)'
      ),
      convertSidToStringSid: advapi32.func(
        'int __stdcall ConvertSidToStringSidW(void *sid, _Out_ void **text)'
      )
    }
  })()
  return native
}

function processUserSid(lib: Native, pid: number): string {
  const process = lib.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
  if (lib.address(process) === 0n) {
    throw new WindowsError(lib.getLastError(), `cannot open process ${pid}`)
  }
  try {
    const tokenOut: unknown[] = [null]
    if (!lib.openProcessToken(process, TOKEN_QUERY, tokenOut)) {
      throw new WindowsError(lib.getLastError(), `cannot open the token of process ${pid}`)
    }
    const token = tokenOut[0]
    try {
      const info = Buffer.alloc(512)
      const needed = [0]
      if (!lib.getTokenInformation(token, TOKEN_USER, info, info.length, needed)) {
        throw new WindowsError(lib.getLastError(), `cannot read the user of process ${pid}`)
      }
      const textOut: unknown[] = [null]
      if (!lib.convertSidToStringSid(lib.decodePointer(info), textOut)) {
        throw new WindowsError(lib.getLastError(), `cannot format the SID of process ${pid}`)
      }
      const sid = lib.decodeWide(textOut[0])
      lib.localFree(textOut[0])
      return sid
    } finally {
      lib.closeHandle(token)
    }
  } finally {
    lib.closeHandle(process)
  }
}

function openPipe(lib: Native, path: string): { handle: unknown; error: number } {
  const handle = lib.createFile(path, GENERIC_READ | GENERIC_WRITE, 0, null, OPEN_EXISTING, 0, null)
  if (lib.address(handle) !== INVALID_HANDLE) return { handle, error: 0 }
  return { handle: null, error: lib.getLastError() }
}

// WaitNamedPipeW blocks its thread until an instance is free, so it runs on koffi's worker thread
// and never on Electron's main thread. Its result is not needed: the caller tries the pipe again
// either way, and that attempt reports the error.
function waitForInstance(lib: Native, path: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    lib.waitNamedPipe.async(path, timeoutMs, () => resolve())
  })
}

// The server answers each client on its own pipe instance and creates the next one only after the
// last was taken, so a client that comes right after another one (Lychee's own connection, or a
// probe) can find every instance busy. ERROR_PIPE_BUSY is retried once, after waiting up to 2 s for
// an instance.
export async function pipeServerIdentity(path: string): Promise<{ pid: number; sid: string }> {
  const lib = await load()
  let opened = openPipe(lib, path)
  if (opened.error === ERROR_PIPE_BUSY) {
    await waitForInstance(lib, path, PIPE_BUSY_WAIT_MS)
    opened = openPipe(lib, path)
  }
  if (opened.error !== 0) throw new WindowsError(opened.error, `cannot open ${path}`)
  const handle = opened.handle
  try {
    const pidOut = [0]
    if (!lib.getNamedPipeServerProcessId(handle, pidOut)) {
      throw new WindowsError(lib.getLastError(), `cannot read the server process of ${path}`)
    }
    const pid = pidOut[0]
    return { pid, sid: processUserSid(lib, pid) }
  } finally {
    lib.closeHandle(handle)
  }
}

// A process opened for PROCESS_QUERY_LIMITED_INFORMATION, which an unelevated process is granted on
// an elevated one of the same user. Holding the handle keeps the pid from being reused, so the exit
// code read through it is that process's own.
export interface ProcessHandle {
  readonly pid: number
  readonly imagePath: string
  // null while the process runs.
  exitCode(): number | null
  close(): void
}

function imagePathOf(lib: Native, process: unknown, pid: number): string {
  const buffer = Buffer.alloc(IMAGE_PATH_CHARS * 2)
  const size = [IMAGE_PATH_CHARS]
  if (!lib.queryFullProcessImageName(process, 0, buffer, size)) {
    throw new WindowsError(lib.getLastError(), `cannot read the program of process ${pid}`)
  }
  return buffer.toString('utf16le', 0, size[0] * 2)
}

export async function openProcess(pid: number): Promise<ProcessHandle> {
  const lib = await load()
  const process = lib.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
  if (lib.address(process) === 0n) {
    throw new WindowsError(lib.getLastError(), `cannot open process ${pid}`)
  }
  let imagePath: string
  try {
    imagePath = imagePathOf(lib, process, pid)
  } catch (error) {
    lib.closeHandle(process)
    throw error
  }
  let closed = false
  return {
    pid,
    imagePath,
    exitCode() {
      if (closed) throw new Error(`process ${pid} is no longer watched`)
      const code = [0]
      if (!lib.getExitCodeProcess(process, code)) {
        throw new WindowsError(lib.getLastError(), `cannot read the exit code of process ${pid}`)
      }
      // A process that exits with 259 (STILL_ACTIVE) would look alive for good; lychee-netd's exit
      // codes are 0 to 6.
      return code[0] === STILL_ACTIVE ? null : code[0]
    },
    close() {
      if (closed) return
      closed = true
      lib.closeHandle(process)
    }
  }
}

// The full Win32 path of the program a process runs, read with PROCESS_QUERY_LIMITED_INFORMATION.
export async function processImagePath(pid: number): Promise<string> {
  const handle = await openProcess(pid)
  handle.close()
  return handle.imagePath
}

export interface WindowsIdentity {
  sid: string
  administrator: boolean
}

export function systemTool(env: NodeJS.ProcessEnv, ...segments: string[]): string {
  return join(env.SystemRoot ?? 'C:\\Windows', 'System32', ...segments)
}

export async function windowsIdentity(env: NodeJS.ProcessEnv): Promise<WindowsIdentity> {
  const whoami = systemTool(env, 'whoami.exe')
  const options = { windowsHide: true, timeout: 5000, encoding: 'utf8' as const }
  const { stdout: user } = await execFileAsync(whoami, ['/user', '/fo', 'csv', '/nh'], options)
  const sid = /"(S-1-[0-9-]+)"\s*$/m.exec(user)?.[1]
  if (!sid) throw new Error('cannot read the user SID')
  const { stdout: groups } = await execFileAsync(whoami, ['/groups', '/fo', 'csv', '/nh'], options)
  return { sid, administrator: groups.includes(`"${ADMINISTRATORS_SID}"`) }
}
