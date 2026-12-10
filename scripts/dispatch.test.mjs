import assert from 'node:assert/strict'
import { mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { runDispatch as dispatchCommand } from './dispatch.mjs'
import { readLoggedEvents } from './file-test-helpers.mjs'
import { createTemporaryDirectoryRemovedAfterTest, setTestEnvironment, withTemporaryDirectory } from './fixture-test-helpers.mjs'
import { captureTestCommand } from './process-test-helpers.mjs'
import { closeServer, listenOnUnixSocket, waitForCondition, withServeFixture } from './serve-test-helpers.mjs'

const restoreTestEnvironment = setTestEnvironment({
  GLISSA_HOME_TIME_ZONE: 'America/Chicago',
  GLISSA_CONFIG_DIR: join(createTemporaryDirectoryRemovedAfterTest('glissa-dispatch-config-'), 'absent'),
})
after(restoreTestEnvironment)

const dispatchScriptPath = fileURLToPath(new URL('./dispatch.mjs', import.meta.url))

test('brief timers check each hour at minute ten', async () => {
  for (const mode of ['morning', 'evening']) {
    const timerPath = fileURLToPath(new URL(`../systemd/glissa-${mode}.timer`, import.meta.url))
    assert.match(await readFile(timerPath, 'utf8'), /^OnCalendar=\*-\*-\* \*:10:00$/m)
  }
})

function runDispatch(runtimeDirectory, logFilePath, ...argumentsToPass) {
  return captureTestCommand(process.execPath, [dispatchScriptPath, ...argumentsToPass], {
    env: { ...process.env, GLISSA_RUNTIME_DIR: runtimeDirectory, GLISSA_LOG_FILE: logFilePath },
  })
}

test('tasks with nothing due exits zero without contacting the socket', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    const socketPath = join(temporaryDirectory, 'dispatch.sock')
    const logFilePath = join(temporaryDirectory, 'glissa.jsonl')
    const taskFilePath = join(temporaryDirectory, 'tasks.json')
    let connectionCount = 0
    await writeFile(taskFilePath, JSON.stringify({ tasks: [] }))
    const server = createServer(() => { connectionCount += 1 })
    await listenOnUnixSocket(server, socketPath)
    const dispatchResult = await captureTestCommand(process.execPath, [dispatchScriptPath, 'tasks'], {
      env: { ...process.env, GLISSA_RUNTIME_DIR: temporaryDirectory, GLISSA_LOG_FILE: logFilePath, GLISSA_TASKS_FILE: taskFilePath },
    })
    assert.equal(dispatchResult.exitCode, 0)
    assert.equal(connectionCount, 0)
    assert.deepEqual(await readLoggedEvents(logFilePath), [])
    await closeServer(server)
  })
})

test('changelog with its module off or unreadable config exits zero without contacting the socket', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    const socketPath = join(temporaryDirectory, 'dispatch.sock')
    const logFilePath = join(temporaryDirectory, 'glissa.jsonl')
    const configFilePath = join(temporaryDirectory, 'config.json')
    const config = JSON.parse(await readFile(new URL('../config.example.json', import.meta.url), 'utf8'))
    const environment = {
      ...process.env, GLISSA_CONFIG_DIR: temporaryDirectory, GLISSA_RUNTIME_DIR: temporaryDirectory,
      GLISSA_LOG_FILE: logFilePath, GLISSA_CONTENT_FILE: join(temporaryDirectory, 'invalid-plan.json'),
      GLISSA_CHANGELOG_FILE: join(temporaryDirectory, 'invalid-changelog.md'),
    }
    await writeFile(environment.GLISSA_CONTENT_FILE, '{')
    await writeFile(environment.GLISSA_CHANGELOG_FILE, '# Changelog')
    let connectionCount = 0
    const server = createServer(() => { connectionCount += 1 })
    await listenOnUnixSocket(server, socketPath)
    try {
      const dispatchChangelog = () => captureTestCommand(process.execPath, [dispatchScriptPath, 'changelog'], { env: environment })
      assert.equal((await dispatchChangelog()).exitCode, 0)
      for (const configText of ['{', JSON.stringify({ ...config, accounts: [] }), JSON.stringify(config), JSON.stringify({ ...config, modules: ['content'] })]) {
        await writeFile(configFilePath, configText)
        assert.equal((await dispatchChangelog()).exitCode, 0)
      }
      assert.equal(connectionCount, 0)
      assert.deepEqual((await readLoggedEvents(logFilePath)).map(({ component, event, mode, reason }) => ({ component, event, mode, reason })), Array.from({ length: 5 }, () => ({ component: 'dispatch', event: 'skipped', mode: 'changelog', reason: 'module off' })))
      await writeFile(configFilePath, JSON.stringify({ ...config, modules: ['content', 'changelog'] }))
      const enabledDispatch = await dispatchChangelog()
      assert.equal(enabledDispatch.exitCode, 1)
      assert.match(enabledDispatch.stderr, /JSON/)
    } finally {
      await closeServer(server)
    }
  })
})

