import { NextResponse } from "next/server";
import connectDB from "@/lib/connectMongo";
import { Category } from "@/models/Category.model";
import { Chapter } from "@/models/Chapter.model";
import { Series } from "@/models/Series.model";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await connectDB();

    const [allCategories, chapterCatAgg, chapterSubAgg, seriesCatAgg, seriesSubAgg] = await Promise.all([
      Category.find({}).sort({ order: 1, name: 1 }).lean(),
      Chapter.aggregate([
        { $match: { category: { $ne: null } } },
        {
          $group: {
            _id: "$category",
            total: { $sum: 1 },
            pdf: { $sum: { $cond: [{ $eq: ["$type", "pdf"] }, 1, 0] } },
            audio: { $sum: { $cond: [{ $eq: ["$type", "audio"] }, 1, 0] } },
          },
        },
      ]),
      Chapter.aggregate([
        { $match: { subCategory: { $ne: null } } },
        {
          $group: {
            _id: "$subCategory",
            total: { $sum: 1 },
            pdf: { $sum: { $cond: [{ $eq: ["$type", "pdf"] }, 1, 0] } },
            audio: { $sum: { $cond: [{ $eq: ["$type", "audio"] }, 1, 0] } },
          },
        },
      ]),
      Series.aggregate([
        { $match: { category: { $ne: null } } },
        { $group: { _id: "$category", count: { $sum: 1 } } },
      ]),
      Series.aggregate([
        { $match: { subCategory: { $ne: null } } },
        { $group: { _id: "$subCategory", count: { $sum: 1 } } },
      ]),
    ]);

    // Count content per category and subcategory
    const categoryContentCount: Record<string, { total: number; pdf: number; audio: number; series: number }> = {};
    const subCategoryContentCount: Record<string, { total: number; pdf: number; audio: number; series: number }> = {};

    for (const row of chapterCatAgg as any[]) {
      if (!row?._id) continue;
      const catId = String(row._id);
      categoryContentCount[catId] = {
        total: Number(row.total) || 0,
        pdf: Number(row.pdf) || 0,
        audio: Number(row.audio) || 0,
        series: 0,
      };
    }

    for (const row of chapterSubAgg as any[]) {
      if (!row?._id) continue;
      const subId = String(row._id);
      subCategoryContentCount[subId] = {
        total: Number(row.total) || 0,
        pdf: Number(row.pdf) || 0,
        audio: Number(row.audio) || 0,
        series: 0,
      };
    }

    for (const row of seriesCatAgg as any[]) {
      if (!row?._id) continue;
      const catId = String(row._id);
      const count = Number(row.count) || 0;
      if (!categoryContentCount[catId]) {
        categoryContentCount[catId] = { total: 0, pdf: 0, audio: 0, series: 0 };
      }
      categoryContentCount[catId].total += count;
      categoryContentCount[catId].series += count;
    }

    for (const row of seriesSubAgg as any[]) {
      if (!row?._id) continue;
      const subId = String(row._id);
      const count = Number(row.count) || 0;
      if (!subCategoryContentCount[subId]) {
        subCategoryContentCount[subId] = { total: 0, pdf: 0, audio: 0, series: 0 };
      }
      subCategoryContentCount[subId].total += count;
      subCategoryContentCount[subId].series += count;
    }

    const mainCategories = allCategories.filter((c: any) => !c.parentCategory);

    const categoriesTree = mainCategories.map((mainCat: any) => {
      const catIdStr = mainCat._id.toString();
      const subCategories = allCategories
        .filter(
          (c: any) =>
            c.parentCategory && c.parentCategory.toString() === catIdStr
        )
        .map((sub: any) => {
          const subIdStr = sub._id.toString();
          return {
            ...sub,
            counts: subCategoryContentCount[subIdStr] || { total: 0, pdf: 0, audio: 0, series: 0 },
          };
        });

      return {
        ...mainCat,
        counts: categoryContentCount[catIdStr] || { total: 0, pdf: 0, audio: 0, series: 0 },
        subCategories,
      };
    });

    const response = NextResponse.json({
      success: true,
      count: categoriesTree.length,
      data: categoriesTree,
    });
    response.headers.set("Cache-Control", "public, s-maxage=60, stale-while-revalidate=300");
    response.headers.set("CDN-Cache-Control", "public, s-maxage=60, stale-while-revalidate=300");
    response.headers.set("Vercel-CDN-Cache-Control", "public, s-maxage=60, stale-while-revalidate=300");
    return response;
  } catch (error: any) {
    console.error("GET /api/user/category error:", error);
    return NextResponse.json(
      { success: false, message: error.message || "Failed to fetch categories" },
      { status: 500 }
    );
  }
}

