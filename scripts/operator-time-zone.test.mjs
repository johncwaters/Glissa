import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createConfigDirectoryWithHomeTimeZone, setTestEnvironment, withTemporaryDirectory } from './fixture-test-helpers.mjs'
import { captureTestCommand } from './process-test-helpers.mjs'
import { formatUtcOffset, getLocalDateAndMinutes } from '../lib/time-zone.mjs'
import { resolveOperatorTimeZone, runOperatorTimeZone } from './operator-time-zone.mjs'

const timeZoneScriptPath = fileURLToPath(new URL('./operator-time-zone.mjs', import.meta.url))
const homeTimeZone = 'America/Chicago'

const machineTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
const configDirectory = createConfigDirectoryWithHomeTimeZone(homeTimeZone)

async function withProfileDirectory(testFunction, environmentOverrides = { GLISSA_CONFIG_DIR: configDirectory }) {
  const restoreEnvironment = setTestEnvironment(environmentOverrides)
  try {
    await withTemporaryDirectory('glissa-time-zone-', testFunction)
  } finally {
    restoreEnvironment()
  }
}

function captureStandardErrorWrites(testContext) {
  const standardErrorWrites = []
  testContext.mock.method(process.stderr, 'write', (writtenText) => {
    standardErrorWrites.push(String(writtenText))
    return true
  })
  return standardErrorWrites
}

test('the home zone in config.json is the default when the profile directory is missing or empty', async (testContext) => {
  const standardErrorWrites = captureStandardErrorWrites(testContext)
  await withProfileDirectory(async (profileDirectory) => {
    const now = new Date('2027-09-28T13:10:00.000Z')
    assert.equal(resolveOperatorTimeZone({ profileDirectory, now }), homeTimeZone)
    assert.equal(resolveOperatorTimeZone({ profileDirectory: join(profileDirectory, 'missing'), now }), homeTimeZone)
  })
  testContext.mock.restoreAll()
  assert.deepEqual(standardErrorWrites, [])
})

test('the machine zone is the default when config.json is missing, sets no home zone, or sets an invalid one, which warns once', async (testContext) => {
  const standardErrorWrites = captureStandardErrorWrites(testContext)
  const invalidConfigDirectory = createConfigDirectoryWithHomeTimeZone('Mars/Olympus')
  const configDirectories = [join(configDirectory, 'missing'), createConfigDirectoryWithHomeTimeZone(undefined), invalidConfigDirectory, invalidConfigDirectory]
  for (const checkedConfigDirectory of configDirectories) {
    await withProfileDirectory(async (profileDirectory) => {
      assert.equal(resolveOperatorTimeZone({ profileDirectory, now: new Date('2027-09-28T13:10:00.000Z') }), machineTimeZone)
    }, { GLISSA_CONFIG_DIR: checkedConfigDirectory })
  }
  testContext.mock.restoreAll()
  assert.deepEqual(standardErrorWrites, [`operator-time-zone: homeTimeZone "Mars/Olympus" in ${join(invalidConfigDirectory, 'config.json')} is not a valid IANA zone; using this machine's zone ${machineTimeZone}\n`])
})

test('UTC is the default when the machine reports no zone that can format a date', async () => {
  for (const emptyOrUnnamedZone of ['', 'UTC0']) {
    const { exitCode, stdout, stderr } = await captureTestCommand(process.execPath, [timeZoneScriptPath], {
      env: { ...process.env, TZ: emptyOrUnnamedZone, GLISSA_CONFIG_DIR: join(configDirectory, 'missing'), GLISSA_PROFILE_DIR: join(configDirectory, 'missing') },
    })
    assert.equal(exitCode, 0, stderr)
    assert.match(stdout, /^UTC \+00:00 /)
  }
})

test('the latest in-effect from-date wins across profile files', async () => {
  await withProfileDirectory(async (profileDirectory) => {
    await writeFile(join(profileDirectory, 'travel.md'), '- Time zone from 2027-09-20: Europe/Lisbon (stated 2027-09-19, until 2027-10-01)\n')
    await writeFile(join(profileDirectory, 'location.md'), '- Time zone from 2027-09-28: Europe/Berlin (stated 2027-09-27, until 2027-09-30)\n')
    const now = new Date('2027-09-28T13:31:00.000Z')
    assert.equal(resolveOperatorTimeZone({ profileDirectory, now }), 'Europe/Berlin')
    const outputLines = []
    assert.equal(runOperatorTimeZone([], { profileDirectory, now, writeOutput: (line) => outputLines.push(line) }), 0)
    assert.deepEqual(outputLines, ['Europe/Berlin +02:00 Tue Sept 28 3:31pm'])
  })
})

