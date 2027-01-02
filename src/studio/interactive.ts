import mongoose from "mongoose";
import connectDB from "@/utils/db";
import { reserve } from "./providers.mjs";

// Activate only after provisioning Studio. Never persist the prompt or API key.
export async function interactiveCapacity(
  model: string,
  payload: unknown,
  studio = false,
) {
  if (
    !process.env.STUDIO_QUEUE_URL ||
    !process.env.STUDIO_KMS_KEY ||
    !process.env.STUDIO_BUCKET
  )
    return true;
  await connectDB();
  const allowance = await reserve(
    mongoose.connection.db!,
    "gemini",
    model,
    "integrated",
    JSON.stringify(payload),
    Date.now(),
    studio,
  );
  return !allowance.until && !allowance.blocked;
}
