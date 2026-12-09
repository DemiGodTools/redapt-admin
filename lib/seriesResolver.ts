import { Types } from "mongoose";
import { Series } from "@/models/Series.model";

export interface LightweightSeriesInfo {
  _id: string;
  title: string;
  type: string;
  cover?: string;
}

/**
 * Ensures every chapter object in the given list has lightweight `series` metadata
 * (`{ _id, title, type, cover }`) when it belongs to a Series — either via `chapter.series`
 * or via `Series.chapters` (handling legacy chapters where `Chapter.series` was null).
 */
export async function attachSeriesMetadataToChapters<T extends Record<string, any>>(
  chapters: T[]
): Promise<T[]> {
  if (!Array.isArray(chapters) || chapters.length === 0) return chapters;

  const unpopulatedSeriesIds = new Set<string>();
  const chaptersWithoutSeriesId: string[] = [];

  for (const ch of chapters) {
    if (!ch || typeof ch !== "object") continue;
    const rawSeries = ch.series;
    if (rawSeries && typeof rawSeries === "object" && rawSeries.title) {
      continue; // Already populated
    }
    if (rawSeries) {
      const sId = String(rawSeries?._id || rawSeries);
      if (Types.ObjectId.isValid(sId)) {
        unpopulatedSeriesIds.add(sId);
      }
    } else if (ch._id && Types.ObjectId.isValid(String(ch._id))) {
      chaptersWithoutSeriesId.push(String(ch._id));
    }
  }

  if (unpopulatedSeriesIds.size === 0 && chaptersWithoutSeriesId.length === 0) {
    return chapters;
  }

  const seriesById = new Map<string, LightweightSeriesInfo>();
  const seriesByChapterId = new Map<string, LightweightSeriesInfo>();

  const queries: Promise<any>[] = [];

  if (unpopulatedSeriesIds.size > 0) {
    const ids = Array.from(unpopulatedSeriesIds).map((id) => new Types.ObjectId(id));
    queries.push(
      Series.find({ _id: { $in: ids } })
        .select("title type cover")
        .lean()
        .then((docs: any[]) => {
          for (const s of docs) {
            seriesById.set(String(s._id), {
              _id: String(s._id),
              title: String(s.title || ""),
              type: String(s.type || "normal"),
              cover: s.cover ? String(s.cover) : undefined,
            });
          }
        })
    );
  }

  if (chaptersWithoutSeriesId.length > 0) {
    const chIds = chaptersWithoutSeriesId.map((id) => new Types.ObjectId(id));
    queries.push(
      Series.find({ "chapters.content": { $in: chIds } })
        .select("title type cover chapters.content")
        .lean()
        .then((docs: any[]) => {
          const targetSet = new Set(chaptersWithoutSeriesId);
          for (const s of docs) {
            const info: LightweightSeriesInfo = {
              _id: String(s._id),
              title: String(s.title || ""),
              type: String(s.type || "normal"),
              cover: s.cover ? String(s.cover) : undefined,
            };
            if (Array.isArray(s.chapters)) {
              for (const entry of s.chapters) {
                const cId = String(entry?.content?._id || entry?.content || "");
                if (cId && targetSet.has(cId)) {
                  seriesByChapterId.set(cId, info);
                }
              }
            }
          }
        })
    );
  }

  await Promise.all(queries);

  for (const ch of chapters) {
    if (!ch || typeof ch !== "object") continue;
    const rawSeries = ch.series;
    if (rawSeries && typeof rawSeries === "object" && rawSeries.title) {
      continue;
    }
    if (rawSeries) {
      const sId = String(rawSeries?._id || rawSeries);
      const info = seriesById.get(sId);
      if (info) {
        (ch as any).series = info;
      }
    } else if (ch._id) {
      const info = seriesByChapterId.get(String(ch._id));
      if (info) {
        (ch as any).series = info;
      }
    }
  }

  return chapters;
}
