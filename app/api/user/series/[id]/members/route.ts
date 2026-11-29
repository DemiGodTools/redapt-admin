import { NextRequest, NextResponse } from "next/server";
import { Types } from "mongoose";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";

/**
 * Cursor-paginated O(limit) series members reader backed by User.joinedSeries index.
 * Avoids populating unbounded Series.joinedBy arrays at scale.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await connectMongo();
    const { id } = await params;

    if (!id || !Types.ObjectId.isValid(id)) {
      return NextResponse.json(
        { success: false, message: "Invalid series id" },
        { status: 400 }
      );
    }

    const { searchParams } = new URL(req.url);
    const cursor = searchParams.get("cursor");
    const limit = Math.min(50, Math.max(1, Number(searchParams.get("limit")) || 25));

    const filter: any = { joinedSeries: new Types.ObjectId(id) };
    if (cursor && Types.ObjectId.isValid(cursor)) {
      filter._id = { $lt: new Types.ObjectId(cursor) };
    }

    const docs = await User.find(filter)
      .select("_id name userId image imageSm")
      .sort({ _id: -1 })
      .limit(limit + 1)
      .lean();

    const hasMore = docs.length > limit;
    const members = hasMore ? docs.slice(0, limit) : docs;
    const nextCursor =
      hasMore && members.length > 0
        ? String((members[members.length - 1] as any)._id)
        : null;

    return NextResponse.json(
      {
        success: true,
        data: members,
        hasMore,
        nextCursor,
      },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (err) {
    console.error("Get Series Members Error:", err);
    return NextResponse.json(
      { success: false, message: "Server error" },
      { status: 500 }
    );
  }
}
