import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { readLoggedEvents } from './file-test-helpers.mjs'
import { withTemporaryDirectory } from './fixture-test-helpers.mjs'
import { captureTestCommand } from './process-test-helpers.mjs'
import { closeServer, listenOnUnixSocket, withServeFixture } from './serve-test-helpers.mjs'

const dispatchScriptPath = fileURLToPath(new URL('./dispatch.mjs', import.meta.url))
const exampleConfigPath = fileURLToPath(new URL('../config.example.json', import.meta.url))

test('dream runs a hardened separate Opus session, protects custom money dirs, strips runtime socket env, and alerts on post-mutation refusals', async () => {
  await withTemporaryDirectory('glissa-dispatch-dream-', async (temporaryDirectory) => {
    const socketPath = join(temporaryDirectory, 'dispatch.sock')
    const logFilePath = join(temporaryDirectory, 'glissa.jsonl')
    const stateDirectory = join(temporaryDirectory, 'custom-state')
    const stateFilePath = join(stateDirectory, 'serve-state.json')
    const tasksFilePath = join(temporaryDirectory, 'tasks.json')
    const dreamReportPath = join(temporaryDirectory, 'context', 'dream.md')
    const claudeCommandPath = join(temporaryDirectory, 'claude.sh')
    const claudeRunsPath = join(temporaryDirectory, 'claude-runs.log')
    await mkdir(stateDirectory, { recursive: true })
    await mkdir(join(temporaryDirectory, 'context'), { recursive: true })
    await mkdir(join(temporaryDirectory, 'memory', 'profile'), { recursive: true })
    await writeFile(tasksFilePath, JSON.stringify({ tasks: [] }))
    await writeFile(dreamReportPath, '# Dream report 2026-12-26\n')
    const config = JSON.parse(await readFile(exampleConfigPath, 'utf8'))
    await writeFile(join(temporaryDirectory, 'config.json'), JSON.stringify({ ...config, modules: ['content', 'posthog', 'wallet'] }))
    await writeFile(
      claudeCommandPath,
      `#!/bin/sh\necho "$GLISSA_RUNTIME_SESSION $CLAUDE_CODE_DISABLE_AUTO_MEMORY $GLISSA_DREAM_SESSION \${GLISSA_RUNTIME_DIR:-unset} \${XDG_RUNTIME_DIR:-unset} $*" >> ${claudeRunsPath}\necho '{"is_error":false,"num_turns":4,"total_cost_usd":0.05,"result":"ok"}'\n`,
      { mode: 0o755 },
    )
    let connectionCount = 0
    const server = createServer(() => { connectionCount += 1 })
    await listenOnUnixSocket(server, socketPath)
    const baseEnvironment = {
      ...process.env,
      GLISSA_CONFIG_DIR: temporaryDirectory,
      GLISSA_DATA_DIR: temporaryDirectory,
      GLISSA_STATE_DIR: stateDirectory,
      GLISSA_RUNTIME_DIR: temporaryDirectory,
      XDG_RUNTIME_DIR: temporaryDirectory,
      GLISSA_LOG_FILE: logFilePath,
      GLISSA_TASKS_FILE: tasksFilePath,
      GLISSA_CLAUDE_COMMAND: claudeCommandPath,
    }
    const dispatchMode = (mode, extraEnvironment = {}) => captureTestCommand(process.execPath, [dispatchScriptPath, mode], {
      env: { ...baseEnvironment, ...extraEnvironment },
    })
    try {
      await writeFile(stateFilePath, JSON.stringify({ hold: { until: new Date(Date.now() + 3_600_000).toISOString(), reason: 'rate limit', isAlerted: true } }))
      assert.equal((await dispatchMode('dream')).exitCode, 0)
      assert.equal(await readFile(claudeRunsPath, 'utf8').catch(() => ''), '')

      await writeFile(stateFilePath, JSON.stringify({ hold: null }))
      assert.equal((await dispatchMode('dream')).exitCode, 0)
      const [dreamArguments] = (await readFile(claudeRunsPath, 'utf8')).split('\n')
      assert.match(dreamArguments, /^1 1 1 unset unset -p \/glissa:dream .*--model opus --fallback-model sonnet /)
      assert.doesNotMatch(dreamArguments, /--strict-mcp-config/)
      const dreamSettings = JSON.parse(await readFile(join(temporaryDirectory, 'launch', 'dream-settings.json'), 'utf8'))
      assert.equal(Object.hasOwn(dreamSettings, 'enabledPlugins'), false)
      assert.deepEqual(dreamSettings.permissions.allow, [
        'Bash(node scripts/tasks.mjs *)',
        'Bash(node scripts/profile.mjs archive --stdin*)',
      ])
      assert.deepEqual(dreamSettings.sandbox.excludedCommands, [])
      assert.deepEqual(dreamSettings.sandbox.network.allowedDomains, [])
      const customMoneyDirectory = join(stateDirectory, 'money')
      assert.ok(dreamSettings.sandbox.filesystem.denyRead.includes(customMoneyDirectory))
      assert.ok(dreamSettings.permissions.deny.includes(`Read(${customMoneyDirectory}/**)`))
      assert.ok(dreamSettings.permissions.deny.includes('WebFetch'))
      assert.ok(dreamSettings.permissions.deny.includes('WebSearch'))
      assert.ok(dreamSettings.permissions.deny.includes('Agent'))
      assert.ok(dreamSettings.permissions.deny.includes('Read(context/chat/**)'))
      assert.deepEqual(Object.keys(JSON.parse(await readFile(join(temporaryDirectory, 'launch', 'dream-mcp.json'), 'utf8')).mcpServers), ['gog_personal', 'gog_side_project', 'buffer'])

      await writeFile(join(temporaryDirectory, 'config.json'), JSON.stringify({ ...config, modules: [] }))
      assert.equal((await dispatchMode('dream')).exitCode, 0)
      assert.deepEqual(Object.keys(JSON.parse(await readFile(join(temporaryDirectory, 'launch', 'dream-mcp.json'), 'utf8')).mcpServers), ['gog_personal', 'gog_side_project'])

      await writeFile(claudeCommandPath, `#!/bin/sh\necho '{"is_error":true,"result":"Claude AI usage limit reached|1767225600"}'\nexit 1\n`, { mode: 0o755 })
      assert.equal((await dispatchMode('dream')).exitCode, 0)

      await writeFile(
        claudeCommandPath,
        `#!/bin/sh\necho '{"tasks":[{"id":"abcd","status":"done"}]}' > ${tasksFilePath}\necho '{"is_error":true,"num_turns":5,"result":"Claude AI usage limit reached|1767225600"}'\nexit 1\n`,
        { mode: 0o755 },
      )
      assert.equal((await dispatchMode('dream')).exitCode, 3)

      await writeFile(
        claudeCommandPath,
        `#!/bin/sh\necho '{"tasks":[{"id":"efgh","status":"done"}]}' > ${tasksFilePath}\necho '# Dream report 2026-12-27' > ${dreamReportPath}\necho '{"is_error":true,"num_turns":5,"result":"Claude AI usage limit reached|1767225600"}'\nexit 1\n`,
        { mode: 0o755 },
      )
      assert.equal((await dispatchMode('dream')).exitCode, 0)

      await writeFile(claudeCommandPath, `#!/bin/sh\necho '{"is_error":true,"result":"unexpected crash"}'\nexit 1\n`, { mode: 0o755 })
      assert.equal((await dispatchMode('dream')).exitCode, 3)

      assert.equal((await dispatchMode('flights', { GLISSA_RUNTIME_SESSION: '1' })).exitCode, 2)
      assert.equal((await dispatchMode('watch', { GLISSA_DREAM_SESSION: '1' })).exitCode, 2)
      assert.equal((await dispatchMode('dream', { GLISSA_DREAM_SESSION: '1' })).exitCode, 2)
      assert.equal(connectionCount, 0)

      const loggedEvents = (await readLoggedEvents(logFilePath)).map(({ event, mode, reason = null }) => ({ event, mode, reason }))
      assert.deepEqual(loggedEvents, [
        { event: 'skipped', mode: 'dream', reason: 'held' },
        { event: 'dream_ran', mode: 'dream', reason: null },
        { event: 'dream_ran', mode: 'dream', reason: null },
        { event: 'dream_refused', mode: 'dream', reason: 'Claude AI usage limit reached|1767225600' },
        { event: 'failed', mode: 'dream', reason: 'partial dream refused before report: Claude AI usage limit reached|1767225600' },
        { event: 'dream_refused', mode: 'dream', reason: 'Claude AI usage limit reached|1767225600' },
        { event: 'failed', mode: 'dream', reason: 'unexpected crash' },
        { event: 'failed', mode: 'flights', reason: 'nested runtime session' },
        { event: 'failed', mode: 'watch', reason: 'nested runtime session' },
        { event: 'failed', mode: 'dream', reason: 'nested runtime session' },
      ])
    } finally {
      await closeServer(server)
    }
  })
})

test('serve rejects dream over dispatch.sock so dream cannot run inside the live Telegram session', async () => {
  await withServeFixture(async (fixture) => {
    const supervisor = fixture.startServe({ GLISSA_TEST_EMIT_RESULT: '0', GLISSA_IDLE_WAIT_SECONDS: '0.1' })
    await fixture.waitForLogEvent(({ event }) => event === 'poller_ready', 'poller readiness')
    const socketAnswer = await new Promise((resolveAnswer, rejectAnswer) => {
      const connection = createConnection(fixture.socketPath)
      let received = ''
      connection.on('connect', () => connection.write('dream\n'))
      connection.on('data', (chunk) => { received += String(chunk) })
      connection.on('end', () => resolveAnswer(received.trim()))
      connection.on('error', rejectAnswer)
    })
    assert.equal(socketAnswer, 'rejected unknown mode')
    assert.deepEqual(await fixture.readCapturedLines(), [])
    await fixture.stopServe(supervisor)
  })
})
