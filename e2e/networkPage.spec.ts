import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { mergeTests, test as unit, type Page } from '@playwright/test'
import { mergeTrayLabel } from '../src/main/network/merge/mergeLife'
import {
  OTHER_USER_MESSAGE,
  SELF_CONFLICT_MESSAGE,
  TAILSCALE_EXIT_NODE_MESSAGE
} from '../src/shared/mergeMessages'
import { mergeStatusView } from '../src/shared/mergeStatusText'
import type {
  HttpDownloadUpdate,
  MergeAdapter,
  MergeSettings,
  MergeState,
  MergeTotals
} from '../src/shared/types'
import { test, expect } from './fixtures'
import type { Sampler } from './netd/fakeNetd'
import { test as netdTest } from './netd/harness'

// The Network page (plan step L-6): shown unless turned off, and wired either to the helper (here
// the fake netd) or to the renderer's own simulation.

const { version } = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as {
  version: string
}

const sidebarItem = (page: Page): ReturnType<Page['getByRole']> =>
  page
    .getByRole('navigation', { name: 'Download categories' })
    .getByRole('button', { name: 'Network', exact: true })

async function openNetworkPage(page: Page): Promise<void> {
  await sidebarItem(page).click()
  await expect(page.getByRole('heading', { name: 'Network', exact: true })).toBeVisible()
}

const statusWord = (page: Page): ReturnType<Page['getByRole']> =>
  page.getByRole('status', { name: 'Combining status' })

const mac = process.platform === 'darwin'

