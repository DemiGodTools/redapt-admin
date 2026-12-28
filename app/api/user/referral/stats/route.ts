import { NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import { Referral } from "@/models/Referral.model";
import { ensureUserReferralCode } from "@/lib/referralHelper";
import { getAuthenticatedUser as resolveAuthUser } from "@/lib/userAuth";

export const dynamic = "force-dynamic";
export const revalidate = 0;

interface AuthIdentifier {
  email?: string | null;
  userId?: string | null;
}

async function getAuthenticatedUser(req: NextRequest): Promise<AuthIdentifier> {
  const authUser = await resolveAuthUser(req);
  return { email: authUser?.email || null, userId: authUser?.userId || null };
}

export async function GET(req: NextRequest) {
  try {
    const { email: userEmail, userId } = await getAuthenticatedUser(req);
    if (!userEmail && !userId) {
      return NextResponse.json(
        { success: false, message: "Authentication required." },
        { status: 401 }
      );
    }

    await connectMongo();

    const lookupQueries: any[] = [];
    if (userEmail) {
      lookupQueries.push({ email: userEmail.trim().toLowerCase() });
      lookupQueries.push({ email: userEmail.trim() });
    }
    if (userId) {
      lookupQueries.push({ userId: userId.toString().trim() });
      try {
        lookupQueries.push({ _id: userId });
      } catch {}
    }

    const user = await User.findOne({ $or: lookupQueries }).select(
      "_id name email userId referralCode totalReferralsCount"
    );
    if (!user) {
      return NextResponse.json(
        { success: false, message: "User not found." },
        { status: 404 }
      );
    }

    // Guarantee the user has a permanent referral code
    const referralCode = await ensureUserReferralCode(user);

    // Fast, lightweight lookup of referred friends (no heavy image joins)
    const referralDocs = await Referral.find({
      $or: [{ referrer: user._id }, { referrer: user._id.toString() }],
    })
      .sort({ createdAt: -1 })
      .limit(100)
      .populate("referee", "name userId createdAt")
      .lean();

    const referralsList = referralDocs.map((ref: any) => ({
      id: ref._id.toString(),
      name: ref.referee?.name || ref.refereeName || "Reader",
      userId: ref.referee?.userId || ref.refereeUserId || "",
      joinedAt: ref.createdAt,
    }));

    return NextResponse.json(
      {
        success: true,
        referralCode,
        totalCount: user.totalReferralsCount || referralsList.length,
        referrals: referralsList,
      },
      {
        headers: {
          "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
          Pragma: "no-cache",
          Expires: "0",
        },
      }
    );
  } catch (error: any) {
    console.error("Referral stats error:", error);
    return NextResponse.json(
      { success: false, message: "Failed to fetch referral stats." },
      { status: 500 }
    );
  }
}
