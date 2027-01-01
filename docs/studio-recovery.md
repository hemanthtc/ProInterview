# Synthetic Data Studio recovery

## Operation

Both Integrated API and Custom API use the same Gemini route. Automatic mode starts with Flash Lite for research, plans and table records, and Flash for chapter writing. The Custom API generation test makes one short call to the initial research model. A manual model choice applies to the test and generation. Listing available models only checks access.

### Automatic model selection

- On an eligible Gemini 429 or 503, Studio can switch once between Flash Lite and Flash for the pending request. It keeps the same API mode, prompt, source checks and generation settings. The console shows the current model and the scheduled switch. Successful alternatives stay selected for the rest of the run. Flash may cost more on paid plans.
- For 429s, Studio waits at least 30 seconds, or 60 seconds for a per-minute limit with no reported delay. It honors longer provider waits and pauses if the wait exceeds two minutes. When Google provides no quota window or delay, Automatic mode tries the other model once. A manually selected model stays selected and receives no automatic retry for an unknown limit.
- Studio never switches for billing restrictions or identified shared quotas. A shared per-minute limit can trigger one delayed retry on the same model. Daily or zero allowances permit a switch only when Google identifies every reported limit as model-specific. Studio avoids returning to that exhausted model in the same run. If both models fail with 429 or 503, Studio stops and keeps completed work.
- For Custom API, check the selected key's project and model in [AI Studio](https://aistudio.google.com/rate-limit). For Integrated API, the administrator checks the company project's limits. A different key in the same project can share the same quota. The error response reports only recognized quota categories and numerical limits. A zero `retryAfter` means Studio found no positive delay.

### Background jobs

When MongoDB is configured, Studio submits each generation with a random job ID. A successful submission returns HTTP 202. The Next.js route uses `after()` for that Gemini request. The browser polls for the result, validates it, checkpoints progress, and schedules the next unit of work. Polls do not call Gemini. The browser must remain open for the entire sequence to advance automatically. Pausing stops new work. An accepted request may finish in the background and consume quota.

To recover after a reload, use **Restore last draft** in the same tab, keep the same API mode and model, then resume the pending operation. The browser keeps one temporary job receipt in session storage. Changing the topic, key or parameters can require a new request. Completed chapters and validated records are separate from the temporary receipt. A partial chapter is kept in the draft until the worked example is complete.

## Deployment

- Use the existing `MONGODB_URI`. The database account needs permission to create the `studio_generation_jobs` collection, create its expiry index, read and update records. Results expire after 30 minutes. MongoDB physically removes expired records on its TTL cleanup cycle. Requests cannot read expired records.
- Job records contain digests, timing information and the returned result. They do not store raw API keys or input prompts. Generated content can contain information from the input. Treat this collection as private application data.
- Background execution depends on the host supporting Next.js post-response work. The route requests a 120-second runtime, with a 95-second provider deadline. The hosting platform may impose shorter limits. If a worker never starts or its deadline expires, the tab falls back to shorter inline requests. Without MongoDB, production uses a 23-second request deadline. Local development allows 100 seconds. Model listing uses 15 seconds.
- If a gateway times out, Studio checks the job receipt before resending work. An initial plan can fall back to a compact outline, research and record batches can shrink, and a chapter can split into an explanation and a worked example. Source checks still apply. If a status lookup is rate limited or repeatedly fails, resume to check the pending receipt.

## Verification

Run `npm test` and `node --test scripts/check-course.mjs`. For a deployment smoke test, start research and inspect the response status and timing for `/api/synthetic-data/gemini`. With background execution enabled, expect a short 202 response, polling and a final 200 or a structured error. A repeated 202 followed by a worker timeout indicates that the host may be terminating post-response work. Check runtime logs for `[Studio Gemini]`. Avoid logging request bodies, which may contain customer credentials.
