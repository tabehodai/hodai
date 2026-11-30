import type { NextRequest } from "next/server";

import { isOperatorAuthorized, isOperatorPortal } from "./lib/config";

export function proxy(request: NextRequest) {
  const headers = { "Cache-Control": "private, no-store" };
  if (!isOperatorPortal()) return new Response("Not found", { status: 404, headers });
  if (!isOperatorAuthorized(request.headers.get("authorization"))) {
    return new Response("Operator sign-in required", {
      status: 401,
      headers: { ...headers, "WWW-Authenticate": 'Basic realm="tabehodai operator", charset="UTF-8"' },
    });
  }
}

export const config = { matcher: "/operator/:path*" };
