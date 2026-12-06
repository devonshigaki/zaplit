import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

// Allowed origins (strictly scoped to zaplit.com; localhost only in non-production)
const allowedOrigins = [
  "https://zaplit.com",
  "https://www.zaplit.com",
  ...(process.env.NODE_ENV !== "production" ? ["http://localhost:3000"] : []),
];

// Request ID header name
const REQUEST_ID_HEADER = "x-request-id";
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

function resolveSafeRequestId(request: NextRequest): string {
  const raw = request.headers.get(REQUEST_ID_HEADER)?.trim() || "";
  return SAFE_REQUEST_ID_RE.test(raw) ? raw : crypto.randomUUID();
}

function forwardRequestId(request: NextRequest, requestId: string): NextResponse {
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(REQUEST_ID_HEADER, requestId);
  const response = NextResponse.next({
    request: { headers: requestHeaders },
  });
  response.headers.set(REQUEST_ID_HEADER, requestId);
  return response;
}

export function middleware(request: NextRequest) {
  const origin = request.headers.get("origin");
  const isAllowed = Boolean(origin && allowedOrigins.includes(origin));
  const requestId = resolveSafeRequestId(request);

  if (request.method === "OPTIONS") {
    const preflightResponse = new NextResponse(null, { status: 204 });
    preflightResponse.headers.set(REQUEST_ID_HEADER, requestId);
    preflightResponse.headers.set("Vary", "Origin");
    if (isAllowed && origin) {
      preflightResponse.headers.set("Access-Control-Allow-Origin", origin);
      preflightResponse.headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      preflightResponse.headers.set("Access-Control-Allow-Headers", "Content-Type");
      preflightResponse.headers.set("Access-Control-Max-Age", "86400");
    }
    return preflightResponse;
  }

  const response = forwardRequestId(request, requestId);
  response.headers.set("Vary", "Origin");
  if (isAllowed && origin) {
    response.headers.set("Access-Control-Allow-Origin", origin);
  }

  return response;
}

// Apply middleware to API routes only
export const config = {
  matcher: "/api/:path*",
};
