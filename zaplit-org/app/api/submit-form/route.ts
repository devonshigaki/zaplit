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

function isTrustedProxyIp(ip: string): boolean {
  const low = ip.toLowerCase().replace(/^::ffff:/, "");
  if (low === "127.0.0.1" || low === "::1" || low.startsWith("10.")) return true;
  if (low.startsWith("192.168.")) return true;
  if (low.startsWith("172.")) {
    const second = Number(low.split(".")[1]);
    if (Number.isInteger(second) && second >= 16 && second <= 31) return true;
  }
  if (low.startsWith("100.")) {
    const second = Number(low.split(".")[1]);
    if (Number.isInteger(second) && second >= 64 && second <= 127) return true;
  }
  if (/^(fc|fd|fe[89ab])/.test(low)) return true;
  return false;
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

function isAllowedRelayUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    const imdsHost = ["metadata", "google", "internal"].join(".");
    if (!host || host === "169.254.169.254" || host === imdsHost || host.endsWith(".internal")) {
      return false;
    }
    const isLoopback = host === "localhost" || host === "::1" || host === "[::1]" || host.startsWith("127.");
    const isPrivateIp =
      host === "::" ||
      BLOCKED_HOST_PREFIXES.some((prefix) => host.startsWith(prefix)) ||
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
      /^198\.1[89]\./.test(host) ||
      /^(22[4-9]|23\d|24\d|25[0-5])\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host);
    if (parsed.protocol === "http:") {
      if (host === "sovereign-agent.sovereign-system.svc.cluster.local") {
        return true;
      }
      return process.env.NODE_ENV !== "production" && isLoopback;
    }
    if (parsed.protocol === "https:") {
      if (isLoopback || isPrivateIp) return false;
      const allowlistRaw = process.env.SOVEREIGN_AGENT_ALLOWED_HOSTS?.trim();
      if (allowlistRaw) {
        return allowlistRaw
          .split(",")
          .map((h) => h.trim().toLowerCase().replace(/\.$/, ""))
          .filter(Boolean)
          .includes(host);
      }
      const matchesBase = (base: string) => host === base || host.endsWith(`.${base}`);
      return (
        matchesBase("zaplit.com") ||
        matchesBase("zaplit.org") ||
        matchesBase("shigaki.org") ||
        host === "sovereign-agent.sovereign-system.svc.cluster.local"
      );
    }
    return false;
  } catch {
    return false;
  }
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

/**
 * Send form data to sovereign-agent webhook
 * 
 * @param formType - Type of form submitted
 * @param data - Sanitized form data
 * @param metadata - Submission metadata (timestamps, source, etc.)
 * @returns Success status and optional error message
 */
