import { createHash } from 'node:crypto'
import { link, lstat, mkdir, readFile, unlink } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { isCalendarDate } from '../lib/calendar-date.mjs'
import { canonicalDirectory, resolveDataPath } from '../lib/glissa-paths.mjs'
import { removeInterruptedWrites, withJsonFileLock, writePrivateFileAtomically } from '../lib/json-file.mjs'
import { isPlainObject } from '../lib/object-fields.mjs'
import { readFrontmatter } from './frontmatter.mjs'

const domainSlugPattern = /^[a-z0-9][a-z0-9-]*$/
const contextFileNamePattern = /^(\d{4}-\d{2}-\d{2})-[a-z0-9-]+\.md$/
const frontmatterBlockPattern = /^---\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/
const profileFieldPattern = /^- ([^:]+): (.*)$/
const archivableProfileValueKinds = new Set(['fact', 'not-applicable'])
const maxArchiveCollisionAttempts = 10_000
const maxDreamArchiveBatchEntries = 15
const dreamProtectedDomains = new Set(['money', 'contacts'])
const dreamProtectedFieldPatterns = [
  /^ignored mail senders$/i,
  /\binvite mail\b/i,
  /\b(?:trip|home|default|personal|work)\s+calendar\b/i,
  /\bcalendar\s+(?:id|color|routing|rules?)\b/i,
  /\btravel\s+color\b/i,
  /\bnever\s+(?:surface|mention|ask|send)\b/i,
  /\bignore(?:d)?\s+(?:senders?|domains?|threads?)\b/i,
  /\bhome\s+time\s*zone\b/i,
]
const timeZoneFromFieldPrefixPattern = /^time zone from /i

export class ProfileArchiveInputError extends Error {}

function isSectionHeading(bodyLine) {
  return /^## .+/.test(bodyLine ?? '')
}

function resolveUpdatedDate(existingUpdated, today) {
  if (typeof existingUpdated === 'string' && isCalendarDate(existingUpdated) && existingUpdated > today) return existingUpdated
  return today
}

function replaceUpdatedDate(fileText, frontmatter, updatedDate) {
  const frontmatterText = fileText.slice(0, fileText.length - frontmatter.bodyText.length)
  return `${frontmatterText.replace(/^updated:.*$/m, () => `updated: ${updatedDate}`)}${frontmatter.bodyText}`
}

export function archiveProfileLinesInText(fileText, today, { parseProfileValue, shouldArchiveField }) {
  const frontmatter = readFrontmatter(fileText)
  const lineEnding = fileText.includes('\r\n') ? '\r\n' : '\n'
  const archivedLines = []
  const archivedFieldNames = []
  const retainedLines = []
  let openSection = null
  const flushSection = () => {
    if (openSection === null) return
    if (!openSection.hadArchivedField || openSection.hasRetainedField) retainedLines.push(...openSection.lines)
    openSection = null
  }
  const keepLine = (bodyLine) => {
    if (openSection !== null) {
      openSection.lines.push(bodyLine)
      return
    }
    retainedLines.push(bodyLine)
  }
  for (const bodyLine of frontmatter.bodyText.split(/\r?\n/)) {
    if (isSectionHeading(bodyLine)) {
      flushSection()
      openSection = { lines: [bodyLine], hadArchivedField: false, hasRetainedField: false }
      continue
    }
    const fieldMatch = profileFieldPattern.exec(bodyLine)
    if (fieldMatch) {
      const fieldName = fieldMatch[1]
      const profileValue = parseProfileValue(fieldMatch[2])
      if (shouldArchiveField({ fieldName, profileValue })) {
        archivedLines.push(bodyLine)
        archivedFieldNames.push(fieldName)
        if (openSection !== null) openSection.hadArchivedField = true
        continue
      }
      if (openSection !== null) openSection.hasRetainedField = true
    }
    keepLine(bodyLine)
  }
  flushSection()
  if (archivedLines.length === 0) return { text: fileText, archivedLines, archivedFieldNames }
  const updatedFileText = replaceUpdatedDate(fileText, frontmatter, resolveUpdatedDate(frontmatter.fields.updated, today))
  const updatedFrontmatter = readFrontmatter(updatedFileText)
  const prefix = updatedFileText.slice(0, updatedFileText.length - updatedFrontmatter.bodyText.length)
  return { text: `${prefix}${retainedLines.join(lineEnding)}`, archivedLines, archivedFieldNames }
}

