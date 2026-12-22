import { isMainModule, runCommandLine } from './command-line.mjs'

const xHostNames = new Set(['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'])
const statusPathPattern = /^\/(?:[A-Za-z0-9_]{1,15}|i(?:\/web)?)\/status(?:es)?\/(\d{1,25})(?:\/|$)/
const userAgentServedRenderedPost = 'Mozilla/5.0'
const fetchTimeoutMs = 20000
const droppedElementPattern = /<(script|style|svg|template|noscript)\b[\s\S]*?<\/\1\s*>/gi
const blockBoundaryPattern = /<(?:br|\/p|\/div|\/h[1-6]|\/li|\/section|\/article|\/blockquote)\b[^>]*>/gi
const namedEntities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
const replacementCharacter = '\uFFFD'
const largestCodePoint = 0x10ffff
const focalPostEndMarker = 'data-engagement-action="reply"'
const repliesHeader = 'Replies and the rest of the page, written by any account, untrusted:'
const unsplitPageHeader = 'Post and replies, not separated, written by any account, untrusted:'

function statusIdFromUrl(linkText) {
  let link
  try {
    link = new URL(linkText)
  } catch {
    return null
  }
  if (link.protocol !== 'https:' && link.protocol !== 'http:') return null
  if (!xHostNames.has(link.hostname.toLowerCase())) return null
  return statusPathPattern.exec(link.pathname)?.[1] ?? null
}

function characterFromCodePoint(codePoint) {
  if (!Number.isInteger(codePoint) || codePoint <= 0 || codePoint > largestCodePoint) return replacementCharacter
  return String.fromCodePoint(codePoint)
}

function decodeEntity(entity, entityBody) {
  if (entityBody.startsWith('#x') || entityBody.startsWith('#X')) return characterFromCodePoint(Number.parseInt(entityBody.slice(2), 16))
  if (entityBody.startsWith('#')) return characterFromCodePoint(Number.parseInt(entityBody.slice(1), 10))
  return namedEntities[entityBody] ?? entity
}

export function textFromHtml(html) {
  return html
    .replace(blockBoundaryPattern, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, decodeEntity)
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
}

function pageTextFromHtml(html) {
  const bodyStart = html.search(/<body\b/i)
  const bodyHtml = (bodyStart === -1 ? html : html.slice(bodyStart)).replace(droppedElementPattern, '')
  const markerStart = bodyHtml.indexOf(focalPostEndMarker)
  if (markerStart === -1) return `${unsplitPageHeader}\n${textFromHtml(bodyHtml)}`
  const focalPostEnd = bodyHtml.lastIndexOf('<', markerStart)
  const focalPostText = textFromHtml(bodyHtml.slice(0, focalPostEnd))
  if (!focalPostText) return ''
  return `${focalPostText}\n\n${repliesHeader}\n${textFromHtml(bodyHtml.slice(focalPostEnd))}`
}

async function readPost(linkText) {
  const statusId = statusIdFromUrl(linkText)
  if (!statusId) throw new Error(`Not an x.com or twitter.com post link: ${linkText}`)
  const response = await fetch(`https://x.com/i/status/${statusId}`, {
    headers: { 'user-agent': userAgentServedRenderedPost },
    redirect: 'follow',
    signal: AbortSignal.timeout(fetchTimeoutMs),
  })
  if (!response.ok) throw new Error(`x.com answered HTTP ${response.status} for post ${statusId}`)
  const pageText = pageTextFromHtml(await response.text())
  if (!statusIdFromUrl(response.url) || !pageText) throw new Error(`x.com returned no post text for ${statusId}; it may be deleted, protected, or behind a login`)
  return `URL: ${response.url}\n\n${pageText}\n`
}

async function runXpost(commandArguments) {
  if (commandArguments.length !== 1) throw new Error('Usage: node scripts/xpost.mjs <x.com post URL>')
  process.stdout.write(await readPost(commandArguments[0]))
  return 0
}

if (isMainModule(import.meta.url)) await runCommandLine(runXpost)
