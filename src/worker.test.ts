import { readFileSync } from 'node:fs'
import { afterEach, assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import type { LiveSession } from './protocol'
import {
  createOrcaCliAdapter,
  PANEL_ID,
  parseStrictOrcaJsonOutput,
  PLUGIN_ID,
  selectOwnPluginKey,
  type FocusNativeChatOptions,
  type OpenOwnPanelResult,
  type OrcaCliAdapter,
  type StrictOrcaJsonRunner
} from './orcaCli'
import * as workerModule from './worker'

afterEach(() => {
  workerModule.__setCliAdapterForTests(null)
})

function makeMockCli(
  sessionsRef: { list: LiveSession[] },
  openPanelHandler: OpenOwnPanelResult | ((panelId: string) => Promise<OpenOwnPanelResult> | OpenOwnPanelResult) = {
    ok: true
  }
): OrcaCliAdapter & {
  sentReplies: { id: string; text: string }[]
  focused: string[]
  focusedBots: { botName: string; sessionId: string }[]
  focusedTabs: string[]
  focusedTabOptions: (FocusNativeChatOptions | undefined)[]
  openedPanels: string[]
} {
  const sentReplies: { id: string; text: string }[] = []
  const focused: string[] = []
  const focusedBots: { botName: string; sessionId: string }[] = []
  const focusedTabs: string[] = []
  const focusedTabOptions: (FocusNativeChatOptions | undefined)[] = []
  const openedPanels: string[] = []
  return {
    openedPanels,
    sentReplies,
    focused,
    focusedBots,
    focusedTabs,
    focusedTabOptions,
    async listSessions() {
      return [...sessionsRef.list]
    },
    async focusSession(s) {
      focused.push(s.id)
      return { ok: true, message: `已打开 ${s.workspace}` }
    },
    async focusBotChat(botName, sessionId) {
      focusedBots.push({ botName, sessionId })
      return { ok: true }
    },
    async focusNativeChatTab(title, options) {
      focusedTabs.push(title)
      focusedTabOptions.push(options)
      return { ok: true, via: 'tab' }
    },
    async sendReply(s, text) {
      sentReplies.push({ id: s.id, text })
      return { ok: true, message: '已发送回复' }
    },
    async readLatestReply(id) {
      const hit = sessionsRef.list.find((s) => s.id === id)
      return { ok: true, text: hit?.lastAssistantMessage || '' }
    },
    async openOwnPanel(panelId) {
      openedPanels.push(panelId)
      return typeof openPanelHandler === 'function' ? openPanelHandler(panelId) : openPanelHandler
    }
  }
}

test('worker transitions working -> review, supports complete/reopen/reply, and opens folder workspace natively', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 's1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'wt-frontend',
        workspace: '前端改版',
        repo: 'web-client',
        paneKey: 'p1',
        title: '首页导航改版',
        lastAssistantMessage: '',
        updatedAt: 1000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'wt-frontend', branch: '', displayName: '前端改版', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'wt-frontend', kind: 'folder', name: '前端改版', project: 'web-client', path: '/tmp/web-client', branch: null, hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })

  const snap1 = await worker.request('board.get', { refresh: true })
  assert.equal(snap1.counts.working, 1)
  assert.equal(snap1.counts.review, 0)

  // Agent finishes reply -> automatically moves into persistent review.
  sessionsRef.list = [
    { ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '首屏改版已就绪，请看。', updatedAt: 2000 }
  ]
  const snap2 = await worker.request('board.get', { refresh: true })
  assert.equal(snap2.counts.review, 1)
  assert.equal(snap2.cards[0].bucket, 'review')

  // Opening workspace + focusing exact native chat tab does NOT clear review state.
  const openRes = await worker.request('card.open', { id: 's1' })
  assert.equal(openRes.ok, true)
  assert.equal(openRes.message, undefined)
  assert.equal(worker.host.callsOf('workspace.open').length, 1)
  assert.deepEqual(cli.focusedTabs, ['首页导航改版'])
  assert.deepEqual(cli.focusedTabOptions, [{ initialDelayMs: 180 }])

  const snapAfterOpen = await worker.request('board.get', {})
  assert.equal(snapAfterOpen.cards[0].bucket, 'review')

  // Quick reply moves it back to working.
  const replyRes = await worker.request('card.reply', { id: 's1', text: '把按钮文案再缩短一点' })
  assert.equal(replyRes.ok, true)
  assert.equal(cli.sentReplies.length, 1)
  assert.equal(replyRes.snapshot?.counts.working, 1)

  // Next reply moves back to review, then explicit complete moves to done.
  sessionsRef.list = [
    { ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '按钮文案已缩短。', updatedAt: 4000 }
  ]
  await worker.request('board.get', { refresh: true })
  const doneRes = await worker.request('card.complete', { id: 's1' })
  assert.equal(doneRes.ok, true)
  assert.equal(doneRes.snapshot?.counts.review, 0)
  assert.equal(doneRes.snapshot?.counts.done, 1)

  // Reopen brings it back to review.
  const reopenRes = await worker.request('card.reopen', { id: 's1' })
  assert.equal(reopenRes.ok, true)
  assert.equal(reopenRes.snapshot?.counts.review, 1)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('transient listSessions failure on first run does not bootstrap empty store and flood historical chats later', async () => {
  let shouldFail = true
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'old-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: '后端接口服务',
        repo: 'acme-platform',
        paneKey: 'p-old',
        title: '历史旧对话',
        lastAssistantMessage: '很久以前的回复',
        updatedAt: 100
      }
    ]
  }
  const baseCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async listSessions() {
      if (shouldFail) throw new Error('Orca busy')
      return baseCli.listSessions()
    }
  })

  const worker = await mountWorker(workerModule, { host: mockHost() })
  const failedSnap = await worker.request('board.get', { refresh: true })
  assert.ok(failedSnap.error?.includes('Orca busy'))

  // Next poll recovers -> first real snapshot still seeds historical done sessions into Done!
  shouldFail = false
  const recoveredSnap = await worker.request('board.get', { refresh: true })
  assert.equal(recoveredSnap.error, null)
  assert.equal(recoveredSnap.counts.review, 0)
  assert.equal(recoveredSnap.counts.done, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('card.open routes bot sessions directly through native focusBotChat without fallback banner', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'bot-101',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'folder:bot-home',
        workspace: '总控助手',
        repo: 'Bots',
        paneKey: 'p-bot',
        title: '总控助手',
        botName: '总控助手',
        activityTitle: '日常统筹主聊天',
        lastAssistantMessage: '我是常驻侧栏的总控入口。',
        updatedAt: 5000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const worker = await mountWorker(workerModule, { host: mockHost() })
  await worker.request('board.get', { refresh: true })
  const res = await worker.request('card.open', { id: 'bot-101' })

  assert.equal(res.ok, true)
  assert.equal(res.message, undefined)
  assert.deepEqual(cli.focusedBots, [{ botName: '总控助手', sessionId: 'bot-101' }])
  assert.deepEqual(cli.focusedTabs, [])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

async function waitForCondition(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.fail(`Condition not met within ${timeoutMs}ms`)
}

test('a host call failing during a background refresh is logged, not left as an unhandled rejection', async () => {
  // node:test fails this test if the refresh's rejection goes unhandled.
  workerModule.__setCliAdapterForTests(makeMockCli({ list: [] }))
  let setAttempted = false
  const worker = await mountWorker(workerModule, {
    host: mockHost({
      results: {
        'storage.set': () => {
          setAttempted = true
          throw hostError('timeout', 'storage.set timed out')
        }
      }
    })
  })
  try {
    await worker.emit('agent.status.changed', { workspaceId: 'w', paneKey: 'p', state: 'done', receivedAt: Date.now() })
    await waitForCondition(
      () => setAttempted && worker.logs.some((line) => line.includes('refresh failed: storage.set timed out'))
    )
    assert.ok(worker.logs.some((line) => line.includes('refresh failed: storage.set timed out')))
  } finally {
    await worker.deactivate()
  }
})

test('after a background refresh failure is logged, subsequent refreshes still succeed without stalling the queue', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'sess-recover-1',
        kind: 'chat',
        agent: 'codex',
        rawState: 'working',
        worktreeId: 'wt-1',
        workspace: '服务A',
        repo: 'demo',
        paneKey: 'pane-1',
        title: '后台恢复测试',
        lastAssistantMessage: '',
        updatedAt: 1000
      }
    ]
  }
  workerModule.__setCliAdapterForTests(makeMockCli(sessionsRef))
  let setCalls = 0
  let storedValue: unknown = null
  const worker = await mountWorker(workerModule, {
    host: mockHost({
      settings: { seedExistingDoneOnFirstRun: false },
      results: {
        'storage.get': () => ({ value: storedValue }),
        'storage.set': (params: { value?: unknown }) => {
          setCalls += 1
          if (setCalls === 1) {
            throw hostError('timeout', 'storage.set timed out')
          }
          storedValue = params?.value ?? null
          return { ok: true }
        }
      }
    })
  })
  try {
    await worker.emit('agent.status.changed', { workspaceId: 'w', paneKey: 'p', state: 'working', receivedAt: Date.now() })
    await waitForCondition(
      () => setCalls === 1 && worker.logs.some((line) => line.includes('refresh failed: storage.set timed out'))
    )

    // Subsequent background refresh must still execute (refreshInFlight & serial queue unlocked).
    sessionsRef.list[0] = {
      ...sessionsRef.list[0],
      rawState: 'done',
      lastAssistantMessage: '已完成，请审查。',
      updatedAt: 2000
    }
    await worker.emit('agent.status.changed', { workspaceId: 'w', paneKey: 'p', state: 'done', receivedAt: Date.now() })
    await waitForCondition(() => setCalls === 2)

    const snap = await worker.request('board.get', { refresh: true })
    assert.equal(setCalls, 3)
    assert.equal(snap.error, null)
    assert.equal(snap.counts.review, 1)
    assert.equal(snap.cards[0]?.id, 'sess-recover-1')
  } finally {
    await worker.deactivate()
  }
})

