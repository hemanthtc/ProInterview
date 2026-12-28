import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import {
    dmSlug,
    sanitizeChatBody,
    sanitizeDisplayName,
    presencePublicId,
    isDmSlug,
    isDefaultChannelSlug,
} from "../src/utils/community";
import {
    memCanAccessRoom,
    memResetForTests,
    memSeedChannels,
    memTouchPresence,
    memResolvePublicId,
    memUpsertDm,
    memPostMessage,
    memGetMessages,
} from "../src/utils/communityStore";
import { DEFAULT_COMMUNITY_CHANNELS } from "../src/utils/community";

describe("community helpers", () => {
    it("sanitizes and truncates chat bodies", () => {
        expect(sanitizeChatBody("  hello   world  ")).toBe("hello world");
        expect(sanitizeChatBody("x".repeat(3000)).length).toBe(2000);
        expect(sanitizeChatBody("   ")).toBe("");
        expect(sanitizeChatBody('<script>alert(1)</script>hi')).toBe("alert(1)hi");
    });

    it("sanitizes display names", () => {
        expect(sanitizeDisplayName("  Ada  ")).toBe("Ada");
        expect(sanitizeDisplayName("<b>Ada</b>")).toBe("Ada");
        expect(sanitizeDisplayName("   ")).toBe("Student");
    });

    it("builds stable DM slugs regardless of order", () => {
        expect(dmSlug("b@x.com", "a@x.com")).toBe(dmSlug("a@x.com", "b@x.com"));
        expect(dmSlug("A@X.com", "b@x.com")).toContain("dm_");
        expect(isDmSlug(dmSlug("a@x.com", "b@x.com"))).toBe(true);
        expect(isDefaultChannelSlug("general")).toBe(true);
        expect(isDefaultChannelSlug("dm_a__b")).toBe(false);
    });

    it("hashes presence ids stably without exposing emails", () => {
        const a = presencePublicId("Ada@X.com");
        const b = presencePublicId("ada@x.com");
        expect(a).toBe(b);
        expect(a).toHaveLength(16);
        expect(a.includes("@")).toBe(false);
    });
});

describe("community memory authz", () => {
    beforeEach(() => {
        memResetForTests();
        memSeedChannels([...DEFAULT_COMMUNITY_CHANNELS]);
    });

    it("allows default channels and denies unknown DMs", () => {
        expect(memCanAccessRoom("general", "a@x.com")).toBe(true);
        expect(memCanAccessRoom("dm_a@x.com__b@x.com", "a@x.com")).toBe(false);
    });

    it("allows DM members only after upsert", () => {
        const slug = dmSlug("a@x.com", "b@x.com");
        memUpsertDm(slug, "DM", ["a@x.com", "b@x.com"], "a@x.com");
        expect(memCanAccessRoom(slug, "a@x.com")).toBe(true);
        expect(memCanAccessRoom(slug, "b@x.com")).toBe(true);
        expect(memCanAccessRoom(slug, "c@x.com")).toBe(false);
    });

    it("resolves opaque public ids from presence", () => {
        const id = "student@example.com";
        const publicId = presencePublicId(id);
        memTouchPresence({ identifier: id, displayName: "Student", lastSeen: Date.now() }, publicId);
        expect(memResolvePublicId(publicId)).toBe(id);
        expect(memResolvePublicId("deadbeefdeadbeef")).toBeUndefined();
    });

    it("stores messages only for accessible rooms in helpers", () => {
        const slug = dmSlug("a@x.com", "b@x.com");
        memUpsertDm(slug, "DM", ["a@x.com", "b@x.com"], "a@x.com");
        memPostMessage({ roomSlug: slug, senderId: "a@x.com", senderName: "A", body: "secret" });
        expect(memGetMessages(slug)).toHaveLength(1);
        expect(memCanAccessRoom(slug, "c@x.com")).toBe(false);
    });
});

