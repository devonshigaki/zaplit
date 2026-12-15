/**
 * Form Submission API Route
 * 
 * Handles form submissions from the Zaplit website with:
 * - Rate limiting (IP-based)
 * - Input validation (Zod schemas)
 * - XSS sanitization
 * - Audit logging (GDPR compliant)
 * - Retry logic for sovereign-agent webhooks
 * 
 * @module api/submit-form
 */

import { NextRequest, NextResponse } from "next/server";
import { createHmac, randomBytes } from "crypto";
import { createSuccessResponse, createErrorResponse } from "@/lib/api/response";
import { RATE_LIMITS, RETRY_CONFIG, API_TIMEOUTS, SECURITY, VALIDATION } from "@/lib/constants";
import { logger, getLoggerWithContext } from "@/lib/logger";
import { checkRateLimit } from "@/lib/redis/rate-limiter";
import {
  formTypeSchema,
  contactFormSchema,
  consultationFormSchema,
  newsletterFormSchema,
} from "@/lib/schemas/forms";

const MAX_FORM_BODY_BYTES = 64 * 1024;
const EPHEMERAL_BOOT_AUDIT_KEY = randomBytes(32).toString("hex");

async function readBoundedUtf8(request: NextRequest, limitBytes: number): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > limitBytes) {
          await reader.cancel();
          return null;
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(out);
}

// Note: In Next.js App Router, body size limits are configured in next.config.mjs
// See: api.bodyParser.sizeLimit (in bytes, e.g., 1024 * 1024 for 1MB)


/**
 * Map of form types to their canonical shared validation schemas (@zaplit/forms)
 */
const schemaMap = {
  consultation: consultationFormSchema,
  contact: contactFormSchema,
  newsletter: newsletterFormSchema,
};

/**
 * Hash email for audit logs (GDPR compliance)
 * 
 * Creates a deterministic hash that can be used for correlation
 * without storing the actual email address.
 * 
 * @param email - Email address to hash
 * @returns Truncated SHA-256 hash (first 16 chars)
 */
function resolveAuditHashSalt(): string {
  const configured = process.env.IP_HASH_SALT?.trim() || process.env.FORMS_WEBHOOK_SECRET?.trim();
  return configured || EPHEMERAL_BOOT_AUDIT_KEY;
}

function hashEmail(email: string): string {
  if (!email) return "";
  return createHmac(SECURITY.HASH_ALGORITHM, resolveAuditHashSalt())
    .update(`email:${email.toLowerCase().trim()}`)
    .digest("hex")
    .substring(0, 16);
}

function hashIP(ip: string): string {
  return createHmac(SECURITY.HASH_ALGORITHM, resolveAuditHashSalt())
    .update(`ip:${ip}`)
    .digest("hex")
    .substring(0, 16);
}

class NonRetryableHttpError extends Error {
  constructor(status: number) {
    super(`HTTP ${status}`);
  }
}

function isOctetInRange(ip: string, prefix: string, min: number, max: number): boolean {
  if (!ip.startsWith(prefix)) return false;
  const second = Number(ip.split(".")[1]);
  return Number.isInteger(second) && second >= min && second <= max;
}

function isTrustedProxyIp(ip: string): boolean {
  const low = ip.toLowerCase().replace(/^::ffff:/, "");
  if (low === "127.0.0.1" || low === "::1") return true;
  if (low.startsWith("10.") || low.startsWith("192.168.")) return true;
  if (isOctetInRange(low, "172.", 16, 31)) return true;
  if (isOctetInRange(low, "100.", 64, 127)) return true;
  return /^(fc|fd|fe[89ab])/.test(low);
}

function extractClientIp(request: NextRequest): string {
  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    const hops = xff
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s.length <= 64);
    for (let i = hops.length - 1; i >= 0; i -= 1) {
      if (!isTrustedProxyIp(hops[i])) return hops[i];
    }
    if (hops.length > 0) return hops[hops.length - 1];
  }
  return request.headers.get("x-real-ip")?.trim() || "unknown";
}

const BLOCKED_HOST_PREFIXES = [
  "10.",
  "192.168.",
  "169.254.",
  "0.",
  "192.0.0.",
  "192.0.2.",
  "198.51.100.",
  "203.0.113.",
  "::",
  "::ffff:",
  "[::",
  "64:ff9b:",
  "[64:ff9b:",
  "[fc",
  "[fd",
  "[fe8",
  "[fe9",
  "[fea",
  "[feb",
  "[fec",
  "[fed",
  "[fee",
  "[fef",
  "[ff",
  "[100:",
  "[2001:0:",
  "[2001::",
  "[2001:db8:",
  "[2002:",
  "[3fff:",
  "[5f00:",
] as const;