test('direct panel RPC requests still propagate host failures back to the caller', async () => {
  workerModule.__setCliAdapterForTests(makeMockCli({ list: [] }))
  const worker = await mountWorker(workerModule, {
    host: mockHost({
      results: {
        'storage.set': () => {
          throw hostError('timeout', 'storage.set timed out')
        }
      }
    })
  })
  try {
    await assert.rejects(
      () => worker.request('board.get', { refresh: true }),
      /storage\.set timed out/
    )
  } finally {
    await worker.deactivate()
  }
})

test('a host call failing during workspace.changed background publish is logged without unhandled rejection', async () => {
  workerModule.__setCliAdapterForTests(makeMockCli({ list: [] }))
  let failStorageGet = false
  const worker = await mountWorker(workerModule, {
    host: mockHost({
      results: {
        'storage.get': () => {
          if (failStorageGet) {
            throw hostError('timeout', 'storage.get timed out')
          }
          return { value: null }
        }
      }
    })
  })
  try {
    await worker.request('board.get', { refresh: true })
    failStorageGet = true
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'w2', branch: 'main', displayName: '工作区B', terminals: [] }
    })
    await waitForCondition(() => worker.logs.some((line) => line.includes('publish failed: storage.get timed out')))
    assert.ok(worker.logs.some((line) => line.includes('publish failed: storage.get timed out')))
  } finally {
    await worker.deactivate()
  }
})