describe("community presence API", () => {
    beforeEach(() => {
        memResetForTests();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.doUnmock("../src/utils/auth");
        vi.doUnmock("../src/utils/db");
        vi.doUnmock("../src/models/User");
        vi.doUnmock("../src/models/CommunityPresence");
    });

    it("returns online members, count, and othersCount from MongoDB without leaking emails", async () => {
        vi.resetModules();
        const meId = presencePublicId("alice@example.com");
        const peerId = presencePublicId("bob@example.com");

        vi.doMock("../src/utils/auth", () => ({
            getVerifiedSession: vi.fn(async () => ({ identifier: "alice@example.com" })),
        }));
        vi.doMock("../src/utils/db", () => ({ default: vi.fn(async () => {}) }));
        vi.doMock("../src/models/User", () => ({
            default: {
                findOne: () => ({ select: () => ({ lean: async () => ({ displayName: "Alice" }) }) }),
            },
        }));
        vi.doMock("../src/models/CommunityPresence", () => ({
            default: {
                findOneAndUpdate: vi.fn(async () => ({})),
                find: () => ({
                    select: () => ({
                        sort: () => ({
                            lean: async () => [
                                { publicId: meId, displayName: "Alice", roomSlug: "general" },
                                { publicId: peerId, displayName: "Bob", roomSlug: "general" },
                            ],
                        }),
                    }),
                }),
            },
        }));

        const { GET } = await import("../src/app/api/community/presence/route");
        const res = await GET(new NextRequest("http://localhost:3000/api/community/presence"));
        expect(res.status).toBe(200);
        const data = await res.json();

        expect(data.count).toBe(2);
        expect(data.othersCount).toBe(1);
        expect(data.me).toEqual({ publicId: meId, displayName: "Alice" });
        expect(data.online).toHaveLength(2);
        expect(data.online.find((u: { publicId: string }) => u.publicId === meId)?.isSelf).toBe(true);
        expect(data.online.find((u: { publicId: string }) => u.publicId === peerId)?.isSelf).toBe(false);
        expect(JSON.stringify(data)).not.toContain("alice@example.com");
        expect(JSON.stringify(data)).not.toContain("bob@example.com");
    });

    it("falls back cleanly to in-memory presence when MongoDB is unavailable", async () => {
        vi.resetModules();
        const bobPublicId = presencePublicId("bob@example.com");
        memTouchPresence({ identifier: "bob@example.com", displayName: "Bob", lastSeen: Date.now() }, bobPublicId);

        vi.doMock("../src/utils/auth", () => ({
            getVerifiedSession: vi.fn(async () => ({ identifier: "alice@example.com" })),
        }));
        vi.doMock("../src/utils/db", () => ({
            default: vi.fn(async () => {
                throw new Error("DB offline");
            }),
        }));
        vi.doMock("../src/models/User", () => ({ default: {} }));
        vi.doMock("../src/models/CommunityPresence", () => ({ default: {} }));

        const { GET } = await import("../src/app/api/community/presence/route");
        const res = await GET(new NextRequest("http://localhost:3000/api/community/presence"));
        expect(res.status).toBe(200);
        const data = await res.json();

        expect(data.count).toBe(2);
        expect(data.othersCount).toBe(1);
        expect(data.online.some((u: { displayName: string }) => u.displayName === "Bob")).toBe(true);
    });

    it("removes user immediately from MongoDB and memory store on offline beacon", async () => {
        vi.resetModules();
        const alicePublicId = presencePublicId("alice@example.com");
        memTouchPresence({ identifier: "alice@example.com", displayName: "Alice", lastSeen: Date.now() }, alicePublicId);
        const deleteOneMock = vi.fn(async () => ({ deletedCount: 1 }));

        vi.doMock("../src/utils/auth", () => ({
            getVerifiedSession: vi.fn(async () => ({ identifier: "alice@example.com" })),
        }));
        vi.doMock("../src/utils/db", () => ({ default: vi.fn(async () => {}) }));
        vi.doMock("../src/models/User", () => ({ default: {} }));
        vi.doMock("../src/models/CommunityPresence", () => ({
            default: { deleteOne: deleteOneMock },
        }));

        const { POST } = await import("../src/app/api/community/presence/route");
        const res = await POST(
            new NextRequest("http://localhost:3000/api/community/presence", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ offline: true }),
            })
        );
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data).toEqual({ ok: true, offline: true });
        expect(deleteOneMock).toHaveBeenCalledWith({ identifier: "alice@example.com" });
    });
});