const IMDS_HOST = ["metadata", "google", "internal"].join(".");
const CLUSTER_SOVEREIGN_AGENT_HOST = "sovereign-agent.sovereign-system.svc.cluster.local";
const DEFAULT_ALLOWED_BASE_DOMAINS = ["zaplit.com", "zaplit.org", "shigaki.org"] as const;
const PRIVATE_IP_PATTERNS = [
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^198\.1[89]\./,
  /^(22[4-9]|23\d|24\d|25[0-5])\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
] as const;

function isBlockedMetadataHost(host: string): boolean {
  return !host || host === "169.254.169.254" || host === IMDS_HOST || host.endsWith(".internal");
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "::1" || host === "[::1]" || host.startsWith("127.");
}

function isPrivateOrReservedIp(host: string): boolean {
  if (host === "::") return true;
  if (BLOCKED_HOST_PREFIXES.some((prefix) => host.startsWith(prefix))) return true;
  return PRIVATE_IP_PATTERNS.some((re) => re.test(host));
}

function isAllowedHttpHost(host: string): boolean {
  if (host === CLUSTER_SOVEREIGN_AGENT_HOST) return true;
  return process.env.NODE_ENV !== "production" && isLoopbackHost(host);
}

function isAllowedHttpsHost(host: string): boolean {
  if (isLoopbackHost(host) || isPrivateOrReservedIp(host)) return false;
  const allowlistRaw = process.env.SOVEREIGN_AGENT_ALLOWED_HOSTS?.trim();
  if (allowlistRaw) {
    return allowlistRaw
      .split(",")
      .map((h) => h.trim().toLowerCase().replace(/\.$/, ""))
      .filter(Boolean)
      .includes(host);
  }
  if (host === CLUSTER_SOVEREIGN_AGENT_HOST) return true;
  return DEFAULT_ALLOWED_BASE_DOMAINS.some((base) => host === base || host.endsWith(`.${base}`));
}

function isAllowedRelayUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (isBlockedMetadataHost(host)) return false;
  if (parsed.protocol === "http:") return isAllowedHttpHost(host);
  if (parsed.protocol === "https:") return isAllowedHttpsHost(host);
  return false;
}

/**
 * Retry wrapper with exponential backoff (skips deterministic 4xx client errors).
 *
 * @param fn - Async function to retry
 * @param operationName - Name of operation for logging
 * @returns Result of fn, or null if all retries failed
 */
async function withRetry<T>(fn: () => Promise<T>, operationName: string): Promise<T | null> {
  const log = getLoggerWithContext();
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= RETRY_CONFIG.MAX_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof NonRetryableHttpError) {
        log.error({ operation: operationName, error: error.message }, `${operationName} failed with non-retryable status`);
        return null;
      }
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt < RETRY_CONFIG.MAX_ATTEMPTS) {
        const delay = RETRY_CONFIG.BASE_DELAY_MS * Math.pow(RETRY_CONFIG.BACKOFF_MULTIPLIER, attempt - 1);
        log.warn({
          operation: operationName,
          attempt,
          maxAttempts: RETRY_CONFIG.MAX_ATTEMPTS,
          retryDelayMs: delay,
          error: lastError.message,
        }, `Retry attempt ${attempt} for ${operationName}`);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  log.error({
    operation: operationName,
    attempts: RETRY_CONFIG.MAX_ATTEMPTS,
    error: lastError?.message,
    stack: lastError?.stack,
  }, `${operationName} failed after ${RETRY_CONFIG.MAX_ATTEMPTS} attempts`);

  return null;
}

function optionalTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function buildWebhookPayload(formType: string, data: Record<string, unknown>): string {
  const email = optionalTrimmedString(data.email)?.toLowerCase() ?? "";
  const senderName = optionalTrimmedString(data.name);
  const organization = optionalTrimmedString(data.company);
  const subject = optionalTrimmedString(data.subject);
  const subjectLine = `${formType}${subject ? `: ${subject}` : ""}${senderName ? ` (${senderName})` : ""}`;
  const message = optionalTrimmedString(data.message) ?? "";
  const bodyLines = [
    message,
    typeof data.role === "string" ? `Role: ${data.role}` : "",
    typeof data.teamSize === "string" ? `Team: ${data.teamSize}` : "",
  ].filter(Boolean);

  return JSON.stringify({
    channel: `zaplit_${formType}`,
    sender: email,
    sender_name: senderName,
    organization,
    subject: subjectLine,
    body: bodyLines.join("\n") || `${formType} signup`,
  });
}

function isNonRetryableHttpStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

