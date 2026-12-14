import { NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import { Types } from "mongoose";
import { Series } from "@/models/Series.model";
import { checkDistributedRateLimit, getAuthenticatedUser } from "@/lib/userAuth";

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

    const rateKey = `series_join:${userIdFromToken || userEmail}`;
    const rate = await checkDistributedRateLimit(rateKey, 10, 60_000);
    if (!rate.allowed) {
      return NextResponse.json(
        { success: false, message: "Too many series join requests. Please slow down." },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSec) } }
      );
    }

    const body = (await req.json()) as {
      seriesId: string;
    };

    if (!body?.seriesId || !Types.ObjectId.isValid(body.seriesId)) {
      return NextResponse.json(
        { success: false, message: "Valid SeriesID is required" },
        { status: 400 }
      );
    }

    await connectMongo();

    const seriesId = new Types.ObjectId(body.seriesId);
    const hasValidTokenUserId = Boolean(userIdFromToken && Types.ObjectId.isValid(userIdFromToken));

    const [primaryUser, seriesDoc]: [any, any] = await Promise.all([
      hasValidTokenUserId
        ? User.findById(userIdFromToken).select("_id joinedSeries").lean()
        : userEmail
        ? User.findOne({ email: userEmail }).select("_id joinedSeries").lean()
        : Promise.resolve(null),
      Series.findById(seriesId).select("_id joinedCount").lean(),
    ]);

    let user: { _id: Types.ObjectId; joinedSeries?: Types.ObjectId | null } | null = primaryUser;
    if (!user && hasValidTokenUserId && userEmail) {
      user = await User.findOne({ email: userEmail }).select("_id joinedSeries").lean() as any;
    }

    if (!user) {
      return NextResponse.json(
        { success: false, message: "User not found" },
        { status: 404 }
      );
    }

    if (!seriesDoc) {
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
      const currentCount = Math.max(0, Number(seriesDoc.joinedCount) || 0);
      return NextResponse.json(
        {
          success: true,
          joinedSeries: seriesId,
          joinedCount: currentCount,
          user: { _id: user._id, joinedSeries: seriesId },
        },
        { status: 200 }
      );
    }

    // Atomically decrement previous series count (if switching) and increment target series count
    // without rewriting bounded joinedBy arrays on every join.
    const updatePromises: Promise<any>[] = [];

    if (prevUser.joinedSeries && prevUser.joinedSeries.toString() !== seriesId.toString()) {
      const prevSeriesId = new Types.ObjectId(prevUser.joinedSeries.toString());
      updatePromises.push(
        Series.collection.updateOne(
          { _id: prevSeriesId },
          [
            {
              $set: {
                joinedCount: {
                  $max: [0, { $subtract: [{ $ifNull: ["$joinedCount", 0] }, 1] }],
                },
              },
            },
          ] as any
        )
      );
    }

    const incrementPromise = Series.collection.findOneAndUpdate(
      { _id: seriesId },
      [
        {
          $set: {
            joinedCount: {
              $add: [{ $ifNull: ["$joinedCount", 0] }, 1],
            },
          },
        },
      ] as any,
      { returnDocument: "after", projection: { joinedCount: 1 } }
    );
    updatePromises.push(incrementPromise);

    await Promise.all(updatePromises);
    const updatedTarget: any = await incrementPromise;
    const newJoinedCount = Math.max(0, Number(updatedTarget?.joinedCount) || 1);

    return NextResponse.json(
      {
        success: true,
        joinedSeries: seriesId,
        joinedCount: newJoinedCount,
        user: { _id: user._id, joinedSeries: seriesId },
      },
      { status: 200 }
    );
  } catch (error) {
    console.error("JOIN SERIES ERROR:", error);
    return NextResponse.json(
      { success: false, message: "Internal Server Error" },
      { status: 500 }
    );
  }
}