unit.describe('status text', () => {
  const adapter = (name: string, state: MergeAdapter['state']): MergeAdapter => ({
    name,
    ip: null,
    ip6: null,
    present: true,
    excluded: false,
    state,
    state6: 'none',
    weight: 1,
    weight6: 1,
    weight_mode: 'auto',
    peak_bps: 0,
    peak6_bps: 0,
    active_flows: 0,
    total_flows: 0,
    failed_flows: 0,
    link_in_bps: 0,
    link_out_bps: 0,
    relayed_in_bps: 0,
    relayed_out_bps: 0,
    bytes_in: 0,
    bytes_out: 0
  })
  const totals = (usable: number): MergeTotals => ({
    link_in_bps: 0,
    link_out_bps: 0,
    relayed_in_bps: 0,
    relayed_out_bps: 0,
    active_flows: 0,
    adapters_present: 2,
    adapters_usable: usable
  })

  unit('the remedy stays, and what the controller said goes under it', () => {
    expect(
      mergeStatusView({
        status: 'needs_permission',
        message: 'permission to start the network helper was not given'
      })
    ).toEqual({
      label: 'Needs permission',
      tone: 'attention',
      hint: 'Combining connections needs an administrator’s approval. Switch Combine connections on to be asked again.',
      detail: 'Permission to start the network helper was not given'
    })
    // Only the reason a helper stopped is repeated, not that it stopped.
    expect(
      mergeStatusView({
        status: 'stopped',
        message: 'Helper stopped unexpectedly: another connection-merging tool is running'
      })
    ).toMatchObject({
      hint: 'Use Restart helper to start it again.',
      detail: 'Another connection-merging tool is running'
    })
    // With no reason, nothing is repeated at all.
    expect(mergeStatusView({ status: 'stopped', message: 'Helper stopped unexpectedly' })).toEqual({
      label: 'Helper stopped',
      tone: 'error',
      hint: 'Use Restart helper to start it again.',
      detail: null
    })
    expect(
      mergeStatusView({
        status: 'stopped',
        message: 'Helper stopped unexpectedly',
        settings: { enabled: false, ipv6: 'auto', autoPause: true, excluded: [], weights: {} }
      }).hint
    ).toBe('Switch Combine connections on to start it again.')
    // A message that only repeats the label or the hint is not shown twice.
    expect(
      mergeStatusView({
        status: 'another_tool',
        message: 'another connection-merging tool is running'
      })
    ).toMatchObject({ hint: 'Quit or uninstall the other tool, then switch combining on again.' })
    expect(
      mergeStatusView({
        status: 'another_tool',
        message: 'another connection-merging tool is running'
      }).detail
    ).toBeNull()
    expect(
      mergeStatusView({ status: 'exit_node', message: TAILSCALE_EXIT_NODE_MESSAGE })
    ).toMatchObject({ hint: TAILSCALE_EXIT_NODE_MESSAGE, detail: null })
    // The other tool is Lychee's own helper from the last session: nothing to quit or uninstall,
    // and the switch is still on.
    const settings: MergeSettings = {
      enabled: true,
      ipv6: 'auto',
      autoPause: true,
      excluded: [],
      weights: {}
    }
    expect(
      mergeStatusView(
        { status: 'another_tool', message: SELF_CONFLICT_MESSAGE, settings },
        'darwin'
      )
    ).toEqual({
      label: 'Last helper still stopping',
      tone: 'attention',
      hint: 'Lychee’s network helper from the last session is still stopping. Use Restart helper in a few seconds to try again.',
      detail: null
    })
    expect(
      mergeStatusView({
        status: 'another_tool',
        message: SELF_CONFLICT_MESSAGE,
        settings: { ...settings, enabled: false }
      }).hint
    ).toBe(
      'Lychee’s network helper from the last session is still stopping. Switch Combine connections on in a few seconds to try again.'
    )
    // The other tool is Lychee's helper for another account: nothing to quit or uninstall here,
    // and the switch has gone off.
    expect(
      mergeStatusView({
        status: 'another_tool',
        message: OTHER_USER_MESSAGE,
        settings: { ...settings, enabled: false }
      })
    ).toEqual({
      label: 'In use by another user',
      tone: 'attention',
      hint: 'Lychee is already combining connections for another user on this computer, and only one account can at a time. Switch combining on again once they have stopped.',
      detail: null
    })
    // With no remedy of its own, the message is the hint.
    expect(
      mergeStatusView({ status: 'unavailable', message: 'could not connect: ECONNREFUSED' })
    ).toMatchObject({ hint: 'Could not connect: ECONNREFUSED', detail: null })
  })

  unit('on a Mac, a missing or old helper points at its button', () => {
    const facts = { status: 'not_installed', message: 'not set up' } as const
    expect(mergeStatusView(facts, 'darwin').hint).toContain('Use Set up network helper')
    expect(mergeStatusView(facts, 'linux').hint).toBe(
      'The network helper that combines connections isn’t set up on this computer.'
    )
    expect(mergeStatusView({ status: 'out_of_date', message: null }, 'darwin').hint).toContain(
      'Use Update network helper'
    )
    expect(mergeStatusView({ status: 'out_of_date', message: null }, 'win32').hint).toBe(
      'Update Lychee, or reinstall it, to get a network helper that matches.'
    )
  })

  unit('merging over a single connection says so', () => {
    const on = { status: 'on', message: null } as const
    expect(mergeStatusView({ ...on, totals: totals(2) }).label).toBe('Merging')
    expect(mergeStatusView({ ...on, totals: totals(1) })).toMatchObject({
      label: 'Merging: one connection',
      tone: 'active',
      hint: 'Only one connection works right now; traffic spreads out once a second one is online.'
    })
    expect(
      mergeStatusView({ ...on, totals: totals(2), autopause: { enabled: true, status: 'held' } })
        .label
    ).toBe('Merging: one connection')
    // Not while a connection is still being checked: the count may still go up.
    expect(
      mergeStatusView({
        ...on,
        totals: totals(1),
        adapters: [adapter('en0', 'up'), adapter('en7', 'checking')]
      }).label
    ).toBe('Merging')
  })

  unit('the tray shows the page’s word, not Off, for a failure', () => {
    const state = (status: MergeState['status'], message: string | null): MergeState =>
      ({ status, message, totals: null, autopause: null, adapters: [] }) as unknown as MergeState
    expect(mergeTrayLabel(state('needs_permission', 'declined'))).toBe('Needs permission')
    expect(mergeTrayLabel(state('stopped', 'Helper stopped unexpectedly'))).toBe('Helper stopped')
    expect(mergeTrayLabel(state('another_tool', SELF_CONFLICT_MESSAGE))).toBe(
      'Last helper still stopping'
    )
    expect(mergeTrayLabel(state('another_tool', OTHER_USER_MESSAGE))).toBe('In use by another user')
    expect(mergeTrayLabel(state('error', 'route 0.0.0.0/1: file exists'))).toBe(
      'Error: route 0.0.0.0/1: file exists'
    )
    expect(mergeTrayLabel(state('on', null))).toBe('Merging')
  })
})

