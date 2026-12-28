import { NextRequest, NextResponse } from "next/server";
import { getVerifiedSession } from "@/utils/auth";
import { presencePublicId, sanitizeDisplayName } from "@/utils/community";
import { memOnline, memRemovePresence, memTouchPresence } from "@/utils/communityStore";
import connectDB from "@/utils/db";
import User from "@/models/User";
import CommunityPresence from "@/models/CommunityPresence";

// 20s window gives 3 missed 6s polls before expiring sudden drops (Wi-Fi/app kill)
const ONLINE_WINDOW_MS = 20_000;

type OnlineEntry = {
    publicId: string;
    displayName: string;
    roomSlug: string | null;
    isSelf: boolean;
};

async function resolveDisplayName(identifier: string): Promise<string> {
    const fallback = sanitizeDisplayName(identifier.split("@")[0] || "Student");
    try {
        await connectDB();
        const user = await User.findOne({ identifier }).select("displayName").lean();
        if (user?.displayName) return sanitizeDisplayName(user.displayName, fallback);
    } catch {
        /* ignore */
    }
    return fallback;
}

async function touchMongoPresence(input: {
    identifier: string;
    publicId: string;
    displayName: string;
    roomSlug?: string;
}): Promise<boolean> {
    try {
        await connectDB();
        await CommunityPresence.findOneAndUpdate(
            { identifier: input.identifier.toLowerCase() },
            {
                $set: {
                    identifier: input.identifier.toLowerCase(),
                    publicId: input.publicId,
                    displayName: input.displayName,
                    ...(input.roomSlug ? { roomSlug: input.roomSlug } : {}),
                    lastSeen: new Date(),
                },
            },
            { upsert: true, new: false }
        );
        return true;
    } catch {
        return false;
    }
}

async function listOnlineUsers(mePublicId: string): Promise<OnlineEntry[]> {
    // Primary: MongoDB-backed presence so all serverless containers (e.g. AWS Amplify) see the same online list
    try {
        await connectDB();
        const cutoff = new Date(Date.now() - ONLINE_WINDOW_MS);
        const docs = await CommunityPresence.find({ lastSeen: { $gte: cutoff } })
            .select("publicId displayName roomSlug -_id")
            .sort({ displayName: 1 })
            .lean();

        if (Array.isArray(docs) && docs.length > 0) {
            return docs.map((p) => {
                // Keep opaque publicId -> identifier lookup warm in current instance when available
                return {
                    publicId: p.publicId,
                    displayName: p.displayName,
                    roomSlug: p.roomSlug || null,
                    isSelf: p.publicId === mePublicId,
                };
            });
        }
    } catch {
        /* fall back to in-memory store */
    }

    // Fallback: in-memory presence store (local demos / when MongoDB is unavailable)
    return memOnline(ONLINE_WINDOW_MS).map((p) => {
        const publicId = presencePublicId(p.identifier);
        return {
            publicId,
            displayName: p.displayName,
            roomSlug: p.roomSlug || null,
            isSelf: publicId === mePublicId,
        };
    });
}

/** Heartbeat + list of students currently online in community (auth required, no emails). */
export async function GET(req: NextRequest) {
    try {
        const session = await getVerifiedSession(req);
        if (!session) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        const displayName = await resolveDisplayName(session.identifier);
        const mePublicId = presencePublicId(session.identifier);
        memTouchPresence(
            {
                identifier: session.identifier,
                displayName,
                lastSeen: Date.now(),
            },
            mePublicId
        );
        await touchMongoPresence({
            identifier: session.identifier,
            publicId: mePublicId,
            displayName,
        });

        const online = await listOnlineUsers(mePublicId);
        const othersCount = online.filter((u) => !u.isSelf).length;

        return NextResponse.json({
            me: { publicId: mePublicId, displayName },
            online,
            count: online.length,
            othersCount,
        });
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : "Failed to load presence";
        return NextResponse.json({ error: message }, { status: 500 });
    }
}

export async function POST(req: NextRequest) {
    try {
        const session = await getVerifiedSession(req);
        if (!session) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        const { roomSlug, offline } = await req.json().catch(() => ({}));
        if (offline === true) {
            memRemovePresence(session.identifier);
            try {
                await connectDB();
                await CommunityPresence.deleteOne({ identifier: session.identifier.toLowerCase() });
            } catch {
                /* ignore DB errors on leave */
            }
            return NextResponse.json({ ok: true, offline: true });
        }

        // Ignore client-supplied displayName — always resolve server-side to prevent spoofing.
        const displayName = await resolveDisplayName(session.identifier);
        const publicId = presencePublicId(session.identifier);
        const cleanRoomSlug = typeof roomSlug === "string" ? roomSlug : undefined;

        memTouchPresence(
            {
                identifier: session.identifier,
                displayName,
                lastSeen: Date.now(),
                roomSlug: cleanRoomSlug,
            },
            publicId
        );
        await touchMongoPresence({
            identifier: session.identifier,
            publicId,
            displayName,
            roomSlug: cleanRoomSlug,
        });

        return NextResponse.json({ ok: true, publicId, displayName });
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : "Failed to update presence";
        return NextResponse.json({ error: message }, { status: 500 });
    }
}
