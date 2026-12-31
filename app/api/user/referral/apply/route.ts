import { NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import { Referral } from "@/models/Referral.model";
import { checkRateLimit } from "@/lib/rateLimit";
import { logActivity } from "@/lib/activityLogger";
import { getAuthenticatedUser } from "@/lib/userAuth";
import {
  getB2MediaDownloadAuthToken,
  resolveDirectCdnUrlIfMediaProxy,
} from "@/lib/b2";

async function getAuthenticatedUserEmail(req: NextRequest): Promise<string | null> {
  const authUser = await getAuthenticatedUser(req);
  return authUser?.email || null;
}

export async function POST(req: NextRequest) {
  try {
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown-ip";

    const body = await req.json().catch(() => ({}));
    const { code, isTestMode, deviceId } = body;

    if (isTestMode) {
      return NextResponse.json({
        success: true,
        isTestMode: true,
        message: "Referral applied successfully in test preview mode!",
        referrer: {
          name: "Alex Reader",
          userId: "alexreader",
          image: null,
        },
      });
    }

    const userEmail = await getAuthenticatedUserEmail(req);
    if (!userEmail) {
      return NextResponse.json(
        { success: false, message: "Authentication required." },
        { status: 401 }
      );
    }

    if (!code || typeof code !== "string") {
      return NextResponse.json(
        { success: false, message: "Referral code is required." },
        { status: 400 }
      );
    }

    const cleanCode = code.trim().toUpperCase();

    // Rate limiting: max 10 apply requests per minute per user/IP
    const rateCheck = checkRateLimit(`ref_apply_${userEmail}`, 10, 60);
    if (rateCheck.isRateLimited) {
      return NextResponse.json(
        {
          success: false,
          message: `Too many attempts. Please try again in ${rateCheck.resetSeconds}s.`,
        },
        {
          status: 429,
          headers: { "Retry-After": String(rateCheck.resetSeconds) },
        }
      );
    }

    await connectMongo();

    // 1. Fetch referee and referrer in parallel with slim projections
    const [referee, referrer] = await Promise.all([
      User.findOne({ email: userEmail })
        .select("_id name email userId hasRedeemedReferral referredBy isProfileCompleted")
        .lean(),
      User.findOne({
        referralCode: cleanCode,
        deletionStatus: { $ne: "PENDING_DELETION" },
      })
        .select("_id name email userId referralCode referredBy image imageSm")
        .lean(),
    ]);

    if (!referee) {
      return NextResponse.json(
        { success: false, message: "User not found." },
        { status: 404 }
      );
    }

    // 2. Check if user already redeemed a referral code
    if (referee.hasRedeemedReferral || referee.referredBy) {
      return NextResponse.json(
        { success: false, message: "You have already applied a referral code." },
        { status: 400 }
      );
    }

    // 3. Validate referrer exists
    if (!referrer) {
      return NextResponse.json(
        { success: false, message: "Invalid referral code. Please check and try again." },
        { status: 404 }
      );
    }

    // 4. Anti-Fraud Validations:
    // Self referral check
    if (referrer._id.toString() === referee._id.toString()) {
      return NextResponse.json(
        { success: false, message: "You cannot use your own referral code." },
        { status: 400 }
      );
    }

    // Circular referral check (A referred B, so B cannot refer A)
    if (referrer.referredBy && referrer.referredBy.toString() === referee._id.toString()) {
      return NextResponse.json(
        { success: false, message: "Mutual circular referrals are not permitted." },
        { status: 400 }
      );
    }

    // 5. Atomic DB operations
    try {
      await Referral.create({
        referrer: referrer._id,
        referee: referee._id,
        refereeName: referee.name || referee.userId,
        refereeUserId: referee.userId,
        codeUsed: cleanCode,
        status: "COMPLETED",
        deviceId: deviceId || null,
        ipAddress: ip,
      });
    } catch (dupError: any) {
      // If unique index on referee triggered
      return NextResponse.json(
        { success: false, message: "A referral has already been recorded for this account." },
        { status: 400 }
      );
    }

    // Update referee and increment referrer counter cache in parallel
    await Promise.all([
      User.updateOne(
        { _id: referee._id },
        { $set: { referredBy: referrer._id, hasRedeemedReferral: true } }
      ),
      User.updateOne(
        { _id: referrer._id },
        { $inc: { totalReferralsCount: 1 } }
      ),
    ]);

    // Activity log
    logActivity({
      action: "REFERRAL_APPLIED",
      category: "general",
      title: `${referee.name || referee.userId} joined via ${referrer.name || referrer.userId}`,
      description: `Referral code ${cleanCode} applied successfully`,
      performedBy: referee.name || referee.email,
      performedByRole: "user",
      metadata: {
        referrerId: referrer._id.toString(),
        refereeId: referee._id.toString(),
        code: cleanCode,
      },
    }).catch(() => {});

    await getB2MediaDownloadAuthToken();
    const rawReferrerImage = referrer.image || referrer.imageSm || null;

    return NextResponse.json({
      success: true,
      message: "Referral code applied successfully!",
      referrer: {
        name: referrer.name,
        userId: referrer.userId,
        image: rawReferrerImage ? resolveDirectCdnUrlIfMediaProxy(rawReferrerImage) : null,
      },
    });
  } catch (error: any) {
    console.error("Referral apply error:", error);
    return NextResponse.json(
      { success: false, message: "Failed to apply referral code." },
      { status: 500 }
    );
  }
}
