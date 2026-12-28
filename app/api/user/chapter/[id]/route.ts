// File: app/api/user/chapter/[id]/route.ts
import "@/models/Category.model";
import "@/models/Series.model";
import "@/models/User.model";
import "@/models/Comment.model";
import "@/models/Question.model";
import { NextResponse } from "next/server";
import { Types } from "mongoose";
import connectMongo from "@/lib/connectMongo";
import { Chapter } from "@/models/Chapter.model";
import { Question } from "@/models/Question.model";
import { Series } from "@/models/Series.model";
import { User } from "@/models/User.model";
import { IS_EARLY_ACCESS_FREE, getVerifiedUserAndEntitlement } from "@/lib/verifyUserEntitlement";
import { resolveDirectCdnUrlIfMediaProxy, resolveWorkerlessMediaStreamUrl } from "@/lib/b2";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await connectMongo();

    const { id } = await params;

    if (!Types.ObjectId.isValid(id)) {
      return NextResponse.json({ success: false, message: "Invalid chapter id" }, { status: 400 });
    }

    // ⚡ 1. SECURE: Run auth check and chapter populate in parallel (single chapter query)
    const [authResult, populatedChapter] = await Promise.all([
      getVerifiedUserAndEntitlement(req),
      Chapter.findById(id)
        .populate({ path: "category", strictPopulate: false })
        .populate({ path: "subCategory", strictPopulate: false })
        .populate({
          path: "series",
          strictPopulate: false,
          populate: {
            path: "chapters.content",
            select: "-media -streamUrl -lyrics -transcript -toc -questions -comments -qnaComments",
            strictPopulate: false,
          },
        })
        .lean()
        .catch((popErr) => {
          console.error("Chapter populate failed, falling back to lean doc:", popErr);
          return Chapter.findById(id).lean();
        }),
    ]);

    const { user, effectivePlan } = authResult;
    const userPlan = effectivePlan;
    const chapter: any = populatedChapter;

    if (!chapter) {
      return NextResponse.json({ success: false, message: "Chapter not found" }, { status: 404 });
    }

    // Return lightweight O(1) counters instead of populating unbounded comment arrays
    const legacyCommentCount = Array.isArray(chapter.comments) ? chapter.comments.length : 0;
    const legacyQnaCount = Array.isArray(chapter.qnaComments) ? chapter.qnaComments.length : 0;
    const resolvedCommentsCount = Math.max(Number(chapter.commentsCount) || 0, legacyCommentCount);
    const resolvedQnaCount = Math.max(Number(chapter.qnaCommentsCount) || 0, legacyQnaCount);
    chapter.commentsCount = resolvedCommentsCount;
    chapter.qnaCommentsCount = resolvedQnaCount;
    chapter.comments = resolvedCommentsCount;
    chapter.qnaComments = resolvedQnaCount;
    chapter.likes = Math.max(0, Number(chapter.likes) || 0);
    if (chapter.cover) {
      chapter.cover = resolveDirectCdnUrlIfMediaProxy(chapter.cover);
    }

    // ⚡ 2. REAL-WORLD SECURITY CHECK: Data hiding
    const requiredPlan = Number(chapter.for) || 0;
    if (userPlan < requiredPlan) {
      // Empty the media link so bypassers get nothing
      chapter.media = "";
      chapter.streamUrl = "";
    } else if (chapter.media) {
      // Workerless Cloudflare CNAME (b2cdn.373767.xyz) bypasses JS Worker overhead ($0 B2 egress)
      chapter.streamUrl = await resolveWorkerlessMediaStreamUrl(chapter.media);
    }

    // Deduplicate lyrics & transcript: keep `lyrics` as the canonical field and only
    // include `transcript` when it contains genuinely distinct text.
    const rawLyrics = typeof chapter.lyrics === "string" ? chapter.lyrics : "";
    const rawTranscript = typeof chapter.transcript === "string" ? chapter.transcript : "";
    const canonicalLyrics = rawLyrics || rawTranscript;
    chapter.lyrics = canonicalLyrics;
    if (rawTranscript && rawTranscript !== canonicalLyrics) {
      chapter.transcript = rawTranscript;
    } else {
      delete chapter.transcript;
    }

    // Prepare secondary DB lookups and run them in parallel (Series fallback, Questions, isLiked)
    const rawQuestionsList = Array.isArray(chapter.questions) ? chapter.questions : [];
    const stringIds: string[] = [];
    const objectIds: Types.ObjectId[] = [];
    const embeddedMap = new Map<string, any>();

    if (rawQuestionsList.length > 0) {
      for (const item of rawQuestionsList) {
        if (!item) continue;
        if (typeof item === "object" && (item.question || item.content?.question)) {
          const qObj = item.content || item;
          const qId = String(qObj._id || qObj.id || qObj.$oid || "").trim();
          if (qId) {
            embeddedMap.set(qId, {
              ...qObj,
              _id: qId,
              question: String(qObj.question || "").trim(),
              options: Array.isArray(qObj.options) ? qObj.options.map(String) : [],
              correct: Number(qObj.correct ?? 0),
              explanation: qObj.explanation ? String(qObj.explanation) : "",
            });
          }
        }

        const rawId = typeof item === "object" && item !== null ? item._id || item.$oid || item.id || item : item;
        const cleanStr = String(rawId).trim();
        if (cleanStr) {
          stringIds.push(cleanStr);
          if (Types.ObjectId.isValid(cleanStr)) { objectIds.push(new Types.ObjectId(cleanStr)); }
        }
      }
    }

    const targetStr = String(chapter._id || id);
    const hasInlineUserLikes = Boolean(user?._id && Array.isArray(user.likes));

    const seriesFallbackPromise =
      !chapter.series && chapter._id
        ? Series.findOne({
            "chapters.content": chapter._id,
          })
            .select("-joinedBy")
            .populate({
              path: "chapters.content",
              select: "-media -streamUrl -lyrics -transcript -toc -questions -comments -qnaComments",
              strictPopulate: false,
            })
            .lean()
            .catch((seriesFallbackErr) => {
              console.warn("Series fallback lookup failed:", seriesFallbackErr);
              return null;
            })
        : Promise.resolve(null);

    const questionsPromise =
      stringIds.length > 0
        ? Question.find({
            $or: [ ...(objectIds.length > 0 ? [{ _id: { $in: objectIds } }] : []), { _id: { $in: stringIds as any } } ],
          }).lean()
        : Promise.resolve(null);

    const likedExistsPromise =
      user?._id && !hasInlineUserLikes && Types.ObjectId.isValid(targetStr)
        ? User.exists({ _id: user._id, likes: new Types.ObjectId(targetStr) })
        : Promise.resolve(null);

    const [ownerSeries, dbQuestions, likedExists] = await Promise.all([
      seriesFallbackPromise,
      questionsPromise,
      likedExistsPromise,
    ]);

    if (!chapter.series && ownerSeries) {
      chapter.series = ownerSeries;
    }

    // Sanitize and sort populated series queue items:
    // - Never expose media/streamUrl for sibling chapters (prevents paid content leaks)
    // - Resolve direct CDN cover URLs
    // - Sort both series.chapters and series.items by order
    // - Attach server-computed isLocked flag
    if (chapter.series && typeof chapter.series === "object" && Array.isArray(chapter.series.chapters)) {
      const sortedQueue = chapter.series.chapters
        .map((entry: any) => {
          const content = entry?.content;
          if (content && typeof content === "object") {
            if (content.cover) {
              content.cover = resolveDirectCdnUrlIfMediaProxy(content.cover);
            }
            delete content.media;
            delete content.streamUrl;
            content.isLocked = (Number(content.for) || 0) > userPlan;
            content.order = Number(entry?.order ?? 0);
          }
          return entry;
        })
        .sort((a: any, b: any) => (Number(a?.order) || 0) - (Number(b?.order) || 0));

      chapter.series.chapters = sortedQueue;
      chapter.series.items = sortedQueue;
    }

    if (stringIds.length > 0 && Array.isArray(dbQuestions)) {
      const qMap = new Map<string, any>();
      for (const q of dbQuestions) {
        const qIdStr = String(q._id);
        qMap.set(qIdStr, {
          ...q,
          _id: qIdStr,
          question: String(q.question || "").trim(),
          options: Array.isArray(q.options) ? q.options.map(String) : [],
          correct: Number(q.correct ?? 0),
          explanation: q.explanation ? String(q.explanation) : "",
          createdAt: q.createdAt ? new Date(q.createdAt).toISOString() : new Date().toISOString(),
          updatedAt: q.updatedAt ? new Date(q.updatedAt).toISOString() : new Date().toISOString(),
        });
      }
      chapter.questions = stringIds.map((sid) => qMap.get(sid) || embeddedMap.get(sid)).filter(Boolean);
    } else {
      chapter.questions = [];
    }

    // ⚡ Attach current user's liked status accurately (verifyUserEntitlement omits likes for auth speed)
    let isLiked = false;
    if (user?._id) {
      if (hasInlineUserLikes) {
        isLiked = user.likes.some((lId: any) => {
          const str = typeof lId === "string" ? lId : String(lId?._id || lId?.$oid || "");
          return str === targetStr;
        });
      } else {
        isLiked = Boolean(likedExists);
      }
    }
    chapter.isLiked = isLiked;

    return NextResponse.json(
      { success: true, data: chapter },
      { headers: { "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate", Pragma: "no-cache", Expires: "0" } }
    );
  } catch (err: any) {
    console.error("Get Chapter Error:", err);
    return NextResponse.json(
      { success: false, message: "Something went wrong", code: "CHAPTER_FAILED" },
      { status: 500 }
    );
  }
}
