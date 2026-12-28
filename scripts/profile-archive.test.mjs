import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { addUsageExitCode } from './command-line.mjs'
import { withTemporaryDirectory } from './fixture-test-helpers.mjs'
import { snapshotMemory } from './memory-check.mjs'
import { captureTestCommand } from './process-test-helpers.mjs'
import { archiveMemoryEntries, runProfileCommand } from './profile.mjs'

const scriptPath = new URL('./profile.mjs', import.meta.url)

function profileFile({ name = 'work', updated = '2026-09-10', sections = '## Details\n- Employer: Example Labs (stated 2026-09-09)' } = {}) {
  return `---\nname: ${name}\ndescription: ${name} facts\nupdated: ${updated}\n---\n\n${sections}\n`
}

function contextFile({ title = 'Example digest', received = '2026-09-14', until = '2026-12-13', body = 'A digest.' } = {}) {
  return `---\ntitle: ${title}\nsource: telegram-forward\nreceived: ${received}\nuntil: ${until}\n---\n${body}\n`
}

async function withMemoryFixture(testFunction) {
  return withTemporaryDirectory('glissa-profile-archive-', async (temporaryDirectory) => {
    const memoryDirectory = join(temporaryDirectory, 'memory')
    const profileDirectory = join(memoryDirectory, 'profile')
    const contextDirectory = join(memoryDirectory, 'context')
    const snapshotRootDirectory = join(temporaryDirectory, 'snapshots')
    await mkdir(profileDirectory, { recursive: true })
    await mkdir(contextDirectory, { recursive: true })
    await testFunction({ memoryDirectory, profileDirectory, contextDirectory, snapshotRootDirectory })
  })
}

