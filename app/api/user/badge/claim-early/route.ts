import { NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import { getAuthenticatedUser } from "@/lib/userAuth";
import { getSystemRemoteConfig } from "@/lib/remoteConfig";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const authUser = await getAuthenticatedUser(req);
    const userEmail = authUser?.email || null;

    if (!userEmail) {
      return NextResponse.json(
        { success: false, message: "Authentication required" },
        { status: 401 }
      );
    }

    const remoteConfig = await getSystemRemoteConfig();
    if (!remoteConfig.isEarlyBadgeLive) {
      return NextResponse.json(
        { success: false, message: "Early Reader Badge is not live yet" },
        { status: 403 }
      );
    }

    await connectMongo();

    const existingUser = await User.findOne(
      { email: userEmail },
      { isEarlyReader: 1, hasClaimedEarlyBadge: 1 }
    ).lean();

    if (!existingUser || !existingUser.isEarlyReader) {
      return NextResponse.json(
        { success: false, message: "User is not eligible for early reader badge" },
        { status: 400 }
      );
    }

    if (existingUser.hasClaimedEarlyBadge) {
      return NextResponse.json({
        success: true,
        message: "Early Reader Badge already claimed",
        hasClaimedEarlyBadge: true,
        alreadyClaimed: true,
      });
    }

    await User.findOneAndUpdate(
      { email: userEmail, isEarlyReader: true, hasClaimedEarlyBadge: { $ne: true } },
      { $set: { hasClaimedEarlyBadge: true, updatedAt: new Date() } },
      { new: true }
    );

    return NextResponse.json({
      success: true,
      message: "Early Reader Badge claimed successfully!",
      hasClaimedEarlyBadge: true,
      alreadyClaimed: false,
    });
  } catch (err: any) {
    console.error("Claim badge error:", err);
    return NextResponse.json(
      { success: false, message: "Failed to claim early badge" },
      { status: 500 }
    );
  }
}
