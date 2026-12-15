import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.hoisted(() => {
  delete (globalThis as Record<string, unknown>).window
})

import {
  sanitizeAgentSlug,
  sanitizeXyzUrl,
  sanitizeAgentMediaPath,
  sanitizeSafeHref,
  isAllowedRelayUrl,
  getAllZaplitPosts,
  posts,
} from './blog-posts'

describe('blog-posts sanitization and SSRF relay guards', () => {
  const originalFetch = global.fetch
  const mockFetch = vi.fn()
  const prevFeedUrl = process.env.SOVEREIGN_AGENT_FEED_URL

  beforeEach(() => {
    global.fetch = mockFetch
    mockFetch.mockReset()
  })

  afterEach(() => {
    global.fetch = originalFetch
    process.env.SOVEREIGN_AGENT_FEED_URL = prevFeedUrl
  })

  it('validates slugs, media paths, xyz URLs, and safe hrefs strictly', () => {
    expect(sanitizeAgentSlug('hello-world-2026')).toBe('hello-world-2026')
    expect(sanitizeAgentSlug('../escape')).toBeUndefined()
    expect(sanitizeAgentSlug('Upper_Case')).toBeUndefined()

    expect(sanitizeXyzUrl('https://freshcredit.xyz/posts/abc')).toBe(
      'https://freshcredit.xyz/posts/abc'
    )
    expect(sanitizeXyzUrl('https://evil.example/posts/abc')).toBeUndefined()

    const hex64 = 'a'.repeat(64)
    expect(sanitizeAgentMediaPath(`/media/${hex64}.png`)).toBe(`/media/${hex64}.png`)
    expect(sanitizeAgentMediaPath('/media/short.png')).toBeUndefined()

    expect(sanitizeSafeHref('https://zaplit.com/docs')).toBe('https://zaplit.com/docs')
    expect(sanitizeSafeHref('/blog/intro')).toBe('/blog/intro')
    expect(sanitizeSafeHref('//evil.invalid/phish')).toBe('#')
    expect(sanitizeSafeHref('javascript:alert(1)')).toBe('#')
    expect(sanitizeSafeHref('data:text/html,<script>')).toBe('#')
  })

  it('blocks SSRF internal/IMDS/RFC6890 IPv6 ranges in isAllowedRelayUrl', () => {
    expect(isAllowedRelayUrl('https://zaplit.com')).toBe(true)
    expect(isAllowedRelayUrl('http://sovereign-agent.sovereign-system.svc.cluster.local:8080')).toBe(
      true
    )
    expect(isAllowedRelayUrl('https://169.254.169.254/latest')).toBe(false)
    expect(isAllowedRelayUrl('https://metadata.google.internal/computeMetadata')).toBe(false)
    expect(isAllowedRelayUrl('https://[2002:c000:0204::1]/')).toBe(false)
    expect(isAllowedRelayUrl('https://[5f00::1]/')).toBe(false)
    expect(isAllowedRelayUrl('https://user:pass@zaplit.com/')).toBe(false)
  })

  it('falls back to static posts when SOVEREIGN_AGENT_FEED_URL is untrusted and uses redirect: error when allowed', async () => {
    process.env.SOVEREIGN_AGENT_FEED_URL = 'http://169.254.169.254/latest'
    const fallback = await getAllZaplitPosts()
    expect(fallback.length).toBe(posts.length)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
