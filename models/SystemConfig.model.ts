import { Schema, model, models } from "mongoose";

export interface ICountdownConfig {
  enabled: boolean;
  label: string;
  targetAt: string | null; // UTC ISO string
  infoText: string;
  updatedAt?: string;
  updatedBy?: string;
}

const SystemConfigSchema = new Schema(
  {
    key: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    value: {
      type: Schema.Types.Mixed,
      required: true,
    },
    updatedBy: {
      type: String,
      default: "admin",
    },
  },
  { timestamps: true }
);

export const SystemConfig =
  models.SystemConfig || model("SystemConfig", SystemConfigSchema);
