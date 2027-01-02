import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import mongoose from "mongoose";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  getVerifiedSession,
  sessionSelector,
  type SessionPayload,
} from "@/utils/auth";
import {
  hydrateFilePayload,
  SyntheticFile,
  SyntheticFolder,
} from "@/lib/syntheticAccess";
import { accountFor, paid } from "@/studio/access.mjs";
import {
  enabled,
  jobs,
  ownerScope,
  protect,
  enqueue,
  view,
} from "@/studio/queue.mjs";
import { initial, input } from "@/studio/engine.mjs";

export const runtime = "nodejs";
const reply = (data: unknown, status = 200) =>
  NextResponse.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
const error = (message: string, status = 400) =>
  reply({ error: message }, status);
const runs = () => jobs(mongoose.connection.db!);

export async function GET(req: NextRequest) {
  const user = await getVerifiedSession(req);
  if (!user) return error("Sign in to use background generation.", 401);
  if (!enabled())
    return reply({ enabled: false, integrated: paid(await accountFor(user)) });
  const owner = ownerScope(user);
  const id = req.nextUrl.searchParams.get("id");
  if (id) {
    const job = await runs().findOne({ ...owner, _id: id });
    if (!job) return error("Job unavailable.", 404);
    if (req.nextUrl.searchParams.has("preview"))
      return reply({ records: job.state.records, outline: job.state.outline });
    if (job.status !== "done" || !job.objectKey)
      return error("Export unavailable.", 409);
    const url = await getSignedUrl(
      new S3Client({}),
      new GetObjectCommand({
        Bucket: process.env.STUDIO_BUCKET,
        Key: job.objectKey,
        ResponseContentDisposition: "attachment",
      }),
      { expiresIn: 120 },
    );
    return reply({ url });
  }
  const list = await runs()
    .find(owner, {
      projection: {
        sealed: 0,
        selector: 0,
        "state.previous": 0,
        "state.evidence.brief": 0,
        "state.records.content": 0,
      },
    })
    .sort({ createdAt: -1 })
    .limit(40)
    .toArray();
  return reply({
    enabled: true,
    integrated: paid(await accountFor(user)),
    jobs: list.map(view),
  });
}

const custom = z.object({
  key: z
    .string()
    .trim()
    .min(10)
    .max(1024)
    .regex(/^[!-~]+$/),
  consent: z.literal(true),
});
async function previous(user: SessionPayload, id: string) {
  const result = [];
  const seen = new Set<string>();
  while (id && result.length < 12 && !seen.has(id)) {
    seen.add(id);
    const file = await SyntheticFile.findOne({
      _id: id,
      userId: user.identifier,
      contentType: "document",
    }).lean();
    if (!file) break;
    const data = await hydrateFilePayload(file);
    result.push({
      title: file.title,
      chapters: data.data.slice(0, 20).map((r: Record<string, unknown>) => ({
        title: String(r.title || "").slice(0, 140),
        summary: String(r.content || "").slice(0, 180),
      })),
    });
    id = file.parentId || "";
  }
  return result;
}
export async function POST(req: NextRequest) {
  if (!enabled()) return error("Background workers not configured.", 503);
  if (!req.headers.get("content-type")?.includes("application/json"))
    return error("Expected JSON.", 415);
  const user = await getVerifiedSession(req);
  const selector = await sessionSelector(req);
  if (!user || !selector) return error("Sign in first.", 401);
  const owner = ownerScope(user);
  const data = await req.json().catch(() => null);
  if (!data) return error("Invalid JSON.");
  const now = Date.now();
  if (data.action) {
    const control = z
      .object({
        action: z.enum(["pause", "resume", "cancel"]),
        id: z.string().uuid(),
      })
      .safeParse(data);
    if (!control.success) return error("Invalid command.");
    const { id, action } = control.data;
    const job = await runs().findOne({ ...owner, _id: id });
    if (!job) return error("Job unavailable.", 404);
    if (["cancelled", "done"].includes(job.status))
      return error("Job already closed.", 409);
    const resume = action === "resume";
    if (!resume && action === "pause" && job.status !== "active")
      return error("Already stopped.", 409);
    if (resume && job.status === "active")
      return error("Already running.", 409);
    const patch: Record<string, unknown> = {
      status: resume ? "active" : action === "cancel" ? "cancelled" : "paused",
      reason: "",
      lease: null,
      leaseUntil: 0,
    };
    if (resume) {
      if (job.state.access === "integrated" && !paid(await accountFor(user)))
        return error("Paid plan required.", 403);
      if (job.state.access === "custom") {
        const creds = custom.safeParse(data);
        if (!creds.success)
          return error("Re-enter the custom key and authorize background use.");
        patch.sealed = await protect(job, creds.data.key);
        patch.selector = selector;
      }
      patch.due = Math.max(now, job.due);
      patch.errors = 0;
      if (job.state.stage === "review") {
        patch["state.stage"] = "writing";
        patch["state.revisions"] = 0;
      }
    } else {
      patch.sealed = null;
      patch.selector = null;
    }
    const result = await runs().updateOne(
      { ...owner, _id: id, version: job.version },
      { $set: patch, $inc: { version: 1 } },
    );
    if (!result.matchedCount)
      return error("Job changed. Refresh and retry.", 409);
    if (resume) await enqueue(id, Number(patch.due)).catch(() => {}); // recovery sweep
    return reply({ id });
  }
  const spec = input.safeParse(data.spec);
  if (!spec.success)
    return error(
      "Check topic, count and provider. Detailed needs Gemini or Perplexity.",
    );
  if (spec.data.access === "integrated" && !paid(await accountFor(user)))
    return error("Paid subscription required.", 403);
  if (
    spec.data.folderId &&
    !(await SyntheticFolder.exists({
      _id: spec.data.folderId,
      userId: user.identifier,
      type: spec.data.kind,
    }))
  )
    return error("Invalid destination.");
  const state = initial(spec.data);
  if (spec.data.parentId) {
    const parts = await previous(user, spec.data.parentId);
    if (!parts.length) return error("Original document unavailable.", 404);
    Object.assign(state, { previous: parts });
  }
  const job = {
    ...owner,
    _id: randomUUID(),
    state,
    createdAt: now,
    due: now,
    version: 0,
    leaseUntil: 0,
    status: "active",
    fileId: new mongoose.Types.ObjectId().toHexString(),
    selector: state.access === "custom" ? selector : null,
    sealed: null as string | null,
    expiresAt: new Date(now + 30 * 86400000),
  };
  if (state.access === "custom") {
    const creds = custom.safeParse(data);
    if (!creds.success)
      return error("Provide a custom key and consent to temporary storage.");
    job.sealed = await protect(job, creds.data.key);
  }
  if (
    (await runs().countDocuments(
      { ...owner, status: "active" },
      { limit: 3 },
    )) >= 3
  )
    return error("Three jobs already running.", 429);
  await runs().insertOne(job);
  await enqueue(job._id).catch(() => {}); // durable Mongo record is picked up by scheduled sweeper
  return reply(view(job), 202);
}
