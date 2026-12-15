import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createHmac } from 'crypto'
import { NextRequest } from 'next/server'

const mockCheckRateLimit = vi.fn()

vi.mock('@/lib/redis/rate-limiter', () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}))

import { POST, GET } from './route'

describe('/api/submit-form route', () => {
  const originalFetch = global.fetch
  const mockFetch = vi.fn()
  const prevUrl = process.env.SOVEREIGN_AGENT_FORM_URL
  const prevSecret = process.env.FORMS_WEBHOOK_SECRET
  const prevSalt = process.env.IP_HASH_SALT

  beforeEach(() => {
    global.fetch = mockFetch
    mockFetch.mockReset()
    mockCheckRateLimit.mockReset()
    mockCheckRateLimit.mockResolvedValue({
      allowed: true,
      remaining: 9,
      resetTime: Date.now() + 60_000,
    })
    process.env.SOVEREIGN_AGENT_FORM_URL = 'https://zaplit.com/webhooks/forms/zaplit-inc'
    process.env.FORMS_WEBHOOK_SECRET = 'test-forms-secret-0123456789abcdef'
    process.env.IP_HASH_SALT = 'test-ip-hash-salt-0123456789abcdef'
  })

  afterEach(() => {
    global.fetch = originalFetch
    process.env.SOVEREIGN_AGENT_FORM_URL = prevUrl
    process.env.FORMS_WEBHOOK_SECRET = prevSecret
    process.env.IP_HASH_SALT = prevSalt
  })

  function makeReq(body: unknown, rawText?: string): NextRequest {
    return new NextRequest('https://zaplit.com/api/submit-form', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '198.51.100.42',
      },
      body: rawText ?? JSON.stringify(body),
    })
  }

  it('returns health payload with Cache-Control: no-store on GET', async () => {
    const resp = await GET()
    expect(resp.status).toBe(200)
    expect(resp.headers.get('cache-control')).toBe('no-store')
    const json = await resp.json()
    expect(json.service).toBe('zaplit-com')
  })

  it('enforces 429 with Retry-After when rate-limited', async () => {
    mockCheckRateLimit.mockResolvedValueOnce({
      allowed: false,
      remaining: 0,
      resetTime: Date.now() + 30_000,
      retryAfter: 30,
    })
    const resp = await POST(makeReq({ formType: 'newsletter', data: { email: 'a@acme.io' } }))
    expect(resp.status).toBe(429)
    expect(resp.headers.get('retry-after')).toBe('30')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('rejects oversized body (>64KiB) with 413', async () => {
    const huge = 'x'.repeat(65 * 1024)
    const resp = await POST(makeReq(null, JSON.stringify({ formType: 'contact', data: { message: huge } })))
    expect(resp.status).toBe(413)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('silently drops honeypot bot submissions without relaying', async () => {
    const resp = await POST(
      makeReq({
        formType: 'contact',
        data: {
          name: 'Bot',
          email: 'bot@acme.io',
          message: 'spam link message for honeypot test',
          website: 'https://spam.invalid',
        },
      })
    )
    expect(resp.status).toBe(200)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('rejects untrusted SSRF relay URLs without calling fetch', async () => {
    process.env.SOVEREIGN_AGENT_FORM_URL = 'http://169.254.169.254/latest/meta-data/'
    const resp = await POST(
      makeReq({
        formType: 'newsletter',
        data: { email: 'ada@acme.io' },
      })
    )
    expect(resp.status).toBe(502)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('relays valid submissions with HMAC-SHA256 signature and redirect: error', async () => {
    mockFetch.mockResolvedValueOnce(new Response('ok', { status: 200 }))
    const resp = await POST(
      makeReq({
        formType: 'contact',
        data: {
          name: 'Ada Lovelace',
          email: 'ada@acme.io',
          message: 'Interested in enterprise isolation.',
        },
      })
    )
    expect(resp.status).toBe(200)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    const [url, init] = mockFetch.mock.calls[0]
    expect(url).toBe('https://zaplit.com/webhooks/forms/zaplit-inc')
    expect(init.redirect).toBe('error')
    const hdrs = init.headers as Record<string, string>
    const expectedSig = createHmac('sha256', process.env.FORMS_WEBHOOK_SECRET!)
      .update(`${hdrs['x-sovereign-form-timestamp']}:${init.body}`)
      .digest('hex')
    expect(hdrs['x-sovereign-form-signature']).toBe(expectedSig)
  })
})
