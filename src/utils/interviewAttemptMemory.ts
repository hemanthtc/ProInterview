/**
 * Cross-session Q&A mastery memory for Practice Interviews (/api/interviewer only).
 *
 * Reads ONLY the "Interview Attempts" (`sessions`) array from:
 *   1. AWS S3 `interview_history_and_performance_records/<safeUser>/session_data.json` (primary)
 *   2. MongoDB `CloudSession.sessions` (fallback when S3 is not configured or unavailable)
 *
 * Performance guarantees:
 * - Short in-memory TTL cache per user (2 min) so turns 2..N take < 0.1ms.
 * - Strict 1800ms read timeout so a slow S3/Mongo lookup never noticeably delays a reply.
 * - Scans at most the 15 most recent sessions and emits a compact prompt block.
 * - Safe no-op for guests/errors; invalidated automatically after /api/sync-sessions POST.
 */

import { isS3Configured, getJSON, getS3SessionsKey } from "@/utils/s3";

export interface SavedInterviewAttempt {
    timestamp?: number;
    transcript?: string;
    role?: string;
    company?: string;
}

export interface QaExchange {
    question: string;
    answer: string;
    verdict: "correct" | "needs_retry";
    timestamp: number;
    sessionIndex: number; // 0 = newest session
}

export interface QuestionMemoryItem {
    key: string;
    conceptLabel: string;
    questionSample: string;
    status: "needs_retry" | "mastered";
    correctStreak: number;
    timesAsked: number;
    lastAskedAt: number;
    lastSessionIndex: number; // 0 = newest session
    tokens: string[];
}

export interface AttemptMemoryResult {
    needsRetrySelected: QuestionMemoryItem[];
    totalNeedsRetry: number;
    retentionCheck: QuestionMemoryItem | null;
    doNotRepeat: QuestionMemoryItem[];
    totalAttemptsScanned: number;
}

const CACHE_TTL_MS = 2 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;
const READ_TIMEOUT_MS = 1800;
const MAX_ATTEMPTS_TO_SCAN = 15;
const MAX_RETRY_PER_SESSION = 3;
const MAX_DO_NOT_REPEAT = 10;

const STOP_WORDS = new Set([
    "the", "and", "for", "with", "that", "this", "from", "your", "about", "what",
    "how", "why", "when", "where", "which", "who", "whom", "can", "could", "would",
    "should", "will", "you", "are", "have", "has", "had", "was", "were", "been",
    "being", "does", "did", "tell", "explain", "describe", "walk", "give", "please",
    "into", "over", "after", "before", "between", "under", "again", "some", "more",
    "very", "just", "also", "like", "know", "think", "make", "made", "take", "used",
    "using", "use", "work", "works", "worked", "working", "example", "examples",
    "time", "way", "thing", "things", "me", "bit", "little", "brief", "briefly",
]);

const ICEBREAKER_PATTERNS = [
    /tell me\s+(?:a\s+|some\s+)?(?:little\s+|bit\s+|something\s+|more\s+)*about yourself/i,
    /introduce yourself/i,
    /walk me through your (background|resume|cv)/i,
    /do you have any questions for (me|us)/i,
    /are you ready to (begin|start)/i,
    /how are you (doing )?today/i,
];

interface CacheEntry {
    at: number;
    items: QuestionMemoryItem[];
    totalAttemptsScanned: number;
}

const memoryCache = new Map<string, CacheEntry>();

export function invalidateAttemptMemoryCache(identifier?: string): void {
    if (!identifier) {
        memoryCache.clear();
        return;
    }
    memoryCache.delete(identifier);
}

function cleanText(raw: string): string {
    return raw
        .replace(/\[MODE:\s*(?:CHAT|CODE|DRAW)\]/gi, "")
        .replace(/\[TERMINATE\]/gi, "")
        .replace(/\s+/g, " ")
        .trim();
}

function isIcebreakerQuestion(question: string): boolean {
    const q = question.trim();
    if (q.length < 12) return true;
    return ICEBREAKER_PATTERNS.some((re) => re.test(q));
}

