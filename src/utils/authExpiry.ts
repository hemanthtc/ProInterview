import { getStorageItem } from "./storage";
import { clearAllAuthSession, logoutUser, AUTH_STORAGE_KEYS } from "./authClient";

export { clearAllAuthSession, logoutUser, AUTH_STORAGE_KEYS };

let isHandlingExpiry = false;

/**
 * Completely clears local authentication state and cookies,
 * and safely redirects the user to /login?expired=1.
 */
export function handleSessionExpired(customMessage?: string): void {
    if (typeof window === "undefined") return;
    if (isHandlingExpiry) return;
    isHandlingExpiry = true;

    try {
        clearAllAuthSession();

        // 3. Optional message
        if (customMessage) {
            try {
                sessionStorage.setItem("session_expired_message", customMessage);
            } catch {}
        }

        // 4. Clean navigation to login with expired param
        const currentPath = window.location.pathname + window.location.search;
        const redirectParam = currentPath && currentPath !== "/login" && currentPath !== "/" ? `&redirect=${encodeURIComponent(currentPath)}` : "";
        // Full page reload intentionally clears all in-memory client state on auth expiration
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination
        window.location.href = `/login?expired=1${redirectParam}`;
    } finally {
        setTimeout(() => {
            isHandlingExpiry = false;
        }, 3000);
    }
}

/**
 * Retrieves the stored non-secret tab selector.
 */
export function getStoredSessionToken(): string | null {
    return getStorageItem("sessionToken");
}

/**
 * An authenticated fetch wrapper that:
 * 1. Automatically attaches the same-origin tab selector.
 * 2. Ensures cookies are included with requests.
 * 3. Intercepts HTTP 401 (Unauthorized) responses for authenticated users and safely triggers session renewal or clean redirection.
 */
export async function authFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const token = getStoredSessionToken();
    const headers = new Headers(init?.headers || {});

    if (typeof window !== "undefined" && token && /^[a-f0-9]{64}$/.test(token)) {
        const url = new URL(input instanceof Request ? input.url : String(input),window.location.href);
        if (url.origin === window.location.origin && url.pathname.startsWith("/api/")) headers.set("x-tab-selector",token);
    }

    const modifiedInit: RequestInit = {
        credentials: init?.credentials || "same-origin",
        ...init,
        headers,
    };

    try {
        const response = await fetch(input, modifiedInit);

        if (response.status === 401) {
            // Only trigger session expiration if the user actually had an active login
            const wasLoggedIn = getStorageItem("userLoggedIn") === "true";
            if (wasLoggedIn) {
                handleSessionExpired("Your session has expired. Please log in again to continue.");
            }
        }

        return response;
    } catch (error) {
        throw error;
    }
}