test('tasks with a due task dispatches as before', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    const socketPath = join(temporaryDirectory, 'dispatch.sock')
    const logFilePath = join(temporaryDirectory, 'glissa.jsonl')
    const taskFilePath = join(temporaryDirectory, 'tasks.json')
    let capturedTokenText = ''
    await writeFile(taskFilePath, JSON.stringify({ tasks: [{ id: 'abcd', status: 'open', due: '2026-01-01T00:00:00.000Z', notifiedAt: null }] }))
    const server = createServer((connection) => {
      connection.setEncoding('utf8')
      connection.on('data', (chunk) => {
        capturedTokenText += chunk
        connection.end('accepted\n')
      })
    })
    await listenOnUnixSocket(server, socketPath)
    const dispatchResult = await captureTestCommand(process.execPath, [dispatchScriptPath, 'tasks'], {
      env: { ...process.env, GLISSA_RUNTIME_DIR: temporaryDirectory, GLISSA_LOG_FILE: logFilePath, GLISSA_TASKS_FILE: taskFilePath },
    })
    assert.equal(dispatchResult.exitCode, 0)
    await waitForCondition(() => capturedTokenText === 'tasks\n', 'the dispatched task mode line')
    await closeServer(server)
  })
})

test('a watch tick wakes the session only for new mail, a situation file behind the task ledger, or a tracked flight change, and advances only accounts whose search came back empty', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    const socketPath = join(temporaryDirectory, 'dispatch.sock')
    const watchStateFilePath = join(temporaryDirectory, 'watch-state.json')
    const mailSearchCommandPath = join(temporaryDirectory, 'mail-search.sh')
    const travelCommandPath = join(temporaryDirectory, 'travel.sh')
    const taskFilePath = join(temporaryDirectory, 'tasks.json')
    const situationFilePath = join(temporaryDirectory, 'context', 'situation.md')
    const profileDirectory = join(temporaryDirectory, 'profile')
    await mkdir(join(temporaryDirectory, 'context'))
    await mkdir(profileDirectory)
    await writeFile(taskFilePath, JSON.stringify({ tasks: [] }))
    await utimes(taskFilePath, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    await writeFile(situationFilePath, '')
    const config = JSON.parse(await readFile(new URL('../config.example.json', import.meta.url), 'utf8'))
    await writeFile(join(temporaryDirectory, 'config.json'), JSON.stringify(config))
    const cursorCheckedAt = '2026-01-01T00:00:00.000Z'
    const writeWatchState = () => writeFile(watchStateFilePath, JSON.stringify({ accounts: { personal: { checkedAt: cursorCheckedAt }, 'side-project': { checkedAt: cursorCheckedAt } } }))
    const writeMailSearchAnswers = (answerByAccount) => writeFile(mailSearchCommandPath, `#!/bin/sh\ncase "$2" in\n${Object.entries(answerByAccount).map(([account, answer]) => `  ${account}) ${answer} ;;\n`).join('')}esac\n`, { mode: 0o755 })
    const readCheckedAtByAccount = async () => Object.fromEntries(Object.entries(JSON.parse(await readFile(watchStateFilePath, 'utf8')).accounts).map(([account, { checkedAt }]) => [account, checkedAt]))
    let connectionCount = 0
    const server = createServer((connection) => {
      connectionCount += 1
      connection.on('data', () => connection.end('accepted\n'))
    })
    await listenOnUnixSocket(server, socketPath)
    const dispatchWatch = () => captureTestCommand(process.execPath, [dispatchScriptPath, 'watch'], {
      env: {
        ...process.env, GLISSA_CONFIG_DIR: temporaryDirectory, GLISSA_RUNTIME_DIR: temporaryDirectory, GLISSA_LOG_FILE: join(temporaryDirectory, 'glissa.jsonl'),
        GLISSA_WATCH_STATE_FILE: watchStateFilePath, GLISSA_MAIL_SEARCH_COMMAND: mailSearchCommandPath, GLISSA_TRAVEL_COMMAND: travelCommandPath,
        GLISSA_DATA_DIR: temporaryDirectory, GLISSA_TASKS_FILE: taskFilePath, GLISSA_PROFILE_DIR: profileDirectory,
      },
    })
    try {
      await writeFile(watchStateFilePath, JSON.stringify({ accounts: { personal: { checkedAt: cursorCheckedAt } } }))
      await writeMailSearchAnswers({ personal: "echo '[]'", 'side-project': "echo '[]'" })
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(connectionCount, 0)
      assert.ok(Object.hasOwn(await readCheckedAtByAccount(), 'side-project'))

      await writeWatchState()
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(connectionCount, 0)
      const idleCheckedAtByAccount = await readCheckedAtByAccount()
      assert.ok(Object.values(idleCheckedAtByAccount).every((checkedAt) => checkedAt > cursorCheckedAt))

      await writeWatchState()
      await writeFile(join(profileDirectory, 'briefs.md'), '---\nname: briefs\ndescription: Briefs.\nupdated: 2026-12-10\n---\n\n- Ignored mail senders: github.com, alerts@bank.example (stated 2026-12-10)\n')
      await writeMailSearchAnswers({ personal: "echo '[]'", 'side-project': `case "$*" in *'-from:(github.com OR alerts@bank.example)'*) echo '[]' ;; *) echo '[{"id":"thread"}]' ;; esac` })
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(connectionCount, 0)

      await writeWatchState()
      await writeFile(join(profileDirectory, 'briefs.md'), '---\nname: briefs\ndescription: Briefs.\nupdated: 2026-12-10\n---\n\n- Ignored mail senders: github.com, alerts@bank.example (forwarded 2026-12-10)\n')
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(connectionCount, 1)
      connectionCount = 0
      await rm(join(profileDirectory, 'briefs.md'))

      await writeWatchState()
      await writeMailSearchAnswers({ personal: "echo '[]'", 'side-project': "echo '[{\"id\":\"thread\"}]'" })
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(connectionCount, 1)
      const newMailCheckedAtByAccount = await readCheckedAtByAccount()
      assert.ok(newMailCheckedAtByAccount.personal > cursorCheckedAt)
      assert.equal(newMailCheckedAtByAccount['side-project'], cursorCheckedAt)

      await writeWatchState()
      await writeMailSearchAnswers({ personal: "echo '[]'", 'side-project': 'exit 4' })
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(connectionCount, 1)
      assert.equal((await readCheckedAtByAccount())['side-project'], cursorCheckedAt)
      assert.ok((await readLoggedEvents(join(temporaryDirectory, 'glissa.jsonl'))).some(({ event, account }) => event === 'watch_check_failed' && account === 'side-project'))

      await writeMailSearchAnswers({ personal: "echo '[]'", 'side-project': "echo '[]'" })
      await writeFile(taskFilePath, JSON.stringify({ tasks: [] }))
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(connectionCount, 2)

      await writeFile(situationFilePath, '')
      const departsAt = new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d+Z$/, 'Z')
      const writeFlightStatus = (fields) => writeFile(travelCommandPath, `#!/bin/sh\ncat > /dev/null\necho '${JSON.stringify({ flights: [{ flight: 'DAL1234', scheduled_out: departsAt, ...fields }] })}'\n`, { mode: 0o755 })
      const readWatchFile = async () => JSON.parse(await readFile(watchStateFilePath, 'utf8'))
      await writeFile(watchStateFilePath, JSON.stringify({ ...(await readWatchFile()), flights: [{ flight: 'DAL1234', departsAt, reported: null }] }))
      const writeDelayedBy = (delayMinutes) => writeFlightStatus({ status: 'Scheduled', estimated_out: new Date(Date.parse(departsAt) + delayMinutes * 60_000).toISOString(), gate_origin: 'B4', cancelled: false })
      await writeDelayedBy(20)
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(connectionCount, 2)
      await writeDelayedBy(40)
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(connectionCount, 3)
      assert.deepEqual((await readWatchFile()).pendingFlightChanges.map(({ changes }) => changes), [['delayed']])
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(connectionCount, 4)
      const takenChanges = await captureTestCommand(process.execPath, [new URL('./watch.mjs', import.meta.url).pathname, 'flight-changes'], { env: { ...process.env, GLISSA_WATCH_STATE_FILE: watchStateFilePath } })
      assert.equal(JSON.parse(takenChanges.stdout).changes.length, 1)
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(connectionCount, 4)
      await writeFlightStatus({ status: 'Arrived / Gate Arrival', cancelled: false })
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(connectionCount, 4)
      assert.equal((await readWatchFile()).flights, undefined)
    } finally {
      await closeServer(server)
    }
  })
})

