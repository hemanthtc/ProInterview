import { describe, it, expect, vi, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { preferTextModels } from "../src/utils/gemini";
import { buildGeminiConversationContents } from "../src/utils/interviewHelper";

describe("Interview engine resilience & fallback", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.doUnmock("../src/utils/gemini");
        vi.doUnmock("../src/utils/sarvam");
        vi.doUnmock("../src/utils/auth");
        vi.doUnmock("../src/utils/usageMeter");
        vi.doUnmock("../src/utils/http");
    });

    it("keeps active 3.x/2.5 Gemini text models and excludes non-text models", () => {
        const ordered = preferTextModels([
            "text-embedding-004",
            "gemini-2.5-flash-preview-tts",
            "imagen-3.0-generate-002",
            "gemini-2.0-flash",
            "gemini-3.5-flash-lite",
            "gemini-3.5-flash",
            "gemini-3-flash-preview",
            "gemini-2.5-flash",
        ]);

        expect(ordered).toContain("gemini-3-flash-preview");
        expect(ordered).toContain("gemini-3.5-flash-lite");
        expect(ordered).toContain("gemini-3.5-flash");
        expect(ordered).toContain("gemini-2.5-flash");
        expect(ordered).not.toContain("text-embedding-004");
        expect(ordered).not.toContain("gemini-2.5-flash-preview-tts");
        expect(ordered).not.toContain("imagen-3.0-generate-002");
        expect(ordered[0]).toBe("gemini-3-flash-preview");
    });

    it("normalizes role alternation and prunes stale historical attachments", () => {
        const contents = buildGeminiConversationContents(
            "System prompt",
            [
                { role: "user", content: "Old drawing", attachment: "data:image/png;base64,OLD1" },
                { role: "user", content: "Follow-up without model reply" },
                { role: "assistant", content: "  " },
                { role: "assistant", content: "Nice diagram" },
                { role: "user", content: "Recent drawing", attachment: "data:image/png;base64,RECENT2" },
            ],
            "Final question",
            "data:image/png;base64,CURR3"
        );

        // Must strictly alternate user / model
        for (let i = 1; i < contents.length; i++) {
            expect(contents[i].role).not.toBe(contents[i - 1].role);
        }

        const serialized = JSON.stringify(contents);
        expect(serialized).not.toContain("OLD1"); // stale screenshot pruned
        expect(serialized).toContain("RECENT2"); // most recent historical screenshot kept
        expect(serialized).toContain("CURR3"); // current screenshot kept
    });

    it("does not auto-fallback to Sarvam chat when Gemini fails unless Sarvam provider is selected", async () => {
        vi.resetModules();

        const sarvamChat = vi.fn(async () => "Should not be called automatically");
        vi.doMock("../src/utils/gemini", () => ({
            generateWithFallback: vi.fn(async () => {
                throw new Error("All configured Gemini API keys and models are currently rate-limited");
            }),
        }));
        vi.doMock("../src/utils/sarvam", () => ({
            getSarvamKey: () => "test-sarvam-key",
            sarvamChatCompletion: sarvamChat,
        }));
        vi.doMock("../src/utils/auth", () => ({
            getVerifiedSession: vi.fn(async () => null),
        }));
        vi.doMock("../src/utils/usageMeter", () => ({
            checkAndIncrementUsage: vi.fn(async () => ({ allowed: true })),
        }));
        vi.doMock("../src/utils/http", () => ({
            enforceRateLimit: vi.fn(() => null),
            jsonError: (e: unknown) => new Response(JSON.stringify({ error: String(e) }), { status: 500 }),
        }));

        const { POST } = await import("../src/app/api/interviewer/route");
        const req = new NextRequest("http://localhost:3000/api/interviewer", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                history: [],
                message: "Hi, let's begin",
                roles: "Frontend Developer",
                company: "Acme",
            }),
        });

        const res = await POST(req);
        const data = await res.json();

        expect(sarvamChat).not.toHaveBeenCalled();
        expect(data.message).toContain("having trouble reaching");
    });
});
