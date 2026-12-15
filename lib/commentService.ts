import mongoose, { Types } from "mongoose";
import { after, NextRequest, NextResponse } from "next/server";
import connectMongo from "@/lib/connectMongo";
import { Chapter } from "@/models/Chapter.model";
import { Comment } from "@/models/Comment.model";
import { Question } from "@/models/Question.model";
import { checkDistributedRateLimit } from "@/lib/userAuth";
import { getVerifiedUserAndEntitlement } from "@/lib/verifyUserEntitlement";
import {
  COMMENT_USER_PROJECTION,
  COMMENT_ROW_USER_PROJECTION,
  normalizeCommentsList,
  sortCommentsNewestFirst,
  sanitizeCommentText,
} from "@/lib/commentUtils";

function parseLimit(searchParams: URLSearchParams, defaultLimit = 25): number {
  const rawLimit = searchParams.get("limit");
  if (!rawLimit) return defaultLimit;
  return Math.min(50, Math.max(1, Number(rawLimit) || defaultLimit));
}

function getLegacyCommentIds(doc: any, isQna: boolean): Types.ObjectId[] {
  const raw = isQna ? doc?.qnaComments : doc?.comments;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((id: any) => {
      const str = typeof id === "string" ? id : String(id?._id || id || "");
      return Types.ObjectId.isValid(str) ? new Types.ObjectId(str) : null;
    })
    .filter((id): id is Types.ObjectId => Boolean(id));
}

/**
 * Million-scale O(limit) comment reader using indexed cursor pagination on Comment
 * plus a bounded O(limit) fallback slice for pre-migration legacy embedded ID arrays.
 */
