import { NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import { checkRateLimit } from "@/lib/rateLimit";
import {
  getB2MediaDownloadAuthToken,
  resolveDirectCdnUrlIfMediaProxy,
} from "@/lib/b2";

export const dynamic = "force-dynamic";

type CachedReferrer = {
  valid: true;
  referrer: {
    name: string;
    userId: string;
    image: string | null;
  };
  ts: number;
};

const VERIFY_CACHE_MAX = 200;
const VERIFY_CACHE_TTL_MS = 5 * 60 * 1000;
const verifiedCodeCache = new Map<string, CachedReferrer>();

const getCachedReferrer = (code: string): CachedReferrer | null => {
  const entry = verifiedCodeCache.get(code);
  if (!entry) return null;
  if (Date.now() - entry.ts > VERIFY_CACHE_TTL_MS) {
    verifiedCodeCache.delete(code);
    return null;
  }
  return entry;
};

const setCachedReferrer = (
  code: string,
  referrer: { name: string; userId: string; image: string | null }
) => {
  if (verifiedCodeCache.size >= VERIFY_CACHE_MAX) {
    const oldestKey = verifiedCodeCache.keys().next().value;
    if (oldestKey !== undefined) verifiedCodeCache.delete(oldestKey);
  }
  verifiedCodeCache.set(code, {
    valid: true,
    referrer,
    ts: Date.now(),
  });
};

const CACHE_VALID_HEADERS = {
  "Cache-Control": "public, s-maxage=300, stale-while-revalidate=600",
};
const CACHE_NONE_HEADERS = {
  "Cache-Control": "no-store",
};

async function handleVerify(
  req: NextRequest,
  rawCode: unknown,
  isTestMode: boolean,
  allowEdgeCache: boolean
) {
  const ip =
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown-ip";

  // Rate limit: max 25 code verifications per minute per IP
  const rateCheck = checkRateLimit(`ref_verify_${ip}`, 25, 60);
  if (rateCheck.isRateLimited) {
    return NextResponse.json(
      {
        success: false,
        valid: false,
        message: `Too many attempts. Please try again in ${rateCheck.resetSeconds}s.`,
      },
      {
        status: 429,
        headers: {
          "Retry-After": String(rateCheck.resetSeconds),
          ...CACHE_NONE_HEADERS,
        },
      }
    );
  }

  if (!rawCode || typeof rawCode !== "string") {
    return NextResponse.json(
      { success: false, valid: false, message: "Referral code is required." },
      { status: 400, headers: CACHE_NONE_HEADERS }
    );
  }

  const cleanCode = rawCode.trim().toUpperCase();

  // Consistent format validation: 5-15 characters, alphanumeric / _ / -
  if (
    cleanCode.length < 5 ||
    cleanCode.length > 15 ||
    !/^[A-Z0-9_-]+$/.test(cleanCode)
  ) {
    return NextResponse.json(
      {
        success: false,
        valid: false,
        message: "Referral code must be 5-15 alphanumeric characters.",
      },
      { status: 400, headers: CACHE_NONE_HEADERS }
    );
  }

  if (isTestMode) {
    return NextResponse.json(
      {
        success: true,
        valid: true,
        isTestMode: true,
        referrer: {
          name: "Alex Reader",
          userId: "alexreader",
          image: null,
        },
      },
      { headers: CACHE_NONE_HEADERS }
    );
  }

  const cached = getCachedReferrer(cleanCode);
  if (cached) {
    await getB2MediaDownloadAuthToken();
    return NextResponse.json(
      {
        success: true,
        valid: true,
        referrer: {
          ...cached.referrer,
          image: cached.referrer.image
            ? resolveDirectCdnUrlIfMediaProxy(cached.referrer.image)
            : null,
        },
      },
      { headers: allowEdgeCache ? CACHE_VALID_HEADERS : CACHE_NONE_HEADERS }
    );
  }

  await connectMongo();

  const [referrer] = await Promise.all([
    User.findOne({
      referralCode: cleanCode,
      deletionStatus: { $ne: "PENDING_DELETION" },
    })
      .select("_id name userId image imageSm")
      .lean(),
    getB2MediaDownloadAuthToken(),
  ]);

  if (!referrer) {
    return NextResponse.json(
      {
        success: false,
        valid: false,
        message: "Invalid referral code. Please check and try again.",
      },
      { status: 404, headers: CACHE_NONE_HEADERS }
    );
  }

  const rawReferrerImage = referrer.image || referrer.imageSm || null;
  const payload = {
    name: referrer.name || "A fellow reader",
    userId: referrer.userId,
    image: rawReferrerImage ? resolveDirectCdnUrlIfMediaProxy(rawReferrerImage) : null,
  };
  setCachedReferrer(cleanCode, { ...payload, image: rawReferrerImage });

  return NextResponse.json(
    {
      success: true,
      valid: true,
      referrer: payload,
    },
    { headers: allowEdgeCache ? CACHE_VALID_HEADERS : CACHE_NONE_HEADERS }
  );
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);

    // Lightweight Lambda + MongoDB warmup path called on ReferralCodeScreen mount
    if (searchParams.get("warmup") === "1") {
      await connectMongo();
      return NextResponse.json({ ok: true }, { headers: CACHE_NONE_HEADERS });
    }

    const code = searchParams.get("code");
    const isTestMode = searchParams.get("isTestMode") === "1";
    return await handleVerify(req, code, isTestMode, true);
  } catch (error: any) {
    console.error("Referral verify GET error:", error);
    return NextResponse.json(
      { success: false, valid: false, message: "Error verifying referral code." },
      { status: 500, headers: CACHE_NONE_HEADERS }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    return await handleVerify(req, body?.code, Boolean(body?.isTestMode), false);
  } catch (error: any) {
    console.error("Referral verify POST error:", error);
    return NextResponse.json(
      { success: false, valid: false, message: "Error verifying referral code." },
      { status: 500, headers: CACHE_NONE_HEADERS }
    );
  }
}