function tokenizeConcept(text: string): string[] {
    const words = text
        .toLowerCase()
        .replace(/[^a-z0-9#+.\s-]/g, " ")
        .split(/\s+/)
        .map((w) => w.replace(/^[.-]+|[.-]+$/g, ""))
        .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
    return Array.from(new Set(words)).slice(0, 16);
}

function jaccardSimilarity(a: string[], b: string[]): number {
    if (a.length === 0 || b.length === 0) return 0;
    const setB = new Set(b);
    let overlap = 0;
    for (const tok of a) {
        if (setB.has(tok)) overlap += 1;
    }
    const union = a.length + b.length - overlap;
    return union > 0 ? overlap / union : 0;
}

function toConceptLabel(question: string): string {
    const trimmed = question.replace(/[?!.]+$/g, "").trim();
    if (trimmed.length <= 90) return trimmed;
    return trimmed.slice(0, 87).trim() + "...";
}

function cooldownThresholds(streak: number): { sessions: number; daysMs: number } {
    const DAY = 24 * 60 * 60 * 1000;
    if (streak <= 1) return { sessions: 3, daysMs: 7 * DAY };
    if (streak === 2) return { sessions: 6, daysMs: 21 * DAY };
    return { sessions: 10, daysMs: 45 * DAY };
}

/**
 * Extracts ONLY question/answer pairs and their per-question verdict from saved transcripts.
 * Supports the exact format written by `/api/analyze-interview`:
 *   INTERVIEWER: <question>
 *   CANDIDATE: <answer>
 *   [VERDICT: Correct]   OR   [CORRECT ANSWER: <explanation>]
 */
export function parseQaExchangesFromTranscript(
    transcript: string,
    timestamp: number,
    sessionIndex: number
): QaExchange[] {
    if (!transcript || typeof transcript !== "string") return [];

    // Split on INTERVIEWER: or AI: turn markers while keeping speaker boundaries clean
    const segments = transcript.split(/(?:^|\n)\s*(?:INTERVIEWER|AI)\s*:\s*/i);
    const exchanges: QaExchange[] = [];

    for (let i = 1; i < segments.length; i++) {
        const block = segments[i];
        if (!block) continue;

        const candidateSplit = block.split(/(?:^|\n)\s*(?:CANDIDATE|YOU|USER)\s*:\s*/i);
        const rawQuestion = cleanText(candidateSplit[0] || "");
        if (!rawQuestion || isIcebreakerQuestion(rawQuestion)) continue;

        const afterCandidate = candidateSplit.slice(1).join("\n");
        const hasCorrectVerdict = /\[VERDICT:\s*Correct\]/i.test(afterCandidate);
        const hasCorrectionBlock = /\[CORRECT\s+ANSWER\s*:/i.test(afterCandidate);

        const rawAnswer = cleanText(
            afterCandidate
                .replace(/\[VERDICT:[^\]]*\]/gi, "")
                .replace(/\[CORRECT\s+ANSWER:[\s\S]*$/i, "")
        );

        let verdict: "correct" | "needs_retry";
        if (hasCorrectVerdict && !hasCorrectionBlock) {
            verdict = "correct";
        } else if (hasCorrectionBlock || rawAnswer.length < 8) {
            verdict = "needs_retry";
        } else {
            // Unannotated legacy transcript with a substantive answer: avoid falsely forcing retry
            continue;
        }

        exchanges.push({
            question: rawQuestion,
            answer: rawAnswer,
            verdict,
            timestamp,
            sessionIndex,
        });
    }

    return exchanges;
}

/**
 * Aggregates Q&A history across the newest `MAX_ATTEMPTS_TO_SCAN` interview attempts.
 * Processes chronologically (oldest -> newest) so a later correct answer promotes a
 * previously missed concept from `needs_retry` to `mastered`.
 */
export function buildMasteryItemsFromAttempts(sessions: SavedInterviewAttempt[]): {
    items: QuestionMemoryItem[];
    totalAttemptsScanned: number;
} {
    if (!Array.isArray(sessions) || sessions.length === 0) {
        return { items: [], totalAttemptsScanned: 0 };
    }

    const sorted = sessions
        .filter((s): s is SavedInterviewAttempt => Boolean(s && typeof s.transcript === "string" && s.transcript.trim()))
        .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
        .slice(0, MAX_ATTEMPTS_TO_SCAN);

    if (sorted.length === 0) {
        return { items: [], totalAttemptsScanned: 0 };
    }

    const items: QuestionMemoryItem[] = [];

    // Iterate oldest -> newest so latest verdict always wins cleanly
    for (let revIdx = sorted.length - 1; revIdx >= 0; revIdx--) {
        const session = sorted[revIdx];
        const ts = typeof session.timestamp === "number" ? session.timestamp : Date.now();
        const exchanges = parseQaExchangesFromTranscript(session.transcript || "", ts, revIdx);

        for (const ex of exchanges) {
            const tokens = tokenizeConcept(ex.question);
            if (tokens.length === 0) continue;

            // Match against existing concept using keyword overlap
            let matched: QuestionMemoryItem | null = null;
            let bestSim = 0;
            for (const existing of items) {
                const sim = jaccardSimilarity(tokens, existing.tokens);
                if (sim >= 0.55 && sim > bestSim) {
                    bestSim = sim;
                    matched = existing;
                }
            }

            if (matched) {
                matched.timesAsked += 1;
                matched.lastAskedAt = Math.max(matched.lastAskedAt, ex.timestamp);
                matched.lastSessionIndex = Math.min(matched.lastSessionIndex, ex.sessionIndex);
                matched.questionSample = ex.question;
                if (ex.verdict === "correct") {
                    matched.status = "mastered";
                    matched.correctStreak += 1;
                } else {
                    matched.status = "needs_retry";
                    matched.correctStreak = 0;
                }
            } else {
                items.push({
                    key: tokens.slice(0, 6).join("_"),
                    conceptLabel: toConceptLabel(ex.question),
                    questionSample: ex.question,
                    status: ex.verdict === "correct" ? "mastered" : "needs_retry",
                    correctStreak: ex.verdict === "correct" ? 1 : 0,
                    timesAsked: 1,
                    lastAskedAt: ex.timestamp,
                    lastSessionIndex: ex.sessionIndex,
                    tokens,
                });
            }
        }
    }

    return { items, totalAttemptsScanned: sorted.length };
}

/**
 * Selects a dynamic, non-repetitive subset for the current practice interview:
 * - Never dumps all pending `needs_retry` items at once (max 2-3, preferring oldest-asked with random tie-break).
 * - Mastered items inside cooldown are placed in `doNotRepeat`.
 * - At most 1 mastered item whose cooldown expired is selected for occasional retention check.
 */
export function selectDynamicQuestionPlan(
    items: QuestionMemoryItem[],
    totalAttemptsScanned: number,
    now = Date.now(),
    randomFn: () => number = Math.random
): AttemptMemoryResult {
    const needsRetryAll = items.filter((i) => i.status === "needs_retry");
    const masteredAll = items.filter((i) => i.status === "mastered");

    // Sort oldest-asked first (largest lastSessionIndex / smallest lastAskedAt), with light jitter
    // so if 10 retry topics exist, each new session rotates through a fresh subset dynamically.
    const scoredRetry = needsRetryAll
        .map((item) => ({
            item,
            priority: item.lastSessionIndex * 10 + randomFn() * 4,
        }))
        .sort((a, b) => b.priority - a.priority);

    const needsRetrySelected = scoredRetry
        .slice(0, Math.min(MAX_RETRY_PER_SESSION, scoredRetry.length))
        .map((entry) => entry.item);

    const doNotRepeat: QuestionMemoryItem[] = [];
    const dueRetention: QuestionMemoryItem[] = [];

    for (const item of masteredAll) {
        const { sessions: minSessions, daysMs } = cooldownThresholds(item.correctStreak);
        const sessionsSince = item.lastSessionIndex + 1;
        const elapsedMs = Math.max(0, now - item.lastAskedAt);
        const isStillOnCooldown = sessionsSince <= minSessions && elapsedMs < daysMs;

        if (isStillOnCooldown) {
            doNotRepeat.push(item);
        } else {
            dueRetention.push(item);
        }
    }

    const retentionCheck =
        dueRetention.length > 0
            ? dueRetention[Math.floor(randomFn() * dueRetention.length)]
            : null;

    return {
        needsRetrySelected,
        totalNeedsRetry: needsRetryAll.length,
        retentionCheck,
        doNotRepeat: doNotRepeat
            .sort((a, b) => b.lastAskedAt - a.lastAskedAt)
            .slice(0, MAX_DO_NOT_REPEAT),
        totalAttemptsScanned,
    };
}

/**
 * Loads Interview Attempts from S3 (primary) or MongoDB (fallback) with a strict timeout.
 */
async function fetchRawAttemptsWithTimeout(identifier: string): Promise<SavedInterviewAttempt[]> {
    const loader = (async (): Promise<SavedInterviewAttempt[]> => {
        if (isS3Configured()) {
            try {
                const s3Data = await getJSON<{ sessions?: SavedInterviewAttempt[] }>(
                    getS3SessionsKey(identifier)
                );
                if (Array.isArray(s3Data?.sessions) && s3Data.sessions.length > 0) {
                    return s3Data.sessions;
                }
            } catch (err: unknown) {
                const code = (err as { name?: string; $metadata?: { httpStatusCode?: number } })?.name;
                const httpStatus = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
                if (code !== "NoSuchKey" && httpStatus !== 404) {
                    console.warn("[AttemptMemory] S3 read skipped, trying MongoDB fallback:", err instanceof Error ? err.message : err);
                }
            }
        }

        try {
            const [{ default: connectDB }, { default: CloudSession }] = await Promise.all([
                import("@/utils/db"),
                import("@/models/CloudSession"),
            ]);
            await connectDB();
            const blob = await CloudSession.findOne({ identifier }).select("sessions").lean();
            return Array.isArray(blob?.sessions) ? (blob.sessions as SavedInterviewAttempt[]) : [];
        } catch (dbErr) {
            console.warn("[AttemptMemory] MongoDB read skipped:", dbErr instanceof Error ? dbErr.message : dbErr);
            return [];
        }
    })();

    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<SavedInterviewAttempt[]>((resolve) => {
        timer = setTimeout(() => resolve([]), READ_TIMEOUT_MS);
    });

    try {
        return await Promise.race([loader, timeoutPromise]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * Loads and caches a user's dynamic cross-session question memory.
 * Safe no-op for anonymous guests or unavailable storage.
 */
export async function loadAttemptMemory(identifier?: string | null): Promise<AttemptMemoryResult | null> {
    if (!identifier || identifier.startsWith("anon:")) {
        return null;
    }

    const now = Date.now();
    const cached = memoryCache.get(identifier);
    if (cached && now - cached.at < CACHE_TTL_MS) {
        return selectDynamicQuestionPlan(cached.items, cached.totalAttemptsScanned, now);
    }

    const sessions = await fetchRawAttemptsWithTimeout(identifier);
    if (!sessions || sessions.length === 0) {
        return null;
    }

    const built = buildMasteryItemsFromAttempts(sessions);
    memoryCache.set(identifier, {
        at: now,
        items: built.items,
        totalAttemptsScanned: built.totalAttemptsScanned,
    });

    if (memoryCache.size > MAX_CACHE_ENTRIES) {
        const oldestKey = memoryCache.keys().next().value;
        if (oldestKey) memoryCache.delete(oldestKey);
    }

    return selectDynamicQuestionPlan(built.items, built.totalAttemptsScanned, now);
}

/**
 * Formats the compact, token-efficient prompt block instructing Gemini how to balance
 * rotating retry concepts, fresh dynamic questions, occasional retention, and cooldown skips.
 */
export function buildQuestionPriorityPromptBlock(memory: AttemptMemoryResult | null): string {
    if (!memory) return "";
    if (
        memory.needsRetrySelected.length === 0 &&
        !memory.retentionCheck &&
        memory.doNotRepeat.length === 0
    ) {
        return "";
    }

    const lines: string[] = [
        "\n--- CROSS-SESSION DYNAMIC QUESTION MEMORY (FROM PAST PRACTICE Q&A ONLY) ---",
        "Rules for smooth, realistic, dynamic questioning:",
        "- NEVER dump multiple past weak topics back-to-back line by line. Always interleave them naturally between FRESH questions from the resume, projects, GitHub, and role.",
        "- NEVER copy-paste an old question verbatim. Test the underlying CONCEPT from a brand-new scenario, debugging case, trade-off, or follow-up angle.",
        "- Do NOT ask any of these on Turn 1 (Turn 1 is always your warm intro + asking the candidate about themselves).",
    ];

    if (memory.needsRetrySelected.length > 0) {
        lines.push(
            `\nROTATING RETRY CONCEPTS (${memory.needsRetrySelected.length} selected dynamically out of ${memory.totalNeedsRetry} pending — weave naturally across the session, NOT consecutively):`
        );
        for (const item of memory.needsRetrySelected) {
            lines.push(`- ${item.conceptLabel}`);
        }
    }

    if (memory.retentionCheck) {
        lines.push(
            "\nOCCASIONAL RETENTION CHECK (answered properly earlier, cooldown expired — pick AT MOST 1, rephrase with a fresh angle):"
        );
        lines.push(`- ${memory.retentionCheck.conceptLabel}`);
    }

    if (memory.doNotRepeat.length > 0) {
        lines.push(
            "\nDO NOT REPEAT (answered properly recently — SKIP completely in this session, even if a similar question appears in the company bank or domain pack):"
        );
        for (const item of memory.doNotRepeat) {
            lines.push(`- ${item.conceptLabel}`);
        }
    }

    lines.push("---------------------------------------------------------------------------\n");
    return lines.join("\n");
}
