import { NextResponse } from "next/server";
import { Types } from "mongoose";
import { User } from "@/models/User.model";
import { Question } from "@/models/Question.model";
import { STREAK_THRESHOLD, MAX_LEVEL } from "@/lib/levels";
import connectMongo from "@/lib/connectMongo";
import { getAuthenticatedUser } from "@/lib/userAuth";

export async function POST(req: Request) {
  try {
    const authUser = await getAuthenticatedUser(req);
    const userEmail = authUser?.email || null;

    if (!userEmail) {
      return NextResponse.json(
        { success: false, message: "Unauthorized (no user email)" },
        { status: 401 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const { questionId, Answer, iscorrect } = body;

    if (!questionId || !Types.ObjectId.isValid(String(questionId)) || Answer === undefined || iscorrect === undefined) {
      return NextResponse.json(
        { error: "Missing or invalid required fields" },
        { status: 400 },
      );
    }

    await connectMongo();

    const questionObjectId = new Types.ObjectId(String(questionId));
    const [questionExists, user]: [any, any] = await Promise.all([
      Question.exists({ _id: questionObjectId }),
      User.findOne({ email: userEmail })
        .select("_id correctAnsStreak profileLevel")
        .lean(),
    ]);

    if (!questionExists) {
      return NextResponse.json(
        { error: "Question not found" },
        { status: 404 },
      );
    }

    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    let currentStreak = user.correctAnsStreak || 0;
    let currentLevel = user.profileLevel || 1;
    let levelUpgraded = false;

    if (iscorrect) {
      currentStreak += 1;

      if (currentStreak >= STREAK_THRESHOLD && currentLevel < MAX_LEVEL) {
        currentLevel += 1;
        currentStreak = 0; // reset streak for the next level progress
        levelUpgraded = true;
      }
    } else {
      currentStreak = 0;
    }

    // Atomic update with bounded $slice: -200 avoids VersionError and full-doc rewrites
    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          correctAnsStreak: currentStreak,
          profileLevel: currentLevel,
        },
        $push: {
          questionsAttempted: {
            $each: [{ question: questionObjectId, answered: Answer }],
            $slice: -200,
          },
        },
      }
    );

    return NextResponse.json({
      success: true,
      levelUpgraded,
    });
  } catch (err) {
    console.error("Question attempt error:", err);
    return NextResponse.json(
      { success: false, message: "Something went wrong", code: "ATTEMPT_FAILED" },
      { status: 500 },
    );
  }
}
