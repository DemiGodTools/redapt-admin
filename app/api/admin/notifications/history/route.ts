import { NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { NotificationLog } from "@/models/NotificationLog.model";
import { requireAdminSession } from "@/lib/verifyAdmin";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const auth = await requireAdminSession(req, false);
    if (!auth.ok) return auth.response;

    await connectMongo();

    // Lightweight fetch of only last 15 logs without heavy countDocuments on PushTokens
    const logs = await NotificationLog.find({})
      .sort({ sentAt: -1 })
      .limit(15)
      .lean();

    return NextResponse.json({
      success: true,
      data: logs,
    });
  } catch (error: any) {
    console.error("History fetch error:", error);
    return NextResponse.json(
      { success: false, message: error?.message || "Failed to fetch history" },
      { status: 500 }
    );
  }
}