test('dispatch writes the mode and succeeds after an accepted answer', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    const socketPath = join(temporaryDirectory, 'dispatch.sock')
    const logFilePath = join(temporaryDirectory, 'glissa.jsonl')
    let capturedTokenText = ''
    const server = createServer((connection) => {
      connection.setEncoding('utf8')
      connection.on('data', (chunk) => {
        capturedTokenText += chunk
        connection.end('accepted\n')
      })
    })
    await listenOnUnixSocket(server, socketPath)
    const dispatchResult = await runDispatch(temporaryDirectory, logFilePath, 'watch')
    assert.equal(dispatchResult.exitCode, 0)
    await waitForCondition(() => capturedTokenText === 'watch\n', 'the dispatched mode line')
    assert.deepEqual((await readLoggedEvents(logFilePath)).map(({ component, event, mode, answer }) => ({ component, event, mode, answer })), [
      { component: 'dispatch', event: 'sent', mode: 'watch', answer: 'accepted' },
    ])
    await closeServer(server)
  })
})

test('a missing argument exits two without connecting', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    const socketPath = join(temporaryDirectory, 'dispatch.sock')
    const logFilePath = join(temporaryDirectory, 'glissa.jsonl')
    let connectionCount = 0
    const server = createServer(() => { connectionCount += 1 })
    await listenOnUnixSocket(server, socketPath)
    const dispatchResult = await runDispatch(temporaryDirectory, logFilePath)
    assert.equal(dispatchResult.exitCode, 2)
    assert.equal(connectionCount, 0)
    assert.deepEqual(await readLoggedEvents(logFilePath), [])
    await closeServer(server)
  })
})

