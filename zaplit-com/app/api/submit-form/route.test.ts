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
  const prevAllowedHosts = process.env.SOVEREIGN_AGENT_ALLOWED_HOSTS
  const prevNodeEnv = process.env.NODE_ENV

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
    delete process.env.SOVEREIGN_AGENT_ALLOWED_HOSTS
  })

  afterEach(() => {
    global.fetch = originalFetch
    process.env.SOVEREIGN_AGENT_FORM_URL = prevUrl
    process.env.FORMS_WEBHOOK_SECRET = prevSecret
    process.env.IP_HASH_SALT = prevSalt
    process.env.SOVEREIGN_AGENT_ALLOWED_HOSTS = prevAllowedHosts
    ;(process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv
  })

  function makeReq(body: unknown, rawText?: string, extraHeaders?: Record<string, string>): NextRequest {
    return new NextRequest('https://zaplit.com/api/submit-form', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '198.51.100.42',
        ...extraHeaders,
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

  it('rejects SSRF relay URLs with credentials, private IPs, IPv6 ULA, or .internal hosts', async () => {
    const blockedUrls = [
      'https://user:pass@zaplit.com/hook',
      'https://10.0.0.1/hook',
      'https://172.16.0.1/hook',
      'https://192.168.1.1/hook',
      'https://100.64.0.1/hook',
      'https://127.0.0.1/hook',
      'https://[::1]/hook',
      'https://[fc00::1]/hook',
      'https://[fe80::1]/hook',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://service.internal/hook',
    ]

    for (const url of blockedUrls) {
      process.env.SOVEREIGN_AGENT_FORM_URL = url
      const resp = await POST(
        makeReq({ formType: 'newsletter', data: { email: 'ada@zaplit-test.invalid' } })
      )
      expect(resp.status).toBe(502)
    }
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('rejects http://localhost in production but allows cluster-local http:// and custom allowlist', async () => {
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
    process.env.SOVEREIGN_AGENT_FORM_URL = 'http://localhost:3000/hook'
    const blockedResp = await POST(
      makeReq({ formType: 'newsletter', data: { email: 'ada@zaplit-test.invalid' } })
    )
    expect(blockedResp.status).toBe(502)
    expect(mockFetch).not.toHaveBeenCalled()

    mockFetch.mockResolvedValueOnce(new Response('ok', { status: 200 }))
    process.env.SOVEREIGN_AGENT_FORM_URL = 'http://sovereign-agent.sovereign-system.svc.cluster.local/forms'
    const clusterResp = await POST(
      makeReq({ formType: 'newsletter', data: { email: 'ada@zaplit-test.invalid' } })
    )
    expect(clusterResp.status).toBe(200)

    mockFetch.mockResolvedValueOnce(new Response('ok', { status: 200 }))
    process.env.SOVEREIGN_AGENT_ALLOWED_HOSTS = 'hooks.partner.example'
    process.env.SOVEREIGN_AGENT_FORM_URL = 'https://hooks.partner.example/forms'
    const allowlistResp = await POST(
      makeReq({ formType: 'newsletter', data: { email: 'ada@zaplit-test.invalid' } })
    )
    expect(allowlistResp.status).toBe(200)
  })

  it('strips trusted proxy hops from x-forwarded-for but stops at untrusted IPs', async () => {
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }))
    const basePayload = { formType: 'newsletter', data: { email: 'ada@zaplit-test.invalid' } }

    await POST(makeReq(basePayload, undefined, { 'x-forwarded-for': '203.0.113.9' }))
    const directHash = mockCheckRateLimit.mock.calls[0][0]

    await POST(
      makeReq(basePayload, undefined, {
        'x-forwarded-for': '203.0.113.9, 10.0.0.5, 172.16.1.2, 192.168.0.1, 100.64.0.1, ::ffff:127.0.0.1, fc00::1',
      })
    )
    const viaTrustedProxiesHash = mockCheckRateLimit.mock.calls[1][0]
    expect(viaTrustedProxiesHash).toBe(directHash)

    await POST(
      makeReq(basePayload, undefined, {
        'x-forwarded-for': '203.0.113.9, 172.15.0.1, 10.0.0.5',
      })
    )
    const viaUntrustedHash = mockCheckRateLimit.mock.calls[2][0]
    expect(viaUntrustedHash).not.toBe(directHash)
  })

  it('validates JSON structure, formType, and schema fields with 400 responses', async () => {
    const invalidJsonResp = await POST(makeReq(null, '{bad json'))
    expect(invalidJsonResp.status).toBe(400)

    const arrayResp = await POST(makeReq(null, '[]'))
    expect(arrayResp.status).toBe(400)

    const badTypeResp = await POST(makeReq({ formType: 'unknown', data: {} }))
    expect(badTypeResp.status).toBe(400)

    const badDataResp = await POST(makeReq({ formType: 'newsletter', data: { email: 'not-an-email' } }))
    expect(badDataResp.status).toBe(400)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
