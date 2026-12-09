import { NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import { Types } from "mongoose";
import { Series } from "@/models/Series.model";
import { checkDistributedRateLimit, getAuthenticatedUser } from "@/lib/userAuth";

const MAX_JOINED_PREVIEW = 500;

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

    const body = (await req.json()) as {
      seriesId: string;
    };

    if (!body?.seriesId || !Types.ObjectId.isValid(body.seriesId)) {
      return NextResponse.json(
        { success: false, message: "Valid SeriesID is required" },
        { status: 400 }
      );
    }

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

    const rate = await checkDistributedRateLimit(`series_join:${user._id.toString()}`, 10, 60_000);
    if (!rate.allowed) {
      return NextResponse.json(
        { success: false, message: "Too many series join requests. Please slow down." },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSec) } }
      );
    }

    const seriesId = new Types.ObjectId(body.seriesId);
    const seriesExists = await Series.exists({ _id: seriesId });
    if (!seriesExists) {
      return NextResponse.json(
        { success: false, message: "Series not found" },
        { status: 404 }
      );
    }

    // Atomic single-transition lock on User.joinedSeries prevents concurrent double-increments
    const prevUser: any = await User.findOneAndUpdate(
      { _id: user._id, joinedSeries: { $ne: seriesId } },
      { $set: { joinedSeries: seriesId } },
      { new: false, projection: { _id: 1, joinedSeries: 1 } }
    ).lean();

    if (!prevUser) {
      user.joinedSeries = seriesId;
      return NextResponse.json({ success: true, user }, { status: 200 });
    }

    // Remove user from previous series atomically if switching series
    if (prevUser.joinedSeries && prevUser.joinedSeries.toString() !== seriesId.toString()) {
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

    // Atomically append user to bounded joinedBy preview (-500) and increment/reconcile joinedCount
    await Series.collection.updateOne(
      { _id: seriesId },
      [
        {
          $set: {
            joinedBy: {
              $slice: [
                {
                  $concatArrays: [
                    {
                      $filter: {
                        input: { $ifNull: ["$joinedBy", []] },
                        as: "member",
                        cond: { $ne: ["$$member", user._id] },
                      },
                    },
                    [user._id],
                  ],
                },
                -MAX_JOINED_PREVIEW,
              ],
            },
          },
        },
        {
          $set: {
            joinedCount: {
              $max: [
                { $add: [{ $ifNull: ["$joinedCount", 0] }, 1] },
                { $size: "$joinedBy" },
              ],
            },
          },
        },
      ] as any
    );

    user.joinedSeries = seriesId;
    return NextResponse.json({ success: true, user }, { status: 200 });
  } catch (error) {
    console.error("JOIN SERIES ERROR:", error);
    return NextResponse.json(
      { success: false, message: "Internal Server Error" },
      { status: 500 }
    );
  }
}
