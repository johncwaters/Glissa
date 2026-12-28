import assert from 'node:assert/strict'
import { mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { runDispatch as dispatchCommand } from './dispatch.mjs'
import { readLoggedEvents } from './file-test-helpers.mjs'
import { createConfigDirectoryWithHomeTimeZone, createTemporaryDirectoryRemovedAfterTest, setTestEnvironment, withTemporaryDirectory } from './fixture-test-helpers.mjs'
import { captureTestCommand } from './process-test-helpers.mjs'
import { closeServer, listenOnUnixSocket, waitForCondition, withServeFixture } from './serve-test-helpers.mjs'

const restoreTestEnvironment = setTestEnvironment({
  GLISSA_CONFIG_DIR: createConfigDirectoryWithHomeTimeZone('America/Chicago'),
  GLISSA_LOG_FILE: join(createTemporaryDirectoryRemovedAfterTest('glissa-dispatch-log-'), 'glissa.jsonl'),
  GLISSA_CLAUDE_COMMAND: '/bin/false',
})
after(restoreTestEnvironment)

const dispatchScriptPath = fileURLToPath(new URL('./dispatch.mjs', import.meta.url))

function runDispatch(runtimeDirectory, logFilePath, ...argumentsToPass) {
  return captureTestCommand(process.execPath, [dispatchScriptPath, ...argumentsToPass], {
    env: { ...process.env, GLISSA_RUNTIME_DIR: runtimeDirectory, GLISSA_LOG_FILE: logFilePath },
  })
}

test('tasks with nothing due but a decision exits zero without contacting the socket', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    const socketPath = join(temporaryDirectory, 'dispatch.sock')
    const logFilePath = join(temporaryDirectory, 'glissa.jsonl')
    const taskFilePath = join(temporaryDirectory, 'tasks.json')
    let connectionCount = 0
    await writeFile(taskFilePath, JSON.stringify({ tasks: [{ id: 'efgh', kind: 'todo', status: 'open', due: '2026-01-01T00:00:00.000Z', notifiedAt: null }] }))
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
    await writeFile(taskFilePath, JSON.stringify({ tasks: [{ id: 'abcd', kind: 'reminder', status: 'open', due: '2026-01-01T00:00:00.000Z', notifiedAt: null }] }))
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

test('a watch tick runs the separate mail run only for new mail or a task closed after the situation file was written, wakes the session only for a tracked flight change, and advances only accounts whose search came back empty', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    const socketPath = join(temporaryDirectory, 'dispatch.sock')
    const watchStateFilePath = join(temporaryDirectory, 'watch-state.json')
    const mailSearchCommandPath = join(temporaryDirectory, 'mail-search.sh')
    const travelCommandPath = join(temporaryDirectory, 'travel.sh')
    const claudeCommandPath = join(temporaryDirectory, 'claude.sh')
    const claudeRunsPath = join(temporaryDirectory, 'claude-runs.log')
    await writeFile(claudeCommandPath, `#!/bin/sh\necho "$GLISSA_RUNTIME_SESSION $CLAUDE_CODE_DISABLE_AUTO_MEMORY \${GLISSA_DREAM_SESSION:-unset} \${GLISSA_RUNTIME_DIR:-unset} \${XDG_RUNTIME_DIR:-unset} $*" >> ${claudeRunsPath}\necho '{"is_error":false,"num_turns":3,"total_cost_usd":0.01,"result":"ok"}'\n`, { mode: 0o755 })
    const countClaudeRuns = async () => (await readFile(claudeRunsPath, 'utf8').catch(() => '')).split('\n').filter(Boolean).length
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
    const dispatchedModeLines = []
    const server = createServer((connection) => {
      connectionCount += 1
      connection.on('data', (chunk) => {
        dispatchedModeLines.push(String(chunk))
        connection.end('accepted\n')
      })
    })
    await listenOnUnixSocket(server, socketPath)
    const dispatchWatch = () => captureTestCommand(process.execPath, [dispatchScriptPath, 'watch'], {
      env: {
        ...process.env, GLISSA_CONFIG_DIR: temporaryDirectory, GLISSA_RUNTIME_DIR: temporaryDirectory, GLISSA_LOG_FILE: join(temporaryDirectory, 'glissa.jsonl'),
        GLISSA_WATCH_STATE_FILE: watchStateFilePath, GLISSA_MAIL_SEARCH_COMMAND: mailSearchCommandPath, GLISSA_TRAVEL_COMMAND: travelCommandPath,
        GLISSA_DATA_DIR: temporaryDirectory, GLISSA_TASKS_FILE: taskFilePath, GLISSA_PROFILE_DIR: profileDirectory, GLISSA_CLAUDE_COMMAND: claudeCommandPath,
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
      assert.equal(await countClaudeRuns(), 1)
      await rm(claudeRunsPath)
      await rm(join(profileDirectory, 'briefs.md'))

      await writeWatchState()
      await writeMailSearchAnswers({ personal: "echo '[]'", 'side-project': "echo '[{\"id\":\"thread\"}]'" })
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(await countClaudeRuns(), 1)
      const [separateRunArguments] = (await readFile(claudeRunsPath, 'utf8')).split('\n')
      assert.match(separateRunArguments, /^1 1 unset unset unset -p \/glissa:mail-watch .*--model sonnet .*--strict-mcp-config /)
      assert.equal(Object.hasOwn(JSON.parse(await readFile(join(temporaryDirectory, 'launch', 'watch-settings.json'), 'utf8')), 'enabledPlugins'), false)
      assert.deepEqual(Object.keys(JSON.parse(await readFile(join(temporaryDirectory, 'launch', 'watch-mcp.json'), 'utf8')).mcpServers), ['gog_personal', 'gog_side_project'])
      assert.equal(connectionCount, 0)
      const newMailCheckedAtByAccount = await readCheckedAtByAccount()
      assert.ok(newMailCheckedAtByAccount.personal > cursorCheckedAt)
      assert.equal(newMailCheckedAtByAccount['side-project'], cursorCheckedAt)

      await writeWatchState()
      await writeMailSearchAnswers({ personal: "echo '[]'", 'side-project': 'exit 4' })
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(await countClaudeRuns(), 1)
      assert.equal((await readCheckedAtByAccount())['side-project'], cursorCheckedAt)
      assert.ok((await readLoggedEvents(join(temporaryDirectory, 'glissa.jsonl'))).some(({ event, account }) => event === 'watch_check_failed' && account === 'side-project'))

      await writeMailSearchAnswers({ personal: "echo '[]'", 'side-project': "echo '[]'" })
      const remindedTask = { id: 'abcd', title: 'Call the bank', kind: 'todo', status: 'open', due: null, source: null, notes: '', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: new Date().toISOString(), notifiedAt: new Date().toISOString(), checkedInAt: null, doneAt: null }
      await writeFile(taskFilePath, JSON.stringify({ tasks: [remindedTask] }))
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(await countClaudeRuns(), 1)
      await writeFile(taskFilePath, JSON.stringify({ tasks: [{ ...remindedTask, status: 'done', doneAt: new Date().toISOString() }] }))
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(await countClaudeRuns(), 2)

      await writeFile(situationFilePath, '')
      const departsAt = new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d+Z$/, 'Z')
      const writeFlightStatus = (fields) => writeFile(travelCommandPath, `#!/bin/sh\ncat > /dev/null\necho '${JSON.stringify({ flights: [{ flight: 'DAL1234', scheduled_out: departsAt, ...fields }] })}'\n`, { mode: 0o755 })
      const readWatchFile = async () => JSON.parse(await readFile(watchStateFilePath, 'utf8'))
      await writeFile(watchStateFilePath, JSON.stringify({ ...(await readWatchFile()), flights: [{ flight: 'DAL1234', departsAt, reported: null }] }))
      const writeDelayedBy = (delayMinutes) => writeFlightStatus({ status: 'Scheduled', estimated_out: new Date(Date.parse(departsAt) + delayMinutes * 60_000).toISOString(), gate_origin: 'B4', cancelled: false })
      await writeDelayedBy(20)
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(connectionCount, 0)
      await writeDelayedBy(40)
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(connectionCount, 1)
      assert.deepEqual((await readWatchFile()).pendingFlightChanges.map(({ changes }) => changes), [['delayed']])
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(connectionCount, 2)
      const runWatchScript = (commandArguments, standardInputText) => captureTestCommand(process.execPath, [new URL('./watch.mjs', import.meta.url).pathname, ...commandArguments], { env: { ...process.env, GLISSA_WATCH_STATE_FILE: watchStateFilePath } }, standardInputText)
      const [delayChange] = JSON.parse((await runWatchScript(['flight-changes'])).stdout).changes
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(connectionCount, 3)
      await writeFlightStatus({ status: 'Cancelled', estimated_out: departsAt, cancelled: true })
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(connectionCount, 4)
      const tellChange = ({ flight, departsAt: changedFlightDepartsAt, detectedAt }) => runWatchScript(['flight-told', '--stdin'], JSON.stringify({ flight, departsAt: changedFlightDepartsAt, detectedAt }))
      assert.equal((await tellChange(delayChange)).exitCode, 0)
      const [cancellationChange, ...otherChanges] = (await readWatchFile()).pendingFlightChanges
      assert.ok(cancellationChange.changes.includes('cancelled'))
      assert.deepEqual(otherChanges, [])
      assert.equal((await tellChange(cancellationChange)).exitCode, 0)
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(connectionCount, 4)
      await writeFlightStatus({ status: 'Arrived / Gate Arrival', cancelled: false })
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.equal(connectionCount, 4)
      assert.equal((await readWatchFile()).flights, undefined)
      assert.equal(await countClaudeRuns(), 2)
      assert.ok(dispatchedModeLines.every((modeLine) => modeLine === 'flights\n'))

      await writeWatchState()
      await writeMailSearchAnswers({ personal: "echo '[]'", 'side-project': "echo '[{\"id\":\"thread\"}]'" })
      await writeFile(claudeCommandPath, `#!/bin/sh\necho '{"is_error":true,"result":"Claude AI usage limit reached|1767225600"}'\nexit 1\n`, { mode: 0o755 })
      assert.equal((await dispatchWatch()).exitCode, 0)
      assert.ok((await readLoggedEvents(join(temporaryDirectory, 'glissa.jsonl'))).some(({ event, reason }) => event === 'watch_refused' && reason.startsWith('Claude AI usage limit reached')))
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
    const dispatchResult = await runDispatch(temporaryDirectory, logFilePath, 'flights')
    assert.equal(dispatchResult.exitCode, 0)
    await waitForCondition(() => capturedTokenText === 'flights\n', 'the dispatched mode line')
    assert.deepEqual((await readLoggedEvents(logFilePath)).map(({ component, event, mode, answer }) => ({ component, event, mode, answer })), [
      { component: 'dispatch', event: 'sent', mode: 'flights', answer: 'accepted' },
    ])
    await closeServer(server)
  })
})

test('the money check reaches the session only with the wallet module on and a message due', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    let connectionCount = 0
    const server = createServer((connection) => {
      connectionCount += 1
      connection.on('data', () => connection.end('accepted\n'))
    })
    await listenOnUnixSocket(server, join(temporaryDirectory, 'dispatch.sock'))
    const exampleConfig = JSON.parse(await readFile(new URL('../config.example.json', import.meta.url), 'utf8'))
    const environment = { ...process.env, GLISSA_RUNTIME_DIR: temporaryDirectory, GLISSA_STATE_DIR: temporaryDirectory, GLISSA_CONFIG_DIR: temporaryDirectory, GLISSA_DATA_DIR: temporaryDirectory }
    const dispatchMoney = async ({ modules, isDue }) => {
      await writeFile(join(temporaryDirectory, 'config.json'), JSON.stringify({ ...exampleConfig, modules }))
      assert.equal(await dispatchCommand(['money'], { environment, isMoneyDue: async () => isDue }), 0)
      return connectionCount
    }
    try {
      assert.equal(await dispatchMoney({ modules: [], isDue: true }), 0)
      assert.equal(await dispatchMoney({ modules: ['wallet'], isDue: false }), 0)
      assert.equal(await dispatchMoney({ modules: ['wallet'], isDue: true }), 1)
    } finally {
      await closeServer(server)
    }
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
    const dispatchResult = await runDispatch(temporaryDirectory, logFilePath, 'flights')
    assert.equal(dispatchResult.exitCode, 3)
    assert.deepEqual((await readLoggedEvents(logFilePath)).map(({ component, event, mode }) => ({ component, event, mode })), [
      { component: 'dispatch', event: 'failed', mode: 'flights' },
    ])
  })
})

