# Background generation on ProInterview

The Generation Center is an opt-in path for signed-in users. It appears only after the queue, key and bucket are configured. Existing foreground research, manual editing, Continue Project and browser export remain available. Foreground work still depends on the tab. A user starts durable work with **Generate in background** or **Generation Center**. These jobs generate from the topic, selected count and depth. They do not import manual edits to the foreground outline.

## Staging

1. Use a staging branch and an isolated Atlas replica set that supports transactions. Use the same database name in the Amplify and worker connection strings. Never share a job database between environments. Verify network access from both services.
2. Use Node 24, run `npm ci`, `npm test`, `node --test scripts/check-course.mjs`, `npm run build` and `node infra/studio/package.mjs`. The last command generates the Lambda bundle, font and runtime data. The package must be regenerated after any worker or shared module changes. The checked-in Studio entry bundle contains small integration hooks. If regenerating it, preserve the import of center.mjs, access gating and the generation and next-part actions.
3. In ap-south-1 create staging Secrets Manager secrets containing JSON fields MONGODB_URI and GEMINI_API_KEY. The template uses CloudFormation dynamic references at deployment. Rotate deployed environment values when secrets change. Do not paste credentials in deployment commands. Inspect the change set, service charges and IAM roles before applying. No worker stack is deployed by the existing Amplify build.
4. From the repository root run `sam validate --lint -t infra/studio/template.yaml` and stage with `sam deploy --guided -t infra/studio/template.yaml --region ap-south-1`. Use a unique staging stack name and supply the two secret names as parameters. Inspect CloudWatch, queue age, dead letters and budget alerts. The scheduled dispatcher runs once per minute even when idle.
5. Assign the Amplify SSR compute role sqs:SendMessage on the staging queue, kms:Encrypt on its key and s3:GetObject on the export bucket's exports prefix. The worker role gets decrypt, queue access and export write access. Ensure the SDK resolves regional role credentials. Map the three stack outputs to STUDIO_QUEUE_URL, STUDIO_BUCKET and STUDIO_KMS_KEY on the branch and rebuild Amplify.
6. Confirm the existing AWS Health affected resource and its stack owner separately. Migrating the build version does not change an independently deployed function. Update the owning stack and test function versions, triggers and aliases before switching traffic.

## Operations

A POST to /api/studio/jobs persists an owner-scoped job. SQS carries only its ID. The worker leases a job for one step, persists a result and schedules the next step. A periodic sweep recovers due records if enqueueing fails. Conditional writes fence stale workers. File creation and completion share a Mongo transaction. A worker crash after a provider call can incur a second provider charge. File writes are protected against duplicate publication. State and activity have a 30-day idle TTL. Download artifacts expire after 31 days. Private Studio files remain in the file manager. Store non-sensitive inputs only.

Pause and cancellation stop future work and invalidate leases. A request already at a provider can still finish. A custom key is encrypted for one job using KMS, cleared on pause, cancellation or completion, and must be provided again to resume. A custom job checks the originating session selector before each step. Revocation stops it on the next check. Integrated jobs recheck the paid plan. The provider is fixed for a job. No automatic cross-provider transfer is permitted. Generated next parts use bounded summaries of up to 12 linked prior documents. Select the correct source before submitting.

## Quotas and limitations

The initial Gemini budgets approximate the supplied project limits with minute headroom and a 35 percent Studio share of integrated daily calls. All app features must use the same Mongo database and model mapping. Custom keys are tracked separately by fingerprint unless identical to the integrated key. Multiple distinct keys for the same provider project can share upstream quotas. The local counters are estimates. Model alias changes and calls outside this app may cause upstream throttling. A quota wait is persisted without sleeping in Lambda. ETA is an estimate based on remaining steps and observed latency.

Validate provider model IDs and search support against staging before rollout. The worker supports STUDIO_MODEL, STUDIO_SEARCH_MODEL, STUDIO_OPENAI, STUDIO_ANTHROPIC, STUDIO_SONAR and STUDIO_LIMITS (a JSON object mapping model IDs to arrays of RPM, RPD and estimated input TPM). Set the same quota configuration on SSR and workers when overriding. Only Gemini and Perplexity are enabled for Detailed background jobs. Search links are checked for presence at group level. This does not verify every claim. Text checks are heuristic and do not compile examples. The worker PDF is a basic Latin-text rendering. Use the saved Markdown and foreground renderer for richer formatting. Dataset downloads are JSON.

## Release checks

- Use a free and a paid account. Reject guest and free integrated calls, including direct API submissions. Verify isolation for job status, preview, pause, cancel, resume and downloads.
- Start a five-chapter job, close the browser and confirm new checkpoints without polling. Verify the final private file, PDF, source URLs and status on a second device. Repeat with a dataset and a continuation.
- Test missing sources, quota cooldown, provider timeout, duplicate delivery, broken queue permissions, cancelled jobs and worker termination. Confirm that resuming export does not submit another AI request.
- For rollback, drain or pause pending jobs first. Disable the event source and recovery schedule, remove the three Studio environment settings and redeploy Amplify. Preserve the database, KMS key and private bucket until all pending work and retention obligations have been handled.