test('an absent socket exits three and logs failure', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    const logFilePath = join(temporaryDirectory, 'glissa.jsonl')
    const dispatchResult = await runDispatch(temporaryDirectory, logFilePath, 'watch')
    assert.equal(dispatchResult.exitCode, 3)
    assert.deepEqual((await readLoggedEvents(logFilePath)).map(({ component, event, mode }) => ({ component, event, mode })), [
      { component: 'dispatch', event: 'failed', mode: 'watch' },
    ])
  })
})

test('morning dispatch uses Oslo local time and skips Chicago morning for a Oslo profile', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    const socketPath = join(temporaryDirectory, 'dispatch.sock')
    const profileDirectory = join(temporaryDirectory, 'profile')
    const logFilePath = join(temporaryDirectory, 'glissa.jsonl')
    await mkdir(profileDirectory)
    await writeFile(join(profileDirectory, 'travel.md'), '- Time zone from 2027-06-27: Europe/Oslo (stated 2027-06-26, until 2027-06-30)\n')
    const receivedModes = []
    const server = createServer((connection) => {
      connection.on('data', (mode) => {
        receivedModes.push(String(mode))
        connection.end('accepted\n')
      })
    })
    await listenOnUnixSocket(server, socketPath)
    const environment = { ...process.env, GLISSA_RUNTIME_DIR: temporaryDirectory, GLISSA_STATE_DIR: temporaryDirectory, GLISSA_LOG_FILE: logFilePath }
    try {
      assert.equal(await dispatchCommand(['morning'], { environment, profileDirectory, now: new Date('2027-06-28T05:10:00.000Z') }), 0)
      assert.equal(await dispatchCommand(['morning'], { environment, profileDirectory, now: new Date('2027-06-28T12:10:00.000Z') }), 0)
      assert.deepEqual(receivedModes, ['morning\n'])
    } finally {
      await closeServer(server)
    }
  })
})