export async function handleGetComments(req: NextRequest) {
  try {
    await connectMongo();

    const { searchParams } = new URL(req.url);
    const chapterId = searchParams.get("chapterId");
    const isQna = searchParams.get("qna") === "1";
    const cursor = searchParams.get("cursor");
    const rawPage = searchParams.get("page");
    const limit = parseLimit(searchParams, 25);

    if (!chapterId || !Types.ObjectId.isValid(chapterId)) {
      return NextResponse.json(
        { success: false, message: "Invalid chapter id" },
        { status: 400 }
      );
    }

    const targetObjectId = new Types.ObjectId(chapterId);
    const cursorObjId =
      cursor && Types.ObjectId.isValid(cursor) ? new Types.ObjectId(cursor) : null;

    // 1. For standard chapter comments, run Chapter lookup & indexed Comment query in parallel
    const baseChapterFilter: any = { targetId: targetObjectId, targetType: "chapter" };
    if (cursorObjId) {
      baseChapterFilter._id = { $lt: cursorObjId };
    }

    let targetDoc: any = null;
    let prefetchedChapterDocs: any[] | null = null;

    if (!isQna) {
      const [chDoc, chComments] = await Promise.all([
        Chapter.findById(targetObjectId)
          .select("comments qnaComments commentsCount qnaCommentsCount questions")
          .lean(),
        Comment.find(baseChapterFilter)
          .sort({ _id: -1 })
          .skip(!cursorObjId && (Number(rawPage) || 1) > 1 ? ((Number(rawPage) || 1) - 1) * limit : 0)
          .limit(limit + 1)
          .populate({
            path: "by",
            select: COMMENT_ROW_USER_PROJECTION,
            strictPopulate: false,
          })
          .lean(),
      ]);
      targetDoc = chDoc;
      prefetchedChapterDocs = chComments;
    } else {
      targetDoc = await Chapter.findById(targetObjectId)
        .select("comments qnaComments commentsCount qnaCommentsCount questions")
        .lean();
    }

    let targetType: "chapter" | "qna" | "question" = isQna ? "qna" : "chapter";

    if (!targetDoc) {
      targetDoc = await Question.findById(targetObjectId)
        .select("comments commentsCount")
        .lean();
      targetType = "question";
      prefetchedChapterDocs = null;
    }

    if (!targetDoc) {
      return NextResponse.json(
        { success: false, message: "Content not found" },
        { status: 404 }
      );
    }

    const legacyIds = getLegacyCommentIds(targetDoc, targetType === "qna");
    const storedCount =
      targetType === "qna"
        ? Number(targetDoc.qnaCommentsCount) || 0
        : Number(targetDoc.commentsCount) || 0;
    const total = Math.max(storedCount, legacyIds.length);

    // Offset fallback ONLY when a legacy client passes page > 1 without cursor
    const pageNum = Math.max(1, Number(rawPage) || 1);
    const skip = !cursorObjId && pageNum > 1 ? (pageNum - 1) * limit : 0;

    // 2. Indexed O(limit) cursor query on Comment collection (reuse prefetched result for chapter)
    let docs: any[];
    if (prefetchedChapterDocs !== null) {
      docs = prefetchedChapterDocs;
    } else {
      const questionObjIds: Types.ObjectId[] =
        targetType === "qna" && Array.isArray(targetDoc.questions)
          ? targetDoc.questions
              .map((q: any) => {
                const idStr = typeof q === "string" ? q : String(q?._id || q || "");
                return Types.ObjectId.isValid(idStr) ? new Types.ObjectId(idStr) : null;
              })
              .filter((id: Types.ObjectId | null): id is Types.ObjectId => Boolean(id))
          : [];

      const indexedFilter: any =
        questionObjIds.length > 0
          ? {
              $or: [
                { targetId: targetObjectId, targetType: "qna" },
                { targetId: { $in: questionObjIds }, targetType: "question" },
              ],
            }
          : { targetId: targetObjectId, targetType };
      if (cursorObjId) {
        indexedFilter._id = { $lt: cursorObjId };
      }

      docs = await Comment.find(indexedFilter)
        .sort({ _id: -1 })
        .skip(skip)
        .limit(limit + 1)
        .populate({
          path: "by",
          select: COMMENT_ROW_USER_PROJECTION,
          strictPopulate: false,
        })
        .lean();
    }

    const hasMoreIndexed = docs.length > limit;
    if (hasMoreIndexed) {
      docs = docs.slice(0, limit);
    }

    // 3. Bridge: if indexed results didn't fill the page, fill remainder from bounded legacy ID slice
    let hasMoreLegacy = false;
    if (docs.length < limit && legacyIds.length > 0) {
      const seenIds = new Set(docs.map((d) => String(d._id)));
      const reversedLegacy = [...legacyIds].reverse();
      const filteredLegacy = reversedLegacy.filter((id) => {
        const idStr = String(id);
        if (seenIds.has(idStr)) return false;
        if (cursorObjId && idStr >= cursorObjId.toString()) return false;
        return true;
      });

      const indexedTotalOnTarget =
        skip > 0 ? await Comment.countDocuments({ targetId: targetObjectId, targetType }) : 0;
      const legacyOffset = Math.max(0, skip - indexedTotalOnTarget);
      const needed = limit - docs.length;
      const sliceIds = filteredLegacy.slice(legacyOffset, legacyOffset + needed);
      hasMoreLegacy = filteredLegacy.length > legacyOffset + sliceIds.length;

      if (sliceIds.length > 0) {
        const legacyDocs = await Comment.find({ _id: { $in: sliceIds } })
          .populate({
            path: "by",
            select: COMMENT_ROW_USER_PROJECTION,
            strictPopulate: false,
          })
          .lean();
        docs = [...docs, ...sortCommentsNewestFirst(legacyDocs)];
      }
    } else if (!hasMoreIndexed && legacyIds.length > 0 && docs.length === limit) {
      const lastIdStr = String(docs[docs.length - 1]._id);
      hasMoreLegacy = legacyIds.some((id) => String(id) < lastIdStr);
    }

    const normalized = sortCommentsNewestFirst(normalizeCommentsList(docs));
    const hasMore = hasMoreIndexed || hasMoreLegacy;
    const nextCursor =
      hasMore && normalized.length > 0
        ? String(normalized[normalized.length - 1]._id)
        : null;

    // Self-heal stale Chapter.commentsCount / qnaCommentsCount if first page has all rows
    let resolvedTotal = Math.max(total, normalized.length);
    if (!cursorObjId && pageNum === 1 && !hasMore && legacyIds.length === 0) {
      resolvedTotal = normalized.length;
      if (storedCount !== resolvedTotal && targetType !== "question") {
        const countField = targetType === "qna" ? "qnaCommentsCount" : "commentsCount";
        Chapter.updateOne(
          { _id: targetObjectId },
          { $set: { [countField]: resolvedTotal } }
        ).catch(() => {});
      }
    }

    return NextResponse.json(
      {
        success: true,
        data: normalized,
        comments: normalized,
        total: resolvedTotal,
        page: pageNum,
        nextCursor,
        hasMore,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    console.error("GET COMMENTS ERROR:", error);
    return NextResponse.json(
      { success: false, message: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function handlePostComment(
  req: Request,
  forcedTargetType?: "chapter" | "qna" | "question"
) {
  try {
    const body = await req.json().catch(() => ({}));
    const { chapterId, text, isQna } = body;
    const rawReqId =
      typeof body?.clientRequestId === "string"
        ? body.clientRequestId.trim().slice(0, 80)
        : "";
    const clientRequestId = rawReqId || undefined;

    if (!chapterId || !Types.ObjectId.isValid(chapterId)) {
      return NextResponse.json(
        { success: false, message: "Invalid comment target" },
        { status: 400 }
      );
    }

    const sanitized = sanitizeCommentText(text);
    if (!sanitized.ok) {
      return NextResponse.json(
        { success: false, message: sanitized.message },
        { status: 400 }
      );
    }

    await connectMongo();

    const { user } = await getVerifiedUserAndEntitlement(req);
    if (!user) {
      return NextResponse.json(
        { success: false, message: "Unauthorized: Please log in to comment" },
        { status: 401 }
      );
    }

    const rate = await checkDistributedRateLimit(`comment:${user._id.toString()}`, 12, 30_000);
    if (!rate.allowed) {
      return NextResponse.json(
        {
          success: false,
          message: "You are posting comments too fast. Please slow down.",
        },
        {
          status: 429,
          headers: { "Retry-After": String(rate.retryAfterSec) },
        }
      );
    }

    const commentId = new Types.ObjectId();
    const targetObjectId = new Types.ObjectId(chapterId);
    const isQnaTarget = Boolean(isQna || body.qna === 1 || body.qna === "1");
    const rawTargetType = forcedTargetType || body?.targetType;
    const targetType: "chapter" | "qna" | "question" =
      rawTargetType === "question"
        ? "question"
        : rawTargetType === "qna" || isQnaTarget
          ? "qna"
          : "chapter";
    const countField = targetType === "qna" ? "qnaCommentsCount" : "commentsCount";

    // Create Comment FIRST (with unique clientRequestId index for idempotency) so duplicate retries
    // never over-increment Chapter.commentsCount.
    let createdDoc: any;
    try {
      createdDoc = await Comment.create({
        _id: commentId,
        by: user._id,
        targetId: targetObjectId,
        targetType,
        ...(clientRequestId ? { clientRequestId } : {}),
        userEmail: user.email,
        userName: user.name || "Reader",
        userHandle: user.userId || user.name || "user",
        userImage: user.image || "",
        text: sanitized.text,
      });
    } catch (createErr: any) {
      if (createErr?.code === 11000 && clientRequestId) {
        const existing = await Comment.findOne({ by: user._id, clientRequestId }).lean();
        if (existing) {
          const normalizedExisting = normalizeCommentsList(
            [existing],
            user.email,
            user._id.toString()
          )[0];
          return NextResponse.json({
            success: true,
            message: "Comment added successfully",
            data: normalizedExisting,
            comment: normalizedExisting,
            deduped: true,
          });
        }
      }
      throw createErr;
    }

    // Defer counter increments and legacy/question target reconciliation after response is flushed
    after(async () => {
      try {
        await connectMongo();
        if (targetType === "question") {
          const [existingQuestion] = await Promise.all([
            Question.findOneAndUpdate(
              { _id: targetObjectId },
              { $inc: { commentsCount: 1 } },
              { projection: { _id: 1 } }
            ).lean() as Promise<any>,
            Chapter.updateMany(
              { questions: targetObjectId },
              { $inc: { qnaCommentsCount: 1 } }
            ),
          ]);
          if (!existingQuestion) {
            await Comment.findByIdAndDelete(commentId).catch(() => {});
          }
          return;
        }

        const updatedChapter: any = await Chapter.findOneAndUpdate(
          { _id: targetObjectId },
          { $inc: { [countField]: 1 } },
          { projection: { _id: 1 } }
        ).lean();

        if (!updatedChapter) {
          const [parentChapter, existingQuestion] = await Promise.all([
            Chapter.findOneAndUpdate(
              { questions: targetObjectId },
              { $inc: { qnaCommentsCount: 1 } },
              { projection: { _id: 1 } }
            ).lean() as Promise<any>,
            Question.findOneAndUpdate(
              { _id: targetObjectId },
              { $inc: { commentsCount: 1 } },
              { projection: { _id: 1 } }
            ).lean() as Promise<any>,
          ]);

          if (!parentChapter && !existingQuestion) {
            await Comment.findByIdAndDelete(commentId).catch(() => {});
            return;
          }

          if (existingQuestion) {
            await Comment.updateOne(
              { _id: commentId },
              { $set: { targetType: "question" } }
            );
          }
        }
      } catch (bgErr) {
        console.error("COMMENT AFTER() COUNTER ERROR:", bgErr);
      }
    });

    const populatedComment = {
      _id: commentId.toString(),
      ...(clientRequestId ? { clientRequestId } : {}),
      by: {
        _id: user._id,
        name: user.name,
        userId: user.userId,
        image: user.image,
        imageMd: user.imageMd,
        imageSm: user.imageSm,
        profileLevel: user.profileLevel || 1,
      },
      userEmail: user.email,
      userName: user.name,
      userHandle: user.userId,
      userImage: user.image,
      text: sanitized.text,
      createdAt: createdDoc.createdAt || new Date().toISOString(),
      updatedAt: createdDoc.updatedAt || new Date().toISOString(),
    };

    return NextResponse.json({
      success: true,
      message: "Comment added successfully",
      data: populatedComment,
      comment: populatedComment,
    });
  } catch (error) {
    console.error("ADD COMMENT ERROR:", error);
    return NextResponse.json(
      { success: false, message: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function handleDeleteComment(req: NextRequest) {
  try {
    await connectMongo();

    const { user } = await getVerifiedUserAndEntitlement(req);
    if (!user) {
      return NextResponse.json(
        { success: false, message: "Unauthorized" },
        { status: 401 }
      );
    }

    const rate = await checkDistributedRateLimit(`comment_del:${user._id.toString()}`, 20, 60_000);
    if (!rate.allowed) {
      return NextResponse.json(
        { success: false, message: "Too many delete requests. Please slow down." },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSec) } }
      );
    }

    let body: any = {};
    try {
      body = await req.json();
    } catch {
      body = {};
    }

    const { searchParams } = new URL(req.url);
    const commentId = body?.commentId || searchParams.get("commentId");
    const chapterId = body?.chapterId || searchParams.get("chapterId");

    if (!commentId) {
      return NextResponse.json(
        { success: false, message: "Invalid or missing commentId" },
        { status: 400 }
      );
    }

    if (
      typeof commentId === "string" &&
      (commentId.startsWith("temp_") ||
        commentId.startsWith("posting_") ||
        commentId.startsWith("comment_"))
    ) {
      return NextResponse.json({
        success: true,
        message: "Temporary comment acknowledged as removed",
        commentId,
      });
    }

    if (!mongoose.Types.ObjectId.isValid(commentId)) {
      return NextResponse.json(
        { success: false, message: "Invalid commentId format" },
        { status: 400 }
      );
    }

    const comment: any = await Comment.findById(commentId)
      .select("_id by userEmail userHandle targetId targetType")
      .lean();
    if (!comment) {
      return NextResponse.json({
        success: true,
        message: "Comment already removed",
      });
    }

    const myHandle = String((user as any).userId || "").replace(/^@/, "").trim().toLowerCase();
    const commentHandle = String(comment.userHandle || "").replace(/^@/, "").trim().toLowerCase();
    const isOwner =
      (comment.by && comment.by.toString() === user._id.toString()) ||
      (comment.userEmail &&
        user.email &&
        comment.userEmail.toLowerCase() === user.email.toLowerCase()) ||
      (Boolean(myHandle) && Boolean(commentHandle) && myHandle === commentHandle);

    if (!isOwner) {
      return NextResponse.json(
        { success: false, message: "You can only delete your own comment" },
        { status: 403 }
      );
    }

    const commentObjectId = comment._id;
    const candidateTargetId =
      comment.targetId?.toString() ||
      (chapterId && mongoose.Types.ObjectId.isValid(chapterId) ? chapterId : null);

    let pulledKnownTarget = false;

    if (candidateTargetId && mongoose.Types.ObjectId.isValid(candidateTargetId)) {
      const targetObj = new Types.ObjectId(candidateTargetId);
      const isQnaComment = comment.targetType === "qna";

      if (comment.targetType === "question") {
        await Question.updateOne(
          { _id: targetObj },
          { $pull: { comments: commentObjectId } }
        );
        await Question.updateOne(
          { _id: targetObj, commentsCount: { $gt: 0 } },
          { $inc: { commentsCount: -1 } }
        );
        pulledKnownTarget = true;
      } else {
        const countKey = isQnaComment ? "qnaCommentsCount" : "commentsCount";
        const [chRes, qRes] = await Promise.all([
          Chapter.updateOne(
            { _id: targetObj },
            { $pull: { comments: commentObjectId, qnaComments: commentObjectId } }
          ),
          Question.updateOne(
            { _id: targetObj },
            { $pull: { comments: commentObjectId } }
          ),
        ]);
        if ((chRes?.matchedCount || 0) > 0) {
          await Chapter.updateOne(
            { _id: targetObj, [countKey]: { $gt: 0 } },
            { $inc: { [countKey]: -1 } }
          );
          pulledKnownTarget = true;
        }
        if ((qRes?.modifiedCount || 0) > 0) {
          await Question.updateOne(
            { _id: targetObj, commentsCount: { $gt: 0 } },
            { $inc: { commentsCount: -1 } }
          );
          pulledKnownTarget = true;
        }
      }
    }

    // Legacy fallback only if comment lacked targetId & didn't match chapterId
    const postDeleteOps: Promise<any>[] = [Comment.findByIdAndDelete(commentObjectId)];
    if (!pulledKnownTarget) {
      postDeleteOps.push(
        Chapter.updateMany(
          { comments: commentObjectId, commentsCount: { $gt: 0 } },
          { $pull: { comments: commentObjectId }, $inc: { commentsCount: -1 } }
        ),
        Chapter.updateMany(
          { qnaComments: commentObjectId, qnaCommentsCount: { $gt: 0 } },
          { $pull: { qnaComments: commentObjectId }, $inc: { qnaCommentsCount: -1 } }
        ),
        Question.updateMany(
          { comments: commentObjectId, commentsCount: { $gt: 0 } },
          { $pull: { comments: commentObjectId }, $inc: { commentsCount: -1 } }
        )
      );
    }
    await Promise.allSettled(postDeleteOps);

    return NextResponse.json({
      success: true,
      message: "Comment removed successfully",
      commentId: commentObjectId.toString(),
    });
  } catch (error) {
    console.error("REMOVE/DELETE COMMENT ERROR:", error);
    return NextResponse.json(
      { success: false, message: "Internal server error" },
      { status: 500 }
    );
  }
}
