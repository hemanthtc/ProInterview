import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { KMSClient, EncryptCommand, DecryptCommand } from "@aws-sdk/client-kms";
import { createHash } from "node:crypto";
import { progress } from "./engine.mjs";

export const enabled = () =>
  !!(
    process.env.STUDIO_QUEUE_URL &&
    process.env.STUDIO_KMS_KEY &&
    process.env.STUDIO_BUCKET
  );
export const jobs = (db) => db.collection("studio_runs");
export const ownerScope = ({ identifier, role }) => ({ identifier, role });
export const keyGroup = (key) => createHash("sha256").update(key).digest("hex");

export function cipherOptions(job) {
  return {
    KeyId: process.env.STUDIO_KMS_KEY,
    EncryptionContext: {
      job: job._id,
      owner: keyGroup(job.role + "|" + job.identifier),
    },
  };
}
export async function protect(job, key) {
  const r = await new KMSClient({}).send(
    new EncryptCommand({ ...cipherOptions(job), Plaintext: Buffer.from(key) }),
  );
  return Buffer.from(r.CiphertextBlob).toString("base64");
}
export async function retrieve(job) {
  const r = await new KMSClient({}).send(
    new DecryptCommand({
      ...cipherOptions(job),
      CiphertextBlob: Buffer.from(job.sealed, "base64"),
    }),
  );
  try {
    return Buffer.from(r.Plaintext).toString();
  } finally {
    r.Plaintext.fill(0);
  }
}
export async function enqueue(id, when = Date.now()) {
  const seconds = Math.ceil((when - Date.now()) / 1000);
  if (seconds > 900) return; // periodic sweeper schedules longer cooldowns
  await new SQSClient({}).send(
    new SendMessageCommand({
      QueueUrl: process.env.STUDIO_QUEUE_URL,
      MessageBody: JSON.stringify({ id }),
      DelaySeconds: Math.max(0, seconds),
    }),
  );
}
export function view(j) {
  const s = j.state;
  const { percent, callsLeft } = progress(s);
  const eta =
    j.status === "active"
      ? Math.max(Date.now(), j.due) + callsLeft * (j.mean || 18000) + 12000
      : null;
  return {
    id: j._id,
    topic: s.topic,
    mode: s.mode,
    kind: s.kind,
    provider: s.provider,
    access: s.access,
    status: j.status,
    stage: s.stage,
    completed: s.records.length,
    count: s.count,
    percent,
    eta,
    reason: j.reason,
    started: j.createdAt,
    finished: j.finishedAt,
    due: j.due,
    requests: j.requests || 0,
    tokens: s.tokens,
    sources: new Set(s.evidence.flatMap((x) => x.sources)).size,
    feedback: s.feedback,
    events: j.events || [],
    file: j.fileId,
  };
}
