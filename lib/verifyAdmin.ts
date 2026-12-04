// utils/adminAuth.ts
import { NextRequest, NextResponse } from "next/server";
import { jwtVerify, JWTPayload } from "jose";

function getJwtSecrets(): string[] {
  const raw =
    process.env.JWT_SECRET ||
    process.env.NEXTAUTH_SECRET ||
    "readapt_super_secret_jwt_key_12345";
  const clean = raw.replace(/["']/g, "").trim();
  return Array.from(
    new Set([clean, raw.trim(), "readapt_super_secret_jwt_key_12345"].filter(Boolean))
  );
}

export async function verifyAdminToken(token: string | undefined) {
  if (!token || token.includes("undefined") || token.includes("null")) {
    return NextResponse.json({ message: "Unauthorized while verifying admin token" }, { status: 401 });
  }

  for (const s of getJwtSecrets()) {
    try {
      const secret = new TextEncoder().encode(s);
      const { payload } = await jwtVerify(token, secret);
      if (payload) return payload;
    } catch {}
  }

  return NextResponse.json({ message: "Invalid token " }, { status: 401 });
}

export async function requireAdminSession(
  req: NextRequest,
  requireWrite = false
): Promise<
  | { ok: true; admin: JWTPayload & { email?: string; role?: string } }
  | { ok: false; response: NextResponse }
> {
  const token = req.cookies.get("adminToken")?.value;
  if (!token || token.includes("undefined") || token.includes("null")) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, message: "Unauthorized admin" },
        { status: 401 }
      ),
    };
  }

  let payload: (JWTPayload & { email?: string; role?: string; access?: any }) | null = null;
  for (const s of getJwtSecrets()) {
    try {
      const secret = new TextEncoder().encode(s);
      const res = await jwtVerify(token, secret);
      if (res.payload) {
        payload = res.payload as any;
        break;
      }
    } catch {}
  }

  if (!payload || !payload.email) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, message: "Invalid admin token" },
        { status: 401 }
      ),
    };
  }

  if (payload.role === "team_member" && payload.access) {
    const level = payload.access.dashboard || "restrict";
    if (level === "restrict" || (requireWrite && level === "view")) {
      return {
        ok: false,
        response: NextResponse.json(
          { success: false, errorType: "RBAC", message: "Access Denied" },
          { status: 403 }
        ),
      };
    }
  }

  return { ok: true, admin: payload };
}
