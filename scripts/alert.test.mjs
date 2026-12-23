import assert from 'node:assert/strict'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import test from 'node:test'
import { readLoggedEvents, readOptionalLines } from './file-test-helpers.mjs'
import { withTemporaryDirectory } from './fixture-test-helpers.mjs'
import { captureTestCommand } from './process-test-helpers.mjs'

const alertScriptPath = fileURLToPath(new URL('./alert.sh', import.meta.url))
const allowedChatId = '987654321'

async function withAlertFixture(testFunction) {
  return withTemporaryDirectory('glissa-alert-', async (temporaryDirectory) => {
    const channelDirectory = join(temporaryDirectory, 'telegram')
    const shimDirectory = join(temporaryDirectory, 'bin')
    const logFilePath = join(temporaryDirectory, 'glissa.jsonl')
    const commandLogPath = join(temporaryDirectory, 'commands.log')
    await mkdir(channelDirectory, { recursive: true })
    await mkdir(shimDirectory)
    await writeFile(join(channelDirectory, 'access.json'), JSON.stringify({ policy: 'allowlist', allowFrom: [allowedChatId] }))
    await writeFile(join(shimDirectory, 'journalctl'), `#!/usr/bin/env bash
printf 'journalctl %s\n' "$*" >> "$ALERT_TEST_COMMAND_LOG"
printf '%s\n' "\${ALERT_TEST_JOURNAL_LINE:-fixture journal line}"
`)
    await writeFile(join(shimDirectory, 'curl'), `#!/usr/bin/env bash
[ -n "\${ALERT_TEST_IS_OFFLINE:-}" ] && exit 7
printf 'sent %s\n' "$(tail -n 1)" >> "$ALERT_TEST_COMMAND_LOG"
printf '200'
`)
    await chmod(join(shimDirectory, 'journalctl'), 0o755)
    await chmod(join(shimDirectory, 'curl'), 0o755)
    await testFunction({ channelDirectory, shimDirectory, logFilePath, commandLogPath, stateDirectory: join(temporaryDirectory, 'state') })
  })
}

async function runAlertScript(
  { channelDirectory, shimDirectory, logFilePath, commandLogPath, stateDirectory },
  alertArguments,
  environmentOverrides = {},
) {
  const alertEnvironment = {
    ...process.env,
    PATH: `${shimDirectory}:${process.env.PATH}`,
    TELEGRAM_CHANNEL_DIR: channelDirectory,
    GLISSA_LOG_FILE: logFilePath,
    GLISSA_STATE_DIR: stateDirectory,
    ALERT_TEST_COMMAND_LOG: commandLogPath,
  }
  delete alertEnvironment.MONITOR_INVOCATION_ID
  delete alertEnvironment.MONITOR_UNIT
  return captureTestCommand('bash', [alertScriptPath, ...alertArguments], {
    env: { ...alertEnvironment, ...environmentOverrides },
  })
}

test('dry run resolves the allowed chat id from the channel directory without sending', async () => {
  await withAlertFixture(async (fixture) => {
    await writeFile(join(fixture.channelDirectory, '.env'), 'TELEGRAM_BOT_TOKEN=123456:fake-token\n')
    const alertResult = await runAlertScript(fixture, ['tasks', '--dry-run'])
    assert.equal(alertResult.exitCode, 0)
    assert.match(alertResult.stdout, new RegExp(`^chat_id ${allowedChatId}$`, 'm'))
    assert.match(alertResult.stdout, /^target https:\/\/api\.telegram\.org\/bot<token>\/sendMessage$/m)
    assert.doesNotMatch(alertResult.stdout, /fake-token/)
    assert.match(alertResult.stdout, /could not complete the tasks run/)
    assert.deepEqual(await readOptionalLines(fixture.commandLogPath), [
      'journalctl --user -u glissa-dispatch@tasks.service -n 20 -o cat --since -1h',
    ])
  })
})

test('a health alert names the health instance and reads the overridden unit journal', async () => {
  await withAlertFixture(async (fixture) => {
    await writeFile(join(fixture.channelDirectory, '.env'), 'TELEGRAM_BOT_TOKEN=123456:fake-token\n')
    const alertResult = await runAlertScript(fixture, ['health', '--dry-run'], { MONITOR_UNIT: 'glissa-health.service' })
    assert.equal(alertResult.exitCode, 0)
    assert.match(alertResult.stdout, /could not complete the health run/)
    assert.deepEqual(await readOptionalLines(fixture.commandLogPath), [
      'journalctl --user -u glissa-health.service -n 20 -o cat --since -1h',
    ])
  })
})

test('a missing bot token exits one and logs a failed alert carrying only the reason', async () => {
  await withAlertFixture(async (fixture) => {
    const alertResult = await runAlertScript(fixture, ['tasks', '--dry-run'])
    assert.equal(alertResult.exitCode, 1)
    assert.match(alertResult.stderr, /no telegram bot token/)
    const loggedEvents = await readLoggedEvents(fixture.logFilePath)
    assert.deepEqual(loggedEvents.map(({ component, event, instance, reason }) => ({ component, event, instance, reason })), [
      { component: 'alert', event: 'failed', instance: 'tasks', reason: 'no bot token' },
    ])
  })
})

test('a missing allowed sender exits one before any token read', async () => {
  await withAlertFixture(async (fixture) => {
    await writeFile(join(fixture.channelDirectory, 'access.json'), JSON.stringify({ policy: 'allowlist', allowFrom: [] }))
    const alertResult = await runAlertScript(fixture, ['tasks', '--dry-run'])
    assert.equal(alertResult.exitCode, 1)
    const [loggedEvent] = await readLoggedEvents(fixture.logFilePath)
    assert.equal(loggedEvent.event, 'failed')
    assert.equal(loggedEvent.reason, 'no allowed sender')
  })
})

test('each health failure is sent once an hour, whatever else fails beside it, and again only after a failed send', async () => {
  await withAlertFixture(async (fixture) => {
    await writeFile(join(fixture.channelDirectory, '.env'), 'TELEGRAM_BOT_TOKEN=fixture-token\n')
    const journalLines = [
      'health: glissa-watch.timer has no next elapse (timer active, glissa-dispatch@watch.service activating for 6m)',
      'health: glissa-watch.timer has no next elapse (timer active, glissa-dispatch@watch.service activating for 16m)',
      'health: Missed what you sent up to 9:05 am America/Denver, resend it',
      'health: dispatch socket absent; Missed what you sent up to 9:05 am America/Denver, resend it',
      'health: Missed what you sent up to 9:05 am America/Denver, resend it',
    ]
    const offlineResult = await runAlertScript(fixture, ['health'], { ALERT_TEST_JOURNAL_LINE: journalLines[0], ALERT_TEST_IS_OFFLINE: '1' })
    assert.equal(offlineResult.exitCode, 1)
    for (const journalLine of journalLines) {
      const alertResult = await runAlertScript(fixture, ['health'], { ALERT_TEST_JOURNAL_LINE: journalLine })
      assert.equal(alertResult.exitCode, 0, alertResult.stderr)
    }
    const commandLines = (await readFile(fixture.commandLogPath, 'utf8')).split('\n')
    assert.deepEqual(commandLines.filter((commandLine) => commandLine.startsWith('sent ')), [
      'sent glissa-watch.timer has no next elapse (timer active, glissa-dispatch@watch.service activating for 6m)',
      'sent Missed what you sent up to 9:05 am America/Denver, resend it',
      'sent dispatch socket absent',
    ])
  })
})
