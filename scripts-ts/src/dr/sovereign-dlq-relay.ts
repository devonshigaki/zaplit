import { createHmac } from 'node:crypto';
import type { DlqEntry } from '../dlq/types.js';

const MAX_ERROR_BODY_BYTES = 4096;
const BLOCKED_RELAY_PREFIXES = [
  '10.', '192.168.', '169.254.', '0.', '192.0.0.', '192.0.2.', '198.51.100.', '203.0.113.',
  '::', '::ffff:', '[::', '64:ff9b:', '[64:ff9b:', '[fc', '[fd', '[fe8', '[fe9', '[fea',
  '[feb', '[fec', '[fed', '[fee', '[fef', '[ff', '[100:', '[2001:0:', '[2001::',
  '[2001:db8:', '[2002:', '[3fff:', '[5f00:',
] as const;

export function isAllowedSovereignFormUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    const imdsHost = ['metadata', 'google', 'internal'].join('.');
    if (!host || host === '169.254.169.254' || host === imdsHost || host.endsWith('.internal')) {
      return false;
    }
    const isLoopback = host === 'localhost' || host === '::1' || host === '[::1]' || host.startsWith('127.');
    const isPrivateIp =
      host === '::' ||
      BLOCKED_RELAY_PREFIXES.some((prefix) => host.startsWith(prefix)) ||
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
      /^198\.1[89]\./.test(host) ||
      /^(22[4-9]|23\d|24\d|25[0-5])\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host);

    if (parsed.protocol === 'http:') {
      if (host === 'sovereign-agent.sovereign-system.svc.cluster.local') return true;
      return process.env.NODE_ENV !== 'production' && isLoopback;
    }
    if (parsed.protocol === 'https:') {
      if (isLoopback || isPrivateIp) return false;
      const matchesBase = (base: string) => host === base || host.endsWith(`.${base}`);
      return (
        matchesBase('zaplit.com') ||
        matchesBase('zaplit.org') ||
        matchesBase('shigaki.org') ||
        host === 'sovereign-agent.sovereign-system.svc.cluster.local'
      );
    }
    return false;
  } catch {
    return false;
  }
}

export function normalizeDlqPayloadForSovereign(entry: DlqEntry): Record<string, unknown> {
  const raw = (entry.original_payload || {}) as Record<string, unknown>;
  const bodyObj =
    raw.body && typeof raw.body === 'object' && !Array.isArray(raw.body)
      ? (raw.body as Record<string, unknown>)
      : raw;
  const dataObj =
    bodyObj.data && typeof bodyObj.data === 'object' && !Array.isArray(bodyObj.data)
      ? (bodyObj.data as Record<string, unknown>)
      : bodyObj;

  const sender =
    typeof dataObj.email === 'string'
      ? dataObj.email.trim().toLowerCase()
      : typeof raw.sender === 'string'
      ? raw.sender.trim().toLowerCase()
      : '';
  const senderName =
    typeof dataObj.name === 'string'
      ? dataObj.name.trim()
      : typeof raw.sender_name === 'string'
      ? raw.sender_name.trim()
      : undefined;
  const organization =
    typeof dataObj.company === 'string'
      ? dataObj.company.trim()
      : typeof raw.organization === 'string'
      ? raw.organization.trim()
      : undefined;
  const formType =
    typeof bodyObj.formType === 'string' ? bodyObj.formType : entry.form_type || 'contact';
  const subject =
    typeof raw.subject === 'string' && raw.subject.trim()
      ? raw.subject.trim()
      : `${formType}${typeof dataObj.subject === 'string' && dataObj.subject.trim() ? `: ${dataObj.subject.trim()}` : ''}`;
  const bodyText =
    typeof dataObj.message === 'string' && dataObj.message.trim()
      ? dataObj.message.trim()
      : typeof raw.body === 'string' && raw.body.trim()
      ? raw.body.trim()
      : `${formType} DLQ replay (${entry.id})`;

  return {
    channel: typeof raw.channel === 'string' ? raw.channel : `zaplit_${formType}`,
    sender,
    sender_name: senderName,
    organization,
    subject,
    body: bodyText,
  };
}

async function readBoundedErrorSnippet(response: Response): Promise<string> {
  if (!response.body) return `HTTP ${response.status}`;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_ERROR_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const take = Math.min(value.byteLength, MAX_ERROR_BODY_BYTES - total);
        chunks.push(value.subarray(0, take));
        total += take;
        if (total >= MAX_ERROR_BODY_BYTES) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder('utf-8').decode(merged).slice(0, 200);
}

export async function dispatchSovereignDlqReplay(
  entry: DlqEntry,
  overrideUrl?: string,
  extraHeaders: Record<string, string> = {},
): Promise<{ success: boolean; processingTimeMs: number; error?: string; httpStatusCode?: number }> {
  const startTime = Date.now();
  const targetUrl = (overrideUrl || process.env.SOVEREIGN_AGENT_FORM_URL || '').trim();
  const formsSecret = (process.env.FORMS_WEBHOOK_SECRET || '').trim();
  if (!targetUrl || !formsSecret || !isAllowedSovereignFormUrl(targetUrl)) {
    return {
      success: false,
      error: 'SOVEREIGN_AGENT_FORM_URL or FORMS_WEBHOOK_SECRET missing/invalid',
      processingTimeMs: Date.now() - startTime,
    };
  }
  const rawPayload = JSON.stringify(normalizeDlqPayloadForSovereign(entry));
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', formsSecret).update(`${ts}:${rawPayload}`).digest('hex');

  try {
    const response = await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-sovereign-form-timestamp': ts,
        'x-sovereign-form-signature': signature,
        'X-DLQ-Retry': 'true',
        'X-DLQ-Entry-ID': entry.id,
        'X-DLQ-Attempt': String(entry.retry_count + 1),
        ...extraHeaders,
      },
      body: rawPayload,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    const processingTimeMs = Date.now() - startTime;
    if (response.ok) {
      return { success: true, processingTimeMs, httpStatusCode: response.status };
    }
    const errText = await readBoundedErrorSnippet(response);
    return {
      success: false,
      error: `HTTP ${response.status}: ${errText}`,
      processingTimeMs,
      httpStatusCode: response.status,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      processingTimeMs: Date.now() - startTime,
    };
  }
}