test('evening dispatch keeps Chicago time on the evening before a Oslo from-date', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    const socketPath = join(temporaryDirectory, 'dispatch.sock')
    const profileDirectory = join(temporaryDirectory, 'profile')
    const logFilePath = join(temporaryDirectory, 'glissa.jsonl')
    await mkdir(profileDirectory)
    await writeFile(join(profileDirectory, 'travel.md'), '- Time zone from 2027-06-28: Europe/Oslo (stated 2027-06-27)\n')
    const receivedModes = []
    const server = createServer((connection) => {
      connection.on('data', (mode) => {
        receivedModes.push(String(mode))
        connection.end('accepted\n')
      })
    })
    await listenOnUnixSocket(server, socketPath)
    const environment = { ...process.env, GLISSA_RUNTIME_DIR: temporaryDirectory, GLISSA_STATE_DIR: temporaryDirectory, GLISSA_LOG_FILE: logFilePath }
    try {
      assert.equal(await dispatchCommand(['evening'], { environment, profileDirectory, now: new Date('2027-06-28T01:10:00.000Z') }), 0)
      assert.equal(await dispatchCommand(['evening'], { environment, profileDirectory, now: new Date('2027-06-29T01:10:00.000Z') }), 0)
      assert.deepEqual(receivedModes, ['evening\n'])
    } finally {
      await closeServer(server)
    }
  })
})

test('evening dispatch sends the first Oslo recap after a Chicago recap sent the evening before', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    const socketPath = join(temporaryDirectory, 'dispatch.sock')
    const profileDirectory = join(temporaryDirectory, 'profile')
    const logFilePath = join(temporaryDirectory, 'glissa.jsonl')
    await mkdir(profileDirectory)
    await writeFile(join(profileDirectory, 'travel.md'), '- Time zone from 2027-06-28: Europe/Oslo (stated 2027-06-27)\n')
    await writeFile(join(temporaryDirectory, 'serve-state.json'), JSON.stringify({ lastDispatchAt: { evening: '2027-06-28T01:10:00.000Z' }, lastReplyAt: {} }))
    const receivedModes = []
    const server = createServer((connection) => {
      connection.on('data', (mode) => {
        receivedModes.push(String(mode))
        connection.end('accepted\n')
      })
    })
    await listenOnUnixSocket(server, socketPath)
    const environment = { ...process.env, GLISSA_RUNTIME_DIR: temporaryDirectory, GLISSA_STATE_DIR: temporaryDirectory, GLISSA_LOG_FILE: logFilePath }
    try {
      assert.equal(await dispatchCommand(['evening'], { environment, profileDirectory, now: new Date('2027-06-28T18:10:00.000Z') }), 0)
      assert.deepEqual(receivedModes, ['evening\n'])
    } finally {
      await closeServer(server)
    }
  })
})