test('manifest contract stays aligned with PLUGIN_ID, PANEL_ID, keybinding and command bindings', () => {
  const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8')) as {
    id: string
    name: string
    repository: string
    contributes: {
      panels: { id: string; title: string }[]
      commands: { id: string; action?: string }[]
      keybindings: { command: string; key: string }[]
      statusBarItems: { id: string; command: string }[]
    }
  }

  assert.equal(manifest.id, PLUGIN_ID)
  assert.equal(manifest.id, 'orca-review-hub')
  assert.equal(manifest.name, '对话审查中心')
  assert.equal(manifest.repository, 'https://github.com/Alan-6902/orca-review-board')
  assert.equal(manifest.contributes.panels[0]?.id, PANEL_ID)
  assert.equal(manifest.contributes.panels[0]?.id, workerModule.PANEL_ID)
  assert.equal(manifest.contributes.panels[0]?.title, '审查中心')
  assert.deepEqual(manifest.contributes.keybindings[0], {
    command: 'toggle-sidebar',
    key: 'Mod+Alt+Shift+R'
  })
  assert.equal(manifest.contributes.statusBarItems[0]?.id, 'review-badge')
  assert.equal(manifest.contributes.statusBarItems[0]?.command, 'open-board')

  const commandIds = new Set(manifest.contributes.commands.map((c) => c.id))
  assert.ok(commandIds.has('open-board'))
  assert.ok(commandIds.has('toggle-sidebar'))
  assert.ok(commandIds.has('refresh'))
  const toggleCmd = manifest.contributes.commands.find((c) => c.id === 'toggle-sidebar')
  assert.equal(toggleCmd?.action, 'sidebar.right.toggle')
})

