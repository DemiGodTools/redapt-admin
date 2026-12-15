import { handlePostComment } from "@/lib/commentService";

export async function POST(req: Request) {
  return handlePostComment(req, "question");
}