test('archiveMemoryEntries batches multiple fields per domain, prunes empty headings, moves context digests, and passes memory snapshot', async () => {
  await withMemoryFixture(async ({ memoryDirectory, profileDirectory, contextDirectory, snapshotRootDirectory }) => {
    await writeFile(join(profileDirectory, 'household.md'), profileFile({
      name: 'household',
      updated: '2026-11-02',
      sections: [
        '## Family',
        '- Child age: 4 (stated 2026-09-11)',
        '- Child birthdate: 2021-11-18 (stated 2026-11-02)',
        '- Fall 2026 travel: solo (stated 2026-09-12)',
        '',
        '## Past',
        '- One-off note: settled (forwarded 2026-09-15)',
      ].join('\n'),
    }))
    await writeFile(join(profileDirectory, 'work.md'), profileFile({
      name: 'work',
      sections: '## Onboarding\n- Contract: signed (stated 2026-09-09)\n- Extra: n/a (stated 2026-09-09)',
    }))
    const digestText = contextFile({ title: 'Old plan' })
    await writeFile(join(contextDirectory, '2026-09-29-old-plan.md'), digestText)

    const beforeSnapshot = snapshotMemory({ memoryDirectory, snapshotRootDirectory, today: '2026-12-26' })
    assert.deepEqual(beforeSnapshot.violations, [])

    const archiveOutcome = await archiveMemoryEntries({
      profileDirectory,
      today: '2026-12-27',
      profile: [
        { domain: 'household', field: 'Child age' },
        { domain: 'household', field: 'Child age' },
        { domain: 'household', field: 'One-off note' },
        { domain: 'work', field: 'Contract' },
        { domain: 'work', field: 'Extra' },
      ],
      context: ['2026-09-29-old-plan.md', '2026-09-29-old-plan.md'],
    })

    assert.deepEqual(archiveOutcome, {
      archivedProfileFields: [
        { domain: 'household', field: 'Child age' },
        { domain: 'household', field: 'One-off note' },
        { domain: 'work', field: 'Contract' },
        { domain: 'work', field: 'Extra' },
      ],
      archivedContextFiles: ['2026-09-29-old-plan.md'],
    })
    const householdText = await readFile(join(profileDirectory, 'household.md'), 'utf8')
    assert.doesNotMatch(householdText, /Child age|One-off note|## Past/)
    assert.match(householdText, /updated: 2026-12-27/)
    assert.match(householdText, /- Child birthdate: 2021-11-18 \(stated 2026-11-02\)/)
    const householdArchive = await readFile(join(memoryDirectory, 'archive', 'household.md'), 'utf8')
    assert.equal((householdArchive.match(/## archived 2026-12-27/g) ?? []).length, 1)
    assert.match(householdArchive, /- Child age: 4 \(stated 2026-09-11\)/)
    assert.match(householdArchive, /- One-off note: settled \(forwarded 2026-09-15\)/)
    const workText = await readFile(join(profileDirectory, 'work.md'), 'utf8')
    assert.doesNotMatch(workText, /## Onboarding|Contract|Extra/)
    assert.deepEqual(await readdir(contextDirectory), [])
    assert.equal(await readFile(join(memoryDirectory, 'archive', 'context', '2026-09-29-old-plan.md'), 'utf8'), digestText)

    const afterSnapshot = snapshotMemory({ memoryDirectory, snapshotRootDirectory, today: '2026-12-27' })
    assert.deepEqual(afterSnapshot.violations, [])
  })
})

test('archiveMemoryEntries keeps a newer updated date instead of regressing it', async () => {
  await withMemoryFixture(async ({ profileDirectory }) => {
    await writeFile(join(profileDirectory, 'work.md'), profileFile({
      name: 'work',
      updated: '2026-12-28',
      sections: '## Details\n- Old: fact (stated 2026-09-09)\n- New: fact (stated 2026-12-28)',
    }))
    await archiveMemoryEntries({
      profileDirectory,
      today: '2026-12-27',
      profile: [{ domain: 'work', field: 'Old' }],
    })
    assert.match(await readFile(join(profileDirectory, 'work.md'), 'utf8'), /updated: 2026-12-28/)
  })
})

test('archiveMemoryEntries resolves archive context name collisions with a numeric suffix', async () => {
  await withMemoryFixture(async ({ memoryDirectory, profileDirectory, contextDirectory }) => {
    const archiveContextDirectory = join(memoryDirectory, 'archive', 'context')
    await mkdir(archiveContextDirectory, { recursive: true })
    await writeFile(join(archiveContextDirectory, '2026-09-29-old.md'), contextFile({ title: 'First' }))
    const secondText = contextFile({ title: 'Second' })
    await writeFile(join(contextDirectory, '2026-09-29-old.md'), secondText)

    const collisionArchiveOutcome = await archiveMemoryEntries({ profileDirectory, today: '2026-12-27', context: ['2026-09-29-old.md'] })
    assert.deepEqual(collisionArchiveOutcome.archivedContextFiles, ['2026-09-29-old-2.md'])
    assert.equal(await readFile(join(archiveContextDirectory, '2026-09-29-old-2.md'), 'utf8'), secondText)
  })
})

test('archive validates the entire batch before writing and rejects malformed inputs, blanks, unknown targets, and symlinks', async () => {
  await withMemoryFixture(async ({ memoryDirectory, profileDirectory, contextDirectory }) => {
    const initialWorkText = profileFile({
      name: 'work',
      sections: '## Details\n- Employer: Example Labs (stated 2026-09-09)\n- Manager: ?\n- Team: ? (asked 2026-09-10)',
    })
    const digestText = contextFile({ title: 'Valid' })
    await writeFile(join(profileDirectory, 'work.md'), initialWorkText)
    await writeFile(join(profileDirectory, 'broken.md'), profileFile({ name: 'broken', sections: '## Details\n- Bad: missing stamp' }))
    await writeFile(join(contextDirectory, '2026-09-29-valid.md'), digestText)
    await symlink(join(contextDirectory, '2026-09-29-valid.md'), join(contextDirectory, '2026-09-30-link.md'))

    const invalidPayloads = [
      'not json',
      'null',
      '[]',
      '{}',
      JSON.stringify({ extra: [] }),
      JSON.stringify({ profile: null }),
      JSON.stringify({ context: null }),
      JSON.stringify({ profile: 'nope' }),
      JSON.stringify({ context: 'nope' }),
      JSON.stringify({ profile: [{ domain: '../work', field: 'Employer' }] }),
      JSON.stringify({ profile: [{ domain: 'work', field: 'Employer', extra: 1 }] }),
      JSON.stringify({ profile: [{ domain: 'work', field: ' Employer ' }] }),
      JSON.stringify({ profile: [{ domain: 'missing', field: 'Employer' }] }),
      JSON.stringify({ profile: [{ domain: 'broken', field: 'Bad' }] }),
      JSON.stringify({ profile: [{ domain: 'work', field: 'Manager' }] }),
      JSON.stringify({ profile: [{ domain: 'work', field: 'Team' }] }),
      JSON.stringify({ profile: [{ domain: 'work', field: 'Employer' }], context: ['2026-09-29-missing.md'] }),
      JSON.stringify({ context: ['../2026-09-29-valid.md'] }),
      JSON.stringify({ context: ['2026-02-30-bad-date.md'] }),
      JSON.stringify({ context: ['2026-09-30-link.md'] }),
    ]

    for (const payload of invalidPayloads) {
      const errorLines = []
      const exitCode = await runProfileCommand(['archive', '--stdin', '--today', '2026-12-27', '--dir', profileDirectory], {
        readStandardInput: async () => payload,
        writeOutput: () => {},
        writeError: (line) => errorLines.push(line),
      })
      assert.equal(exitCode, addUsageExitCode, `expected usage error for ${payload}`)
      assert.ok(errorLines.length > 0, `expected error output for ${payload}`)
    }

    assert.equal(await readFile(join(profileDirectory, 'work.md'), 'utf8'), initialWorkText)
    assert.equal(await readFile(join(contextDirectory, '2026-09-29-valid.md'), 'utf8'), digestText)
    await assert.rejects(readdir(join(memoryDirectory, 'archive')), { code: 'ENOENT' })
  })
})

test('CLI archive reads stdin, prints each archived entry, and requires --stdin', async () => {
  await withMemoryFixture(async ({ profileDirectory, contextDirectory }) => {
    await writeFile(join(profileDirectory, 'work.md'), profileFile({ name: 'work' }))
    await writeFile(join(contextDirectory, '2026-09-29-digest.md'), contextFile())

    const missingFlag = await captureTestCommand(process.execPath, [scriptPath.pathname, 'archive', '--dir', profileDirectory])
    assert.equal(missingFlag.exitCode, addUsageExitCode)
    assert.match(missingFlag.stderr, /--stdin/)

    const archived = await captureTestCommand(
      process.execPath,
      [scriptPath.pathname, 'archive', '--stdin', '--today', '2026-12-27', '--dir', profileDirectory],
      {},
      JSON.stringify({ profile: [{ domain: 'work', field: 'Employer' }], context: ['2026-09-29-digest.md'] }),
    )
    assert.equal(archived.exitCode, 0, archived.stderr)
    assert.deepEqual(archived.stdout.trim().split('\n'), [
      'profile/work.md: archived Employer',
      'context/2026-09-29-digest.md: archived',
    ])
  })
})

test('concurrent archive and expire processes never lose stated facts, crash on temp files, or clobber colliding context digests', async () => {
  await withMemoryFixture(async ({ memoryDirectory, profileDirectory, contextDirectory, snapshotRootDirectory }) => {
    await writeFile(join(profileDirectory, 'work.md'), profileFile({
      name: 'work',
      sections: [
        '## Details',
        '- FieldA: alpha (stated 2026-09-09)',
        '- FieldB: beta (stated 2026-09-09)',
        '- Expiring: temp (stated 2026-09-09, until 2026-10-01)',
      ].join('\n'),
    }))
    const archiveContextDirectory = join(memoryDirectory, 'archive', 'context')
    await mkdir(archiveContextDirectory, { recursive: true })
    await writeFile(join(archiveContextDirectory, '2026-09-29-old.md'), contextFile({ title: 'Already archived' }))
    await writeFile(join(contextDirectory, '2026-09-29-old.md'), contextFile({ title: 'Digest one', until: '2026-10-01' }))
    await writeFile(join(contextDirectory, '2026-09-29-old-2.md'), contextFile({ title: 'Digest two', until: '2027-01-01' }))

    assert.deepEqual(snapshotMemory({ memoryDirectory, snapshotRootDirectory, today: '2026-12-26' }).violations, [])

    const [firstArchive, secondArchive, expireRun] = await Promise.all([
      captureTestCommand(
        process.execPath,
        [scriptPath.pathname, 'archive', '--stdin', '--today', '2026-12-27', '--dir', profileDirectory],
        {},
        JSON.stringify({ profile: [{ domain: 'work', field: 'FieldA' }], context: ['2026-09-29-old-2.md'] }),
      ),
      captureTestCommand(
        process.execPath,
        [scriptPath.pathname, 'archive', '--stdin', '--today', '2026-12-27', '--dir', profileDirectory],
        {},
        JSON.stringify({ profile: [{ domain: 'work', field: 'FieldB' }] }),
      ),
      captureTestCommand(process.execPath, [scriptPath.pathname, 'expire', '--today', '2026-12-27', '--dir', profileDirectory]),
    ])

    assert.equal(firstArchive.exitCode, 0, firstArchive.stderr)
    assert.equal(secondArchive.exitCode, 0, secondArchive.stderr)
    assert.equal(expireRun.exitCode, 0, expireRun.stderr)
    const archivedWork = await readFile(join(memoryDirectory, 'archive', 'work.md'), 'utf8')
    assert.match(archivedWork, /- FieldA: alpha \(stated 2026-09-09\)/)
    assert.match(archivedWork, /- FieldB: beta \(stated 2026-09-09\)/)
    assert.match(archivedWork, /- Expiring: temp \(stated 2026-09-09, until 2026-10-01\)/)
    const archivedContextNames = (await readdir(archiveContextDirectory)).sort()
    assert.equal(archivedContextNames.length, 3, JSON.stringify(archivedContextNames))
    assert.deepEqual(snapshotMemory({ memoryDirectory, snapshotRootDirectory, today: '2026-12-27' }).violations, [])
  })
})

test('archive rejects archive symlinks, dangling context symlinks, non-directory archive targets, and preserves non-frontmatter archive horizontal rules', async () => {
  await withMemoryFixture(async ({ memoryDirectory, profileDirectory, contextDirectory }) => {
    const initialWork = profileFile({ name: 'work' })
    const initialHousehold = profileFile({ name: 'household', sections: '## Family\n- Note: old (stated 2026-09-09)' })
    await writeFile(join(profileDirectory, 'work.md'), initialWork)
    await writeFile(join(profileDirectory, 'household.md'), initialHousehold)
    await writeFile(join(contextDirectory, '2026-09-29-old.md'), contextFile({ title: 'Digest' }))
    const outsideDirectory = join(memoryDirectory, '..', 'outside')
    const outsideFile = join(memoryDirectory, '..', 'outside.txt')
    await mkdir(outsideDirectory)
    await writeFile(outsideFile, 'OUTSIDE_SECRET')

    await symlink(outsideDirectory, join(memoryDirectory, 'archive'))
    const symlinkedDirRun = await runProfileCommand(['archive', '--stdin', '--today', '2026-12-27', '--dir', profileDirectory], {
      readStandardInput: async () => JSON.stringify({ profile: [{ domain: 'work', field: 'Employer' }] }),
      writeOutput: () => {},
      writeError: () => {},
    })
    assert.equal(symlinkedDirRun, addUsageExitCode)
    assert.deepEqual(await readdir(outsideDirectory), [])
    assert.equal(await readFile(join(profileDirectory, 'work.md'), 'utf8'), initialWork)

    const { rm } = await import('node:fs/promises')
    await rm(join(memoryDirectory, 'archive'))
    await mkdir(join(memoryDirectory, 'archive'))
    await symlink(outsideFile, join(memoryDirectory, 'archive', 'work.md'))
    const symlinkedFileRun = await runProfileCommand(['archive', '--stdin', '--today', '2026-12-27', '--dir', profileDirectory], {
      readStandardInput: async () => JSON.stringify({ profile: [{ domain: 'household', field: 'Note' }, { domain: 'work', field: 'Employer' }] }),
      writeOutput: () => {},
      writeError: () => {},
    })
    assert.equal(symlinkedFileRun, addUsageExitCode)
    assert.equal(await readFile(join(profileDirectory, 'household.md'), 'utf8'), initialHousehold)

    await rm(join(memoryDirectory, 'archive', 'work.md'))
    await writeFile(join(memoryDirectory, 'archive', 'context'), 'not a dir')
    const badContextArchiveRun = await runProfileCommand(['archive', '--stdin', '--today', '2026-12-27', '--dir', profileDirectory], {
      readStandardInput: async () => JSON.stringify({ profile: [{ domain: 'household', field: 'Note' }], context: ['2026-09-29-old.md'] }),
      writeOutput: () => {},
      writeError: () => {},
    })
    assert.equal(badContextArchiveRun, addUsageExitCode)
    assert.equal(await readFile(join(profileDirectory, 'household.md'), 'utf8'), initialHousehold)

    await rm(join(memoryDirectory, 'archive', 'context'))
    await mkdir(join(memoryDirectory, 'archive', 'context'))
    await symlink(join(outsideDirectory, 'missing.md'), join(memoryDirectory, 'archive', 'context', '2026-09-29-old.md'))
    await writeFile(join(memoryDirectory, 'archive', 'work.md'), '---\n## archived 2026-09-11\n- Prior: role (stated 2026-01-01)\n---\n')
    const horizontalRuleAndDanglingRun = await archiveMemoryEntries({
      profileDirectory,
      today: '2026-12-27',
      profile: [{ domain: 'work', field: 'Employer' }],
      context: ['2026-09-29-old.md'],
    })
    assert.deepEqual(horizontalRuleAndDanglingRun.archivedContextFiles, ['2026-09-29-old-2.md'])
    assert.match(await readFile(join(memoryDirectory, 'archive', 'work.md'), 'utf8'), /- Employer: Example Labs \(stated 2026-09-09\)/)
  })
})

test('archive refuses confused-deputy archive or non-profile directories, runtime --dir overrides, invalid programmatic today, and non-ISO updated headers', async () => {
  await withMemoryFixture(async ({ memoryDirectory, profileDirectory }) => {
    const archiveDirectory = join(memoryDirectory, 'archive')
    await mkdir(archiveDirectory)
    await writeFile(join(archiveDirectory, 'work.md'), profileFile({ name: 'work' }))
    await writeFile(join(profileDirectory, 'work.md'), '---\nname: work\ndescription: work facts\nupdated: 2026-9-10\n---\n\n## Details\n- Employer: Example Labs (stated 2026-09-09, until 2026-10-01)\n')

    const archiveAsProfile = await runProfileCommand(['archive', '--stdin', '--today', '2026-12-27', '--dir', archiveDirectory], {
      readStandardInput: async () => JSON.stringify({ profile: [{ domain: 'work', field: 'Employer' }] }),
      writeOutput: () => {},
      writeError: () => {},
    })
    assert.equal(archiveAsProfile, addUsageExitCode)
    assert.match(await readFile(join(archiveDirectory, 'work.md'), 'utf8'), /Employer: Example Labs/)

    const runtimeDirOverride = await runProfileCommand(['archive', '--stdin', '--today', '2026-12-27', '--dir', profileDirectory], {
      environment: { ...process.env, GLISSA_RUNTIME_SESSION: '1', GLISSA_DATA_DIR: join(memoryDirectory, '..') },
      readStandardInput: async () => JSON.stringify({ profile: [{ domain: 'work', field: 'Employer' }] }),
      writeOutput: () => {},
      writeError: () => {},
    })
    assert.equal(runtimeDirOverride, addUsageExitCode)

    const runtimeEnvOverride = await runProfileCommand(['archive', '--stdin', '--today', '2026-12-27'], {
      environment: { ...process.env, GLISSA_RUNTIME_SESSION: '1', GLISSA_DATA_DIR: join(memoryDirectory, '..'), GLISSA_PROFILE_DIR: archiveDirectory },
      readStandardInput: async () => JSON.stringify({ profile: [{ domain: 'work', field: 'Employer' }] }),
      writeOutput: () => {},
      writeError: () => {},
    })
    assert.equal(runtimeEnvOverride, addUsageExitCode)

    await assert.rejects(() => archiveMemoryEntries({ profileDirectory, today: '2027-02-30', profile: [{ domain: 'work', field: 'Employer' }] }), /Invalid date/)
    await assert.rejects(() => archiveMemoryEntries({ profileDirectory, profile: [{ domain: 'work', field: 'Employer' }] }), /Invalid date/)

    await writeFile(join(profileDirectory, 'dollar.md'), '---\nname: dollar\ndescription: facts\nupdated: TBD $&\n---\n\n## Details\n- Old: fact (stated 2026-09-09, until 2026-10-01)\n')
    const expireOutcome = await runProfileCommand(['expire', '--today', '2026-12-27', '--dir', profileDirectory], { writeOutput: () => {}, writeError: () => {} })
    assert.equal(expireOutcome, 0)
    assert.match(await readFile(join(profileDirectory, 'dollar.md'), 'utf8'), /^updated: 2026-12-27$/m)
    assert.match(await readFile(join(profileDirectory, 'work.md'), 'utf8'), /^updated: 2026-12-27$/m)
  })
})

test('dream sessions cannot archive protected domains, protected fields, the last active time zone, or more than 15 entries per batch', async () => {
  await withMemoryFixture(async ({ memoryDirectory, profileDirectory }) => {
    const dataDirectory = join(memoryDirectory, '..')
    const dreamEnvironment = { ...process.env, GLISSA_DATA_DIR: dataDirectory, GLISSA_RUNTIME_SESSION: '1', GLISSA_DREAM_SESSION: '1' }
    await writeFile(join(profileDirectory, 'money.md'), profileFile({ name: 'money', sections: '## Rules\n- Budget cap: 5000 (stated 2026-01-01)' }))
    await writeFile(join(profileDirectory, 'briefs.md'), profileFile({ name: 'briefs', sections: '## Filters\n- Ignored mail senders: promo.example (stated 2026-01-01)\n- Partner invite mail: partner@example.com (stated 2026-01-01)\n- Never surface loyalty alerts: true (stated 2026-01-01)' }))
    await writeFile(join(profileDirectory, 'travel.md'), profileFile({ name: 'travel', updated: '2026-10-01', sections: '## Rules\n- Trip calendar: trips@example.com (stated 2026-01-01)\n- Time zone from 2026-01-01: America/Chicago (stated 2026-01-01)\n- Time zone from 2026-10-01: America/Denver (stated 2026-10-01)' }))
    await writeFile(join(profileDirectory, 'notes.md'), profileFile({
      name: 'notes',
      sections: `## Items\n${Array.from({ length: 16 }, (_, index) => `- Item ${index + 1}: old (stated 2026-01-01)`).join('\n')}`,
    }))

    const runDreamArchive = async (payload) => {
      const errorLines = []
      const exitCode = await runProfileCommand(['archive', '--stdin'], {
        environment: dreamEnvironment,
        readStandardInput: async () => JSON.stringify(payload),
        writeOutput: () => {},
        writeError: (line) => errorLines.push(String(line)),
      })
      return { exitCode, errorText: errorLines.join('\n') }
    }

    for (const [blockedPayload, expectedReason] of [
      [{ profile: [{ domain: 'money', field: 'Budget cap' }] }, /protected profile domain: money/],
      [{ profile: [{ domain: 'briefs', field: 'Ignored mail senders' }] }, /protected profile field/],
      [{ profile: [{ domain: 'briefs', field: 'Partner invite mail' }] }, /protected profile field/],
      [{ profile: [{ domain: 'briefs', field: 'Never surface loyalty alerts' }] }, /protected profile field/],
      [{ profile: [{ domain: 'travel', field: 'Trip calendar' }] }, /protected profile field/],
      [{ profile: [{ domain: 'travel', field: 'Time zone from 2026-01-01' }, { domain: 'travel', field: 'Time zone from 2026-10-01' }] }, /last active stated Time zone from/],
      [{ profile: Array.from({ length: 16 }, (_, index) => ({ domain: 'notes', field: `Item ${index + 1}` })) }, /exceeds 15 entries/],
    ]) {
      const outcome = await runDreamArchive(blockedPayload)
      assert.equal(outcome.exitCode, addUsageExitCode)
      assert.match(outcome.errorText, expectedReason)
    }

    const allowedZoneOutcome = await runDreamArchive({ profile: [{ domain: 'travel', field: 'Time zone from 2026-01-01' }] })
    assert.equal(allowedZoneOutcome.exitCode, 0, allowedZoneOutcome.errorText)
    assert.match(await readFile(join(profileDirectory, 'travel.md'), 'utf8'), /Time zone from 2026-10-01: America\/Denver/)
    const lastZoneOutcome = await runDreamArchive({ profile: [{ domain: 'travel', field: 'Time zone from 2026-10-01' }] })
    assert.equal(lastZoneOutcome.exitCode, addUsageExitCode)
    assert.match(lastZoneOutcome.errorText, /last active stated Time zone from/)
  })
})
