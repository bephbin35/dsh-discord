/**
 * Outbound local-image tests: local Markdown detection (code spans/fences and
 * remote URLs untouched), bounded filesystem preparation, and multipart
 * Discord upload without blind retry.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import {
  findLocalImageRefs,
  replaceOutboundImages,
} from '../src/stream/outbound-images.js'
import {
  prepareOutboundImages,
  uploadOutboundImages,
  type PreparedOutboundImage,
} from '../src/features/outbound-images.js'

const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const JPEG_HEADER = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])

const tempDirs: string[] = []
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-discord-outbound-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('findLocalImageRefs', () => {
  it('extracts absolute local image references and ignores remote or relative links', () => {
    const text = [
      '前文',
      '![預覽](G:/AI/DSH/a.png)',
      '![遠端](https://example.com/b.png)',
      '![相對](images/c.png)',
      '![空格](<C:/My Folder/d.webp>)',
      '![資料](data:image/png;base64,AAAA)',
    ].join('\n')
    const refs = findLocalImageRefs(text)
    expect(refs.map(ref => ref.path)).toEqual(['G:/AI/DSH/a.png', 'C:/My Folder/d.webp'])
    expect(refs[0]?.alt).toBe('預覽')
    expect(refs[1]?.alt).toBe('空格')
  })

  it('accepts file URLs and percent-encoded local paths', () => {
    const fileUrl = pathToFileURL('C:/My Folder/e.png').href
    const refs = findLocalImageRefs([
      `![f](${fileUrl})`,
      '![g](G:/My%20Folder/f.jpg)',
    ].join('\n'))
    expect(refs).toHaveLength(2)
    expect(refs[0]?.path.replaceAll('\\', '/')).toContain('C:/My Folder/e.png')
    expect(refs[1]?.path).toBe('G:/My Folder/f.jpg')
  })

  it('ignores image syntax inside fenced code blocks and inline code spans', () => {
    const text = [
      '```md',
      '![a](G:/AI/DSH/a.png)',
      '```',
      '`![b](G:/AI/DSH/b.png)`',
      '![c](G:/AI/DSH/c.png)',
    ].join('\n')
    const refs = findLocalImageRefs(text)
    expect(refs.map(ref => ref.path)).toEqual(['G:/AI/DSH/c.png'])
  })

  it('replaces only selected references and keeps the rest byte-identical', () => {
    const text = 'A ![x](G:/a.png) B ![y](G:/b.png) C'
    const refs = findLocalImageRefs(text)
    expect(refs).toHaveLength(2)
    const first = refs[0]
    expect(first).toBeDefined()
    if (first === undefined) return
    expect(replaceOutboundImages(text, refs, new Map([[first.start, '🖼️ x']])))
      .toBe('A 🖼️ x B ![y](G:/b.png) C')
  })
})

describe('prepareOutboundImages', () => {
  it('reads valid PNG/JPEG files and replaces their Markdown with a caption', async () => {
    const dir = await makeTempDir()
    const png = join(dir, 'a.png')
    const jpg = join(dir, 'b.jpg')
    await writeFile(png, PNG_HEADER)
    await writeFile(jpg, JPEG_HEADER)
    const text = `一 ![預覽](${png.replaceAll('\\', '/')})\n二 ![形象](${jpg.replaceAll('\\', '/')})`
    const prepared = await prepareOutboundImages(text)
    expect(prepared.skipped).toEqual([])
    expect(prepared.images).toHaveLength(2)
    expect(prepared.images[0]?.filename).toBe('a.png')
    expect(prepared.images[0]?.contentType).toBe('image/png')
    expect(prepared.images[1]?.contentType).toBe('image/jpeg')
    expect(prepared.text).toContain('🖼️ 預覽')
    expect(prepared.text).toContain('🖼️ 形象')
    expect(prepared.text).not.toContain('a.png')
  })

  it('keeps the Markdown unchanged for missing, non-image, and oversized files', async () => {
    const dir = await makeTempDir()
    const fake = join(dir, 'fake.png')
    await writeFile(fake, 'not an image')
    const big = join(dir, 'big.png')
    await writeFile(big, new Uint8Array(32))
    const fakeMarkdown = `![假](${fake.replaceAll('\\', '/')})`
    const bigMarkdown = `![大](${big.replaceAll('\\', '/')})`
    const missingMarkdown = `![缺](${join(dir, 'missing.png').replaceAll('\\', '/')})`
    const prepared = await prepareOutboundImages(`${fakeMarkdown}\n${bigMarkdown}\n${missingMarkdown}`, {
      limits: { maxFileBytes: 16 },
    })
    expect(prepared.images).toEqual([])
    expect(prepared.text).toContain(fakeMarkdown)
    expect(prepared.text).toContain(bigMarkdown)
    expect(prepared.text).toContain(missingMarkdown)
    expect(prepared.skipped.map(item => item.reason)).toEqual(expect.arrayContaining([
      'not-an-image',
      'file-too-large',
      'ENOENT',
    ]))
  })

  it('caps the number of uploaded files and skips the extra references', async () => {
    const dir = await makeTempDir()
    const lines: string[] = []
    for (const name of ['a.png', 'b.png', 'c.png']) {
      const file = join(dir, name)
      await writeFile(file, PNG_HEADER)
      lines.push(`![](${file.replaceAll('\\', '/')})`)
    }
    const prepared = await prepareOutboundImages(lines.join('\n'), { limits: { maxFiles: 2 } })
    expect(prepared.images).toHaveLength(2)
    expect(prepared.skipped).toHaveLength(1)
    expect(prepared.skipped[0]?.reason).toBe('too-many-files')
    expect(prepared.skipped[0]?.path).toContain('c.png')
    expect(prepared.text).toContain(lines[2] ?? '')
  })
})

describe('uploadOutboundImages', () => {
  function urlOf(input: RequestInfo | URL): string {
    if (typeof input === 'string') return input
    if (input instanceof URL) return input.href
    return input.url
  }

  function tinyImage(name: string): PreparedOutboundImage {
    return { path: `G:/tmp/${name}`, filename: name, contentType: 'image/png', data: PNG_HEADER }
  }

  it('posts multipart form data with files and the non-pinging payload', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fakeFetch: typeof fetch = (input, init) => {
      calls.push({ url: urlOf(input), init: init ?? {} })
      return Promise.resolve(new Response(JSON.stringify({ id: 'msg-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
    }
    const result = await uploadOutboundImages({
      channelId: 'thread-1',
      token: 'test-token',
      images: [tinyImage('a.png')],
      fetchImpl: fakeFetch,
    })
    expect(result).toEqual({ outcome: 'completed', messageIds: ['msg-1'] })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('https://discord.com/api/v10/channels/thread-1/messages')
    const headers = new Headers(calls[0]?.init.headers)
    expect(headers.get('authorization')).toBe('Bot test-token')
    expect(headers.get('content-type')).toBeNull()
    const form = calls[0]?.init.body
    expect(form).toBeInstanceOf(FormData)
    const payload = JSON.parse((form as FormData).get('payload_json') as string) as {
      flags: number
      allowed_mentions: { parse: string[] }
    }
    expect(payload.allowed_mentions).toEqual({ parse: [] })
    expect(payload.flags & (1 << 12)).toBe(1 << 12)
    const file = (form as FormData).get('files[0]') as File
    expect(file.name).toBe('a.png')
    expect(file.type).toBe('image/png')
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([...PNG_HEADER])
  })

  it('splits more than ten images across multiple messages', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fakeFetch: typeof fetch = (input, init) => {
      calls.push({ url: urlOf(input), init: init ?? {} })
      return Promise.resolve(new Response(JSON.stringify({ id: `m-${String(calls.length)}` }), { status: 200 }))
    }
    const images = Array.from({ length: 11 }, (_, index) => tinyImage(`${String(index)}.png`))
    const result = await uploadOutboundImages({
      channelId: 'thread-1',
      token: 't',
      images,
      fetchImpl: fakeFetch,
    })
    expect(calls).toHaveLength(2)
    expect((calls[0]?.init.body as FormData).getAll('files[0]')).toHaveLength(1)
    expect(result.outcome).toBe('completed')
    if (result.outcome === 'completed') expect(result.messageIds).toEqual(['m-1', 'm-2'])
  })

  it('classifies 4xx as rejected and never retries network failures', async () => {
    let attempts = 0
    const rejectFetch: typeof fetch = () => {
      attempts += 1
      return Promise.resolve(new Response('{"code":50035,"message":"bad"}', { status: 400 }))
    }
    const rejected = await uploadOutboundImages({
      channelId: 'thread-1',
      token: 't',
      images: [tinyImage('a.png')],
      fetchImpl: rejectFetch,
    })
    expect(attempts).toBe(1)
    expect(rejected.outcome).toBe('rejected')
    if (rejected.outcome === 'rejected') expect(rejected.status).toBe(400)

    let networkAttempts = 0
    const networkFetch: typeof fetch = () => {
      networkAttempts += 1
      return Promise.reject(new Error('socket closed'))
    }
    const unknown = await uploadOutboundImages({
      channelId: 'thread-1',
      token: 't',
      images: [tinyImage('a.png')],
      fetchImpl: networkFetch,
    })
    expect(networkAttempts).toBe(1)
    expect(unknown.outcome).toBe('unknown')
  })
})
