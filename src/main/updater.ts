import {
  app,
  dialog,
  Menu,
  shell,
  type BrowserWindow,
  type MenuItemConstructorOptions
} from 'electron'
import { resolve } from 'node:path'
import { autoUpdater } from 'electron-updater'
import { IpcChannels } from '../shared/ipc-channels'
import type { UpdateState } from '../shared/types'
import { runDiagnosticsExport } from './diagnosticsAction'
import { saveSettings } from './settings'

const CHECK_EVERY_MS = 6 * 60 * 60_000
/** Where an update the app couldn't install itself is downloaded from instead. */
const DOWNLOAD_PAGE = 'https://tame.gg/projects/lychee/'

let state: UpdateState = { status: 'idle', autoUpdate: true }
let getWindow: () => BrowserWindow | null = () => null
/** A check asked for from the menu answers even when there's nothing new. */
let asked = false
let canInstall = process.platform === 'win32'
/** How many downloads a restart would pause (set by startUpdater). */
let activeDownloads: () => Promise<number> = async () => 0

let sparkle:
  { check: () => void; automatic: (enabled: boolean) => void; resume: () => void } | undefined

function startSparkle(automatic: boolean): void {
  // Keep the callback registered for the lifetime of the native controller.
  const koffi: typeof import('koffi') = require('koffi')
  const library = koffi.load(resolve(process.resourcesPath, '../Frameworks/LycheeUpdates.dylib'))
  const confirm = koffi.proto('void ConfirmRestart(void)')
  const callback = koffi.register(() => {
    setImmediate(() => void restartToUpdate())
  }, koffi.pointer(confirm))
  sparkle = {
    check: library.func('void checkForUpdates(void)'),
    automatic: library.func('void setAutomaticChecks(bool enabled)'),
    resume: library.func('void resumeUpdate(void)')
  }
  library.func('void startSparkle(bool automatic, ConfirmRestart *confirm)')(automatic, callback)
}

export function updateState(): UpdateState {
  return state
}

function set(patch: Partial<UpdateState>): void {
  const before = state
  state = { ...state, ...patch }
  getWindow()?.webContents.send(IpcChannels.updateStateChanged, state)
  // Progress alone changes no menu item.
  if (state.status !== before.status || state.autoUpdate !== before.autoUpdate) setAppMenu()
}

function answer(message: string, detail?: string): void {
  if (!asked) return
  asked = false
  const window = getWindow()
  const options = { message, detail }
  void (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options))
}

function isNoReleaseYet(error: unknown): boolean {
  const { code } = (error ?? {}) as { code?: string }
  return code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND'
}

function check(fromMenu = false): void {
  if (process.platform === 'darwin') {
    sparkle?.check()
    return
  }
  const { status } = state
  // A failed download is tried again on the next timer check too.
  if (status === 'checking' || status === 'downloading' || status === 'ready') return
  // Dev and e2e builds aren't packaged and have no app-update.yml to check.
  if (!app.isPackaged) return
  asked = fromMenu
  // A failure is reported by the 'error' event too. Unpackaged (dev, e2e), this does nothing.
  autoUpdater.checkForUpdates().catch(() => {})
}

function download(): void {
  set({ status: 'downloading', percent: 0 })
  autoUpdater.downloadUpdate().catch(() => {})
}

function setAutoUpdate(on: boolean): void {
  if (process.platform === 'darwin') sparkle?.automatic(on)
  else autoUpdater.autoDownload = on && canInstall
  set({ autoUpdate: on })
  saveSettings({ autoUpdate: on }).catch((error) =>
    console.error('[lychee] failed to save the automatic updates setting', error)
  )
  if (on && canInstall && state.status === 'available') download()
}

/** The same items in the macOS app menu and in the menu the status bar's update button opens —
 * Windows and Linux windows show no menu bar, so that button is their only way to these. */