test('the Network page is shown by default, and merging stays off', async ({ lychee }) => {
  const page = lychee.page
  await expect(sidebarItem(page)).toBeVisible()
  expect(await page.evaluate(() => window.lychee.initialState.networkPage)).toBe('helper')
  const state = (await lychee.api.mergeState()) as MergeState
  expect(state).toMatchObject({ status: 'off', settings: { enabled: false } })
})

const helperTest = mergeTests(test, netdTest).extend<{ appEnv: Record<string, string> }>({
  appEnv: async ({ netd }, use) => {
    await use({ LYCHEE_E2E_NETD: netd.path, LYCHEE_NETWORK_PAGE: '1' })
  }
})

helperTest(
  'with the flag on, the page drives the helper: switch, rows, exclusion, errors',
  async ({ lychee, netd }) => {
    const fake = await netd.start({ helperVersion: version })
    const page = lychee.page
    await openNetworkPage(page)
    await expect(statusWord(page)).toHaveText('Off')
    const toggle = page.getByRole('switch', { name: 'Combine connections' })
    await expect(toggle).not.toBeChecked()
    expect(fake.connections, 'nothing contacts the helper until asked').toBe(0)

    await toggle.click()
    await expect(statusWord(page)).toHaveText('Merging')
    const table = page.getByRole('table', { name: 'Connections' })
    await expect(table.getByRole('row', { name: 'en0' })).toBeVisible()
    await expect(table.getByRole('row', { name: 'en7' })).toBeVisible()
    netd.clock.advance(1000)

    await table.getByRole('checkbox', { name: 'Combine en7' }).click()
    await expect.poll(() => fake.view.excluded).toEqual(['en7'])
    await expect(table.getByRole('checkbox', { name: 'Combine en7' })).not.toBeChecked()

    await page
      .getByRole('switch', { name: 'Pause by itself when only one connection works' })
      .click()
    await expect.poll(() => fake.view.autopause).toBe('disabled')

    fake.setOnFailure('route 0.0.0.0/1: file exists')
    await toggle.click()
    await expect(statusWord(page)).toHaveText('Off')
    await toggle.click()
    await expect(statusWord(page)).toHaveText('Error: route 0.0.0.0/1: file exists')

    await page.getByRole('button', { name: 'Downloads' }).click()
    await expect(page.getByRole('heading', { name: 'Network', exact: true })).toHaveCount(0)
  }
)

helperTest(
  'a change the helper refuses goes back, and the page says why',
  async ({ lychee, netd }) => {
    await netd.start({ helperVersion: version })
    const page = lychee.page
    await openNetworkPage(page)
    await page.getByRole('switch', { name: 'Combine connections' }).click()
    await expect(statusWord(page)).toHaveText('Merging')
    const checkbox = page
      .getByRole('table', { name: 'Connections' })
      .getByRole('checkbox', { name: 'Combine en7' })
    await expect(checkbox).toBeChecked()

    await lychee.evaluateMain(({ ipcMain }) => {
      ipcMain.removeHandler('merge:set-network')
      ipcMain.handle('merge:set-network', () => {
        throw new Error('the helper refused')
      })
    }, null)
    await checkbox.click()
    await expect(page.getByRole('alert')).toHaveText('the helper refused')
    await expect(checkbox).toBeChecked()
    const state = (await lychee.api.mergeState()) as MergeState
    expect(state.settings.excluded).toEqual([])
  }
)

