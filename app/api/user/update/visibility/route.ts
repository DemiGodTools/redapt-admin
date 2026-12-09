import { NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import { getAuthenticatedUser } from "@/lib/userAuth";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const authUser = await getAuthenticatedUser(req);
    const userEmail = authUser?.email || null;

    if (!userEmail) {
      return NextResponse.json(
        { success: false, message: "Unauthorized (no user email)" },
        { status: 401 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const rawVisibility = body?.visibility;
    const visibility = rawVisibility === "Private" ? "Private" : "Public";

    await connectMongo();

    const user = await User.findOneAndUpdate(
      { email: userEmail },
      { $set: { visibility } },
      { new: true }
    );

    if (!user) {
      return NextResponse.json(
        { success: false, message: "User not found" },
        { status: 404 }
      );
    }

    return NextResponse.json({
      success: true,
      message: `Profile visibility set to ${visibility}`,
      visibility,
      user,
    });
  } catch (error: any) {
    console.error("Update visibility error:", error);
    return NextResponse.json(
      { success: false, message: "Failed to update visibility" },
      { status: 500 }
    );
  }
}