test('status bar command opens the review-hub panel, and falls back to right sidebar on no_workspace', async () => {
  const cli = makeMockCli({ list: [] })
  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({ results: { 'commands.run': { ran: true } } })
  const worker = await mountWorker(workerModule, { host })
  try {
    await worker.command('open-board')
    assert.deepEqual(cli.openedPanels, ['review-hub'])
    assert.equal(host.callsOf('commands.run').length, 0)
    assert.equal(worker.refusals.length, 0)
  } finally {
    await worker.deactivate()
  }

  const failing = makeMockCli(
    { list: [] },
    { ok: false, errorCode: 'no_workspace', error: 'no_workspace', fallbackAllowed: true }
  )
  workerModule.__setCliAdapterForTests(failing)
  const host2 = mockHost({ results: { 'commands.run': { ran: true } } })
  const worker2 = await mountWorker(workerModule, { host: host2 })
  try {
    await worker2.command('open-board')
    assert.deepEqual(failing.openedPanels, ['review-hub'])
    assert.deepEqual(host2.callsOf('commands.run'), [{ action: 'sidebar.right.toggle' }])
    assert.ok(worker2.logs.some((line) => line.includes('改为开关右侧栏')))
    assert.equal(worker2.refusals.length, 0)
  } finally {
    await worker2.deactivate()
  }
})

test('open-board never falls back on ambiguous plugin identity, catches CLI rejections, and logs fallback failures', async () => {
  // 1) Ambiguous plugin identity must fail cleanly without running sidebar.right.toggle.
  const ambiguousCli = makeMockCli(
    { list: [] },
    {
      ok: false,
      errorCode: 'ambiguous_plugin',
      error: '在本机插件列表中检测到多个对话审查中心候选实例',
      fallbackAllowed: false
    }
  )
  workerModule.__setCliAdapterForTests(ambiguousCli)
  const host1 = mockHost({ results: { 'commands.run': { ran: true } } })
  const worker1 = await mountWorker(workerModule, { host: host1 })
  try {
    await assert.rejects(() => worker1.command('open-board'), /多个对话审查中心候选实例/)
    assert.equal(host1.callsOf('commands.run').length, 0)
    assert.ok(worker1.logs.some((line) => line.includes('ambiguous_plugin')))
  } finally {
    await worker1.deactivate()
  }

  // 2) Adapter rejection (e.g. spawn ENOENT) is caught, logged, and never triggers blind fallback.
  const rejectingCli = makeMockCli({ list: [] }, async () => {
    throw new Error('spawn orca ENOENT')
  })
  workerModule.__setCliAdapterForTests(rejectingCli)
  const host2 = mockHost({ results: { 'commands.run': { ran: true } } })
  const worker2 = await mountWorker(workerModule, { host: host2 })
  try {
    await assert.rejects(() => worker2.command('open-board'), /spawn orca ENOENT/)
    assert.equal(host2.callsOf('commands.run').length, 0)
    assert.ok(worker2.logs.some((line) => line.includes('CLI 异常') && line.includes('spawn orca ENOENT')))
  } finally {
    await worker2.deactivate()
  }

  // 3) Fallback commands.run failure must be logged and surfaced rather than swallowed as success.
  const fallbackFailCli = makeMockCli(
    { list: [] },
    { ok: false, errorCode: 'no_workspace', error: 'no_workspace', fallbackAllowed: true }
  )
  workerModule.__setCliAdapterForTests(fallbackFailCli)
  const host3 = mockHost({
    results: {
      'commands.run': () => {
        throw hostError('action_failed', 'sidebar toggle failed')
      }
    }
  })
  const worker3 = await mountWorker(workerModule, { host: host3 })
  try {
    await assert.rejects(() => worker3.command('open-board'), /sidebar toggle failed/)
    assert.equal(host3.callsOf('commands.run').length, 1)
    assert.ok(worker3.logs.some((line) => line.includes('降级开关右侧栏失败：sidebar toggle failed')))
  } finally {
    await worker3.deactivate()
  }
})

