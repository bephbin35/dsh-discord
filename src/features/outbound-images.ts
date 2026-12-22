/**
 * Outbound local-image preparation and upload.
 *
 * Assistant Markdown may reference local images (`![alt](G:/path/a.png)`).
 * `prepareOutboundImages` validates and reads those files under the same
 * bounded envelope as inbound attachments, replacing only the successfully
 * prepared references with a caption. `uploadOutboundImages` sends the bytes
 * as Discord multipart attachments in bounded batches. Neither function
 * retries an upload: an unobservable POST is never blindly re-sent.
 */

import { readFile, stat } from 'node:fs/promises'

import { ALLOWED_MENTIONS_NONE, DISCORD_SUPPRESS_NOTIFICATIONS_FLAG } from '../policy/disclosure.js'
import {
  findLocalImageRefs,
  localImageFilename,
  outboundImagePlaceholder,
  replaceOutboundImages,
} from '../stream/outbound-images.js'

/** Minimal payload needed to post one attachment to Discord. */
export interface UploadableOutboundImage {
  filename: string
  contentType: string
  data: Uint8Array
}

export interface PreparedOutboundImage extends UploadableOutboundImage {
  path: string
}

export interface SkippedOutboundImage {
  path: string
  reason: string
}

export interface PreparedOutboundImages {
  /** Text with the prepared references replaced by a short caption. */
  text: string
  images: PreparedOutboundImage[]
  skipped: SkippedOutboundImage[]
}

export interface OutboundImageLimits {
  maxFiles: number
  maxFileBytes: number
  maxTotalBytes: number
}

/** Mirrors the inbound image envelope: 10 files, 8 MiB each, 24 MiB total. */
export const DEFAULT_OUTBOUND_IMAGE_LIMITS: OutboundImageLimits = {
  maxFiles: 10,
  maxFileBytes: 8 * 1024 * 1024,
  maxTotalBytes: 24 * 1024 * 1024,
}

/** Per-message upload batch cap (Discord's default attachment budget is 10 MiB). */
const UPLOAD_BATCH_MAX_BYTES = 8 * 1024 * 1024
const UPLOAD_BATCH_MAX_FILES = 10
const DEFAULT_DISCORD_API_BASE = 'https://discord.com/api/v10'

function matchesAscii(data: Uint8Array, offset: number, text: string): boolean {
  if (data.length < offset + text.length) return false
  for (let index = 0; index < text.length; index += 1) {
    if (data[offset + index] !== text.charCodeAt(index)) return false
  }
  return true
}

/** Identify the supported image formats by magic bytes, not the extension alone. */
function sniffImageType(data: Uint8Array): string | undefined {
  if (
    data.length >= 8 &&
    data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 &&
    data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a
  ) return 'image/png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (matchesAscii(data, 0, 'GIF87a') || matchesAscii(data, 0, 'GIF89a')) return 'image/gif'
  if (matchesAscii(data, 0, 'RIFF') && matchesAscii(data, 8, 'WEBP')) return 'image/webp'
  return undefined
}

