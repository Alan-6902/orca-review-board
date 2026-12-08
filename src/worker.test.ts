import { afterEach, assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import type { LiveSession } from './protocol'
import type { FocusNativeChatOptions, OrcaCliAdapter } from './orcaCli'
import * as workerModule from './worker'

afterEach(() => {
  workerModule.__setCliAdapterForTests(null)
})

function makeMockCli(sessionsRef: { list: LiveSession[] }): OrcaCliAdapter & {
  sentReplies: { id: string; text: string }[]
  focused: string[]
  focusedBots: { botName: string; sessionId: string }[]
  focusedTabs: string[]
  focusedTabOptions: (FocusNativeChatOptions | undefined)[]
} {
  const sentReplies: { id: string; text: string }[] = []
  const focused: string[] = []
  const focusedBots: { botName: string; sessionId: string }[] = []
  const focusedTabs: string[] = []
  const focusedTabOptions: (FocusNativeChatOptions | undefined)[] = []
  return {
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