test('a surface update goes out only in waking hours, 90 minutes apart, with something new, and never while an accepted meeting is on or about to start', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    const socketPath = join(temporaryDirectory, 'dispatch.sock')
    const profileDirectory = join(temporaryDirectory, 'profile')
    const calendarCommandPath = join(temporaryDirectory, 'calendar.sh')
    const situationFilePath = join(temporaryDirectory, 'context', 'situation.md')
    await mkdir(profileDirectory)
    await mkdir(join(temporaryDirectory, 'context'))
    await writeFile(situationFilePath, '')
    await writeFile(join(temporaryDirectory, 'tasks.json'), JSON.stringify({ tasks: [] }))
    await writeFile(join(temporaryDirectory, 'config.json'), await readFile(new URL('../config.example.json', import.meta.url), 'utf8'))
    const writeCalendarEvents = (calendarEvents) => writeFile(calendarCommandPath, `#!/bin/sh\necho '${JSON.stringify(calendarEvents)}'\n`, { mode: 0o755 })
    const writeLastSurfaceAt = (lastSurfaceAt) => writeFile(join(temporaryDirectory, 'serve-state.json'), JSON.stringify({ lastDispatchAt: { surface: lastSurfaceAt } }))
    const meetingAttendedAs = (responseStatus) => [{ start: { dateTime: '2027-06-28T10:00:00-05:00' }, end: { dateTime: '2027-06-28T11:00:00-05:00' }, attendees: [{ self: true, responseStatus }] }]
    let connectionCount = 0
    const server = createServer((connection) => {
      connectionCount += 1
      connection.on('data', () => connection.end('accepted\n'))
    })
    await listenOnUnixSocket(server, socketPath)
    const environment = {
      ...process.env, GLISSA_RUNTIME_DIR: temporaryDirectory, GLISSA_STATE_DIR: temporaryDirectory, GLISSA_CONFIG_DIR: temporaryDirectory,
      GLISSA_DATA_DIR: temporaryDirectory, GLISSA_TASKS_FILE: join(temporaryDirectory, 'tasks.json'), GLISSA_CALENDAR_COMMAND: calendarCommandPath,
    }
    const dispatchSurfaceAt = (isoTime) => dispatchCommand(['surface'], { environment, profileDirectory, now: new Date(isoTime) })
    try {
      await writeCalendarEvents([])
      assert.equal(await dispatchSurfaceAt('2027-06-28T11:30:00.000Z'), 0)
      assert.equal(connectionCount, 0)
      assert.equal(await dispatchSurfaceAt('2027-06-28T13:00:00.000Z'), 0)
      assert.equal(connectionCount, 1)

      await writeLastSurfaceAt('2027-06-28T13:00:00.000Z')
      await utimes(situationFilePath, new Date('2027-06-28T12:00:00.000Z'), new Date('2027-06-28T12:00:00.000Z'))
      assert.equal(await dispatchSurfaceAt('2027-06-28T14:00:00.000Z'), 0)
      assert.equal(await dispatchSurfaceAt('2027-06-28T15:00:00.000Z'), 0)
      assert.equal(connectionCount, 1)

      await utimes(situationFilePath, new Date('2027-06-28T14:00:00.000Z'), new Date('2027-06-28T14:00:00.000Z'))
      await writeCalendarEvents(meetingAttendedAs('accepted'))
      assert.equal(await dispatchSurfaceAt('2027-06-28T15:00:00.000Z'), 0)
      assert.equal(connectionCount, 1)
      await writeCalendarEvents([
        ...meetingAttendedAs('needsAction'),
        { start: { dateTime: '2027-06-26T16:00:00-07:00' }, end: { dateTime: '2027-06-30T11:00:00-07:00' }, summary: 'Hold: lodging' },
      ])
      assert.equal(await dispatchSurfaceAt('2027-06-28T15:00:00.000Z'), 0)
      assert.equal(connectionCount, 2)

      await writeFile(join(temporaryDirectory, 'serve-state.json'), '{not json')
      assert.equal(await dispatchSurfaceAt('2027-06-28T18:00:00.000Z'), 0)
      assert.equal(connectionCount, 2)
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
    const dispatchResult = await runDispatch(temporaryDirectory, logFilePath, 'flights')
    assert.equal(dispatchResult.exitCode, 3)
    assert.deepEqual((await readLoggedEvents(logFilePath)).map(({ component, event, mode, reason }) => ({ component, event, mode, reason })), [
      { component: 'dispatch', event: 'failed', mode: 'flights', reason: 'no answer' },
    ])
    await closeServer(server)
  })
})

