import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import {
    buildTavusEndPayload,
    buildTavusEchoMessage,
    buildTavusInterruptMessage,
    hasRemoteTavusReplica,
    sendTavusEchoWithWait,
    type DailyCallLike,
    type DailyParticipantLike,
} from "../src/utils/tavusController";

vi.mock("../src/utils/db",()=>({default:async()=>{}}));
vi.mock("mongoose",()=>({default:{connection:{collection:()=>({
    findOne:async ({owner,conversationId}:{owner:string,conversationId:string})=>
        owner==="user:user@example.com" && ["conv_one","conv_two"].includes(conversationId) ? {owner} : null,
    deleteOne:async()=>({})
})}}}));

describe("Tavus WebRTC Sync & Session Safety (Offline / 0 Credits)", () => {
    const origFetch = globalThis.fetch;
    const origApiKey = process.env.TAVUS_API_KEY;
    const origPalId = process.env.TAVUS_PAL_ID;

    beforeEach(() => {
        process.env.TAVUS_API_KEY = "test-mock-tavus-key";
        process.env.TAVUS_PAL_ID = "pal_mock_echo_123";
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.doUnmock("../src/utils/auth");
        globalThis.fetch = origFetch;
        if (origApiKey === undefined) delete process.env.TAVUS_API_KEY;
        else process.env.TAVUS_API_KEY = origApiKey;
        if (origPalId === undefined) delete process.env.TAVUS_PAL_ID;
        else process.env.TAVUS_PAL_ID = origPalId;
    });

    it("builds canonical snake_case end payload and echo/interrupt messages", () => {
        expect(buildTavusEndPayload("conv_123")).toEqual({
            action: "end",
            conversation_id: "conv_123",
        });
        expect(buildTavusEchoMessage("conv_123", "Hello candidate")).toEqual({
            message_type: "conversation",
            event_type: "conversation.echo",
            conversation_id: "conv_123",
            properties: { text: "Hello candidate" },
        });
        expect(buildTavusInterruptMessage("conv_123")).toEqual({
            message_type: "conversation",
            event_type: "conversation.interrupt",
            conversation_id: "conv_123",
        });
    });

    it("detects remote replica readiness only when a non-local participant is present", () => {
        expect(hasRemoteTavusReplica(null)).toBe(false);
        expect(hasRemoteTavusReplica({ localUser: { local: true } })).toBe(false);
        expect(hasRemoteTavusReplica({ localUser: { local: true }, bot: { local: false } })).toBe(true);
        expect(
            hasRemoteTavusReplica(
                { bot: { local: false, tracks: { video: {} } } },
                true
            )
        ).toBe(false);
        expect(
            hasRemoteTavusReplica(
                { bot: { local: false, tracks: { video: { persistentTrack: {} } } } },
                true
            )
        ).toBe(true);
    });

    it("waits for remote replica, sends interrupt before echo, and retries transient failures", async () => {
        let joined = false;
        let hasBot = false;
        let echoAttempts = 0;
        const sentEvents: Array<Record<string, unknown>> = [];

        const mockCall: DailyCallLike = {
            meetingState: () => (joined ? "joined-meeting" : "joining-meeting"),
            participants: (): Record<string, DailyParticipantLike> =>
                hasBot
                    ? { local: { local: true }, remote: { local: false, session_id: "rep-1" } }
                    : { local: { local: true } },
            sendAppMessage: (msg) => {
                if (msg.event_type === "conversation.echo") {
                    echoAttempts += 1;
                    if (echoAttempts === 1) {
                        throw new Error("Data channel temporarily unavailable");
                    }
                }
                sentEvents.push(msg);
            },
        };

        setTimeout(() => {
            joined = true;
            hasBot = true;
        }, 40);

        const result = await sendTavusEchoWithWait({
            getCall: () => mockCall,
            getConversationId: () => "conv_abc",
            text: "Walk me through your project.",
            interruptPrevious: true,
            maxWaitMs: 500,
            pollIntervalMs: 15,
            maxSendRetries: 3,
            retryDelayMs: 10,
        });

        expect(result.delivered).toBe(true);
        expect(echoAttempts).toBe(2);
        expect(sentEvents.map((e) => e.event_type)).toEqual([
            "conversation.interrupt",
            "conversation.echo",
        ]);
    });

    it("returns not_ready when no remote replica joins before timeout and respects abort", async () => {
        const sendSpy = vi.fn();
        const emptyCall: DailyCallLike = {
            meetingState: () => "joined-meeting",
            participants: () => ({ local: { local: true } }),
            sendAppMessage: sendSpy,
        };

        const notReady = await sendTavusEchoWithWait({
            getCall: () => emptyCall,
            getConversationId: () => "conv_empty",
            text: "Hello",
            maxWaitMs: 60,
            pollIntervalMs: 15,
        });
        expect(notReady).toEqual({ delivered: false, reason: "not_ready" });
        expect(sendSpy).not.toHaveBeenCalled();

        const aborted = await sendTavusEchoWithWait({
            getCall: () => emptyCall,
            getConversationId: () => "conv_empty",
            text: "Hello",
            shouldAbort: () => true,
            maxWaitMs: 200,
        });
        expect(aborted).toEqual({ delivered: false, reason: "aborted" });
    });

    it("/api/tavus-stream ends only the specified session (accepts conversation_id and legacy conversationId)", async () => {
        vi.resetModules();
        vi.doMock("../src/utils/auth", () => ({
            getVerifiedSession: vi.fn(async () => ({ identifier: "user@example.com",role:"user" })),
        }));

        const calledUrls: string[] = [];
        globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
            calledUrls.push(String(url));
            return new Response(JSON.stringify({}), { status: 200 });
        }) as unknown as typeof fetch;

        const { POST } = await import("../src/app/api/tavus-stream/route");

        // Canonical snake_case
        const res1 = await POST(
            new NextRequest("http://localhost:3000/api/tavus-stream", {
                method: "POST",
                body: JSON.stringify({ action: "end", conversation_id: "conv_one" }),
                headers: { "Content-Type": "application/json" },
            })
        );
        expect(res1.status).toBe(200);
        expect(calledUrls).toEqual(["https://tavusapi.com/v2/conversations/conv_one/end"]);

        // Legacy camelCase still ends only that single session
        calledUrls.length = 0;
        const res2 = await POST(
            new NextRequest("http://localhost:3000/api/tavus-stream", {
                method: "POST",
                body: JSON.stringify({ action: "end", conversationId: "conv_two" }),
                headers: { "Content-Type": "application/json" },
            })
        );
        expect(res2.status).toBe(200);
        expect(calledUrls).toEqual(["https://tavusapi.com/v2/conversations/conv_two/end"]);

        // Missing ID without end_all MUST NOT list/wipe all active sessions
        calledUrls.length = 0;
        const res3 = await POST(
            new NextRequest("http://localhost:3000/api/tavus-stream", {
                method: "POST",
                body: JSON.stringify({ action: "end" }),
                headers: { "Content-Type": "application/json" },
            })
        );
        expect(res3.status).toBe(400);
        const foreign=await POST(new NextRequest("http://localhost:3000/api/tavus-stream", {
            method:"POST",body:JSON.stringify({action:"end",conversation_id:"foreign"})
        }));
        expect(foreign.status).toBe(404);
        expect(calledUrls).toEqual([]);
    });

    it("/api/tavus-stream preserves active sessions on invalid requests and capacity errors", async () => {
        vi.resetModules();
        vi.doMock("../src/utils/auth", () => ({
            getVerifiedSession: vi.fn(async () => ({ identifier: "user@example.com",role:"user" })),
        }));

        const called: Array<{ url: string; method: string }> = [];
        globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
            const urlStr = String(url);
            const method = init?.method || "GET";
            called.push({ url: urlStr, method });

            if (urlStr === "https://tavusapi.com/v2/conversations" && method === "POST") {
                return new Response("Invalid pal_id provided", { status: 400 });
            }
            return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }) as unknown as typeof fetch;

        const { POST } = await import("../src/app/api/tavus-stream/route");
        const resBad = await POST(
            new NextRequest("http://localhost:3000/api/tavus-stream", {
                method: "POST",
                body: JSON.stringify({ action: "create", replica_id: "r67d1c9cac37" }),
                headers: { "Content-Type": "application/json" },
            })
        );
        expect(resBad.status).toBe(500);
        expect(called.filter((c) => c.method === "GET")).toHaveLength(0); // never wiped active sessions

        // Now verify max concurrent conversations never triggers global cleanup
        called.length = 0;
        let createAttempt = 0;
        globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
            const urlStr = String(url);
            const method = init?.method || "GET";
            called.push({ url: urlStr, method });

            if (urlStr === "https://tavusapi.com/v2/conversations" && method === "POST") {
                createAttempt += 1;
                if (createAttempt === 1) {
                    return new Response("User has reached maximum concurrent conversations", { status: 400 });
                }
                return new Response(
                    JSON.stringify({ conversation_id: "conv_new", conversation_url: "https://tavus.daily.co/conv_new" }),
                    { status: 200 }
                );
            }
            if (urlStr === "https://tavusapi.com/v2/conversations" && method === "GET") {
                return new Response(JSON.stringify({ data: [{ conversation_id: "conv_stale", status: "active" }] }), { status: 200 });
            }
            return new Response(JSON.stringify({}), { status: 200 });
        }) as unknown as typeof fetch;

        const resRetry = await POST(
            new NextRequest("http://localhost:3000/api/tavus-stream", {
                method: "POST",
                body: JSON.stringify({ action: "create", replica_id: "r67d1c9cac37" }),
                headers: { "Content-Type": "application/json" },
            })
        );
        expect(resRetry.status).toBe(429);
        expect(createAttempt).toBe(1);
        expect(called).toEqual([{url:"https://tavusapi.com/v2/conversations",method:"POST"}]);
    });
});
