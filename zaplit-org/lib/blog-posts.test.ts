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
    expect(sanitizeSafeHref('javascript:alert(1)')).toBe('#')
    expect(sanitizeSafeHref('//evil.invalid/phish')).toBe('#')
    expect(sanitizeXyzUrl('https://freshcredit.xyz/posts/abc')).toBe(
      'https://freshcredit.xyz/posts/abc'
    )
    const hex64 = 'b'.repeat(64)
    expect(sanitizeAgentMediaPath(`/media/${hex64}.png`)).toBe(`/media/${hex64}.png`)
  })

  it('blocks SSRF internal/IMDS/RFC6890 IPv6 ranges in isAllowedRelayUrl', () => {
    expect(isAllowedRelayUrl('https://zaplit.org')).toBe(true)
    expect(isAllowedRelayUrl('https://169.254.169.254/latest')).toBe(false)
    expect(isAllowedRelayUrl('https://[2002:c000:0204::1]/')).toBe(false)
    expect(isAllowedRelayUrl('https://[5f00::1]/')).toBe(false)
  })

  it('falls back to static posts when SOVEREIGN_AGENT_FEED_URL is untrusted', async () => {
    process.env.SOVEREIGN_AGENT_FEED_URL = 'http://169.254.169.254/latest'
    const fallback = await getAllZaplitPosts()
    expect(fallback.length).toBe(posts.length)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