test.describe('with the simulated helper', () => {
  test.use({ appEnv: { LYCHEE_NETWORK_PAGE: 'mock' } })

  test('renders its connections and never reaches the real controller', async ({ lychee }) => {
    const page = lychee.page
    await openNetworkPage(page)
    await expect(page.getByRole('button', { name: 'Repair network settings' })).toBeEnabled()
    await page.getByRole('switch', { name: 'Combine connections' }).click()
    await expect(statusWord(page)).toHaveText('Merging')
    const table = page.getByRole('table', { name: 'Connections' })
    for (const name of ['Wi-Fi', 'Ethernet', 'iPhone USB']) {
      await expect(table.getByRole('row', { name })).toBeVisible()
    }
    await expect(page.getByRole('region', { name: 'Also seen but not used' })).toContainText(
      'tailscale0'
    )
    const state = (await lychee.api.mergeState()) as MergeState
    expect(state).toMatchObject({ status: 'off', settings: { enabled: false } })
  })
})

helperTest(
  'each row says how much of that connection is Lychee, from the helper rates',
  async ({ lychee, netd }) => {
    const fake = await netd.start({
      helperVersion: version,
      sampler: ({ adapter }) => ({
        link_in_bps: adapter.name === 'en0' ? 400_000 : 250_000,
        link_out_bps: 8_000
      })
    })
    const page = lychee.page
    await openNetworkPage(page)
    const hero = page.getByRole('group', { name: 'Combined speed' })
    await expect(hero).toContainText('—')
    await page.getByRole('switch', { name: 'Combine connections' }).click()
    await expect(statusWord(page)).toHaveText('Merging')
    // Every present connection's OS counters added up: 400,000 + 250,000 down, 2 × 8,000 up.
    await expect(hero).toContainText(/634\.8\s*KB\/s/)
    await expect(hero).toContainText(/15\.6\s*KB\/s/)
    const table = page.getByRole('table', { name: 'Connections' })
    const en0 = table.getByRole('row', { name: 'en0' })
    const en7 = table.getByRole('row', { name: 'en7' })
    await expect(en0).toContainText('Lychee 0 B/s of 390.6 KB/s')
    await expect(en7).toContainText('Lychee 0 B/s of 244.1 KB/s')

    const update: HttpDownloadUpdate = {
      seq: 1,
      blocks: [],
      state: {
        id: 'lychee-share',
        kind: 'http',
        url: 'https://example.test/file.bin',
        fileName: 'file.bin',
        destinationPath: '/tmp/file.bin',
        totalBytes: 1000,
        bytesDownloaded: 100,
        speedBytesPerSec: 125_000,
        status: 'downloading',
        startedAt: 1,
        networks: [
          {
            id: 'en0',
            label: 'en0',
            kind: 'ethernet',
            enabled: true,
            status: 'on',
            bytesDownloaded: 100,
            speedBytesPerSec: 125_000,
            retries: 0,
            transfer: 'http'
          }
        ],
        streams: [],
        peakStreams: 1,
        totalBlocks: 0,
        blockSizeBytes: 1024
      }
    }
    await lychee.evaluateMain(({ BrowserWindow }, payload) => {
      BrowserWindow.getAllWindows()[0]?.webContents.send('download:updated', payload)
    }, update)
    await expect(en0).toContainText('Lychee 122.1 KB/s of 390.6 KB/s')
    await expect(en7).toContainText('Lychee 0 B/s of 244.1 KB/s')

    await page
      .getByRole('checkbox', {
        name: 'Leave en0 out of combining when it is metered or its data limit is reached'
      })
      .click()
    await expect
      .poll(async () => {
        const saved = JSON.parse(
          await readFile(join(lychee.dirs.userData, 'app-settings.json'), 'utf8')
        ) as {
          networkPreferences?: { en0?: { excludeFromMergeWhenLimited?: boolean } }
        }
        return saved.networkPreferences?.en0?.excludeFromMergeWhenLimited
      })
      .toBe(true)

    await page.evaluate(async () => {
      await window.lychee.updateSettings({
        networkPreferences: { en0: { metered: true, excludeFromMergeWhenLimited: true } }
      })
    })
    await expect(en0).toContainText('Left out of combining: this connection is metered')
    await expect(page.getByRole('checkbox', { name: 'Combine en0' })).not.toBeChecked()
    await expect.poll(() => fake.view.excluded).toContain('en0')
  }
)