async function postSignedWebhook(url: string, secret: string, rawPayload: string): Promise<boolean | null> {
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", secret)
    .update(`${ts}:${rawPayload}`)
    .digest("hex");

  return withRetry(async () => {
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-sovereign-form-timestamp": ts,
        "x-sovereign-form-signature": signature,
      },
      body: rawPayload,
      redirect: "error",
      signal: AbortSignal.timeout(API_TIMEOUTS.WEBHOOK_TIMEOUT_MS),
    });
    if (!resp.ok) {
      if (isNonRetryableHttpStatus(resp.status)) {
        throw new NonRetryableHttpError(resp.status);
      }
      throw new Error(`HTTP ${resp.status}`);
    }
    return true;
  }, "sovereign-agent form webhook");
}

/**
 * Send form data to sovereign-agent webhook
 * 
 * @param formType - Type of form submitted
 * @param data - Sanitized form data
 * @param _metadata - Submission metadata (timestamps, source, etc.)
 * @returns Success status and optional error message
 */
async function forwardToSovereignAgent(
  formType: string,
  data: Record<string, unknown>,
  _metadata: Record<string, unknown>
): Promise<{ success: boolean; error?: string }> {
  const agentFormUrl = process.env.SOVEREIGN_AGENT_FORM_URL?.trim();
  const formsSecret = process.env.FORMS_WEBHOOK_SECRET?.trim();
  if (!agentFormUrl || !formsSecret) {
    logger.error({ formType }, "SOVEREIGN_AGENT_FORM_URL or FORMS_WEBHOOK_SECRET not configured");
    return { success: false, error: "Sovereign agent webhook not configured" };
  }
  if (!isAllowedRelayUrl(agentFormUrl)) {
    logger.error({ formType }, "Rejected untrusted SOVEREIGN_AGENT_FORM_URL");
    return { success: false, error: "Invalid webhook URL configured" };
  }

  const rawPayload = buildWebhookPayload(formType, data);
  const ok = await postSignedWebhook(agentFormUrl, formsSecret, rawPayload);
  if (ok) return { success: true };
  return { success: false, error: "Sovereign agent webhook delivery failed" };
}

type RouteLogger = ReturnType<typeof getLoggerWithContext>;
type ValidFormType = keyof typeof schemaMap;

function safeEmailHash(email: unknown): string {
  return typeof email === "string" ? hashEmail(email) : "";
}

async function enforceRateLimit(ipHash: string): Promise<NextResponse | null> {
  const rateLimitResult = await checkRateLimit(ipHash);
  if (rateLimitResult.allowed) return null;

  logger.warn({
    ipHash,
    remaining: rateLimitResult.remaining,
    retryAfter: rateLimitResult.retryAfter,
  }, "Rate limit exceeded");

  logger.info({
    action: "RATE_LIMITED",
    formType: "unknown",
    emailHash: "",
    ipHash,
    success: false,
    error: "Rate limit exceeded",
  });

  return NextResponse.json(
    { error: "Rate limit exceeded. Please try again later." },
    {
      status: 429,
      headers: {
        "Retry-After": String(rateLimitResult.retryAfter || RATE_LIMITS.RETRY_AFTER_SECONDS),
        "X-RateLimit-Remaining": String(rateLimitResult.remaining),
      },
    }
  );
}

async function parseBoundedJsonBody(
  request: NextRequest
): Promise<{ ok: true; formType: unknown; data?: Record<string, unknown> } | { ok: false; response: NextResponse }> {
  const contentLen = Number(request.headers.get("content-length") || "0");
  if (Number.isFinite(contentLen) && contentLen > MAX_FORM_BODY_BYTES) {
    return { ok: false, response: createErrorResponse("Payload too large", 413, "PAYLOAD_TOO_LARGE") };
  }
  const rawText = await readBoundedUtf8(request, MAX_FORM_BODY_BYTES);
  if (rawText === null) {
    return { ok: false, response: createErrorResponse("Payload too large", 413, "PAYLOAD_TOO_LARGE") };
  }
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawText);
  } catch {
    return { ok: false, response: createErrorResponse("Invalid JSON payload", 400, "INVALID_JSON") };
  }
  if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
    return { ok: false, response: createErrorResponse("Invalid JSON payload", 400, "INVALID_JSON") };
  }
  const { formType, data } = parsedBody as { formType?: unknown; data?: Record<string, unknown> };
  return { ok: true, formType, data };
}

