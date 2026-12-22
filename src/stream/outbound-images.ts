/**
 * Local-image references in assistant Markdown.
 *
 * The Discord adapter is text-outbound by default. To let an agent return
 * images it already has on disk, it writes a standard Markdown image whose
 * destination is an absolute local path (optionally a `file:` URL), e.g.
 * `![preview](G:/AI/DSH/comfyui/preview/a.png)`. The host reads that file,
 * uploads the bytes as a Discord attachment, and replaces the Markdown with
 * a short caption in the delivered text.
 *
 * This module is pure: no filesystem or network I/O. Links inside fenced
 * code blocks and inline code spans are left alone, and remote URLs (http,
 * https, data, ...) are never treated as local files.
 */

import { fileURLToPath } from 'node:url'

export interface LocalImageMatch {
  /** Start offset of the whole `![alt](dest)` span. */
  start: number
  /** End offset (exclusive) of the whole span. */
  end: number
  /** Absolute local filesystem path resolved from the destination. */
  path: string
  /** Markdown alt text, possibly empty. */
  alt: string
}

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])
const IMAGE_MARKDOWN = /!\[([^\]\n]*)\]\((?:<([^>\n]+)>|([^)\n]+))\)/gu
const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]/u
const URI_SCHEME = /^[a-z][a-z0-9+.-]*:/iu
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/u
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/u

type Range = readonly [number, number]

function baseNameOf(path: string): string {
  const pieces = path.split(/[\\/]/u)
  return pieces[pieces.length - 1] ?? path
}

function extensionOf(path: string): string {
  const name = baseNameOf(path)
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot).toLowerCase()
}

/** Turn a Markdown image destination into an absolute local image path, or undefined. */
function resolveLocalImagePath(destination: string): string | undefined {
  let value = destination.trim()
  if (value === '') return undefined
  if (value.toLowerCase().startsWith('file:')) {
    try {
      value = fileURLToPath(value)
    } catch {
      return undefined
    }
  } else if (!WINDOWS_ABSOLUTE.test(value) && URI_SCHEME.test(value)) {
    // Remote/data links are Discord's or the browser's business, not ours.
    return undefined
  } else if (value.includes('%')) {
    try {
      value = decodeURIComponent(value)
    } catch {
      // Keep the literal path when the percent sequence is not valid.
    }
  }
  const absolute = WINDOWS_ABSOLUTE.test(value) || value.startsWith('\\\\') || value.startsWith('/')
  if (!absolute) return undefined
  if (!IMAGE_EXTENSIONS.has(extensionOf(value))) return undefined
  return value
}

function fencedRanges(text: string): Range[] {
  const ranges: Range[] = []
  let open: { start: number; char: string; length: number } | undefined
  let offset = 0
  for (const rawLine of text.split('\n')) {
    const lineEnd = offset + rawLine.length
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (open === undefined) {
      const match = FENCE_OPEN.exec(line)
      if (match !== null) {
        const ticks = match[1] ?? ''
        const char = ticks.charAt(0)
        if (char !== '') open = { start: offset, char, length: ticks.length }
      }
    } else {
      const match = FENCE_CLOSE.exec(line)
      if (match !== null) {
        const ticks = match[1] ?? ''
        if (ticks.charAt(0) === open.char && ticks.length >= open.length) {
          ranges.push([open.start, lineEnd])
          open = undefined
        }
      }
    }
    offset = lineEnd + 1
  }
  if (open !== undefined) ranges.push([open.start, text.length])
  return ranges
}

function inlineCodeRanges(text: string, blocked: readonly Range[]): Range[] {
  const ranges: Range[] = []
  let index = 0
  while (index < text.length) {
    const hit = blocked.find(([start, end]) => index >= start && index < end)
    if (hit !== undefined) {
      index = hit[1]
      continue
    }
    if (text.charAt(index) !== '`') {
      index += 1
      continue
    }
    let run = 0
    while (text.charAt(index + run) === '`') run += 1
    const needle = '`'.repeat(run)
    let found = -1
    let search = index + run
    while (search < text.length) {
      const next = text.indexOf(needle, search)
      if (next < 0) break
      const beforeOk = next === 0 || text.charAt(next - 1) !== '`'
      const after = next + run
      const afterOk = after >= text.length || text.charAt(after) !== '`'
      if (beforeOk && afterOk) {
        found = next
        break
      }
      search = next + 1
    }
    if (found < 0) {
      index += run
      continue
    }
    ranges.push([index, found + run])
    index = found + run
  }
  return ranges
}

/** Find Markdown images in `text` whose destination is an absolute local image file. */
export function findLocalImageRefs(text: string): LocalImageMatch[] {
  const fenced = fencedRanges(text)
  const protectedRanges: Range[] = [...fenced, ...inlineCodeRanges(text, fenced)]
  const isProtected = (start: number, end: number): boolean =>
    protectedRanges.some(([a, b]) => start < b && end > a)

  const refs: LocalImageMatch[] = []
  for (const match of text.matchAll(IMAGE_MARKDOWN)) {
    const start = match.index
    const end = start + match[0].length
    if (isProtected(start, end)) continue
    const alt = match[1] ?? ''
    const destination = match[2] ?? match[3] ?? ''
    const path = resolveLocalImagePath(destination)
    if (path === undefined) continue
    refs.push({ start, end, path, alt })
  }
  return refs
}

/** The plain-text stand-in left in the delivered answer for one uploaded image. */
export function outboundImagePlaceholder(match: LocalImageMatch, filename: string): string {
  const label = match.alt.trim()
  return `🖼️ ${label === '' ? filename : label}`
}

/**
 * Replace only the refs present in `replacements` (keyed by their start offset)
 * with their placeholder; every other span stays byte-identical.
 */
export function replaceOutboundImages(
  text: string,
  matches: readonly LocalImageMatch[],
  replacements: ReadonlyMap<number, string>,
): string {
  let output = ''
  let cursor = 0
  for (const match of matches) {
    const replacement = replacements.get(match.start)
    if (replacement === undefined) continue
    output += text.slice(cursor, match.start) + replacement
    cursor = match.end
  }
  output += text.slice(cursor)
  return output
}

/** The filename used as the Discord attachment name. */
export function localImageFilename(path: string): string {
  return baseNameOf(path)
}
