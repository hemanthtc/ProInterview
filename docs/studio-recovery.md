# Synthetic Data Studio recovery

## Operation

Both Integrated API and Custom API use the same Gemini route. An automatic model choice uses Flash Lite for plans and records, and Flash for chapter writing. A user-selected Custom API model stays selected. A temporary 503 can switch the automatic choice on retry. Quota failures never switch credentials or models. Temporary 429 responses allow one retry with a delay of at least 30 seconds, respecting longer provider delays. Daily limits, billing restrictions and waits over two minutes stop the run.

When MongoDB is configured, Studio submits each generation with a random job ID. A successful submission returns HTTP 202. The Next.js route uses `after()` for that Gemini request. The browser polls for the result, validates it, checkpoints progress, and schedules the next unit of work. Polls do not call Gemini. The browser must remain open for the entire sequence to advance automatically. Pausing stops new work. An accepted request may finish in the background and consume quota.

To recover after a reload, use **Restore last draft** in the same tab, keep the same API mode and model, then resume the pending operation. The browser keeps one temporary job receipt in session storage. Changing the topic, key or parameters can require a new request. Completed chapters and validated records are separate from the temporary receipt. A partial chapter is kept in the draft until the worked example is complete.

## Deployment

- Use the existing `MONGODB_URI`. The database account needs permission to create the `studio_generation_jobs` collection, create its expiry index, read and update records. Results expire after 30 minutes. MongoDB physically removes expired records on its TTL cleanup cycle. Requests cannot read expired records.
- Job records contain digests, timing information and the returned result. They do not store raw API keys or input prompts. Generated content can contain information from the input. Treat this collection as private application data.
- Background execution depends on the host supporting Next.js post-response work. The route requests a 120-second runtime, with a 95-second provider deadline. The hosting platform may impose shorter limits. If a worker never starts or its deadline expires, the tab falls back to shorter inline requests. Without MongoDB, production uses a 23-second request deadline. Local development allows 100 seconds. Model listing uses 15 seconds.
- If a gateway times out, Studio checks the job receipt before resending work. An initial plan can fall back to a compact outline, research and record batches can shrink, and a chapter can split into an explanation and a worked example. Source checks still apply. If a status lookup repeatedly fails, resume to check the pending receipt.

## Verification

Run `npm test` and `node --test scripts/check-course.mjs`. For a deployment smoke test, start research and inspect the response status and timing for `/api/synthetic-data/gemini`. With background execution enabled, expect a short 202 response, polling and a final 200 or a structured error. A repeated 202 followed by a worker timeout indicates that the host may be terminating post-response work. Check runtime logs for `[Studio Gemini]`. Avoid logging request bodies, which may contain customer credentials.
