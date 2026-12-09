import { NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import { Series } from "@/models/Series.model";
import { checkDistributedRateLimit, getAuthenticatedUser } from "@/lib/userAuth";
import { Types } from "mongoose";

export async function POST(req: Request) {
  try {
    const authUser = await getAuthenticatedUser(req);
    const userEmail = authUser?.email;
    const userIdFromToken = authUser?.userId;

    if (!userEmail && !userIdFromToken) {
      return NextResponse.json(
        { success: false, message: "Unauthorized: valid session token required" },
        { status: 401 }
      );
    }

    await connectMongo();

    let user = null;
    if (userEmail) {
      user = await User.findOne({ email: userEmail });
    }
    if (!user && userIdFromToken && Types.ObjectId.isValid(userIdFromToken)) {
      user = await User.findById(userIdFromToken);
    }

    if (!user) {
      return NextResponse.json(
        { success: false, message: "User not found" },
        { status: 404 }
      );
    }

    const rate = await checkDistributedRateLimit(`series_exit:${user._id.toString()}`, 10, 60_000);
    if (!rate.allowed) {
      return NextResponse.json(
        { success: false, message: "Too many series exit requests. Please slow down." },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSec) } }
      );
    }

    // Atomic single-transition lock on User.joinedSeries prevents concurrent double-decrements
    const prevUser: any = await User.findOneAndUpdate(
      { _id: user._id, joinedSeries: { $ne: null } },
      { $set: { joinedSeries: null } },
      { new: false, projection: { _id: 1, joinedSeries: 1 } }
    ).lean();

    if (prevUser?.joinedSeries) {
      const prevSeriesId = new Types.ObjectId(prevUser.joinedSeries.toString());
      await Series.collection.updateOne(
        { _id: prevSeriesId },
        [
          {
            $set: {
              joinedBy: {
                $filter: {
                  input: { $ifNull: ["$joinedBy", []] },
                  as: "member",
                  cond: { $ne: ["$$member", user._id] },
                },
              },
            },
          },
          {
            $set: {
              joinedCount: {
                $max: [
                  { $subtract: [{ $ifNull: ["$joinedCount", 0] }, 1] },
                  { $size: "$joinedBy" },
                ],
              },
            },
          },
        ] as any
      );
    }

    user.joinedSeries = null;
    return NextResponse.json({ success: true, user }, { status: 200 });
  } catch (error) {
    console.error("EXIT SERIES ERROR:", error);
    return NextResponse.json(
      { success: false, message: "Internal Server Error" },
      { status: 500 }
    );
  }
}
