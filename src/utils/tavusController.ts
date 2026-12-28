/**
 * Testable client-side helpers for Tavus WebRTC (Daily.co) synchronization.
 * Ensures zero accidental session wipes, proper remote-replica readiness checks,
 * clean turn interruption, and reliable echo delivery without burning API credits in tests.
 */

export interface DailyParticipantLike {
    local?: boolean;
    session_id?: string;
    tracks?: {
        video?: { persistentTrack?: unknown; state?: string };
        audio?: { persistentTrack?: unknown; state?: string };
    };
}

export interface DailyCallLike {
    meetingState?: () => string;
    participants?: () => Record<string, DailyParticipantLike> | null | undefined;
    sendAppMessage: (message: Record<string, unknown>, to?: string) => void;
}

/**
 * Builds the exact payload expected by POST /api/tavus-stream for ending a single session.
 */
export function buildTavusEndPayload(conversationId: string) {
    return {
        action: "end" as const,
        conversation_id: conversationId,
    };
}

/**
 * Returns true only when a non-local Tavus replica participant has actually joined the room
 * (optionally requiring a live video or audio track).
 */
export function hasRemoteTavusReplica(
    participants: Record<string, DailyParticipantLike> | null | undefined,
    requireTrack = false
): boolean {
    if (!participants || typeof participants !== "object") return false;
    return Object.values(participants).some((p) => {
        if (!p || p.local) return false;
        if (!requireTrack) return true;
        return Boolean(p.tracks?.video?.persistentTrack || p.tracks?.audio?.persistentTrack);
    });
}

/**
 * Builds the Tavus conversation.echo app-message payload.
 */
export function buildTavusEchoMessage(conversationId: string, text: string) {
    return {
        message_type: "conversation",
        event_type: "conversation.echo",
        conversation_id: conversationId,
        properties: { text },
    };
}

/**
 * Builds the Tavus conversation.interrupt app-message payload so the replica stops
 * speaking previous text immediately when a new turn or user speech begins.
 */
export function buildTavusInterruptMessage(conversationId: string) {
    return {
        message_type: "conversation",
        event_type: "conversation.interrupt",
        conversation_id: conversationId,
    };
}

/**
 * Waits for the Daily room to be joined AND a real remote Tavus replica to be present,
 * optionally interrupts prior speech, then dispatches conversation.echo with retry.
 */
export async function sendTavusEchoWithWait(options: {
    getCall: () => DailyCallLike | null;
    getConversationId: () => string | null;
    text: string;
    shouldAbort?: () => boolean;
    interruptPrevious?: boolean;
    maxWaitMs?: number;
    pollIntervalMs?: number;
    maxSendRetries?: number;
    retryDelayMs?: number;
}): Promise<{ delivered: boolean; reason?: "aborted" | "not_ready" | "empty_text" | "send_failed" }> {
    const cleanText = options.text.trim();
    if (!cleanText) {
        return { delivered: false, reason: "empty_text" };
    }

    const maxWaitMs = options.maxWaitMs ?? 4500;
    const pollIntervalMs = options.pollIntervalMs ?? 150;
    const maxSendRetries = options.maxSendRetries ?? 4;
    const retryDelayMs = options.retryDelayMs ?? 200;

    const deadline = Date.now() + maxWaitMs;
    while (Date.now() <= deadline) {
        if (options.shouldAbort?.()) {
            return { delivered: false, reason: "aborted" };
        }
        const call = options.getCall();
        const convId = options.getConversationId();
        const joined = call?.meetingState?.() === "joined-meeting";
        const replicaReady = joined && hasRemoteTavusReplica(call?.participants?.());
        if (call && convId && replicaReady) {
            if (options.interruptPrevious) {
                try {
                    call.sendAppMessage(buildTavusInterruptMessage(convId), "*");
                } catch {
                    // Best-effort interrupt before echo
                }
            }

            const echoPayload = buildTavusEchoMessage(convId, cleanText);
            for (let attempt = 0; attempt < maxSendRetries; attempt++) {
                if (options.shouldAbort?.()) {
                    return { delivered: false, reason: "aborted" };
                }
                try {
                    call.sendAppMessage(echoPayload, "*");
                    return { delivered: true };
                } catch {
                    await new Promise((r) => setTimeout(r, retryDelayMs));
                }
            }
            return { delivered: false, reason: "send_failed" };
        }
        await new Promise((r) => setTimeout(r, pollIntervalMs));
    }

    return { delivered: false, reason: "not_ready" };
}
