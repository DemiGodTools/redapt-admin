// models/user.model.ts
import { Schema, model, models } from "mongoose";
import { SubscriptionPlan } from "@/enums";
import { IUser } from "@/types/User";

const numericSubscriptionPlans = Object.values(SubscriptionPlan).filter(
  (v): v is number => typeof v === "number"
);

const UserSchema = new Schema<IUser>(
  {
    email: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    userId: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    bio: { type: String, default: "", maxlength: 160 },
    profession: { type: String, default: "" },
    interests: [{ type: String }],
    visibility: {
      type: String,
      enum: ["Public", "Private"],
      default: "Public",
    },
    hasCoreProfile: { type: Boolean, default: false },
    isProfileCompleted: { type: Boolean, default: false },
    usernameLastChangedAt: { type: Date, default: null },
    subscription: {
      plan: {
        type: Number,
        enum: numericSubscriptionPlans,
        default: SubscriptionPlan.FREE,
      },
      expiresOn: Date,
    },
    likes: [{ type: Schema.Types.ObjectId, ref: "Chapter" }],
    image: String,
    // Multi-resolution avatar variants (128 / 256). `image` is the 512px one.
    imageSm: String,
    imageMd: String,
    joinedSeries: { type: Schema.Types.ObjectId, ref: "Series" },
    profileLevel: { type: Number, default: 1 },
    questionsAttempted: [
      {
        _id: false,
        question: { type: Schema.Types.ObjectId, ref: "Question" },
        answered: Number,
      },
    ],
    correctAnsStreak: { type: Number, default: 0 },
    streakData: {
      currentStreak: { type: Number, default: 0 },
      longestStreak: { type: Number, default: 0 },
      lastActiveDate: { type: String, default: "" },
      todayReadingSeconds: { type: Number, default: 0 },
      isCompletedToday: { type: Boolean, default: false },
      lastCompletedDate: { type: String, default: "" },
      timezone: { type: String, default: "UTC" },
      streak: { type: Number, default: 0 },
      lastDate: { type: String, default: "" },
    },
    recentReads: [
      {
        _id: false,
        chapter: { type: Schema.Types.ObjectId, ref: "Chapter" },
        readtill: { type: String, default: "1" },
        total: { type: String, default: "1" },
        readAt: { type: Date, default: Date.now },
      },
    ],
    deletionStatus: {
      type: String,
      enum: ["ACTIVE", "PENDING_DELETION"],
      default: "ACTIVE",
    },
    deletionScheduledAt: {
      type: Date,
      default: null,
    },
    deletionToken: {
      type: String,
      default: null,
      index: true,
    },
    isLoggedIn: {
      type: Boolean,
      default: false,
      index: true,
    },
    tokenVersion: {
      type: Number,
      default: 0,
    },
    lastLoginAt: {
      type: Date,
      default: null,
    },
    lastLogoutAt: {
      type: Date,
      default: null,
    },
    lastActiveAt: {
      type: Date,
      default: null,
      index: true,
    },
    // Batched /sync bookkeeping: used to make a retried batch idempotent.
    lastSyncBatchId: {
      type: String,
      default: "",
    },
    lastSyncAt: {
      type: Date,
      default: null,
    },
    referralCode: {
      type: String,
      unique: true,
      sparse: true,
      uppercase: true,
      trim: true,
    },
    referredBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    hasRedeemedReferral: {
      type: Boolean,
      default: false,
    },
    totalReferralsCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    isEarlyReader: {
      type: Boolean,
      default: false,
      index: true,
    },
    hasClaimedEarlyBadge: {
      type: Boolean,
      default: false,
    },
  },
  { timestamps: true, strict: false }
);

// Compound and analytics indexes
UserSchema.index({ createdAt: -1 });
UserSchema.index({ deletionStatus: 1, deletionScheduledAt: 1 });
UserSchema.index({ joinedSeries: 1, _id: -1 });

export const User =
  models.User || model<IUser>("User", UserSchema);