helperTest(
  'a pinned weight, the IPv6 choice and the skip list go through to the helper',
  async ({ lychee, netd }) => {
    const fake = await netd.start({
      helperVersion: version,
      skipped: [{ name: 'utun3', reason: 'looks like a virtual/VPN adapter (name)' }]
    })
    const page = lychee.page
    await openNetworkPage(page)
    await page.getByRole('switch', { name: 'Combine connections' }).click()
    await expect(statusWord(page)).toHaveText('Merging')
    await expect(page.getByRole('region', { name: 'Also seen but not used' })).toContainText(
      'utun3'
    )

    const table = page.getByRole('table', { name: 'Connections' })
    const weight = table.getByRole('button', { name: 'Weight of en0' })
    await expect(weight).toContainText('auto')
    const popover = page.getByRole('dialog', { name: 'Weight of en0' })
    await weight.click()
    await popover.getByRole('spinbutton', { name: 'Weight' }).fill('2.5')
    await popover.getByRole('button', { name: 'Pin', exact: true }).click()
    await expect.poll(() => fake.view.weights).toEqual({ en0: 2.5 })
    await expect(weight).toContainText('2.5×pinned')
    await weight.click()
    await popover.getByRole('button', { name: 'Automatic', exact: true }).click()
    await expect.poll(() => fake.view.weights).toEqual({})
    await expect(weight).toContainText('auto')

    const ipv6Mode = async (): Promise<string | undefined> =>
      ((await lychee.api.mergeState()) as MergeState).ipv6?.mode
    const ipv6 = page.getByRole('switch', { name: 'Use IPv6 only when every connection has it' })
    await expect(ipv6).toBeChecked()
    await ipv6.click()
    await expect.poll(ipv6Mode).toBe('on')
    await ipv6.click()
    await expect.poll(ipv6Mode).toBe('auto')

    // Only macOS has a separate setup step; this helper needs none.
    await expect(lychee.api.installMergeHelper()).rejects.toThrow('needs no setup here')
    await expect(lychee.api.removeMergeHelper()).rejects.toThrow('not installed separately here')
  }
)

helperTest(
  'after the helper stops, the rows go idle and Restart helper brings merging back',
  async ({ lychee, netd }) => {
    const sampler: Sampler = ({ adapter, state }) => ({
      link_in_bps: adapter.name === 'en0' ? 400_000 : 250_000,
      link_out_bps: 8_000,
      relayed_in_bps: state === 'on' ? 200_000 : 0,
      active_flows: state === 'on' ? 3 : 0
    })
    const fake = await netd.start({ helperVersion: version, sampler })
    const page = lychee.page
    await openNetworkPage(page)
    const repair = page.getByRole('button', { name: 'Repair network settings' })
    await expect(repair).toBeEnabled()
    await page.getByRole('switch', { name: 'Combine connections' }).click()
    await expect(statusWord(page)).toHaveText('Merging')
    await expect(repair).toBeDisabled()
    netd.clock.advance(1000)
    const table = page.getByRole('table', { name: 'Connections' })
    const en0 = table.getByRole('row', { name: 'en0' })
    const chart = page.getByRole('img', { name: /^Combined throughput/ })
    await expect(en0).toContainText('390.6 KB/s')
    await expect(en0.getByRole('cell', { name: 'Combining', exact: true })).toHaveCount(1)
    await expect(chart).toHaveAccessibleName(/fastest 634\.8\s*KB\/s/)

    const idle = async (): Promise<void> => {
      for (const name of ['en0', 'en7']) {
        const row = table.getByRole('row', { name })
        await expect(row).toContainText('↓ —')
        await expect(row).not.toContainText('B/s')
        await expect(row.getByRole('cell', { name: 'Idle', exact: true })).toHaveCount(1)
      }
      await expect(table.getByRole('cell', { name: 'Combining', exact: true })).toHaveCount(0)
      await expect(page.getByRole('group', { name: 'Combined speed' })).not.toContainText('B/s')
      // The last minute stays drawn, for both connections.
      await expect(chart).toHaveAccessibleName(/fastest 634\.8\s*KB\/s/)
      await expect(chart.locator('polygon')).toHaveCount(2)
    }

    fake.crash()
    // Still trying to reconnect, the controller has the last numbers; the rows show none of them.
    await expect(statusWord(page)).toHaveText('Reconnecting…')
    await idle()
    await expect(statusWord(page)).toHaveText('Helper stopped', { timeout: 15_000 })
    const alert = page.getByRole('alert')
    await expect(alert).toContainText('Use Restart helper to start it again.')
    await expect(page.getByRole('switch', { name: 'Combine connections' })).toBeChecked()
    // With the switch on, Restart helper is the way back: a helper started to repair would stay
    // off while the switch reads on.
    await expect(repair).toBeDisabled()
    await idle()

    const again = await netd.start({ helperVersion: version, sampler })
    await alert.getByRole('button', { name: 'Restart helper' }).click()
    await expect(statusWord(page)).toHaveText('Merging')
    expect(again.connections).toBeGreaterThan(0)
    netd.clock.advance(1000)
    await expect(en0).toContainText('390.6 KB/s')
    await expect(en0.getByRole('cell', { name: 'Combining', exact: true })).toHaveCount(1)
  }
)

