import { NextResponse } from "next/server";
import { Types } from "mongoose";
import connectMongo from "@/lib/connectMongo";
import { Comment } from "@/models/Comment.model";
import { Question } from "@/models/Question.model";
import {
  COMMENT_USER_PROJECTION,
  normalizeCommentsList,
  sortCommentsNewestFirst,
} from "@/lib/commentUtils";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await connectMongo();

    const { id } = await params;

    if (!Types.ObjectId.isValid(id)) {
      return NextResponse.json(
        { success: false, message: "Invalid question id" },
        { status: 400 }
      );
    }

    const questionObjectId = new Types.ObjectId(id);
    const { searchParams } = new URL(req.url);
    const rawLimit = searchParams.get("limit");
    const rawPage = searchParams.get("page");
    const cursor = searchParams.get("cursor");
    const paginate = Boolean(rawLimit || rawPage || cursor);
    const limit = Math.min(100, Math.max(1, Number(rawLimit) || 25));
    const page = Math.max(1, Number(rawPage) || 1);

    // Verify question exists and check whether any legacy Question.comments IDs exist
    const question: any = await Question.findById(questionObjectId)
      .select("comments commentsCount")
      .lean();

    if (!question) {
      return NextResponse.json(
        { success: false, message: "Question not found" },
        { status: 404 }
      );
    }

    const filter: any = {
      targetId: questionObjectId,
      targetType: "question",
    };
    if (cursor && Types.ObjectId.isValid(cursor)) {
      filter._id = { $lt: new Types.ObjectId(cursor) };
    }

    const [indexedComments, totalIndexed] = await Promise.all([
      Comment.find(filter)
        .sort({ _id: -1 })
        .skip(!cursor && rawPage ? (page - 1) * limit : 0)
        .limit(limit + 1)
        .populate({
          path: "by",
          select: COMMENT_USER_PROJECTION,
          strictPopulate: false,
        })
        .lean(),
      Comment.countDocuments({
        targetId: questionObjectId,
        targetType: "question",
      }),
    ]);

    const hasMoreIndexed = indexedComments.length > limit;
    const slicedIndexed = hasMoreIndexed
      ? indexedComments.slice(0, limit)
      : indexedComments;

    // Include legacy Question.comments entries if any exist and haven't been migrated
    const legacyIds: any[] = Array.isArray(question.comments) ? question.comments : [];
    if (!cursor && page === 1 && legacyIds.length > 0 && totalIndexed === 0) {
      const populatedLegacy = await Question.findById(questionObjectId)
        .select("comments")
        .populate({
          path: "comments",
          strictPopulate: false,
          populate: {
            path: "by",
            select: COMMENT_USER_PROJECTION,
            strictPopulate: false,
          },
        })
        .lean();

      const normalizedLegacy = sortCommentsNewestFirst(
        normalizeCommentsList((populatedLegacy as any)?.comments || [])
      );
      const data = paginate
        ? normalizedLegacy.slice(0, limit)
        : normalizedLegacy;

      return NextResponse.json({
        success: true,
        data,
        total: normalizedLegacy.length,
        page,
        hasMore: paginate ? limit < normalizedLegacy.length : false,
        nextCursor:
          data.length > 0 ? String((data[data.length - 1] as any)._id) : null,
      });
    }

    const normalized = normalizeCommentsList(slicedIndexed);
    const total = Math.max(totalIndexed, Number(question.commentsCount) || 0);
    const nextCursor =
      hasMoreIndexed && normalized.length > 0
        ? String((normalized[normalized.length - 1] as any)._id)
        : null;

    return NextResponse.json({
      success: true,
      data: normalized,
      total,
      page,
      hasMore: hasMoreIndexed,
      nextCursor,
    });
  } catch (err) {
    console.error("Get Question Error:", err);
    return NextResponse.json(
      { success: false, message: "Server error" },
      { status: 500 }
    );
  }
}