async function forwardToSovereignAgent(
  formType: string,
  data: Record<string, unknown>,
  _metadata: Record<string, unknown>
): Promise<{ success: boolean; error?: string }> {
  const agentFormUrl = process.env.SOVEREIGN_AGENT_FORM_URL?.trim();
  const formsSecret = process.env.FORMS_WEBHOOK_SECRET?.trim();
  if (agentFormUrl && formsSecret) {
    if (!isAllowedRelayUrl(agentFormUrl)) {
      logger.error({ formType }, "Rejected untrusted SOVEREIGN_AGENT_FORM_URL");
      return { success: false, error: "Invalid webhook URL configured" };
    }
    const email = typeof data.email === "string" ? data.email.trim().toLowerCase() : "";
    const senderName = typeof data.name === "string" ? data.name.trim() : undefined;
    const organization = typeof data.company === "string" ? data.company.trim() : undefined;
    const subjectLine = `${formType}${typeof data.subject === "string" && data.subject.trim() ? `: ${data.subject.trim()}` : ""}${senderName ? ` (${senderName})` : ""}`;
    const bodyText = [
      typeof data.message === "string" ? data.message.trim() : "",
      typeof data.role === "string" ? `Role: ${data.role}` : "",
      typeof data.teamSize === "string" ? `Team: ${data.teamSize}` : "",
    ]
      .filter(Boolean)
      .join("\n") || `${formType} signup`;
    const ts = String(Math.floor(Date.now() / 1000));
    const rawPayload = JSON.stringify({
      channel: `zaplit_${formType}`,
      sender: email,
      sender_name: senderName,
      organization,
      subject: subjectLine,
      body: bodyText,
    });
    const signature = createHmac("sha256", formsSecret)
      .update(`${ts}:${rawPayload}`)
      .digest("hex");
    const ok = await withRetry(async () => {
      const resp = await fetch(agentFormUrl, {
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
        if (resp.status >= 400 && resp.status < 500 && resp.status !== 408 && resp.status !== 429) {
          throw new NonRetryableHttpError(resp.status);
        }
        throw new Error(`HTTP ${resp.status}`);
      }
      return true;
    }, "sovereign-agent form webhook");
    if (ok) return { success: true };
    return { success: false, error: "Sovereign agent webhook delivery failed" };
  }

  logger.error({ formType }, "SOVEREIGN_AGENT_FORM_URL or FORMS_WEBHOOK_SECRET not configured");
  return { success: false, error: "Sovereign agent webhook not configured" };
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

  // Rate limiting with Redis (falls back to memory if Redis unavailable)
  const rateLimitResult = await checkRateLimit(ipHash);

  if (!rateLimitResult.allowed) {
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
        } 
      }
    );
  }

  try {
    const contentLen = Number(request.headers.get("content-length") || "0");
    if (Number.isFinite(contentLen) && contentLen > MAX_FORM_BODY_BYTES) {
      return createErrorResponse("Payload too large", 413, "PAYLOAD_TOO_LARGE");
    }
    const rawText = await readBoundedUtf8(request, MAX_FORM_BODY_BYTES);
    if (rawText === null) {
      return createErrorResponse("Payload too large", 413, "PAYLOAD_TOO_LARGE");
    }
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawText);
    } catch {
      return createErrorResponse("Invalid JSON payload", 400, "INVALID_JSON");
    }
    if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
      return createErrorResponse("Invalid JSON payload", 400, "INVALID_JSON");
    }
    const { formType, data } = parsedBody as {
      formType?: unknown;
      data?: Record<string, unknown>;
    };

    // Validate form type
    const formTypeResult = formTypeSchema.safeParse(formType);
    if (!formTypeResult.success) {
      log.warn({ formType: typeof formType === "string" ? formType : "undefined" }, "Invalid form type received");

      logger.info({
        action: "VALIDATION_ERROR",
        formType: "unknown",
        emailHash: typeof data?.email === "string" ? hashEmail(data.email) : "",
        ipHash,
        success: false,
        error: "Invalid form type",
      });

      return createErrorResponse("Invalid form type", 400, "INVALID_FORM_TYPE");
    }

    // Validate form data
    const schema = schemaMap[formTypeResult.data];
    const validationResult = schema.safeParse(data);

    if (!validationResult.success) {
      const errors: Record<string, string> = {};
      validationResult.error.issues.forEach((issue) => {
        errors[issue.path.join(".")] = issue.message;
      });

      logger.warn({
        formType: formTypeResult.data,
        validationErrors: errors,
      }, "Form validation failed");

      logger.info({
        action: "VALIDATION_ERROR",
        formType: formTypeResult.data,
        emailHash: typeof data?.email === "string" ? hashEmail(data.email) : "",
        ipHash,
        success: false,
        error: "Validation failed",
        details: { errors },
      });

      return createErrorResponse("Validation failed", 400, "VALIDATION_ERROR", { errors });
    }

    const validatedData = validationResult.data;

    // Sanitize string inputs
    const sanitizedData = Object.entries(validatedData).reduce((acc, [key, value]) => {
      acc[key as keyof typeof validatedData] = typeof value === "string"
        ? value.trim().replace(SECURITY.XSS_STRIP_PATTERN, "").slice(0, VALIDATION.MAX_INPUT_LENGTH)
        : value;
      return acc;
    }, {} as typeof validatedData);

    // Honeypot check (bot detection)
    if (validatedData.website && validatedData.website.length > 0) {
      log.debug({ ipHash }, "Honeypot field filled - likely bot submission");
      // Silently accept but don't process
      return createSuccessResponse({ message: "Form submitted successfully" });
    }

    // Log successful validation
    logger.info({
      formType: formTypeResult.data,
      submissionId,
      emailHash: hashEmail(validatedData.email),
    }, "Form validated successfully");

    // Log successful submission
    logger.info({
      action: "FORM_SUBMITTED",
      formType: formTypeResult.data,
      emailHash: hashEmail(validatedData.email),
      ipHash,
      success: true,
    });

    // Forward to Sovereign Agent
    const metadata = {
      submittedAt: new Date().toISOString(),
      source: process.env.SERVICE_NAME || "zaplit-org",
      submissionId,
      ipHash,
      userAgent: request.headers.get("user-agent"),
    };

    const relayResult = await forwardToSovereignAgent(
      formTypeResult.data,
      sanitizedData as Record<string, unknown>,
      metadata
    );

    if (!relayResult.success) {
      logger.error({ submissionId, formType: formTypeResult.data, error: relayResult.error }, "Form webhook delivery failed");
      return createErrorResponse("Unable to deliver form submission", 502, "DELIVERY_FAILED");
    }

    return createSuccessResponse({
      message: "Form submitted successfully",
      id: submissionId,
      status: "delivered",
    });

  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : "Unknown error";
    log.error({
      err: error instanceof Error ? error : new Error(String(error)),
      submissionId,
    }, "Form submission error");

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
      service: "zaplit-org",
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

// Export handlers
export { handlePost as POST, handleGet as GET };