test('future, expired, invalid-date, and invalid-zone lines are ignored', async () => {
  await withProfileDirectory(async (profileDirectory) => {
    await writeFile(join(profileDirectory, 'travel.md'), [
      '- Time zone from 2027-09-01: Europe/Berlin (stated 2027-09-01, until 2027-09-27)',
      '- Time zone from 2027-09-29: Asia/Tokyo (stated 2027-09-28)',
      '- Time zone from 2027-02-30: Europe/Lisbon (stated 2027-02-01)',
      '- Time zone from 2027-09-28: Mars/Olympus (stated 2027-09-28)',
    ].join('\n'))
    const now = new Date('2027-09-28T13:10:00.000Z')
    assert.equal(resolveOperatorTimeZone({ profileDirectory, now }), homeTimeZone)
    assert.deepEqual(getLocalDateAndMinutes(now, homeTimeZone), { calendarDate: '2027-09-28', minutesAfterMidnight: 8 * 60 + 10 })
  })
})

test('a forwarded time zone line never overrides a stated one', async () => {
  await withProfileDirectory(async (profileDirectory) => {
    await writeFile(join(profileDirectory, 'travel.md'), [
      '- Time zone from 2027-09-20: Europe/Berlin (stated 2027-09-19)',
      '- Time zone from 2027-09-27: Asia/Tokyo (forwarded 2027-09-26)',
    ].join('\n'))
    assert.equal(resolveOperatorTimeZone({ profileDirectory, now: new Date('2027-09-28T13:10:00.000Z') }), 'Europe/Berlin')
  })
})

test('a from-date takes effect on that date in the zone in effect before it', async () => {
  await withProfileDirectory(async (profileDirectory) => {
    await writeFile(join(profileDirectory, 'travel.md'), '- Time zone from 2027-09-28: Europe/Berlin (stated 2027-09-27)\n')
    assert.equal(resolveOperatorTimeZone({ profileDirectory, now: new Date('2027-09-28T02:10:00.000Z') }), homeTimeZone)
    assert.equal(resolveOperatorTimeZone({ profileDirectory, now: new Date('2027-09-28T06:10:00.000Z') }), 'Europe/Berlin')
  })
})

test('a from-date with a departure time and offset takes effect at that instant', async () => {
  await withProfileDirectory(async (profileDirectory) => {
    await writeFile(join(profileDirectory, 'travel.md'), [
      '- Time zone from 2026-12-06: America/Los_Angeles (stated 2026-12-05)',
      '- Time zone from 2026-12-11 1715-0800: America/Denver (stated 2026-12-05)',
    ].join('\n'))
    assert.equal(resolveOperatorTimeZone({ profileDirectory, now: new Date('2026-12-12T01:14:00.000Z') }), 'America/Los_Angeles')
    assert.equal(resolveOperatorTimeZone({ profileDirectory, now: new Date('2026-12-12T01:15:00.000Z') }), 'America/Denver')
  })
})

test('departures across the date line take effect in the order they happen', async () => {
  await withProfileDirectory(async (profileDirectory) => {
    await writeFile(join(profileDirectory, 'travel.md'), [
      '- Time zone from 2026-12-10 1100-0700: Asia/Tokyo (stated 2026-12-01)',
      '- Time zone from 2026-12-12 2000+0900: Pacific/Honolulu (stated 2026-12-01)',
      '- Time zone from 2026-12-12 1000-1000: America/Los_Angeles (stated 2026-12-01)',
    ].join('\n'))
    assert.equal(resolveOperatorTimeZone({ profileDirectory, now: new Date('2026-12-12T03:00:00.000Z') }), 'Asia/Tokyo')
    assert.equal(resolveOperatorTimeZone({ profileDirectory, now: new Date('2026-12-12T11:00:00.000Z') }), 'Pacific/Honolulu')
    assert.equal(resolveOperatorTimeZone({ profileDirectory, now: new Date('2026-12-12T20:00:00.000Z') }), 'America/Los_Angeles')
  })
})

test('an until-date ends on that date in the line zone', async () => {
  await withProfileDirectory(async (profileDirectory) => {
    await writeFile(join(profileDirectory, 'travel.md'), '- Time zone from 2027-09-20: Europe/Berlin (stated 2027-09-19, until 2027-09-27)\n')
    assert.equal(resolveOperatorTimeZone({ profileDirectory, now: new Date('2027-09-27T21:30:00.000Z') }), 'Europe/Berlin')
    assert.equal(resolveOperatorTimeZone({ profileDirectory, now: new Date('2027-09-27T22:30:00.000Z') }), homeTimeZone)
  })
})

test('the UTC offset follows daylight saving and reads +00:00 for UTC', () => {
  assert.equal(formatUtcOffset(new Date('2026-10-08T22:00:00Z'), 'Europe/London'), '+01:00')
  assert.equal(formatUtcOffset(new Date('2026-12-08T22:00:00Z'), 'Europe/London'), '+00:00')
  assert.equal(formatUtcOffset(new Date('2026-10-08T22:00:00Z'), 'America/Denver'), '-06:00')
  assert.equal(formatUtcOffset(new Date('2026-10-08T22:00:00Z'), 'UTC'), '+00:00')
})
