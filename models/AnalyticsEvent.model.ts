import { Schema, model, models } from "mongoose";

const AnalyticsEventSchema = new Schema(
  {
    eventName: { type: String, required: true, maxlength: 60, index: true },
    userEmail: { type: String, required: false, index: true },
    platform: { type: String, default: "android" },
    params: { type: Schema.Types.Mixed, default: {} },
    createdAt: { type: Date, default: Date.now },
  },
  { versionKey: false }
);

// Auto-expire raw analytics events after 30 days to keep M0 512 MB storage lean
AnalyticsEventSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });

export const AnalyticsEvent =
  models.AnalyticsEvent || model("AnalyticsEvent", AnalyticsEventSchema);
