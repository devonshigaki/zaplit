/**
 * Form Submission API Route
 * 
 * Handles form submissions from the Zaplit website with:
 * - Rate limiting (IP-based)
 * - Input validation (Zod schemas)
 * - XSS sanitization
 * - Audit logging (GDPR compliant)
 * - Retry logic for n8n webhooks
 * 
 * @module api/submit-form
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createHmac, randomBytes } from "crypto";
import { createSuccessResponse, createErrorResponse } from "@/lib/api/response";
import { RATE_LIMITS, RETRY_CONFIG, API_TIMEOUTS, SECURITY, VALIDATION } from "@/lib/constants";
import { logger, getLoggerWithContext } from "@/lib/logger";
import { checkRateLimit } from "@/lib/redis/rate-limiter";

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
 * Valid form types for submission routing
 */
const formTypeSchema = z.enum(["consultation", "contact", "newsletter"]);

/**
 * Contact form schema
 */
const contactFormSchema = z.object({
  name: z.string().min(VALIDATION.MIN_NAME_LENGTH, "Name is required"),
  email: z.string().email("Valid email required"),
  company: z.string().optional(),
  subject: z.string().optional(),
  message: z.string().min(VALIDATION.MIN_MESSAGE_LENGTH, "Message must be at least 10 characters"),
  website: z.string().optional(), // Honeypot
});

/**
 * Consultation form schema
 */
const consultationFormSchema = z.object({
  name: z.string().min(VALIDATION.MIN_NAME_LENGTH, "Name is required"),
  email: z.string().email("Valid email required"),
  company: z.string().min(VALIDATION.MIN_NAME_LENGTH, "Company is required"),
  role: z.string().min(VALIDATION.MIN_NAME_LENGTH, "Role is required"),
  teamSize: z.enum(["1–10", "11–50", "51–200", "200+"]),
  techStack: z.array(z.string()).optional(),
  securityLevel: z.enum(["standard", "high", "enterprise"]).optional(),
  compliance: z.array(z.string()).optional(),
  message: z.string().optional(),
  website: z.string().optional(), // Honeypot
});

/**
 * Newsletter form schema
 */
const newsletterFormSchema = z.object({
  email: z.string().email("Valid email required"),
  website: z.string().optional(), // Honeypot
});

/**
 * Map of form types to their validation schemas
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

function isAllowedRelayUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:") {
      const host = parsed.hostname.toLowerCase();
      return (
        host === "sovereign-agent.sovereign-system.svc.cluster.local" ||
        host === "sovereign-agent.sovereign-system.svc.cluster.local."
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
 * Send form data to n8n webhook
 * 
 * @param formType - Type of form submitted
 * @param data - Sanitized form data
 * @param metadata - Submission metadata (timestamps, source, etc.)
 * @returns Success status and optional error message
 */
async function forwardToSovereignAgent(
  formType: string,
  data: Record<string, unknown>,
  metadata: Record<string, unknown>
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
        signal: AbortSignal.timeout(API_TIMEOUTS.N8N_WEBHOOK_MS),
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

  const webhookUrl =
    (formType === "consultation" && process.env.N8N_WEBHOOK_CONSULTATION) ||
    (formType === "contact" && process.env.N8N_WEBHOOK_CONTACT) ||
    (formType === "newsletter" && process.env.N8N_WEBHOOK_NEWSLETTER) ||
    process.env.N8N_WEBHOOK_URL;
  if (!webhookUrl || !isAllowedRelayUrl(webhookUrl)) {
    logger.error({ formType }, "Neither valid SOVEREIGN_AGENT_FORM_URL nor N8N_WEBHOOK_URL configured");
    return { success: false, error: "No valid webhook URL configured" };
  }
  const result = await withRetry(async () => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (process.env.N8N_WEBHOOK_SECRET) headers["X-Webhook-Secret"] = process.env.N8N_WEBHOOK_SECRET;
    const response = await fetch(webhookUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ formType, data, metadata }),
      redirect: "error",
      signal: AbortSignal.timeout(API_TIMEOUTS.N8N_WEBHOOK_MS),
    });
    if (!response.ok) {
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        throw new NonRetryableHttpError(response.status);
      }
      throw new Error(`HTTP ${response.status}`);
    }
    return true;
  }, "fallback webhook");
  return result ? { success: true } : { success: false, error: "Webhook delivery failed" };
}

/**
 * POST handler for form submissions
 * 
 * Main entry point for form submissions with validation,
 * rate limiting, and n8n integration.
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
    const body = JSON.parse(rawText);
    const { formType, data } = body;

    // Validate form type
    const formTypeResult = formTypeSchema.safeParse(formType);
    if (!formTypeResult.success) {
      log.warn({ formType: formType || "undefined" }, "Invalid form type received");

      logger.info({
        action: "VALIDATION_ERROR",
        formType: "unknown",
        emailHash: data?.email ? hashEmail(data.email) : "",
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
        emailHash: data?.email ? hashEmail(data.email) : "",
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

    // Send to n8n
    const metadata = {
      submittedAt: new Date().toISOString(),
      source: process.env.SERVICE_NAME || "zaplit-com",
      submissionId,
      ipHash,
      userAgent: request.headers.get("user-agent"),
    };

    const n8nResult = await forwardToSovereignAgent(
      formTypeResult.data,
      sanitizedData as Record<string, unknown>,
      metadata
    );

    if (!n8nResult.success) {
      logger.error({ submissionId, formType: formTypeResult.data, error: n8nResult.error }, "Form webhook delivery failed");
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
  return NextResponse.json({ 
    status: "ok", 
    timestamp: new Date().toISOString(),
    service: "zaplit-com",
    version: process.env.npm_package_version || "unknown",
  });
}

// Export handlers
export { handlePost as POST, handleGet as GET };
