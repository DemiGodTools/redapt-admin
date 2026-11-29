import { NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import { Types } from "mongoose";
import { Series } from "@/models/Series.model";
import { getAuthenticatedUser } from "@/lib/userAuth";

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

    const seriesId = new Types.ObjectId(body.seriesId);

    // If user was enrolled in another series, remove them from that series
    if (user.joinedSeries && user.joinedSeries.toString() !== seriesId.toString()) {
      const pullRes = await Series.updateOne(
        { _id: user.joinedSeries, joinedBy: user._id },
        { $pull: { joinedBy: user._id } }
      );
      if (pullRes.modifiedCount > 0) {
        await Series.updateOne(
          { _id: user.joinedSeries, joinedCount: { $gt: 0 } },
          { $inc: { joinedCount: -1 } }
        );
      }
    }

    const addRes = await Series.updateOne(
      { _id: seriesId, joinedBy: { $ne: user._id } },
      { $addToSet: { joinedBy: user._id }, $inc: { joinedCount: 1 } }
    );
    if (addRes.matchedCount === 0) {
      // Ensure joinedBy contains user._id even if already present
      await Series.updateOne(
        { _id: seriesId },
        { $addToSet: { joinedBy: user._id } }
      );
    }

    user.joinedSeries = seriesId;
    await user.save();
    return NextResponse.json({ success: true, user }, { status: 200 });
  } catch (error) {
    console.error("JOIN SERIES ERROR:", error);
    return NextResponse.json(
      { success: false, message: "Internal Server Error" },
      { status: 500 }
    );
  }
}
