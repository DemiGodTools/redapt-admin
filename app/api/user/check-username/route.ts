import { NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import {
  checkDistributedRateLimit,
  getAuthenticatedUser,
  getClientIp,
} from "@/lib/userAuth";
import { RESERVED_USERNAMES } from "@/lib/reservedUsernames";
import { findAvailableUsernameSuggestions } from "@/lib/usernameSuggestions";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
};

const TAKEN_CACHE_HEADERS = {
  "Cache-Control": "public, max-age=60, s-maxage=120",
};

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);

    // 0. Zero-waste JIT warm-up branch: warms lambda + MongoDB pool without querying User or touching rate limits
    if (searchParams.get("warmup") === "1") {
      await connectMongo();
      return NextResponse.json({ ok: true }, { headers: NO_STORE_HEADERS });
    }

    const rawUsername = searchParams.get("username");

    if (!rawUsername) {
      return NextResponse.json(
        { available: false, message: "Username query parameter is required" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const cleanUsername = rawUsername.trim().toLowerCase();

    // 1. Validate format BEFORE touching DB or rate-limit store (0ms instant reject)
    if (cleanUsername.length < 3) {
      return NextResponse.json(
        {
          available: false,
          message: "Username must be at least 3 characters",
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (cleanUsername.length > 20) {
      return NextResponse.json(
        {
          available: false,
          message: "Username must not exceed 20 characters",
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    const validPattern = /^[a-zA-Z0-9_]+$/;
    if (!validPattern.test(cleanUsername)) {
      return NextResponse.json(
        {
          available: false,
          message: "Username can only contain letters, numbers, and underscores",
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (RESERVED_USERNAMES.has(cleanUsername)) {
      return NextResponse.json(
        {
          available: false,
          message: "This username is reserved and cannot be used",
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    // 2. Verify JWT (pure crypto, 0 DB calls) and rate-limit BEFORE opening a MongoDB connection
    const authUser = await getAuthenticatedUser(req).catch(() => null);
    const requestingEmail: string | null = authUser?.email || null;
    const hasAuthHeader = Boolean(
      req.headers.get("authorization") || req.headers.get("Authorization")
    );

    const ip = getClientIp(req);
    const rateLimit = requestingEmail
      ? await checkDistributedRateLimit(
          `check-username:user:${requestingEmail}`,
          60,
          60_000
        )
      : await checkDistributedRateLimit(`check-username:ip:${ip}`, 20, 60_000);

    if (!rateLimit.allowed) {
      return NextResponse.json(
        { available: false, message: "Too many checks. Please wait a moment." },
        {
          status: 429,
          headers: {
            "Retry-After": String(rateLimit.retryAfterSec),
            ...NO_STORE_HEADERS,
          },
        }
      );
    }

    // 3. Connect MongoDB and run the lightest possible existence query
    await connectMongo();

    const shouldCompareCurrentUser = Boolean(requestingEmail && hasAuthHeader);

    if (!shouldCompareCurrentUser) {
      const exists = await User.exists({ userId: cleanUsername });
      if (!exists) {
        return NextResponse.json(
          { available: true, message: "Username is available!" },
          { headers: NO_STORE_HEADERS }
        );
      }

      const suggestions = await findAvailableUsernameSuggestions(cleanUsername, 3);
      return NextResponse.json(
        {
          available: false,
          message: "Username is already taken",
          suggestions,
        },
        { headers: TAKEN_CACHE_HEADERS }
      );
    }

    const existing = await User.findOne({ userId: cleanUsername })
      .select("_id email")
      .lean();

    if (!existing) {
      return NextResponse.json(
        { available: true, message: "Username is available!" },
        { headers: NO_STORE_HEADERS }
      );
    }

    // If it's already the current user's username
    if (existing.email?.toLowerCase() === requestingEmail!.toLowerCase()) {
      return NextResponse.json(
        { available: true, isCurrent: true, message: "This is your current username" },
        { headers: NO_STORE_HEADERS }
      );
    }

    const suggestions = await findAvailableUsernameSuggestions(cleanUsername, 3);
    return NextResponse.json(
      {
        available: false,
        message: "Username is already taken",
        suggestions,
      },
      { headers: TAKEN_CACHE_HEADERS }
    );
  } catch (error: any) {
    console.error("Check username error:", error);
    return NextResponse.json(
      { available: false, message: "Internal server error" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