test('dispatch and serve agree on the accepted, already queued, and rejected answers', async () => {
  await withServeFixture(async (fixture) => {
    const supervisor = fixture.startServe({ GLISSA_TEST_EMIT_RESULT: '0', GLISSA_IDLE_WAIT_SECONDS: '0.1' })
    await fixture.waitForLogEvent(({ event }) => event === 'poller_ready', 'poller readiness')
    const dispatchLogFilePath = join(fixture.temporaryDirectory, 'dispatch.jsonl')
    assert.equal((await runDispatch(fixture.runtimeDirectory, dispatchLogFilePath, 'flights')).exitCode, 0)
    assert.equal((await runDispatch(fixture.runtimeDirectory, dispatchLogFilePath, 'flights')).exitCode, 0)
    assert.equal((await runDispatch(fixture.runtimeDirectory, dispatchLogFilePath, 'bogus')).exitCode, 4)
    assert.deepEqual((await readLoggedEvents(dispatchLogFilePath)).map(({ event, mode, answer, reason = null }) => ({ event, mode, answer, reason })), [
      { event: 'sent', mode: 'flights', answer: 'accepted', reason: null },
      { event: 'sent', mode: 'flights', answer: 'already queued', reason: null },
      { event: 'failed', mode: 'bogus', answer: 'rejected', reason: 'unknown mode' },
    ])
    await waitForCondition(async () => (await fixture.readCapturedLines()).length === 1, 'the dispatched mode line')
    await fixture.stopServe(supervisor)
  })
})

test('dispatch without a configured runtime directory fails without connecting', async () => {
  await withTemporaryDirectory('glissa-dispatch-', async (temporaryDirectory) => {
    const logFilePath = join(temporaryDirectory, 'glissa.jsonl')
    const dispatchResult = await captureTestCommand(process.execPath, [dispatchScriptPath, 'flights'], {
      env: { ...process.env, GLISSA_RUNTIME_DIR: '', XDG_RUNTIME_DIR: '', GLISSA_LOG_FILE: logFilePath },
    })
    assert.equal(dispatchResult.exitCode, 3)
    assert.deepEqual((await readLoggedEvents(logFilePath)).map(({ event, mode, reason }) => ({ event, mode, reason })), [
      { event: 'failed', mode: 'flights', reason: 'no runtime directory' },
    ])
  })
})
