import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { accountFor, paid } from "./access.mjs";
import { jobs, enqueue, retrieve, keyGroup } from "./queue.mjs";
import { reserve, generate, settings, resetAt } from "./providers.mjs";
import { advance, task } from "./engine.mjs";
import { upload } from "./export.mjs";
import { getModeConfig } from "../../public/synthetic-data-generator/assets/modes.mjs";

const ttl = 30 * 86400000;
export async function sweep(db) {
  const now = Date.now(),
    runs = jobs(db);
  await runs.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await runs.createIndex({ status: 1, due: 1, leaseUntil: 1 });
  await runs.createIndex({ identifier: 1, role: 1, createdAt: -1 });
  const pending = await runs
    .find(
      { status: "active", due: { $lte: now }, leaseUntil: { $lte: now } },
      { projection: { _id: 1 } },
    )
    .sort({ due: 1 })
    .limit(50)
    .toArray();
  for (const j of pending) await enqueue(j._id);
}

async function finalize(db, j, filter) {
  const s = j.state,
    doc = s.kind === "document";
  const objectKey = await upload(j);
  const folder =
    s.folderId &&
    (await db.collection("synthetic_folders").findOne({
      _id: new mongoose.Types.ObjectId(s.folderId),
      userId: j.identifier,
      type: s.kind,
    }));
  const textContent = doc ? s.records.map((r) => r.content).join("\n\n") : "";
  const file = {
    _id: new mongoose.Types.ObjectId(j.fileId),
    userId: j.identifier,
    visibility: "private",
    title: s.topic.slice(0, 160),
    topic: s.topic,
    filename: "studio-" + j.fileId + (doc ? ".md" : ".json"),
    folderId: folder ? s.folderId : null,
    parentId: s.parentId,
    source: s.parentId ? "continued" : "generated",
    contentType: s.kind,
    fileType: doc ? "md" : "json",
    format: doc ? "markdown" : "json",
    language: doc ? "Markdown" : "JSON",
    data: s.records,
    schemaFields: s.outline.map((c, i) => ({
      ...c,
      name: c.name || "section_" + (i + 1),
      label: c.title || c.name,
      type: c.type || "section",
      isActive: true,
    })),
    textContent,
    aiModel: j.lastModel,
    rowCount: s.records.length,
    sizeBytes: Buffer.byteLength(textContent || JSON.stringify(s.records)),
    createdAt: new Date(),
    modifiedAt: new Date(),
    timestamp: new Date().toISOString(),
  };
  // Commit ownership, file insertion and completion together. A cancelled worker cannot publish.
  const session = db.client.startSession();
  try {
    await session.withTransaction(async () => {
      const done = await jobs(db).updateOne(
        filter,
        {
          $set: {
            status: "done",
            "state.stage": "done",
            objectKey,
            sealed: null,
            selector: null,
            lease: null,
            leaseUntil: 0,
            finishedAt: Date.now(),
            reason: "",
            expiresAt: new Date(Date.now() + ttl),
          },
          $inc: { version: 1 },
        },
        { session },
      );
      if (done.matchedCount)
        await db.collection("synthetic_files").insertOne(file, { session });
    });
  } finally {
    await session.endSession();
  }
}