test('open-board runs outside the storage serial queue', async () => {
  let releaseStorage!: () => void
  const storageBlocked = new Promise<void>((resolve) => {
    releaseStorage = resolve
  })
  const cli = makeMockCli({ list: [] })
  workerModule.__setCliAdapterForTests(cli)
  const worker = await mountWorker(workerModule, {
    host: mockHost({
      results: {
        'storage.set': async () => {
          await storageBlocked
          return { ok: true }
        }
      }
    })
  })
  try {
    const pendingRefresh = worker.request('board.get', { refresh: true })
    await worker.command('open-board')
    assert.deepEqual(cli.openedPanels, ['review-hub'])
    releaseStorage()
    await pendingRefresh
  } finally {
    releaseStorage()
    await worker.deactivate()
  }
})

test('selectOwnPluginKey enforces strict decoding, source verification, openable status, and no ambiguity guessing', () => {
  const upstreamOld = {
    pluginKey: 'ahang008.review-board',
    status: 'running',
    isDev: false,
    panels: [{ id: 'review-board' }],
    source: { kind: 'git', url: 'https://github.com/ahang008/orca-review-board' }
  }
  const ownGitRunning = {
    pluginKey: 'alan-6902.orca-review-hub',
    status: 'running',
    isDev: false,
    panels: [{ id: 'review-hub' }],
    source: { kind: 'git', url: 'https://github.com/Alan-6902/orca-review-board.git' }
  }
  const ownGitIdle = {
    ...ownGitRunning,
    status: 'idle'
  }
  const ownDevRunning = {
    pluginKey: 'local.orca-review-hub',
    status: 'running',
    isDev: true,
    panels: [{ id: 'review-hub' }],
    source: { kind: 'dev', reference: '/Users/dev/orca-review-hub' }
  }
  const otherForkSameId = {
    pluginKey: 'someone.orca-review-hub',
    status: 'running',
    isDev: false,
    panels: [{ id: 'review-hub' }],
    source: { kind: 'git', url: 'https://github.com/someone/other-fork' }
  }

  // Order reversal yields identical unique match.
  assert.deepEqual(
    selectOwnPluginKey({ plugins: [upstreamOld, ownGitRunning] }, { panelId: PANEL_ID }),
    { ok: true, pluginKey: 'alan-6902.orca-review-hub' }
  )
  assert.deepEqual(
    selectOwnPluginKey({ plugins: [ownGitRunning, upstreamOld] }, { panelId: PANEL_ID }),
    { ok: true, pluginKey: 'alan-6902.orca-review-hub' }
  )

  // Idle status is openable and selected when unique.
  assert.deepEqual(
    selectOwnPluginKey({ plugins: [upstreamOld, ownGitIdle] }, { panelId: PANEL_ID }),
    { ok: true, pluginKey: 'alan-6902.orca-review-hub' }
  )

  // Upstream legacy *.review-board never matches even if it is the only plugin installed.
  const onlyOld = selectOwnPluginKey({ plugins: [upstreamOld] }, { panelId: PANEL_ID })
  assert.equal(onlyOld.ok, false)
  if (!onlyOld.ok) assert.equal(onlyOld.errorCode, 'plugin_not_found')

  // Unrelated git fork with same id is filtered out by repository verification.
  assert.deepEqual(
    selectOwnPluginKey({ plugins: [otherForkSameId, ownGitRunning] }, { panelId: PANEL_ID }),
    { ok: true, pluginKey: 'alan-6902.orca-review-hub' }
  )

  // Non-openable statuses (pending/disabled/errored/invalid) are excluded.
  for (const badStatus of ['pending', 'disabled', 'errored', 'invalid']) {
    const res = selectOwnPluginKey(
      { plugins: [{ ...ownGitRunning, status: badStatus }] },
      { panelId: PANEL_ID }
    )
    assert.equal(res.ok, false)
    if (!res.ok) assert.equal(res.errorCode, 'plugin_not_found')
  }

  // Two valid candidates (e.g. dev + git install, both running or running+idle) must fail as ambiguous in either order.
  const amb1 = selectOwnPluginKey({ plugins: [ownGitRunning, ownDevRunning] }, { panelId: PANEL_ID })
  const amb2 = selectOwnPluginKey({ plugins: [ownDevRunning, ownGitRunning] }, { panelId: PANEL_ID })
  assert.equal(amb1.ok, false)
  assert.equal(amb2.ok, false)
  if (!amb1.ok && !amb2.ok) {
    assert.equal(amb1.errorCode, 'ambiguous_plugin')
    assert.equal(amb2.errorCode, 'ambiguous_plugin')
    assert.equal(amb1.error, amb2.error)
  }

  // Malformed plugin list payloads fail strictly.
  const badPayload = selectOwnPluginKey({ plugins: 'not-an-array' }, { panelId: PANEL_ID })
  assert.equal(badPayload.ok, false)
  if (!badPayload.ok) assert.equal(badPayload.errorCode, 'invalid_response')
})

