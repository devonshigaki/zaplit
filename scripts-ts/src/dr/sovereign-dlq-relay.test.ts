import { describe, it, expect, vi, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  isAllowedSovereignFormUrl,
  normalizeDlqPayloadForSovereign,
  dispatchSovereignDlqReplay,
} from './sovereign-dlq-relay.js';
import { DlqStatus, FailureCategory, type DlqEntry } from '../dlq/types.js';

function makeEntry(overrides: Partial<DlqEntry> = {}): DlqEntry {
  return {
    id: 'dlq-test-1',
    execution_id: 'exec-1',
    original_payload: {
      body: {
        formType: 'contact',
        data: {
          email: 'Lead@Example.COM ',
          name: 'Ada Lovelace',
          company: 'Analytical Engines',
          subject: 'Enterprise pilot',
          message: 'Interested in isolated agent deployments.',
        },
      },
    },
    error_message: 'HTTP 503',
    error_category: FailureCategory.TRANSIENT,
    status: DlqStatus.PENDING_RETRY,
    retry_count: 1,
    max_retries: 5,
    first_failure_at: new Date(),
    last_failure_at: new Date(),
    retry_history: [],
    form_type: 'contact',
    environment: 'production',
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  };
}

describe('sovereign-dlq-relay', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.SOVEREIGN_AGENT_FORM_URL;
    delete process.env.FORMS_WEBHOOK_SECRET;
  });

  it('validates Sovereign relay URLs fail-closed against SSRF hosts', () => {
    expect(isAllowedSovereignFormUrl('https://zaplit.com/webhooks/forms/zaplit-inc')).toBe(true);
    expect(isAllowedSovereignFormUrl('http://sovereign-agent.sovereign-system.svc.cluster.local:8080/webhooks/forms/zaplit-inc')).toBe(true);
    expect(isAllowedSovereignFormUrl('http://169.254.169.254/latest/meta-data')).toBe(false);
    expect(isAllowedSovereignFormUrl('https://metadata.google.internal/computeMetadata')).toBe(false);
    expect(isAllowedSovereignFormUrl('https://[2002:7f00:1::]/hook')).toBe(false);
    expect(isAllowedSovereignFormUrl('https://[5f00::1]/hook')).toBe(false);
    expect(isAllowedSovereignFormUrl('https://[3fff::1]/hook')).toBe(false);
    expect(isAllowedSovereignFormUrl('https://[2001:db8::1]/hook')).toBe(false);
    expect(isAllowedSovereignFormUrl('https://user:pass@zaplit.com/hook')).toBe(false);
    expect(isAllowedSovereignFormUrl('https://evil.example/hook')).toBe(false);
  });

  it('normalizes nested DlqEntry payloads into SupportInboundEvent shape', () => {
    const normalized = normalizeDlqPayloadForSovereign(makeEntry());
    expect(normalized).toEqual({
      channel: 'zaplit_contact',
      sender: 'lead@example.com',
      sender_name: 'Ada Lovelace',
      organization: 'Analytical Engines',
      subject: 'contact: Enterprise pilot',
      body: 'Interested in isolated agent deployments.',
    });
  });

  it('signs timestamped HMAC payload, enforces redirect:error, and bounds error snippet reads', async () => {
    process.env.SOVEREIGN_AGENT_FORM_URL = 'https://zaplit.com/webhooks/forms/zaplit-inc';
    process.env.FORMS_WEBHOOK_SECRET = 'dlq-secret-key';

    const fetchMock = vi.fn().mockResolvedValue(
      new Response('ok', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const okRes = await dispatchSovereignDlqReplay(makeEntry(), undefined, { 'X-DLQ-Manual': 'true' });
    expect(okRes.success).toBe(true);
    expect(okRes.httpStatusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.redirect).toBe('error');
    const hdrs = init.headers as Record<string, string>;
    const expectedSig = createHmac('sha256', 'dlq-secret-key')
      .update(`${hdrs['x-sovereign-form-timestamp']}:${init.body}`)
      .digest('hex');
    expect(hdrs['x-sovereign-form-signature']).toBe(expectedSig);
    expect(hdrs['X-DLQ-Manual']).toBe('true');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('x'.repeat(10_000), { status: 502 })),
    );
    const errRes = await dispatchSovereignDlqReplay(makeEntry());
    expect(errRes.success).toBe(false);
    expect(errRes.httpStatusCode).toBe(502);
    expect((errRes.error || '').length).toBeLessThanOrEqual(220);
  });
});
