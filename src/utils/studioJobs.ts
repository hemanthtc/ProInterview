import { createHash } from "node:crypto";
import mongoose from "mongoose";
import { after, NextResponse } from "next/server";
import connectDB from "@/utils/db";

// Store a receipt and the completed response only. Neither the prompt nor the
// Gemini credential is part of a job document. A fresh tab needs the same
// unguessable receipt and owner to retrieve a result.
export const workerTimeoutMs = 95_000;
const startWindow = 15_000;
const retention = 30 * 60_000;
type Ticket = {
  _id: string;
  fingerprint: string;
  expiresAt: Date;
  startBy: Date;
  deadline?: Date;
  result?: { status: number; body: Record<string, unknown> };
};
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const reply = (status: number, body: object) =>
  NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
const pending = () => reply(202, { pending: true });
const unavailable = () =>
  reply(503, {
    code: "job_unavailable",
    attempts: 0,
    error:
      "Job storage is temporarily unavailable. Resume to check the same request.",
  });
let indexes: Promise<unknown> | undefined;

async function collection() {
  await connectDB();
  const jobs = mongoose.connection.collection<Ticket>("studio_generation_jobs");
  indexes ??= jobs
    .createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
    .catch((err) => {
      indexes = undefined;
      throw err;
    });
  await indexes;
  return jobs;
}

export async function studioJob(
  id: string,
  owner: string,
  fingerprint: string,
  poll: boolean,
  generate: () => Promise<Response>,
) {
  const _id = hash(JSON.stringify([owner, id]));
  const now = new Date();
  const receipt: Ticket = {
    _id,
    fingerprint: hash(fingerprint),
    startBy: new Date(+now + startWindow),
    expiresAt: new Date(+now + retention),
  };
  try {
    const jobs = await collection().catch(() => null);
    if (!jobs) {
      if (poll) return unavailable();
      return reply(503, {
        code: "worker_unavailable",
        attempts: 0,
        error: "Background storage is unavailable.",
      });
    }
    if (!poll) {
      const created = await jobs.updateOne(
        { _id },
        { $setOnInsert: receipt },
        { upsert: true },
      );
      if (created.upsertedCount) {
        // Only the atomic winner registers a worker. This task has its own
        // deadline, independent of the browser request and its AbortSignal.
        after(async () => {
          try {
            const claimed = await jobs.updateOne(
              {
                _id,
                startBy: { $gt: new Date() },
                deadline: { $exists: false },
              },
              {
                $set: {
                  deadline: new Date(Date.now() + workerTimeoutMs + 5_000),
                },
              },
            );
            if (!claimed.modifiedCount) return;
            const response = await generate();
            const result = {
              status: response.status,
              body: await response.json(),
            };
            await jobs.updateOne({ _id }, { $set: { result } });
          } catch {
            console.warn("[Studio Gemini] Background task interrupted.");
          }
        });
        return pending();
      }
    }
    const doc = await jobs.findOne({ _id, expiresAt: { $gt: now } });
    if (!doc)
      return reply(404, {
        code: "job_missing",
        attempts: 0,
        error: "No active generation receipt.",
      });
    if (!poll && doc.fingerprint !== receipt.fingerprint)
      return reply(409, {
        code: "job_conflict",
        attempts: 0,
        error: "The guide changed. Resume with the updated plan.",
      });
    if (doc.result) return reply(doc.result.status, doc.result.body);
    if (!doc.deadline && doc.startBy <= now)
      return reply(503, {
        code: "worker_unavailable",
        attempts: 0,
        error: "The background worker did not start.",
      });
    if (doc.deadline && doc.deadline <= now)
      return reply(504, {
        code: "response_timeout",
        workerExpired: true,
        attempts: 1,
        error: "Background processing exceeded the server deadline.",
      });
    return pending();
  } catch {
    // A failed acknowledgement may still have enqueued work. The client
    // checks the receipt before it considers any replacement request.
    return unavailable();
  }
}