function errorReason(cause: unknown): string {
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    const code = (cause as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return 'read-failed'
}

/** Validate and read local-image references in assistant text. Never throws on one bad file. */
export async function prepareOutboundImages(
  text: string,
  options: { limits?: Partial<OutboundImageLimits> } = {},
): Promise<PreparedOutboundImages> {
  const maxFiles = options.limits?.maxFiles ?? DEFAULT_OUTBOUND_IMAGE_LIMITS.maxFiles
  const maxFileBytes = options.limits?.maxFileBytes ?? DEFAULT_OUTBOUND_IMAGE_LIMITS.maxFileBytes
  const maxTotalBytes = options.limits?.maxTotalBytes ?? DEFAULT_OUTBOUND_IMAGE_LIMITS.maxTotalBytes

  const matches = findLocalImageRefs(text)
  const replacements = new Map<number, string>()
  const images: PreparedOutboundImage[] = []
  const skipped: SkippedOutboundImage[] = []
  let totalBytes = 0

  for (const match of matches) {
    if (images.length >= maxFiles) {
      skipped.push({ path: match.path, reason: 'too-many-files' })
      continue
    }
    try {
      const info = await stat(match.path)
      if (!info.isFile()) {
        skipped.push({ path: match.path, reason: 'not-a-file' })
        continue
      }
      if (info.size > maxFileBytes) {
        skipped.push({ path: match.path, reason: 'file-too-large' })
        continue
      }
      if (totalBytes + info.size > maxTotalBytes) {
        skipped.push({ path: match.path, reason: 'total-too-large' })
        continue
      }
      const data = await readFile(match.path)
      if (data.length > maxFileBytes || totalBytes + data.length > maxTotalBytes) {
        skipped.push({ path: match.path, reason: 'file-too-large' })
        continue
      }
      const contentType = sniffImageType(data)
      if (contentType === undefined) {
        skipped.push({ path: match.path, reason: 'not-an-image' })
        continue
      }
      const filename = localImageFilename(match.path)
      images.push({ path: match.path, filename, contentType, data })
      totalBytes += data.length
      replacements.set(match.start, outboundImagePlaceholder(match, filename))
    } catch (cause: unknown) {
      skipped.push({ path: match.path, reason: errorReason(cause) })
    }
  }

  return {
    text: replaceOutboundImages(text, matches, replacements),
    images,
    skipped,
  }
}

export interface UploadOutboundImagesInput {
  channelId: string
  images: readonly UploadableOutboundImage[]
  token: string
  apiBase?: string
  fetchImpl?: typeof fetch
}

export type UploadOutboundImagesResult =
  | { outcome: 'completed'; messageIds: string[] }
  | { outcome: 'rejected'; status: number; detail: string; sent: number }
  | { outcome: 'unknown'; detail: string; sent: number }

function copyToArrayBuffer(data: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(data.byteLength)
  copy.set(data)
  return copy.buffer
}

function batchForUpload(images: readonly UploadableOutboundImage[]): UploadableOutboundImage[][] {
  const batches: UploadableOutboundImage[][] = []
  let current: UploadableOutboundImage[] = []
  let bytes = 0
  for (const image of images) {
    const size = image.data.byteLength
    if (
      current.length > 0 &&
      (current.length >= UPLOAD_BATCH_MAX_FILES || bytes + size > UPLOAD_BATCH_MAX_BYTES)
    ) {
      batches.push(current)
      current = []
      bytes = 0
    }
    current.push(image)
    bytes += size
  }
  if (current.length > 0) batches.push(current)
  return batches
}

/** Upload prepared images as Discord attachments (one POST per bounded batch). */
export async function uploadOutboundImages(
  input: UploadOutboundImagesInput,
): Promise<UploadOutboundImagesResult> {
  const doFetch = input.fetchImpl ?? fetch
  const apiBase = (input.apiBase ?? DEFAULT_DISCORD_API_BASE).replace(/\/+$/u, '')
  const url = `${apiBase}/channels/${encodeURIComponent(input.channelId)}/messages`
  const messageIds: string[] = []
  let sent = 0

  for (const batch of batchForUpload(input.images)) {
    const form = new FormData()
    form.append('payload_json', JSON.stringify({
      flags: DISCORD_SUPPRESS_NOTIFICATIONS_FLAG,
      allowed_mentions: ALLOWED_MENTIONS_NONE,
    }))
    batch.forEach((image, index) => {
      form.append(
        `files[${String(index)}]`,
        new Blob([copyToArrayBuffer(image.data)], { type: image.contentType }),
        image.filename,
      )
    })

    let response: Response
    try {
      response = await doFetch(url, {
        method: 'POST',
        headers: { Authorization: `Bot ${input.token}` },
        body: form,
      })
    } catch (cause: unknown) {
      return { outcome: 'unknown', detail: `network-unreachable: ${String(cause)}`, sent }
    }

    let bodyText = ''
    try {
      bodyText = await response.text()
    } catch {
      // An unreadable body does not change the status-based classification below.
    }
    if (!response.ok) {
      const detail = `HTTP ${String(response.status)}: ${bodyText.slice(0, 300)}`
      if (response.status >= 500 || response.status === 429) {
        return { outcome: 'unknown', detail, sent }
      }
      return { outcome: 'rejected', status: response.status, detail, sent }
    }
    let messageId: string | undefined
    try {
      const parsed: unknown = JSON.parse(bodyText)
      if (typeof parsed === 'object' && parsed !== null && 'id' in parsed) {
        const id = (parsed as { id?: unknown }).id
        if (typeof id === 'string') messageId = id
      }
    } catch {
      // A completed upload without a parseable id is still delivered.
    }
    if (messageId !== undefined) messageIds.push(messageId)
    sent += 1
  }

  return { outcome: 'completed', messageIds }
}
