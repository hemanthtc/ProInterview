import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import {
    parseQaExchangesFromTranscript,
    buildMasteryItemsFromAttempts,
    selectDynamicQuestionPlan,
    buildQuestionPriorityPromptBlock,
    invalidateAttemptMemoryCache,
} from "../src/utils/interviewAttemptMemory";

const DAY = 24 * 60 * 60 * 1000;

describe("Cross-session Practice Interview Attempt Memory", () => {
    beforeEach(() => {
        invalidateAttemptMemoryCache();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.doUnmock("../src/utils/s3");
        vi.doUnmock("../src/utils/db");
        vi.doUnmock("../src/models/CloudSession");
        vi.doUnmock("../src/utils/gemini");
        vi.doUnmock("../src/utils/auth");
        vi.doUnmock("../src/utils/usageMeter");
        vi.doUnmock("../src/utils/http");
        vi.doUnmock("../src/utils/interviewAttemptMemory");
    });

    it("1. extracts only Q&A exchanges with verdicts and ignores icebreakers", () => {
        const transcript = [
            "INTERVIEWER: [MODE:CHAT] Hi! Tell me a little bit about yourself and your background.",
            "CANDIDATE: I am a full-stack engineer with 3 years of React and Node experience.",
            "[VERDICT: Correct]",
            "",
            "INTERVIEWER: How does JWT authentication work?",
            "CANDIDATE: It uses a token signed by the server with header, payload, and signature.",
            "[VERDICT: Correct]",
            "",
            "INTERVIEWER: What is the difference between optimistic and pessimistic locking?",
            "CANDIDATE: Not sure.",
            "[CORRECT ANSWER: Optimistic locking detects conflicts at commit time using version checks...]",
        ].join("\n");

        const exchanges = parseQaExchangesFromTranscript(transcript, 1000, 0);
        expect(exchanges).toHaveLength(2); // "tell me about yourself" excluded
        expect(exchanges[0].verdict).toBe("correct");
        expect(exchanges[0].question).toContain("JWT");
        expect(exchanges[1].verdict).toBe("needs_retry");
        expect(exchanges[1].question).toContain("optimistic and pessimistic locking");
    });

    it("2. caps 10 pending needs_retry questions to at most 3 rotating oldest-asked items per session", () => {
        const now = Date.now();
        const topics = [
            "How does consistent hashing distribute shard keys across nodes?",
            "Why do relational databases use B-tree indexes over hash indexes?",
            "What happens during a TLS 1.3 handshake?",
            "How does Raft consensus handle leader election splits?",
            "When would you choose optimistic locking over pessimistic locking?",
            "How does a Bloom filter prevent unnecessary disk lookups?",
            "What guarantees does eventual consistency trade away in CAP theorem?",
            "How do you implement idempotency for payment webhook retries?",
            "What causes deadlocks in SQL transactions and how do you break them?",
            "How does a token bucket rate limiter differ from leaky bucket?",
        ];
        const sessions = [0, 1, 2, 3].map((idx) => {
            const slice = topics.slice(idx * 3, idx * 3 + 3);
            const lines = slice.flatMap((q) => [
                `INTERVIEWER: ${q}`,
                "CANDIDATE: I don't know.",
                "[CORRECT ANSWER: Detailed technical explanation.]",
                "",
            ]);
            return { timestamp: now - idx * DAY, transcript: lines.join("\n") };
        });

        const { items, totalAttemptsScanned } = buildMasteryItemsFromAttempts(sessions);
        expect(items.length).toBe(10);

        const plan = selectDynamicQuestionPlan(items, totalAttemptsScanned, now, () => 0);
        expect(plan.totalNeedsRetry).toBe(10);
        expect(plan.needsRetrySelected.length).toBe(3); // never dumps all 10!
        // Oldest session (index 3, topic 10) must be prioritized first
        expect(plan.needsRetrySelected[0].lastSessionIndex).toBe(3);
    });

    it("3. promotes a previously failed question to mastered when answered properly later", () => {
        const now = Date.now();
        const sessions = [
            {
                timestamp: now - 5 * DAY,
                transcript: [
                    "INTERVIEWER: How does JWT authentication work?",
                    "CANDIDATE: It stores passwords inside the browser.",
                    "[CORRECT ANSWER: JWT encodes claims in base64 and signs them using HMAC or RSA.]",
                ].join("\n"),
            },
            {
                timestamp: now - 1 * DAY,
                transcript: [
                    "INTERVIEWER: Can you explain how JWT authentication works?",
                    "CANDIDATE: Header, payload, and signature verified with secret or public key.",
                    "[VERDICT: Correct]",
                ].join("\n"),
            },
        ];

        const { items, totalAttemptsScanned } = buildMasteryItemsFromAttempts(sessions);
        expect(items).toHaveLength(1); // matched as the same concept
        expect(items[0].status).toBe("mastered");
        expect(items[0].timesAsked).toBe(2);

        const plan = selectDynamicQuestionPlan(items, totalAttemptsScanned, now, () => 0.1);
        expect(plan.needsRetrySelected).toHaveLength(0);
        expect(plan.doNotRepeat).toHaveLength(1);
    });

    it("4. keeps recently mastered questions on cooldown and resurfaces at most 1 after cooldown expires", () => {
        const now = Date.now();
        const sessions = [
            // Recent session (still on cooldown)
            {
                timestamp: now - 1 * DAY,
                transcript: [
                    "INTERVIEWER: How does React reconciliation fiber diffing work?",
                    "CANDIDATE: It compares virtual trees using keys and commits minimal DOM mutations.",
                    "[VERDICT: Correct]",
                ].join("\n"),
            },
            // 4 old sessions ago (cooldown expired: 4 sessions & 14 days elapsed)
            {
                timestamp: now - 14 * DAY,
                transcript: [
                    "INTERVIEWER: Explain database B-tree indexing performance?",
                    "CANDIDATE: Balanced tree reduces disk reads to O(log n).",
                    "[VERDICT: Correct]",
                    "",
                    "INTERVIEWER: Explain HTTP/2 multiplexing streams?",
                    "CANDIDATE: Sends multiple requests over one TCP connection.",
                    "[VERDICT: Correct]",
                ].join("\n"),
            },
            { timestamp: now - 10 * DAY, transcript: "INTERVIEWER: Dummy q1 alpha?\nCANDIDATE: ok\n[VERDICT: Correct]" },
            { timestamp: now - 6 * DAY, transcript: "INTERVIEWER: Dummy q2 beta?\nCANDIDATE: ok\n[VERDICT: Correct]" },
            { timestamp: now - 3 * DAY, transcript: "INTERVIEWER: Dummy q3 gamma?\nCANDIDATE: ok\n[VERDICT: Correct]" },
        ];

        const { items, totalAttemptsScanned } = buildMasteryItemsFromAttempts(sessions);
        const plan = selectDynamicQuestionPlan(items, totalAttemptsScanned, now, () => 0);

        expect(plan.doNotRepeat.some((i) => i.conceptLabel.includes("React reconciliation"))).toBe(true);
        // At most 1 retention check per session even though 2 older concepts expired
        expect(plan.retentionCheck).not.toBeNull();

        const block = buildQuestionPriorityPromptBlock(plan);
        expect(block).toContain("OCCASIONAL RETENTION CHECK");
        expect(block).toContain("DO NOT REPEAT");
        expect(block).toContain("NEVER copy-paste");
    });

    it("5. falls back from S3 to MongoDB, caches per user, and skips guests", async () => {
        vi.resetModules();

        const getJsonMock = vi.fn(async () => {
            throw new Error("S3 temporarily unreachable");
        });
        const mongoFindOneMock = vi.fn(() => ({
            select: () => ({
                lean: async () => ({
                    sessions: [
                        {
                            timestamp: Date.now() - DAY,
                            transcript:
                                "INTERVIEWER: How does consistent hashing work?\nCANDIDATE: idk\n[CORRECT ANSWER: Maps nodes and keys onto a ring.]",
                        },
                    ],
                }),
            }),
        }));

        vi.doMock("../src/utils/s3", () => ({
            isS3Configured: () => true,
            getJSON: getJsonMock,
            getS3SessionsKey: (id: string) => `interview_history/${id}/session_data.json`,
        }));
        vi.doMock("../src/utils/db", () => ({ default: vi.fn(async () => {}) }));
        vi.doMock("../src/models/CloudSession", () => ({
            default: { findOne: mongoFindOneMock },
        }));

        const mod = await import("../src/utils/interviewAttemptMemory");

        // Guests are skipped with zero S3/Mongo calls
        expect(await mod.loadAttemptMemory("anon:1.2.3.4")).toBeNull();
        expect(getJsonMock).not.toHaveBeenCalled();

        // First authenticated call hits S3 -> falls back to MongoDB
        const mem1 = await mod.loadAttemptMemory("alice@example.com");
        expect(mem1?.needsRetrySelected).toHaveLength(1);
        expect(getJsonMock).toHaveBeenCalledTimes(1);
        expect(mongoFindOneMock).toHaveBeenCalledTimes(1);

        // Second call hits in-memory cache (zero extra S3/Mongo calls)
        const mem2 = await mod.loadAttemptMemory("alice@example.com");
        expect(mem2?.needsRetrySelected).toHaveLength(1);
        expect(getJsonMock).toHaveBeenCalledTimes(1);

        // After invalidation, reloads fresh
        mod.invalidateAttemptMemoryCache("alice@example.com");
        await mod.loadAttemptMemory("alice@example.com");
        expect(getJsonMock).toHaveBeenCalledTimes(2);
    });

    it("6. /api/interviewer injects cross-session memory block and Turn 1 realistic opening rule", async () => {
        vi.resetModules();

        let capturedPrompt = "";
        const loadMemoryMock = vi.fn(async () => ({
            needsRetrySelected: [
                {
                    key: "jwt",
                    conceptLabel: "How does JWT authentication work",
                    questionSample: "How does JWT authentication work?",
                    status: "needs_retry" as const,
                    correctStreak: 0,
                    timesAsked: 1,
                    lastAskedAt: Date.now() - DAY,
                    lastSessionIndex: 0,
                    tokens: ["jwt", "authentication"],
                },
            ],
            totalNeedsRetry: 1,
            retentionCheck: null,
            doNotRepeat: [],
            totalAttemptsScanned: 1,
        }));

        vi.doMock("../src/utils/interviewAttemptMemory", async () => {
            const actual = await vi.importActual<typeof import("../src/utils/interviewAttemptMemory")>(
                "../src/utils/interviewAttemptMemory"
            );
            return {
                ...actual,
                loadAttemptMemory: loadMemoryMock,
            };
        });
        vi.doMock("../src/utils/gemini", () => ({
            generateWithFallback: vi.fn(async (payload: { contents: Array<{ parts: Array<{ text: string }> }> }) => {
                capturedPrompt = payload.contents[0].parts[0].text;
                return "[MODE:CHAT] Hi! I'm your interviewer. Tell me a little bit about yourself.";
            }),
        }));
        vi.doMock("../src/utils/auth", () => ({
            getVerifiedSession: vi.fn(async () => ({ identifier: "alice@example.com" })),
        }));
        vi.doMock("../src/utils/usageMeter", () => ({
            checkAndIncrementUsage: vi.fn(async () => ({ allowed: true })),
        }));
        vi.doMock("../src/utils/http", () => ({
            enforceRateLimit: vi.fn(() => null),
            jsonError: (e: unknown) => new Response(JSON.stringify({ error: String(e) }), { status: 500 }),
        }));
        vi.doMock("../src/utils/db", () => ({ default: vi.fn(async () => {}) }));
        vi.doMock("../src/models/User", () => ({
            default: {
                findOne: () => ({ select: () => ({ lean: async () => ({ subscriptionPlan: "Free Tier" }) }) }),
            },
        }));

        const { POST } = await import("../src/app/api/interviewer/route");
        const res = await POST(
            new NextRequest("http://localhost:3000/api/interviewer", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    history: [],
                    message: "Hello",
                    roles: "Backend Developer",
                    company: "Google",
                }),
            })
        );

        expect(res.status).toBe(200);
        expect(loadMemoryMock).toHaveBeenCalledWith("alice@example.com");
        expect(capturedPrompt).toContain("FIRST TURN OPENING RULE");
        expect(capturedPrompt).toContain("tell you a little bit about themselves");
        expect(capturedPrompt).toContain("ROTATING RETRY CONCEPTS");
        expect(capturedPrompt).toContain("How does JWT authentication work");
    });
});