helperTest(
  'when the last session’s helper is still stopping, Restart helper tries again',
  async ({ lychee, netd }) => {
    await netd.start({ helperVersion: version })
    const page = lychee.page
    await openNetworkPage(page)
    await expect(statusWord(page)).toHaveText('Off')
    // The connect-only launcher never meets that helper, so the window gets the state the
    // controller is left in once it has waited for it: the switch still on, and the other tool
    // Lychee's own helper. The same seq lets the controller's next state replace it.
    const current = (await lychee.api.mergeState()) as MergeState
    const held: MergeState = {
      ...current,
      status: 'another_tool',
      message: SELF_CONFLICT_MESSAGE,
      settings: { ...current.settings, enabled: true }
    }
    await lychee.evaluateMain(({ BrowserWindow }, state) => {
      BrowserWindow.getAllWindows()[0]?.webContents.send('merge:state-changed', state)
    }, held)
    await expect(statusWord(page)).toHaveText('Last helper still stopping')
    const alert = page.getByRole('alert')
    await expect(alert).toContainText(
      'Lychee’s network helper from the last session is still stopping. Use Restart helper in a few seconds to try again.'
    )
    await expect(alert).not.toContainText('uninstall')
    await expect(page.getByRole('switch', { name: 'Combine connections' })).toBeChecked()

    await alert.getByRole('button', { name: 'Restart helper' }).click()
    await expect(statusWord(page)).toHaveText('Merging')
  }
)

helperTest(
  'another user’s helper is reported with the switch off and no Restart helper',
  async ({ lychee, netd }) => {
    await netd.start({ helperVersion: version })
    const page = lychee.page
    await openNetworkPage(page)
    await expect(statusWord(page)).toHaveText('Off')
    // The state the controller is left in when another account's helper holds the lock.
    const current = (await lychee.api.mergeState()) as MergeState
    const theirs: MergeState = {
      ...current,
      status: 'another_tool',
      message: OTHER_USER_MESSAGE,
      settings: { ...current.settings, enabled: false }
    }
    await lychee.evaluateMain(({ BrowserWindow }, state) => {
      BrowserWindow.getAllWindows()[0]?.webContents.send('merge:state-changed', state)
    }, theirs)
    await expect(statusWord(page)).toHaveText('In use by another user')
    const alert = page.getByRole('alert')
    await expect(alert).toHaveText(
      'Lychee is already combining connections for another user on this computer, and only one account can at a time. Switch combining on again once they have stopped.'
    )
    await expect(page.getByRole('button', { name: 'Restart helper' })).toHaveCount(0)
    await expect(page.getByRole('switch', { name: 'Combine connections' })).not.toBeChecked()
  }
)

