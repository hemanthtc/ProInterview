import { requireSession, connectDB } from "@/lib/syntheticAccess";
import mongoose from "mongoose";
import { NextResponse } from "next/server";

async function handle(req: Request) {
  const auth = await requireSession(req);
  if (auth.error) return auth.error;
  const owner = auth.session.identifier;
  try {
    await connectDB();
    const collection = mongoose.connection.collection("studio_drafts");
    if (req.method === "GET") {
      const doc = await collection.findOne({ owner });
      return NextResponse.json(
        { owner, draft: doc?.draft },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    const body = await req.json();
    if (body.owner !== owner)
      return NextResponse.json({ error: "Account changed" }, { status: 403 });
    const {
      topic,
      title,
      count,
      fields,
      rows,
      mode,
      depth,
      notes,
      temperature,
      cursor,
      updated,
    } = body.draft;
    if (
      typeof topic !== "string" ||
      !Array.isArray(fields) ||
      !Array.isArray(rows) ||
      fields.length > 100 ||
      rows.length > 500
    )
      return NextResponse.json({ error: "Invalid draft" }, { status: 400 });
    const draft = {
      topic,
      title,
      count,
      fields,
      rows,
      mode,
      depth,
      notes,
      temperature,
      cursor,
      updated,
    };
    await collection.updateOne(
      { owner },
      { $set: { draft } },
      { upsert: true },
    );
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json(
      { owner, error: "Draft storage unavailable" },
      { status: 503 },
    );
  }
}
export const GET = handle;
export const PUT = handle;
