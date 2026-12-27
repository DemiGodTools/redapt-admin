import { NextResponse } from "next/server";
import { Types } from "mongoose";
import { User } from "@/models/User.model";
import { Question } from "@/models/Question.model";
import { STREAK_THRESHOLD, MAX_LEVEL } from "@/lib/levels";
import connectMongo from "@/lib/connectMongo";
import { getAuthenticatedUser, checkDistributedRateLimit } from "@/lib/userAuth";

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

    const rate = await checkDistributedRateLimit(`attempt:${userEmail}`, 30, 60_000);
    if (!rate.allowed) {
      return NextResponse.json(
        { success: false, message: "Too many attempts. Please slow down.", code: "RATE_LIMITED" },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSec) } }
      );
    }

    const body = await req.json().catch(() => ({}));
    const { questionId, Answer } = body;
    const answerIndex = Number(Answer);

    if (
      !questionId ||
      !Types.ObjectId.isValid(String(questionId)) ||
      Answer === undefined ||
      Answer === null ||
      !Number.isInteger(answerIndex) ||
      answerIndex < 0
    ) {
      return NextResponse.json(
        { error: "Missing or invalid required fields" },
        { status: 400 },
      );
    }

    await connectMongo();

    const questionObjectId = new Types.ObjectId(String(questionId));
    const [question, user]: [any, any] = await Promise.all([
      Question.findById(questionObjectId).select("correct options").lean(),
      User.findOne({ email: userEmail })
        .select("_id correctAnsStreak profileLevel questionsAttempted.question")
        .lean(),
    ]);

    if (!question) {
      return NextResponse.json(
        { error: "Question not found" },
        { status: 404 },
      );
    }

    if (Array.isArray(question.options) && answerIndex >= question.options.length) {
      return NextResponse.json(
        { error: "Answer index out of range" },
        { status: 400 },
      );
    }

    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    // Grade strictly on the server; never trust client-supplied iscorrect
    const isCorrect = answerIndex === Number(question.correct);

    // Idempotency check: prevent duplicate attempts from re-incrementing streak/level
    const alreadyAttempted = Array.isArray(user.questionsAttempted) &&
      user.questionsAttempted.some(
        (entry: any) => String(entry?.question) === String(questionObjectId)
      );

    if (alreadyAttempted) {
      return NextResponse.json({
        success: true,
        duplicate: true,
        isCorrect,
        levelUpgraded: false,
        profileLevel: user.profileLevel || 1,
        correctAnsStreak: user.correctAnsStreak || 0,
      });
    }

    let currentStreak = user.correctAnsStreak || 0;
    let currentLevel = user.profileLevel || 1;
    let levelUpgraded = false;

    if (isCorrect) {
      currentStreak += 1;

      if (currentStreak >= STREAK_THRESHOLD && currentLevel < MAX_LEVEL) {
        currentLevel += 1;
        currentStreak = 0; // reset streak for the next level progress
        levelUpgraded = true;
      }
    } else {
      currentStreak = 0;
    }

    // Atomic conditional update: only succeeds if this question hasn't been recorded concurrently
    const updatedUser = await User.findOneAndUpdate(
      {
        _id: user._id,
        "questionsAttempted.question": { $ne: questionObjectId },
      },
      {
        $set: {
          correctAnsStreak: currentStreak,
          profileLevel: currentLevel,
        },
        $push: {
          questionsAttempted: {
            $each: [{ question: questionObjectId, answered: answerIndex, isCorrect }],
            $slice: -1000,
          },
        },
      },
      { new: true, projection: { _id: 1, profileLevel: 1, correctAnsStreak: 1 } }
    ).lean();

    if (!updatedUser) {
      return NextResponse.json({
        success: true,
        duplicate: true,
        isCorrect,
        levelUpgraded: false,
        profileLevel: user.profileLevel || 1,
        correctAnsStreak: user.correctAnsStreak || 0,
      });
    }

    return NextResponse.json({
      success: true,
      isCorrect,
      levelUpgraded,
      profileLevel: (updatedUser as any).profileLevel ?? currentLevel,
      correctAnsStreak: (updatedUser as any).correctAnsStreak ?? currentStreak,
    });
  } catch (err) {
    console.error("Question attempt error:", err);
    return NextResponse.json(
      { success: false, message: "Something went wrong", code: "ATTEMPT_FAILED" },
      { status: 500 },
    );
  }
}
