import { NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { Series } from "@/models/Series.model";
import { User } from "@/models/User.model";
import { requireAdminSession } from "@/lib/verifyAdmin";

export const dynamic = "force-dynamic";

async function reconcileSeriesJoinedCounts() {
  await connectMongo();

  const [seriesDocs, liveJoinedAgg] = await Promise.all([
    Series.find({}).select("_id joinedCount").lean(),
    User.aggregate([
      {
        $match: {
          joinedSeries: { $ne: null },
          deletionStatus: { $ne: "PENDING_DELETION" },
        },
      },
      { $group: { _id: "$joinedSeries", count: { $sum: 1 } } },
    ]),
  ]);

  const liveMap = new Map<string, number>();
  for (const row of liveJoinedAgg as any[]) {
    if (row?._id) {
      liveMap.set(String(row._id), Math.max(0, Number(row.count) || 0));
    }
  }

  const bulkOps: any[] = [];
  for (const s of seriesDocs as any[]) {
    const idStr = String(s._id);
    const liveCount = liveMap.get(idStr) ?? 0;
    const storedCount = Math.max(0, Number(s.joinedCount) || 0);
    if (storedCount !== liveCount) {
      bulkOps.push({
        updateOne: {
          filter: { _id: s._id },
          update: { $set: { joinedCount: liveCount } },
        },
      });
    }
  }

  let updatedCount = 0;
  if (bulkOps.length > 0) {
    const res = await Series.bulkWrite(bulkOps, { ordered: false });
    updatedCount = res.modifiedCount ?? bulkOps.length;
  }

  return {
    totalSeries: seriesDocs.length,
    driftedCount: bulkOps.length,
    updatedCount,
  };
}

function isValidCronAuth(req: NextRequest): boolean {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return false;
  const authHeader = req.headers.get("authorization");
  return authHeader === `Bearer ${cronSecret}`;
}

export async function GET(req: NextRequest) {
  try {
    if (!isValidCronAuth(req)) {
      const auth = await requireAdminSession(req, false);
      if (!auth.ok) return auth.response;
    }

    const result = await reconcileSeriesJoinedCounts();
    return NextResponse.json({ success: true, ...result }, { status: 200 });
  } catch (error: any) {
    console.error("Series count reconcile (GET) error:", error);
    return NextResponse.json(
      { success: false, message: error?.message || "Failed to reconcile counts" },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    if (!isValidCronAuth(req)) {
      const auth = await requireAdminSession(req, true);
      if (!auth.ok) return auth.response;
    }

    const result = await reconcileSeriesJoinedCounts();
    return NextResponse.json({ success: true, ...result }, { status: 200 });
  } catch (error: any) {
    console.error("Series count reconcile (POST) error:", error);
    return NextResponse.json(
      { success: false, message: error?.message || "Failed to reconcile counts" },
      { status: 500 }
    );
  }
}
