import { NextRequest, NextResponse } from "next/server";
import { User } from "@/models/User.model";
import connectMongo from "@/lib/connectMongo";
import { checkDistributedRateLimit, getAuthenticatedUser } from "@/lib/userAuth";

export const dynamic = "force-dynamic";

const PROFILE_FIELDS =
  "_id email name userId image imageMd imageSm bio profession interests visibility profileLevel joinedSeries correctAnsStreak streakData subscription isProfileCompleted";

const RESERVED_USERNAMES = new Set([
  "admin",
  "administrator",
  "readapt",
  "root",
  "support",
  "help",
  "official",
  "moderator",
  "system",
  "api",
  "dev",
  "developer",
  "guest",
  "null",
  "undefined",
]);

export async function POST(req: NextRequest) {
  try {
    const authUser = await getAuthenticatedUser(req);
    const userEmail = authUser?.email;

    if (!userEmail) {
      return NextResponse.json(
        { success: false, message: "Unauthorized: valid session token required" },
        { status: 401 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const newUsername = (body.newUsername || body.username || "").toString().trim().toLowerCase();

    if (!newUsername || newUsername.length < 3 || newUsername.length > 20) {
      return NextResponse.json(
        { success: false, message: "Username must be between 3 and 20 characters" },
        { status: 400 }
      );
    }

    const validPattern = /^[a-zA-Z0-9_]+$/;
    if (!validPattern.test(newUsername)) {
      return NextResponse.json(
        { success: false, message: "Username can only contain letters, numbers, and underscores" },
        { status: 400 }
      );
    }

    if (RESERVED_USERNAMES.has(newUsername)) {
      return NextResponse.json(
        { success: false, message: "This username is reserved and cannot be used" },
        { status: 400 }
      );
    }

    const rateLimit = await checkDistributedRateLimit(
      `update-username:user:${userEmail}`,
      5,
      3_600_000
    );
    if (!rateLimit.allowed) {
      return NextResponse.json(
        {
          success: false,
          message: "Too many username changes. Please try again later.",
        },
        {
          status: 429,
          headers: { "Retry-After": String(rateLimit.retryAfterSec) },
        }
      );
    }

    await connectMongo();

    const existingUser = await User.findOne({
      userId: newUsername,
      email: { $ne: userEmail },
    }).select("_id").lean();

    if (existingUser) {
      return NextResponse.json(
        { success: false, message: "Username is already taken" },
        { status: 409 }
      );
    }

    const user = await User.findOneAndUpdate(
      { email: userEmail },
      {
        $set: {
          userId: newUsername,
          usernameLastChangedAt: new Date(),
        },
      },
      { new: true }
    )
      .select(PROFILE_FIELDS)
      .lean();

    return NextResponse.json({
      success: true,
      user,
    });
  } catch (error: any) {
    console.error("Update username error:", error);
    if (error?.code === 11000) {
      return NextResponse.json(
        { success: false, message: "Username is already taken" },
        { status: 409 }
      );
    }
    return NextResponse.json({ error: "Failed to update username" }, { status: 500 });
  }
}
