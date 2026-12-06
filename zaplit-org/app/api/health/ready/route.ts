import { NextResponse } from "next/server";

/**
 * Readiness probe - checks if app is ready to receive traffic.
 * Redis is an optional soft dependency with an in-memory rate-limit fallback,
 * so readiness stays decoupled from Redis restarts.
 */
export async function GET() {
  return NextResponse.json(
    { status: "ready" },
    {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    }
  );
}
