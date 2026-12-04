import { NextResponse, type NextRequest } from "next/server";
import { getToken } from "next-auth/jwt";

// These handlers authenticate provider signatures, integration secrets or
// project-scoped review tokens independently. New routes are private by default.
const INDEPENDENT_AUTH = new Set([
  "/api/inngest",
  "/api/webhooks/mux",
  "/api/os/inbound/gmail",
  "/api/os/inbound/gmail/company",
  "/api/os/inbound/gmail-inbox-review",
  "/api/os/inbound/gmail-inbox-review-opportunity",
  "/api/partner-delivery/copy",
  "/api/delivery/partner",
  "/api/delivery/partner/activate-batch",
  "/api/comments/asset",
  "/api/comments/group",
  "/api/review/assets",
  "/api/review/assets/approve",
  "/api/review/assets/bulk-approve",
  "/api/review/assets/download-link",
  "/api/review/assets/download",
  "/api/review/assets/first-seen",
  "/api/review/assets/mark-downloaded",
  "/api/review/assets/mark-seen",
  "/api/review/assets/seen",
  "/api/review/assets/status",
  "/api/review/comments",
  "/api/review/comments/list",
  "/api/review/feedback",
  "/api/review/groups/approve",
]);

export async function middleware(req: NextRequest) {
  const pathname = req.nextUrl.pathname.replace(/\/$/, "") || "/";
  if (
    pathname === "/auth/signin" ||
    pathname === "/auth/error" ||
    pathname.startsWith("/api/auth/") ||
    /^\/review\/[^/]+$/.test(pathname) ||
    /^\/api\/review\/files\/[^/]+$/.test(pathname) ||
    pathname.startsWith("/api/review/html5/") ||
    INDEPENDENT_AUTH.has(pathname)
  ) {
    return NextResponse.next();
  }

  // Check the current allowlist, including for previously issued sessions.
  const allowed = new Set((process.env.ADMIN_EMAILS || "")
    .split(",").map(email => email.trim().toLowerCase()).filter(Boolean));
  const secret = process.env.NEXTAUTH_SECRET;
  const token = secret ? await getToken({ req, secret }).catch(() => null) : null;
  if (typeof token?.email === "string" && allowed.has(token.email.toLowerCase())) {
    return NextResponse.next();
  }

  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "Unauthorized" }, {
      status: 401, headers: { "Cache-Control": "no-store" },
    });
  }
  const signIn = new URL("/auth/signin", req.url);
  signIn.searchParams.set("callbackUrl", req.nextUrl.pathname + req.nextUrl.search);
  return NextResponse.redirect(signIn);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|HiveLogo-HIYlw.png|HiveLogo-Wht.png|HiveLogo-Ylw.png|hive-logo.svg|hive-os-logo.png|review/gsap-3.11.5.min.js).*)"],
};