function validateSubmission(
  formType: unknown,
  data: Record<string, unknown> | undefined,
  ipHash: string,
  log: RouteLogger
): { ok: true; formType: ValidFormType; data: Record<string, unknown> & { email: string; website?: string } } | { ok: false; response: NextResponse } {
  const formTypeResult = formTypeSchema.safeParse(formType);
  if (!formTypeResult.success) {
    log.warn({ formType: typeof formType === "string" ? formType : "undefined" }, "Invalid form type received");
    logger.info({
      action: "VALIDATION_ERROR",
      formType: "unknown",
      emailHash: safeEmailHash(data?.email),
      ipHash,
      success: false,
      error: "Invalid form type",
    });
    return { ok: false, response: createErrorResponse("Invalid form type", 400, "INVALID_FORM_TYPE") };
  }

  const schema = schemaMap[formTypeResult.data];
  const validationResult = schema.safeParse(data);
  if (!validationResult.success) {
    const errors: Record<string, string> = {};
    validationResult.error.issues.forEach((issue) => {
      errors[issue.path.join(".")] = issue.message;
    });
    logger.warn({ formType: formTypeResult.data, validationErrors: errors }, "Form validation failed");
    logger.info({
      action: "VALIDATION_ERROR",
      formType: formTypeResult.data,
      emailHash: safeEmailHash(data?.email),
      ipHash,
      success: false,
      error: "Validation failed",
      details: { errors },
    });
    return { ok: false, response: createErrorResponse("Validation failed", 400, "VALIDATION_ERROR", { errors }) };
  }

  return {
    ok: true,
    formType: formTypeResult.data,
    data: validationResult.data as Record<string, unknown> & { email: string; website?: string },
  };
}

function sanitizeFormData<T extends Record<string, unknown>>(validatedData: T): T {
  return Object.entries(validatedData).reduce((acc, [key, value]) => {
    acc[key as keyof T] = (typeof value === "string"
      ? value.trim().replace(SECURITY.XSS_STRIP_PATTERN, "").slice(0, VALIDATION.MAX_INPUT_LENGTH)
      : value) as T[keyof T];
    return acc;
  }, {} as T);
}

function handleSubmissionError(error: unknown, log: RouteLogger, submissionId: string, ipHash: string): NextResponse {
  const errObj = error instanceof Error ? error : new Error(String(error));
  const errorMsg = error instanceof Error ? error.message : "Unknown error";
  log.error({ err: errObj, submissionId }, "Form submission error");
  logger.info({
    action: "FORM_ERROR",
    formType: "unknown",
    emailHash: "",
    ipHash,
    success: false,
    error: errorMsg,
  });
  return createErrorResponse("Failed to process submission. Please try again.", 500, "INTERNAL_ERROR");
}

/**
 * POST handler for form submissions
 * 
 * Main entry point for form submissions with validation,
 * rate limiting, and sovereign-agent integration.
 * 
 * @param request - Next.js request object
 * @returns JSON response with submission status
 */
async function handlePost(request: NextRequest): Promise<NextResponse> {
  const log = getLoggerWithContext(request);
  const ip = extractClientIp(request);
  const ipHash = hashIP(ip);
  const submissionId = crypto.randomUUID();

  log.debug({ ipHash, submissionId }, "Processing form submission");

  const rateLimitResponse = await enforceRateLimit(ipHash);
  if (rateLimitResponse) return rateLimitResponse;

  try {
    const parsed = await parseBoundedJsonBody(request);
    if (!parsed.ok) return parsed.response;

    const validated = validateSubmission(parsed.formType, parsed.data, ipHash, log);
    if (!validated.ok) return validated.response;

    const sanitizedData = sanitizeFormData(validated.data);
    if (validated.data.website && validated.data.website.length > 0) {
      log.debug({ ipHash }, "Honeypot field filled - likely bot submission");
      return createSuccessResponse({ message: "Form submitted successfully" });
    }

    const emailHash = hashEmail(validated.data.email);
    logger.info({ formType: validated.formType, submissionId, emailHash }, "Form validated successfully");
    logger.info({ action: "FORM_SUBMITTED", formType: validated.formType, emailHash, ipHash, success: true });

    const metadata = {
      submittedAt: new Date().toISOString(),
      source: process.env.SERVICE_NAME || "zaplit-com",
      submissionId,
      ipHash,
      userAgent: request.headers.get("user-agent"),
    };

    const relayResult = await forwardToSovereignAgent(validated.formType, sanitizedData, metadata);
    if (!relayResult.success) {
      logger.error({ submissionId, formType: validated.formType, error: relayResult.error }, "Form webhook delivery failed");
      return createErrorResponse("Unable to deliver form submission", 502, "DELIVERY_FAILED");
    }

    return createSuccessResponse({
      message: "Form submitted successfully",
      id: submissionId,
      status: "delivered",
    });
  } catch (error) {
    return handleSubmissionError(error, log, submissionId, ipHash);
  }
}

/**
 * GET handler for health checks
 * 
 * Returns current API status and timestamp.
 * Used by load balancers and monitoring systems.
 * 
 * @returns JSON response with status
 */
function handleGet(): NextResponse {
  return NextResponse.json(
    {
      status: "ok",
      timestamp: new Date().toISOString(),
      service: "zaplit-com",
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

// Export handlers
export { handlePost as POST, handleGet as GET };