test('morning dispatch lands one hourly tick in a half-hour Kolkata zone', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    const socketPath = join(temporaryDirectory, 'dispatch.sock')
    const profileDirectory = join(temporaryDirectory, 'profile')
    const logFilePath = join(temporaryDirectory, 'glissa.jsonl')
    await mkdir(profileDirectory)
    await writeFile(join(profileDirectory, 'travel.md'), '- Time zone from 2027-06-27: Asia/Kolkata (stated 2027-06-26)\n')
    const receivedModes = []
    const server = createServer((connection) => {
      connection.on('data', (mode) => {
        receivedModes.push(String(mode))
        connection.end('accepted\n')
      })
    })
    await listenOnUnixSocket(server, socketPath)
    const environment = { ...process.env, GLISSA_RUNTIME_DIR: temporaryDirectory, GLISSA_STATE_DIR: temporaryDirectory, GLISSA_LOG_FILE: logFilePath }
    try {
      assert.equal(await dispatchCommand(['morning'], { environment, profileDirectory, now: new Date('2027-06-28T02:10:00.000Z') }), 0)
      assert.equal(await dispatchCommand(['morning'], { environment, profileDirectory, now: new Date('2027-06-28T01:10:00.000Z') }), 0)
      assert.deepEqual(receivedModes, ['morning\n'])
    } finally {
      await closeServer(server)
    }
  })
})

test('evening dispatch skips a second brief on the same Chicago date after a Lisbon line expires', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    const socketPath = join(temporaryDirectory, 'dispatch.sock')
    const profileDirectory = join(temporaryDirectory, 'profile')
    const logFilePath = join(temporaryDirectory, 'glissa.jsonl')
    const serveStateFilePath = join(temporaryDirectory, 'serve-state.json')
    await mkdir(profileDirectory)
    await writeFile(join(profileDirectory, 'travel.md'), '- Time zone from 2027-07-01: Europe/Lisbon (stated 2027-06-28, until 2027-07-09)\n')
    const firstEveningDispatchAt = new Date('2027-07-09T19:10:00.000Z')
    const receivedModes = []
    const server = createServer((connection) => {
      connection.on('data', async (mode) => {
        receivedModes.push(String(mode))
        await writeFile(serveStateFilePath, JSON.stringify({ lastDispatchAt: { evening: firstEveningDispatchAt.toISOString() }, lastReplyAt: {} }))
        connection.end('accepted\n')
      })
    })
    await listenOnUnixSocket(server, socketPath)
    const environment = { ...process.env, GLISSA_RUNTIME_DIR: temporaryDirectory, GLISSA_STATE_DIR: temporaryDirectory, GLISSA_LOG_FILE: logFilePath }
    try {
      assert.equal(await dispatchCommand(['evening'], { environment, profileDirectory, now: firstEveningDispatchAt }), 0)
      assert.equal(await dispatchCommand(['evening'], { environment, profileDirectory, now: new Date('2027-07-10T01:10:00.000Z') }), 0)
      assert.deepEqual(receivedModes, ['evening\n'])
    } finally {
      await closeServer(server)
    }
  })
})

test('evening dispatch still sends when serve state is missing or unreadable', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    const socketPath = join(temporaryDirectory, 'dispatch.sock')
    const profileDirectory = join(temporaryDirectory, 'profile')
    const logFilePath = join(temporaryDirectory, 'glissa.jsonl')
    const missingStateDirectory = join(temporaryDirectory, 'missing-state')
    const unreadableStateDirectory = join(temporaryDirectory, 'unreadable-state')
    await mkdir(profileDirectory)
    await mkdir(unreadableStateDirectory)
    await writeFile(join(unreadableStateDirectory, 'serve-state.json'), '{not json')
    const receivedModes = []
    const server = createServer((connection) => {
      connection.on('data', (mode) => {
        receivedModes.push(String(mode))
        connection.end('accepted\n')
      })
    })
    await listenOnUnixSocket(server, socketPath)
    const chicagoEveningInWindow = new Date('2027-07-10T01:10:00.000Z')
    try {
      for (const stateDirectory of [missingStateDirectory, unreadableStateDirectory]) {
        const environment = { ...process.env, GLISSA_RUNTIME_DIR: temporaryDirectory, GLISSA_STATE_DIR: stateDirectory, GLISSA_LOG_FILE: logFilePath }
        assert.equal(await dispatchCommand(['evening'], { environment, profileDirectory, now: chicagoEveningInWindow }), 0)
      }
      assert.deepEqual(receivedModes, ['evening\n', 'evening\n'])
    } finally {
      await closeServer(server)
    }
  })
})

