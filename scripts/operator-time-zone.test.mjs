import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { setTestEnvironment, withTemporaryDirectory } from './fixture-test-helpers.mjs'
import { formatUtcOffset, getLocalDateAndMinutes, resolveOperatorTimeZone, runOperatorTimeZone } from './operator-time-zone.mjs'

const homeTimeZone = 'America/Chicago'

async function withProfileDirectory(testFunction, environmentOverrides = { GLISSA_HOME_TIME_ZONE: homeTimeZone }) {
  const restoreEnvironment = setTestEnvironment(environmentOverrides)
  try {
    await withTemporaryDirectory('glissa-time-zone-', testFunction)
  } finally {
    restoreEnvironment()
  }
}

test('the configured home zone is the default when the profile directory is missing or empty', async () => {
  await withProfileDirectory(async (profileDirectory) => {
    const now = new Date('2027-09-28T13:10:00.000Z')
    assert.equal(resolveOperatorTimeZone({ profileDirectory, now }), homeTimeZone)
    assert.equal(resolveOperatorTimeZone({ profileDirectory: join(profileDirectory, 'missing'), now }), homeTimeZone)
  })
})

test('UTC is the default when no home zone is configured', async () => {
  await withProfileDirectory(async (profileDirectory) => {
    assert.equal(resolveOperatorTimeZone({ profileDirectory, now: new Date('2027-09-28T13:10:00.000Z') }), 'UTC')
  }, { GLISSA_HOME_TIME_ZONE: undefined })
})

test('UTC is the default when the configured home zone is invalid, with a warning naming the bad value', async (testContext) => {
  const standardErrorWrites = []
  testContext.mock.method(process.stderr, 'write', (writtenText) => {
    standardErrorWrites.push(String(writtenText))
    return true
  })
  await withProfileDirectory(async (profileDirectory) => {
    assert.equal(resolveOperatorTimeZone({ profileDirectory, now: new Date('2027-09-28T13:10:00.000Z') }), 'UTC')
  }, { GLISSA_HOME_TIME_ZONE: 'Mars/Olympus' })
  testContext.mock.restoreAll()
  assert.deepEqual(standardErrorWrites, ['operator-time-zone: GLISSA_HOME_TIME_ZONE "Mars/Olympus" is not a valid IANA zone; using UTC\n'])
})

test('a valid configured home zone writes no warning', async (testContext) => {
  const standardErrorWrites = []
  testContext.mock.method(process.stderr, 'write', (writtenText) => {
    standardErrorWrites.push(String(writtenText))
    return true
  })
  await withProfileDirectory(async (profileDirectory) => {
    resolveOperatorTimeZone({ profileDirectory, now: new Date('2027-09-28T13:10:00.000Z') })
  })
  testContext.mock.restoreAll()
  assert.deepEqual(standardErrorWrites, [])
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