export async function run(db, id) {
  const start = Date.now(),
    lease = randomUUID(),
    runs = jobs(db);
  const j = await runs.findOneAndUpdate(
    {
      _id: id,
      status: "active",
      due: { $lte: start },
      leaseUntil: { $lte: start },
    },
    { $set: { lease, leaseUntil: start + 210000 }, $inc: { version: 1 } },
    { returnDocument: "after" },
  );
  if (!j) return;
  const filter = { _id: id, lease, status: "active", version: j.version };
  const save = async (patch, message) => {
    const next = {
      due: Date.now(),
      reason: "",
      lease: null,
      leaseUntil: 0,
      expiresAt: new Date(Date.now() + ttl),
      ...patch,
    };
    if (next.status && next.status !== "active") {
      next.sealed = null;
      next.selector = null;
    }
    const result = await runs.updateOne(filter, {
      $set: next,
      $inc: { version: 1 },
      $push: { events: { $each: [{ at: Date.now(), message }], $slice: -60 } },
    });
    if (result.matchedCount && !next.status) await enqueue(id, next.due);
  };
  const pause = (reason) => save({ status: "paused", reason }, reason);
  const s = j.state,
    custom = s.access === "custom";
  const fail = (reason, wait = 0) => {
    const errors = (j.errors || 0) + 1;
    const cfg = getModeConfig(s.mode);
    const limit = ["inventory", "outline", "research"].includes(s.stage)
      ? cfg.maxResearchRetries
      : cfg.maxChapterRetries;
    if (errors > limit) return pause(reason + " — retry limit reached");
    return save(
      { errors, reason, due: Date.now() + Math.max(wait, 5000 * 2 ** errors) },
      reason,
    );
  };
  try {
    const account = await accountFor(j, custom ? j.selector : null);
    if (!account || (!custom && !paid(account)))
      return pause("Session or subscription unavailable");
    if (s.stage === "export") return await finalize(db, j, filter);
    const key = custom ? await retrieve(j) : process.env.GEMINI_API_KEY;
    if (!key) return pause("API credential unavailable");
    const request = task(s),
      model = settings(s.provider, request.search);
    const group =
      custom && key !== process.env.GEMINI_API_KEY
        ? keyGroup(key)
        : "integrated";
    const allowance = await reserve(
      db,
      s.provider,
      model,
      group,
      request.prompt,
    );
    if (allowance.blocked)
      return pause("Input exceeds configured provider capacity");
    if (allowance.until)
      return save(
        { due: allowance.until, reason: "Waiting for available quota" },
        "Scheduled quota wait",
      );
    const accepted = await runs.updateOne(filter, {
      $inc: { requests: 1 },
      $set: { lastModel: model },
    });
    if (!accepted.matchedCount) return;
    const result = await generate(s.provider, key, model, request);
    if (result.failure) {
      if (result.failure === "quota_daily")
        return save(
          {
            due: Math.max(
              resetAt(Date.now()),
              Date.now() + result.delay * 1000,
            ),
            reason: "Daily limit",
          },
          "Daily quota exhausted",
        );
      if (
        ["quota_zero", "quota_billing"].includes(result.failure) ||
        !result.retry
      )
        return pause(result.failure);
      return fail(
        result.failure,
        Math.max(
          result.delay || 0,
          result.failure.startsWith("quota") ? 60 : 0,
        ) * 1000,
      );
    }
    let state;
    try {
      state = advance(s, result);
    } catch (e) {
      return fail(
        e.message === "Missing sources"
          ? "Search returned no sources"
          : "Response failed " + s.stage + " validation",
      );
    }
    if (Buffer.byteLength(JSON.stringify(state)) > 6000000)
      return pause("Job exceeds checkpoint size");
    const mean = Math.round(
      ((j.mean || 0) * s.calls + (Date.now() - start)) / (s.calls + 1),
    );
    const patch = { state, mean, errors: 0 };
    if (state.stage === "review")
      Object.assign(patch, {
        status: "review",
        reason: "Chapter requires review",
      });
    return save(
      patch,
      s.stage + " · " + model + " · " + result.tokens + " tokens",
    );
  } catch {
    return fail("Temporary worker or export error");
  }
}

export async function handler(event, context) {
  context.callbackWaitsForEmptyEventLoop = false;
  if (mongoose.connection.readyState !== 1)
    await mongoose.connect(process.env.MONGODB_URI, {
      maxPoolSize: 3,
      serverSelectionTimeoutMS: 8000,
    });
  const db = mongoose.connection.db;
  if (!event.Records) return sweep(db);
  for (const record of event.Records) await run(db, JSON.parse(record.body).id);
}