/** What the simulated controller reports for each outcome, as the page shows it: the status word,
 * the remedy, and the controller's own words, which sit in the hint when the status has no remedy
 * of its own. `on` is how the switch reads afterwards. */
const OUTCOMES: {
  outcome: string
  word: string
  role: 'alert' | 'status'
  hint: string
  detail: string | null
  on: boolean
  timeout?: number
}[] = [
  {
    outcome: 'not_installed',
    word: 'Helper not installed',
    role: 'alert',
    hint: mac
      ? 'Use Set up network helper to install it'
      : 'The network helper that combines connections isn’t set up on this computer.',
    detail: 'The network helper is not set up on this computer',
    on: true
  },
  {
    outcome: 'needs_permission',
    word: 'Needs permission',
    role: 'alert',
    hint: 'Switch Combine connections on to be asked again.',
    detail: 'The administrator prompt was declined',
    on: false
  },
  {
    outcome: 'needs_admin',
    word: 'Needs an administrator account',
    role: 'alert',
    hint: 'Combining connections system-wide needs an administrator account on this PC.',
    detail: null,
    on: false
  },
  {
    outcome: 'out_of_date',
    word: 'Helper out of date',
    role: 'alert',
    hint: mac
      ? 'Use Update network helper to replace it'
      : 'Update Lychee, or reinstall it, to get a network helper that matches.',
    detail: 'The network helper speaks protocol [2], Lychee speaks 1',
    on: true
  },
  {
    outcome: 'unsupported',
    word: 'Unsupported here',
    role: 'alert',
    hint: 'This computer can’t combine connections system-wide.',
    detail: 'This computer has no TUN driver (/dev/net/tun)',
    on: false
  },
  {
    outcome: 'another_tool',
    word: 'Another connection-merging tool is running',
    role: 'alert',
    hint: 'Quit or uninstall the other tool, then switch combining on again.',
    detail: null,
    on: false
  },
  {
    outcome: 'exit_node',
    word: 'Tailscale exit node',
    role: 'alert',
    hint: TAILSCALE_EXIT_NODE_MESSAGE,
    detail: null,
    on: false
  },
  {
    outcome: 'unavailable',
    word: 'Helper unavailable',
    role: 'alert',
    hint: 'Could not connect to the network helper: connect ECONNREFUSED',
    detail: null,
    on: true
  },
  {
    outcome: 'reconnecting',
    word: 'Reconnecting…',
    role: 'status',
    hint: 'Reconnecting to the network helper',
    detail: null,
    on: true
  },
  {
    outcome: 'stopped',
    word: 'Helper stopped',
    role: 'alert',
    hint: 'Use Restart helper to start it again.',
    detail: null,
    on: true,
    timeout: 10_000
  },
  {
    outcome: 'paused_auto',
    word: 'Paused: one connection',
    role: 'status',
    hint: 'Only one connection works right now. Combining picks up again once two do.',
    detail: null,
    on: true
  }
]

for (const { outcome, word, role, hint, detail, on, timeout } of OUTCOMES) {
  test.describe(`simulated ${outcome}`, () => {
    test.use({ appEnv: { LYCHEE_NETWORK_PAGE: `mock:${outcome}` } })

    test(`turning combining on shows "${word}" and what to do`, async ({ lychee }) => {
      const page = lychee.page
      await openNetworkPage(page)
      const toggle = page.getByRole('switch', { name: 'Combine connections' })
      await toggle.click()
      await expect(statusWord(page)).toHaveText('Starting…')
      await expect(statusWord(page)).toHaveText(word, { timeout })
      const box = page.getByRole(role).filter({ hasText: hint })
      await expect(box).toHaveCount(1)
      if (detail) await expect(box).toContainText(detail)
      if (on) await expect(toggle).toBeChecked()
      else await expect(toggle).not.toBeChecked()
      // Repair is only for combining switched off.
      if (on) {
        await expect(page.getByRole('button', { name: 'Repair network settings' })).toBeDisabled()
      }
      // Restart is offered for a helper that stopped or cannot be reached, with the switch on.
      await expect(box.getByRole('button', { name: 'Restart helper' })).toHaveCount(
        outcome === 'stopped' || outcome === 'unavailable' ? 1 : 0
      )
    })
  })
}

