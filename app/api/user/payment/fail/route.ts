import connectMongo from "@/lib/connectMongo";
import { Payment } from "@/models/Payment.model";
import { User } from "@/models/User.model";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/userAuth";

export async function POST(req: NextRequest) {
  try {
    const authUser = await getAuthenticatedUser(req);
    const userEmail = authUser?.email || null;
    if (!userEmail) {
      return NextResponse.json(
        { success: false, message: "Unauthorized (no user email)" },
        { status: 401 },
      );
    }

    await connectMongo();
    const user = await User.findOne({ email: userEmail }).select("_id").lean();
    if (!user) {
      return NextResponse.json(
        { success: false, message: "User not found" },
        { status: 404 },
      );
    }

    const updatedPayment = await Payment.findOneAndUpdate(
      { byUser: user._id, status: "pending" },
      {
        status: "failed",
      },
      { new: true, sort: { createdAt: -1 } },
    );

    return NextResponse.json({
      success: true,
      payment: updatedPayment,
    });
  } catch (err: any) {
    console.error("Confirm Error:", err);
    return NextResponse.json(
      { success: false, error: err?.message || "Confirmation failed" },
      { status: 500 },
    );
  }
}