function menuItems(): MenuItemConstructorOptions[] {
  const { status, version } = state
  const items: MenuItemConstructorOptions[] = []
  if (status === 'ready') {
    // Silent, and opened again after: the installer's own pages were all answered the first time.
    items.push({
      label: `Restart to Update to ${version}`,
      click: () => void restartToUpdate()
    })
  } else if (status === 'downloading') {
    items.push({ label: `Downloading ${version}…`, enabled: false })
  } else if (status === 'available' && !canInstall) {
    // A .deb or .rpm install: the package manager owns the files, so only the website link.
    items.push({
      label: `Get Lychee ${version} from the Website…`,
      click: () => void shell.openExternal(DOWNLOAD_PAGE)
    })
  } else if (status === 'available') {
    items.push({ label: `Download Lychee ${version}`, click: download })
  } else if (status === 'error') {
    items.push({
      label: `Get Lychee ${version} from the Website…`,
      click: () => void shell.openExternal(DOWNLOAD_PAGE)
    })
  }
  items.push(
    {
      label: status === 'checking' ? 'Checking for Updates…' : 'Check for Updates…',
      enabled: status === 'idle' || status === 'available' || status === 'error',
      click: () => check(true)
    },
    {
      label: process.platform === 'darwin' ? 'Check Automatically' : 'Update Automatically',
      type: 'checkbox',
      checked: state.autoUpdate,
      click: (item) => setAutoUpdate(item.checked)
    }
  )
  return items
}

/** Restarting pauses every active download (they resume on the next launch), so ask first. */
async function restartToUpdate(): Promise<void> {
  const count = await activeDownloads().catch(() => 0)
  if (count > 0) {
    const options = {
      type: 'question' as const,
      message: `${count} download${count === 1 ? '' : 's'} will pause and resume after the update`,
      buttons: ['Restart', 'Later'],
      defaultId: 0,
      cancelId: 1
    }
    const window = getWindow()
    const { response } = await (window
      ? dialog.showMessageBox(window, options)
      : dialog.showMessageBox(options))
    if (response !== 0) return
  }
  if (sparkle) sparkle.resume()
  else autoUpdater.quitAndInstall(true, true)
}

export function showUpdateMenu(): void {
  const window = getWindow()
  if (window) Menu.buildFromTemplate(menuItems()).popup({ window })
}

/** Electron's default macOS menu, with the update items under the app's name. */
function setAppMenu(): void {
  if (process.platform !== 'darwin') return
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          ...menuItems(),
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { label: 'Export diagnostics', click: () => void runDiagnosticsExport() },
          { role: 'quit' }
        ]
      },
      { role: 'fileMenu' },
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' }
    ])
  )
}

/** Checks the CDN now and every 6 hours (electron-builder.yml's publish url, fixed latest*.yml
 * names). A downloaded update installs on restart, or on the next quit if there isn't one. */
export async function startUpdater(
  window: () => BrowserWindow | null,
  autoUpdate: boolean,
  countActive: () => Promise<number>
): Promise<void> {
  getWindow = window
  activeDownloads = countActive
  // electron-updater can only replace an AppImage; a .deb or .rpm install has no APPIMAGE.
  if (process.platform === 'linux') canInstall = Boolean(process.env.APPIMAGE)
  state = { ...state, autoUpdate }
  if (process.platform === 'darwin') {
    if (app.isPackaged) startSparkle(autoUpdate)
    setAppMenu()
    return
  }
  autoUpdater.autoDownload = autoUpdate && canInstall
  // On by default for an rc build, and then it only ever looks for newer rc versions: 1.0.0 would
  // never reach it. Off, every build follows the latest*.yml on the CDN, whatever its version.
  autoUpdater.allowPrerelease = false

  autoUpdater.on('checking-for-update', () => set({ status: 'checking' }))
  autoUpdater.on('update-not-available', () => {
    set({ status: 'idle', version: undefined })
    answer('You’re up to date', `Lychee ${app.getVersion()} is the newest version.`)
  })
  autoUpdater.on('update-available', ({ version }) => {
    asked = false
    set({ status: autoUpdater.autoDownload ? 'downloading' : 'available', version, percent: 0 })
  })
  autoUpdater.on('download-progress', ({ percent }) => {
    const whole = Math.floor(percent)
    if (whole !== state.percent) set({ status: 'downloading', percent: whole })
  })
  autoUpdater.on('update-downloaded', ({ version }) => set({ status: 'ready', version }))
  autoUpdater.on('error', (error) => {
    console.error('[lychee] update failed', error)
    // Before an update is found (offline, CDN down) there's nothing to show. After, the
    // website still has it — the way an unsigned Mac build, which can't install it, gets it.
    set({ status: state.version ? 'error' : 'idle' })
    if (isNoReleaseYet(error)) {
      answer('No updates available yet', `Lychee ${app.getVersion()} is the newest version.`)
      return
    }
    answer('Couldn’t check for updates', 'Check your connection and try again.')
  })

  setAppMenu()
  check()
  setInterval(check, CHECK_EVERY_MS).unref()
}