/** The removal's buttons, read in one go: the simulated administrator prompt is over sooner than a
 * few locator checks take. `dialog` is null while the confirmation is closed. */
async function removalButtons(page: Page): Promise<{ footer: string; dialog: string[] | null }> {
  return page.evaluate(() => {
    const state = (button: HTMLButtonElement): string =>
      `${button.textContent}${button.disabled ? ' (disabled)' : ''}`
    const footer = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Remove network helper'
    )
    const dialog = document.querySelector('[role="alertdialog"]')
    return {
      footer: footer ? state(footer) : 'missing',
      dialog: dialog ? Array.from(dialog.querySelectorAll('button'), state) : null
    }
  })
}

test.describe('simulated setup on a Mac', () => {
  test.use({ appEnv: { LYCHEE_NETWORK_PAGE: 'mock:not_installed' } })

  test('Set up network helper installs it and combining starts; removing it switches off', async ({
    lychee
  }) => {
    test.skip(!mac, 'only macOS sets the helper up in a separate step')
    const page = lychee.page
    await openNetworkPage(page)
    const toggle = page.getByRole('switch', { name: 'Combine connections' })
    await toggle.click()
    await expect(statusWord(page)).toHaveText('Helper not installed')
    const remove = page.getByRole('button', { name: 'Remove network helper' })
    await page.getByRole('alert').getByRole('button', { name: 'Set up network helper' }).click()
    // One administrator prompt at a time: no removal while the setup waits on its prompt.
    await expect
      .poll(() => removalButtons(page))
      .toEqual({ footer: 'Remove network helper (disabled)', dialog: null })
    await expect(statusWord(page)).toHaveText('Starting…')
    await expect(statusWord(page)).toHaveText('Merging')
    await expect(remove).toBeEnabled()

    await remove.click()
    const dialog = page.getByRole('alertdialog', { name: 'Remove network helper?' })
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(statusWord(page)).toHaveText('Merging')
    await remove.click()
    await dialog.getByRole('button', { name: 'Remove helper' }).click()
    // The confirmation stays up, busy, while the removal waits on its prompt.
    await expect
      .poll(() => removalButtons(page))
      .toEqual({
        footer: 'Remove network helper (disabled)',
        dialog: ['Cancel (disabled)', 'Removing… (disabled)']
      })
    await expect(dialog).toHaveCount(0)
    await expect(statusWord(page)).toHaveText('Off')
    await expect(remove).toBeEnabled()
    await expect(toggle).not.toBeChecked()
    await toggle.click()
    await expect(statusWord(page)).toHaveText('Helper not installed')
  })
})

test.describe('simulated, without per-device binding', () => {
  test.use({ appEnv: { LYCHEE_NETWORK_PAGE: 'mock' } })

  test('the page says Lychee’s downloads are combined too, and leaves out its share', async ({
    lychee
  }) => {
    await lychee.evaluateMain(({ ipcMain }) => {
      ipcMain.removeHandler('network:device-binding-supported')
      ipcMain.handle('network:device-binding-supported', () => false)
    }, null)
    const page = lychee.page
    await openNetworkPage(page)
    await expect(page.getByRole('region', { name: 'About combining connections' })).toContainText(
      'On this system Lychee’s own downloads are combined too'
    )
    await page.getByRole('switch', { name: 'Combine connections' }).click()
    await expect(statusWord(page)).toHaveText('Merging')
    const wifi = page
      .getByRole('table', { name: 'Connections' })
      .getByRole('row', { name: 'Wi-Fi' })
    await expect(wifi).toContainText('/s')
    await expect(wifi).not.toContainText('Lychee')
  })
})