test('parseStrictOrcaJsonOutput rejects invalid JSON, missing ok:true, and non-zero exits while preserving error.code', () => {
  // Exit 0 with empty or invalid JSON is NOT a success.
  const emptyOk = parseStrictOrcaJsonOutput('', '', null)
  assert.equal(emptyOk.ok, false)
  assert.equal(emptyOk.errorCode, 'invalid_json')

  const garbled = parseStrictOrcaJsonOutput('not json at all', '', null)
  assert.equal(garbled.ok, false)
  assert.equal(garbled.errorCode, 'invalid_json')

  // Missing explicit ok: true is rejected.
  const missingOk = parseStrictOrcaJsonOutput('{"result":{"plugins":[]}}', '', null)
  assert.equal(missingOk.ok, false)
  assert.equal(missingOk.errorCode, 'invalid_response')

  // Non-zero exit code is rejected even if JSON claims ok: true.
  const nonZero = parseStrictOrcaJsonOutput('{"ok":true,"result":{}}', 'failed', new Error('exit 1'))
  assert.equal(nonZero.ok, false)
  assert.equal(nonZero.errorCode, 'cli_exit_error')

  // ok: false preserves error.code for fallback routing.
  const noWs = parseStrictOrcaJsonOutput(
    '{"ok":false,"error":{"code":"no_workspace","message":"No workspace open"}}',
    '',
    new Error('exit 1')
  )
  assert.equal(noWs.ok, false)
  assert.equal(noWs.errorCode, 'no_workspace')
  assert.equal(noWs.error, 'No workspace open')

  // Valid exit 0 + ok: true succeeds.
  const good = parseStrictOrcaJsonOutput('{"ok":true,"result":{"plugins":[]}}', '', null)
  assert.equal(good.ok, true)
  assert.deepEqual(good.result, { plugins: [] })
})

