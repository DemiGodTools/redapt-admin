import { NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { User } from "@/models/User.model";
import { Chapter } from "@/models/Chapter.model";
import { Types } from "mongoose";
import { checkDistributedRateLimit, getAuthenticatedUser } from "@/lib/userAuth";

interface LikeChapterBody {
  chapterId: string;
  desiredLiked?: boolean;
}

export async function POST(req: Request) {
  try {
    const authUser = await getAuthenticatedUser(req);

    if (!authUser?.email && !authUser?.userId) {
      return NextResponse.json(
        { success: false, message: "Unauthorized: Invalid or missing session" },
        { status: 401 }
      );
    }

    const rate = await checkDistributedRateLimit(
      `like:${authUser.userId || authUser.email}`,
      40,
      30_000
    );
    if (!rate.allowed) {
      return NextResponse.json(
        { success: false, message: "Too many like actions. Please slow down." },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSec) } }
      );
    }

    const body = (await req.json().catch(() => null)) as LikeChapterBody | null;

    if (!body?.chapterId || !Types.ObjectId.isValid(body.chapterId)) {
      return NextResponse.json(
        { success: false, message: "Valid chapterId is required" },
        { status: 400 }
      );
    }

    await connectMongo();

    const chapterId = new Types.ObjectId(body.chapterId);
    let userObjectId: Types.ObjectId | null =
      authUser.userId && Types.ObjectId.isValid(authUser.userId)
        ? new Types.ObjectId(authUser.userId)
        : null;

    const [resolvedUserDoc, chapterExists] = await Promise.all([
      userObjectId
        ? Promise.resolve(null)
        : User.findOne({ email: authUser.email }).select("_id").lean() as Promise<any>,
      Chapter.exists({ _id: chapterId }),
    ]);

    if (!userObjectId && resolvedUserDoc?._id) {
      userObjectId = new Types.ObjectId(String(resolvedUserDoc._id));
    }

    if (!userObjectId) {
      return NextResponse.json(
        { success: false, message: "User not found" },
        { status: 404 }
      );
    }

    if (!chapterExists) {
      return NextResponse.json(
        { success: false, message: "Chapter not found" },
        { status: 404 }
      );
    }

    const alreadyLiked =
      typeof body?.desiredLiked === "boolean"
        ? null
        : await User.exists({ _id: userObjectId, likes: chapterId });

    const targetLiked =
      typeof body?.desiredLiked === "boolean"
        ? body.desiredLiked
        : !alreadyLiked;

    let updatedLikesCount = 0;

    if (!targetLiked) {
      // Atomic pull: only decrement Chapter.likes if this user actually had it liked
      const pullRes = await User.updateOne(
        { _id: userObjectId, likes: chapterId },
        { $pull: { likes: chapterId } }
      );

      let updatedDoc;
      if (pullRes.modifiedCount > 0) {
        updatedDoc = await Chapter.findOneAndUpdate(
          { _id: chapterId, likes: { $gt: 0 } },
          { $inc: { likes: -1 } },
          { new: true, projection: { likes: 1 } }
        ).lean();
        if (!updatedDoc) {
          // Likes was already 0 — read without $set: 0 so we don't clobber a concurrent +1
          updatedDoc = await Chapter.findById(chapterId).select("likes").lean();
        }
      } else {
        updatedDoc = await Chapter.findById(chapterId).select("likes").lean();
      }

      updatedLikesCount = Math.max(0, Number(updatedDoc?.likes) || 0);

      return NextResponse.json({
        success: true,
        liked: false,
        likes: updatedLikesCount,
        message: "Chapter unliked",
      });
    } else {
      // Atomic add: only increment Chapter.likes if chapterId was NOT already in user.likes
      const addRes = await User.updateOne(
        { _id: userObjectId, likes: { $ne: chapterId } },
        { $addToSet: { likes: chapterId } }
      );

      const updatedDoc =
        addRes.modifiedCount > 0
          ? await Chapter.findByIdAndUpdate(
              chapterId,
              { $inc: { likes: 1 } },
              { new: true, projection: { likes: 1 } }
            ).lean()
          : await Chapter.findById(chapterId).select("likes").lean();

      updatedLikesCount = Math.max(0, Number(updatedDoc?.likes) || 0);

      return NextResponse.json({
        success: true,
        liked: true,
        likes: updatedLikesCount,
        message: "Chapter liked",
      });
    }
  } catch (error) {
    console.error("LIKE CHAPTER ERROR:", error);
    return NextResponse.json(
      { success: false, message: (error as any)?.message || "Internal Server Error" },
      { status: 500 }
    );
  }
}