function createArchiveText(domain, today, archivedLines) {
  return `---\nname: ${domain}\ndescription: Expired facts moved out of the ${domain} profile.\nupdated: ${today}\n---\n\n## archived ${today}\n${archivedLines.join('\n')}\n\n`
}

function restampArchiveUpdatedDate(archiveText, today) {
  if (!frontmatterBlockPattern.test(archiveText)) return archiveText
  try {
    const frontmatter = readFrontmatter(archiveText)
    return replaceUpdatedDate(archiveText, frontmatter, resolveUpdatedDate(frontmatter.fields.updated, today))
  } catch {
    return archiveText
  }
}

function buildNextArchiveText(existingArchiveText, domain, today, archivedLines) {
  if (existingArchiveText === null) return createArchiveText(domain, today, archivedLines)
  const archiveWithUpdatedDate = restampArchiveUpdatedDate(existingArchiveText, today)
  const archiveSeparator = archiveWithUpdatedDate.endsWith('\n') ? '\n' : '\n\n'
  return `${archiveWithUpdatedDate}${archiveSeparator}## archived ${today}\n${archivedLines.join('\n')}\n\n`
}

async function readRegularArchiveTextOrNull(archiveFilePath, irregularMessage) {
  let fileStats
  try {
    fileStats = await lstat(archiveFilePath)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  if (!fileStats.isFile()) throw new ProfileArchiveInputError(irregularMessage)
  return readFile(archiveFilePath, 'utf8')
}

export async function withMemoryArchiveLock(memoryDirectory, runInsideLock) {
  const canonicalMemoryDirectory = await canonicalDirectory(memoryDirectory)
  const lockKey = createHash('sha256').update(canonicalMemoryDirectory).digest('hex').slice(0, 16)
  const lockBasePath = join(dirname(canonicalMemoryDirectory), `.glissa-memory-${lockKey}`)
  return withJsonFileLock(lockBasePath, runInsideLock)
}

async function assertExistingDirectoryWithoutSymlinks(directoryPath, errorMessage) {
  let directoryStats
  try {
    directoryStats = await lstat(directoryPath)
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  if (!directoryStats.isDirectory()) throw new ProfileArchiveInputError(errorMessage)
}

export async function writeArchivedProfileDomain({ profileDirectory, archiveDirectory, profileFileName, retainedText, archivedLines, nextArchiveText, today }) {
  const domain = basename(profileFileName, '.md')
  const profileFilePath = resolve(profileDirectory, profileFileName)
  const archiveFilePath = resolve(archiveDirectory, profileFileName)
  await assertExistingDirectoryWithoutSymlinks(archiveDirectory, 'Archive directory is not a regular directory')
  const resolvedArchiveText = nextArchiveText ?? buildNextArchiveText(
    await readRegularArchiveTextOrNull(archiveFilePath, `Archive file is not a regular file: ${profileFileName}`),
    domain,
    today,
    archivedLines,
  )
  await mkdir(archiveDirectory, { recursive: true })
  await writePrivateFileAtomically(archiveFilePath, resolvedArchiveText)
  await writePrivateFileAtomically(profileFilePath, retainedText)
}

export async function moveContextFileToArchive({ contextDirectory, archiveContextDirectory, contextFileName }) {
  await assertExistingDirectoryWithoutSymlinks(archiveContextDirectory, 'Archive context directory is not a regular directory')
  await mkdir(archiveContextDirectory, { recursive: true })
  const sourcePath = resolve(contextDirectory, contextFileName)
  const fileStem = basename(contextFileName, '.md')
  for (let duplicateIndex = 1; duplicateIndex <= maxArchiveCollisionAttempts; duplicateIndex += 1) {
    const archiveFileName = duplicateIndex === 1 ? contextFileName : `${fileStem}-${duplicateIndex}.md`
    const destinationPath = resolve(archiveContextDirectory, archiveFileName)
    try {
      await link(sourcePath, destinationPath)
      await unlink(sourcePath)
      return archiveFileName
    } catch (error) {
      if (error?.code === 'EEXIST') continue
      throw error
    }
  }
  throw new Error(`Could not find free archive name for ${contextFileName}`)
}

function parseProfileArchiveEntry(profileEntry) {
  if (!isPlainObject(profileEntry)) throw new ProfileArchiveInputError('Each profile entry must be an object with domain and field')
  const unknownKey = Object.keys(profileEntry).find((key) => key !== 'domain' && key !== 'field')
  if (unknownKey !== undefined) throw new ProfileArchiveInputError(`Unknown profile entry key: ${unknownKey}`)
  const { domain, field } = profileEntry
  if (typeof domain !== 'string' || !domainSlugPattern.test(domain)) throw new ProfileArchiveInputError(`Invalid profile domain: ${String(domain)}`)
  if (typeof field !== 'string' || !field.trim() || field !== field.trim()) throw new ProfileArchiveInputError(`Invalid profile field name: ${String(field)}`)
  return { domain, field }
}

function groupProfileFieldsByDomain(profileEntries) {
  if (!Array.isArray(profileEntries)) throw new ProfileArchiveInputError('Archive input profile must be an array')
  const fieldsByDomain = new Map()
  for (const profileEntry of profileEntries) {
    const { domain, field } = parseProfileArchiveEntry(profileEntry)
    if (!fieldsByDomain.has(domain)) fieldsByDomain.set(domain, new Set())
    fieldsByDomain.get(domain).add(field)
  }
  return fieldsByDomain
}

function parseContextArchiveEntries(contextEntries) {
  if (!Array.isArray(contextEntries)) throw new ProfileArchiveInputError('Archive input context must be an array')
  const contextFileNames = new Set()
  for (const contextFileName of contextEntries) {
    if (typeof contextFileName !== 'string') throw new ProfileArchiveInputError('Each context entry must be a file name string')
    const fileNameMatch = contextFileNamePattern.exec(contextFileName)
    if (!fileNameMatch || !isCalendarDate(fileNameMatch[1])) throw new ProfileArchiveInputError(`Invalid context file name: ${contextFileName}`)
    contextFileNames.add(contextFileName)
  }
  return [...contextFileNames]
}

export function parseArchiveEntriesInput(input) {
  if (!isPlainObject(input)) throw new ProfileArchiveInputError('Archive input must be a JSON object')
  const unknownKey = Object.keys(input).find((key) => key !== 'profile' && key !== 'context')
  if (unknownKey !== undefined) throw new ProfileArchiveInputError(`Unknown archive input key: ${unknownKey}`)
  const profileEntries = Object.hasOwn(input, 'profile') ? input.profile : []
  const contextEntries = Object.hasOwn(input, 'context') ? input.context : []
  const fieldsByDomain = groupProfileFieldsByDomain(profileEntries)
  const contextFileNames = parseContextArchiveEntries(contextEntries)
  if (fieldsByDomain.size === 0 && contextFileNames.length === 0) throw new ProfileArchiveInputError('Archive input must name at least one profile field or context file')
  return { fieldsByDomain, contextFileNames }
}

async function assertRegularFile(filePath, missingMessage, irregularMessage) {
  let fileStats
  try {
    fileStats = await lstat(filePath)
  } catch (error) {
    if (error.code === 'ENOENT') throw new ProfileArchiveInputError(missingMessage)
    throw error
  }
  if (!fileStats.isFile()) throw new ProfileArchiveInputError(irregularMessage)
}

async function assertRequiredDirectoryWithoutSymlinks(directoryPath, errorMessage) {
  let directoryStats
  try {
    directoryStats = await lstat(directoryPath)
  } catch (error) {
    if (error.code === 'ENOENT') throw new ProfileArchiveInputError(errorMessage)
    throw error
  }
  if (!directoryStats.isDirectory()) throw new ProfileArchiveInputError(errorMessage)
}

async function assertArchiveDirectoriesSafe({ profileDirectory, memoryDirectory, archiveDirectory, archiveContextDirectory, needContextArchive, environment }) {
  await assertRequiredDirectoryWithoutSymlinks(memoryDirectory, 'Memory directory is missing or not a regular directory')
  await assertRequiredDirectoryWithoutSymlinks(profileDirectory, 'Profile directory is missing or not a regular directory')
  const canonicalProfileDirectory = await canonicalDirectory(profileDirectory)
  const canonicalArchiveDirectory = await canonicalDirectory(archiveDirectory)
  if (basename(canonicalProfileDirectory) !== 'profile' || canonicalProfileDirectory === canonicalArchiveDirectory) {
    throw new ProfileArchiveInputError('Archive target must be a profile directory distinct from archive')
  }
  if (environment?.GLISSA_RUNTIME_SESSION === '1') {
    const runtimeProfileDirectory = await canonicalDirectory(resolveDataPath(environment, 'memory/profile'))
    if (canonicalProfileDirectory !== runtimeProfileDirectory) {
      throw new ProfileArchiveInputError('Runtime session may archive only its configured memory/profile directory')
    }
  }
  await assertExistingDirectoryWithoutSymlinks(archiveDirectory, 'Archive directory is not a regular directory')
  if (needContextArchive) {
    await assertExistingDirectoryWithoutSymlinks(archiveContextDirectory, 'Archive context directory is not a regular directory')
  }
}

function assertRequestedFieldsArchivable(profileFileName, profileText, fieldNames, parseProfileLine) {
  const fieldKindsByName = new Map()
  for (const line of readFrontmatter(profileText).bodyText.split(/\r?\n/)) {
    const parsedLine = parseProfileLine(line)
    if (parsedLine) fieldKindsByName.set(parsedLine.fieldName, parsedLine.kind)
  }
  for (const fieldName of fieldNames) {
    const fieldKind = fieldKindsByName.get(fieldName)
    if (fieldKind === undefined) throw new ProfileArchiveInputError(`Unknown field in ${profileFileName}: ${fieldName}`)
    if (!archivableProfileValueKinds.has(fieldKind)) throw new ProfileArchiveInputError(`Field in ${profileFileName} is a blank, not a fact: ${fieldName}`)
  }
}

function assertDreamArchiveInputAllowed(fieldsByDomain, contextFileNames, environment) {
  if (environment?.GLISSA_DREAM_SESSION !== '1') return
  let totalEntries = contextFileNames.length
  for (const [domain, fieldNames] of fieldsByDomain) {
    if (dreamProtectedDomains.has(domain)) {
      throw new ProfileArchiveInputError(`Dream run may not archive protected profile domain: ${domain}`)
    }
    totalEntries += fieldNames.size
    for (const fieldName of fieldNames) {
      if (dreamProtectedFieldPatterns.some((pattern) => pattern.test(fieldName))) {
        throw new ProfileArchiveInputError(`Dream run may not archive protected profile field in ${domain}.md: ${fieldName}`)
      }
    }
  }
  if (totalEntries > maxDreamArchiveBatchEntries) {
    throw new ProfileArchiveInputError(`Dream run archive batch exceeds ${maxDreamArchiveBatchEntries} entries (${totalEntries})`)
  }
}

function assertDreamRetainsActiveTimeZone(domain, fieldNames, retainedText, parseProfileLine, environment) {
  if (environment?.GLISSA_DREAM_SESSION !== '1') return
  if (![...fieldNames].some((fieldName) => timeZoneFromFieldPrefixPattern.test(fieldName))) return
  const hasActiveStatedZone = readFrontmatter(retainedText).bodyText.split(/\r?\n/).some((line) => {
    const parsedLine = parseProfileLine(line)
    return Boolean(parsedLine && timeZoneFromFieldPrefixPattern.test(parsedLine.fieldName) && parsedLine.provenance === 'stated' && !parsedLine.untilDate)
  })
  if (!hasActiveStatedZone) {
    throw new ProfileArchiveInputError(`Dream run cannot archive the last active stated Time zone from line in ${domain}.md`)
  }
}

async function planDomainArchival({ profileDirectory, archiveDirectory, domain, fieldNames, today, environment, findProfileGrammarViolations, parseProfileLine, parseProfileValue }) {
  const profileFileName = `${domain}.md`
  const profileFilePath = resolve(profileDirectory, profileFileName)
  const archiveFilePath = resolve(archiveDirectory, profileFileName)
  await assertRegularFile(profileFilePath, `Unknown profile domain: ${domain}`, `Profile file is not a regular file: ${profileFileName}`)
  const profileText = await readFile(profileFilePath, 'utf8')
  const grammarViolations = findProfileGrammarViolations(profileText)
  if (grammarViolations.length > 0) {
    const reasonText = grammarViolations.map(({ line, reason }) => `line ${line} ${reason}`).join('; ')
    throw new ProfileArchiveInputError(`Profile ${profileFileName} fails the profile grammar: ${reasonText}`)
  }
  assertRequestedFieldsArchivable(profileFileName, profileText, fieldNames, parseProfileLine)
  const archived = archiveProfileLinesInText(profileText, today, {
    parseProfileValue,
    shouldArchiveField: ({ fieldName, profileValue }) => Boolean(profileValue && archivableProfileValueKinds.has(profileValue.kind) && fieldNames.has(fieldName)),
  })
  assertDreamRetainsActiveTimeZone(domain, fieldNames, archived.text, parseProfileLine, environment)
  const existingArchiveText = await readRegularArchiveTextOrNull(archiveFilePath, `Archive file is not a regular file: ${profileFileName}`)
  const nextArchiveText = buildNextArchiveText(existingArchiveText, domain, today, archived.archivedLines)
  return { domain, profileFileName, retainedText: archived.text, archivedLines: archived.archivedLines, nextArchiveText, archivedFieldNames: archived.archivedFieldNames }
}

export async function archiveMemoryBatch({ profileDirectory, input, today, environment, findProfileGrammarViolations, parseProfileLine, parseProfileValue }) {
  if (typeof today !== 'string' || !isCalendarDate(today)) throw new ProfileArchiveInputError(`Invalid date: ${String(today)}`)
  const { fieldsByDomain, contextFileNames } = parseArchiveEntriesInput(input)
  assertDreamArchiveInputAllowed(fieldsByDomain, contextFileNames, environment)
  const memoryDirectory = resolve(profileDirectory, '..')
  const archiveDirectory = resolve(memoryDirectory, 'archive')
  const contextDirectory = resolve(memoryDirectory, 'context')
  const archiveContextDirectory = resolve(archiveDirectory, 'context')
  await assertArchiveDirectoriesSafe({
    profileDirectory,
    memoryDirectory,
    archiveDirectory,
    archiveContextDirectory,
    needContextArchive: contextFileNames.length > 0,
    environment,
  })
  return withMemoryArchiveLock(memoryDirectory, async () => {
    await assertArchiveDirectoriesSafe({
      profileDirectory,
      memoryDirectory,
      archiveDirectory,
      archiveContextDirectory,
      needContextArchive: contextFileNames.length > 0,
      environment,
    })
    const domainPlans = []
    for (const [domain, fieldNames] of fieldsByDomain) {
      domainPlans.push(await planDomainArchival({ profileDirectory, archiveDirectory, domain, fieldNames, today, environment, findProfileGrammarViolations, parseProfileLine, parseProfileValue }))
    }
    for (const contextFileName of contextFileNames) {
      await assertRegularFile(resolve(contextDirectory, contextFileName), `Unknown context file: ${contextFileName}`, `Context file is not a regular file: ${contextFileName}`)
    }
    await Promise.all([profileDirectory, archiveDirectory].map(removeInterruptedWrites))
    const archivedProfileFields = []
    for (const domainPlan of domainPlans) {
      await writeArchivedProfileDomain({
        profileDirectory,
        archiveDirectory,
        profileFileName: domainPlan.profileFileName,
        retainedText: domainPlan.retainedText,
        archivedLines: domainPlan.archivedLines,
        nextArchiveText: domainPlan.nextArchiveText,
        today,
      })
      for (const field of domainPlan.archivedFieldNames) archivedProfileFields.push({ domain: domainPlan.domain, field })
    }
    const archivedContextFiles = []
    for (const contextFileName of contextFileNames) {
      archivedContextFiles.push(await moveContextFileToArchive({ contextDirectory, archiveContextDirectory, contextFileName }))
    }
    return { archivedProfileFields, archivedContextFiles }
  })
}