test('a rejected answer exits four', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    const socketPath = join(temporaryDirectory, 'dispatch.sock')
    const logFilePath = join(temporaryDirectory, 'glissa.jsonl')
    const server = createServer((connection) => {
      connection.on('data', () => connection.end('rejected unknown mode\n'))
    })
    await listenOnUnixSocket(server, socketPath)
    const dispatchResult = await runDispatch(temporaryDirectory, logFilePath, 'bogus')
    assert.equal(dispatchResult.exitCode, 4)
    assert.deepEqual((await readLoggedEvents(logFilePath)).map(({ component, event, mode, reason, answer }) => ({ component, event, mode, reason, answer })), [
      { component: 'dispatch', event: 'failed', mode: 'bogus', reason: 'unknown mode', answer: 'rejected' },
    ])
    await closeServer(server)
  })
})

test('a server that closes without an answer exits three', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    const socketPath = join(temporaryDirectory, 'dispatch.sock')
    const logFilePath = join(temporaryDirectory, 'glissa.jsonl')
    const server = createServer((connection) => {
      connection.on('data', () => connection.end())
    })
    await listenOnUnixSocket(server, socketPath)
    const dispatchResult = await runDispatch(temporaryDirectory, logFilePath, 'watch')
    assert.equal(dispatchResult.exitCode, 3)
    assert.deepEqual((await readLoggedEvents(logFilePath)).map(({ component, event, mode, reason }) => ({ component, event, mode, reason })), [
      { component: 'dispatch', event: 'failed', mode: 'watch', reason: 'no answer' },
    ])
    await closeServer(server)
  })
})

test('dispatch and serve agree on the accepted, already queued, and rejected answers', async () => {
  await withServeFixture(async (fixture) => {
    const supervisor = fixture.startServe({ GLISSA_TEST_EMIT_RESULT: '0', GLISSA_IDLE_WAIT_SECONDS: '0.1' })
    await fixture.waitForLogEvent(({ event }) => event === 'poller_ready', 'poller readiness')
    const dispatchLogFilePath = join(fixture.temporaryDirectory, 'dispatch.jsonl')
    assert.equal((await runDispatch(fixture.runtimeDirectory, dispatchLogFilePath, 'watch')).exitCode, 0)
    assert.equal((await runDispatch(fixture.runtimeDirectory, dispatchLogFilePath, 'watch')).exitCode, 0)
    assert.equal((await runDispatch(fixture.runtimeDirectory, dispatchLogFilePath, 'bogus')).exitCode, 4)
    assert.deepEqual((await readLoggedEvents(dispatchLogFilePath)).map(({ event, mode, answer, reason = null }) => ({ event, mode, answer, reason })), [
      { event: 'sent', mode: 'watch', answer: 'accepted', reason: null },
      { event: 'sent', mode: 'watch', answer: 'already queued', reason: null },
      { event: 'failed', mode: 'bogus', answer: 'rejected', reason: 'unknown mode' },
    ])
    await waitForCondition(async () => (await fixture.readCapturedLines()).length === 1, 'the dispatched mode line')
    await fixture.stopServe(supervisor)
  })
})

test('dispatch without a configured runtime directory fails without connecting', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    const logFilePath = join(temporaryDirectory, 'glissa.jsonl')
    const dispatchResult = await captureTestCommand(process.execPath, [dispatchScriptPath, 'watch'], {
      env: { ...process.env, GLISSA_RUNTIME_DIR: '', XDG_RUNTIME_DIR: '', GLISSA_LOG_FILE: logFilePath },
    })
    assert.equal(dispatchResult.exitCode, 3)
    assert.deepEqual((await readLoggedEvents(logFilePath)).map(({ event, mode, reason }) => ({ event, mode, reason })), [
      { event: 'failed', mode: 'watch', reason: 'no runtime directory' },
    ])
  })
})