test('createOrcaCliAdapter.openOwnPanel fixes --environment local, never caches pluginKey, and validates open result', async () => {
  const calls: string[][] = []
  let activeKey = 'alan-6902.orca-review-hub'
  let openResult: unknown = { opened: true, pluginKey: activeKey, panelId: PANEL_ID }
  let openShouldFailWith: { errorCode: string; error: string } | null = null

  const runner: StrictOrcaJsonRunner = async (args) => {
    calls.push(args)
    if (args[0] === 'plugin' && args[1] === 'list') {
      return {
        ok: true,
        result: {
          plugins: [
            {
              pluginKey: activeKey,
              status: 'idle',
              isDev: activeKey.startsWith('local.'),
              panels: [{ id: PANEL_ID }],
              source: activeKey.startsWith('local.')
                ? { kind: 'dev', reference: '/local/dev' }
                : { kind: 'git', url: 'https://github.com/Alan-6902/orca-review-board' }
            }
          ]
        }
      }
    }
    if (args[0] === 'plugin' && args[1] === 'open') {
      if (openShouldFailWith) {
        return { ok: false, errorCode: openShouldFailWith.errorCode, error: openShouldFailWith.error }
      }
      return { ok: true, result: openResult }
    }
    return { ok: false, errorCode: 'unexpected', error: 'unexpected args' }
  }

  const adapter = createOrcaCliAdapter({ runStrictJson: runner })

  // First click resolves git install and pins --environment local on both commands.
  const first = await adapter.openOwnPanel(PANEL_ID)
  assert.deepEqual(first, { ok: true, pluginKey: 'alan-6902.orca-review-hub' })
  assert.deepEqual(calls[0], ['plugin', 'list', '--environment', 'local', '--json'])
  assert.deepEqual(calls[1], [
    'plugin',
    'open',
    'alan-6902.orca-review-hub',
    '--panel',
    'review-hub',
    '--environment',
    'local',
    '--json'
  ])

  // Second click re-queries plugin list instead of using a stale cached key.
  activeKey = 'local.orca-review-hub'
  openResult = { opened: true, pluginKey: activeKey, panelId: PANEL_ID }
  const second = await adapter.openOwnPanel(PANEL_ID)
  assert.deepEqual(second, { ok: true, pluginKey: 'local.orca-review-hub' })
  assert.equal(calls.length, 4)
  assert.deepEqual(calls[2], ['plugin', 'list', '--environment', 'local', '--json'])
  assert.deepEqual(calls[3], [
    'plugin',
    'open',
    'local.orca-review-hub',
    '--panel',
    'review-hub',
    '--environment',
    'local',
    '--json'
  ])

  // Invalid open response structure (e.g. null result) is rejected without fallback.
  openResult = null
  const badOpen = await adapter.openOwnPanel(PANEL_ID)
  assert.equal(badOpen.ok, false)
  assert.equal(badOpen.errorCode, 'invalid_response')
  assert.equal(badOpen.fallbackAllowed, false)

  // no_workspace from plugin open propagates errorCode and allows fallback.
  openShouldFailWith = { errorCode: 'no_workspace', error: 'No workspace open' }
  const noWs = await adapter.openOwnPanel(PANEL_ID)
  assert.equal(noWs.ok, false)
  assert.equal(noWs.errorCode, 'no_workspace')
  assert.equal(noWs.fallbackAllowed, true)

  // Ambiguous candidates in plugin list stop before calling plugin open and forbid fallback.
  const ambCalls: string[][] = []
  const ambAdapter = createOrcaCliAdapter({
    runStrictJson: async (args) => {
      ambCalls.push(args)
      return {
        ok: true,
        result: {
          plugins: [
            {
              pluginKey: 'alan-6902.orca-review-hub',
              status: 'running',
              isDev: false,
              panels: [{ id: PANEL_ID }],
              source: { kind: 'git', url: 'https://github.com/Alan-6902/orca-review-board' }
            },
            {
              pluginKey: 'local.orca-review-hub',
              status: 'running',
              isDev: true,
              panels: [{ id: PANEL_ID }],
              source: { kind: 'dev', reference: '/local/dev' }
            }
          ]
        }
      }
    }
  })
  const ambRes = await ambAdapter.openOwnPanel(PANEL_ID)
  assert.equal(ambRes.ok, false)
  assert.equal(ambRes.errorCode, 'ambiguous_plugin')
  assert.equal(ambRes.fallbackAllowed, false)
  assert.equal(ambCalls.length, 1)
  assert.deepEqual(ambCalls[0], ['plugin', 'list', '--environment', 'local', '--json'])
})
