// File: types/Chapter.ts
import { Types } from "mongoose";
import { MediaType, SubscriptionPlan } from "../enums";

export interface IChapter {
  _id: Types.ObjectId;
  title: string;
  details?: string;
  media: string; // URL
  type: MediaType;
  for: SubscriptionPlan;
  isTrending: boolean;
  isDownloadable: boolean;
  isProtected?: boolean;
  comments: Types.ObjectId[];
  qnaComments?: Types.ObjectId[];
  commentsCount?: number;
  qnaCommentsCount?: number;
  questions?: Types.ObjectId[];
  cover?: string;
  category: Types.ObjectId;
  subCategory?: Types.ObjectId | null;
  series?: Types.ObjectId;
  likes: number;
  author: string;
  total: number;
  duration?: number;
  streamUrl?: string;
  transcript?: string;
  lyrics?: string;
  sources?: string;
  toc: {
    cut: string;
    title: string;
  }[];
  createdAt: Date;
  updatedAt: Date;
}
