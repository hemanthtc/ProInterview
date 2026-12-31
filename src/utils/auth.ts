import crypto from "crypto";
import { cookies, headers } from "next/headers";
import type { NextRequest } from "next/server";
import type { AccountType } from "@/types/auth";

function getJwtSecret(): string {
    const secret = process.env.JWT_SECRET?.trim();
    if (!secret) {
        throw new Error(
            "JWT_SECRET is not set. Add a strong secret to your environment (see .env.example)."
        );
    }
    if (secret.length < 32) {
        throw new Error("JWT_SECRET must be at least 32 characters.");
    }
    return secret;
}

export interface SessionPayload {
    identifier: string;
    role: AccountType;
    isOrganization: boolean;
}

/**
 * Creates a signed JWT using native Node.js crypto (HMAC-SHA256).
 */
export function createToken(payload: SessionPayload, isPwa?: boolean): string {
    const JWT_SECRET = getJwtSecret();
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const duration = 7 * 24 * 60 * 60 * 1000;
    const data = Buffer.from(JSON.stringify({ ...payload, nonce: crypto.randomUUID(), exp: Date.now() + duration })).toString("base64url");
    const signature = crypto.createHmac("sha256", JWT_SECRET).update(`${header}.${data}`).digest("base64url");
    return `${header}.${data}.${signature}`;
}

/**
 * Verifies a signed JWT and returns the payload if valid.
 */
export function verifyToken(token: string): SessionPayload | null {
    try {
        if (!token || typeof token !== "string") return null;
        let cleanToken = token.trim().replace(/^["']|["']$/g, "");
        if (cleanToken.includes("%")) {
            try { cleanToken = decodeURIComponent(cleanToken); } catch {}
        }

        const JWT_SECRET = getJwtSecret();
        const parts = cleanToken.split(".");
        if (parts.length !== 3) return null;
        const [header, data, signature] = parts;
        const expectedSignature = crypto.createHmac("sha256", JWT_SECRET).update(`${header}.${data}`).digest("base64url");
        const sigBuffer = Buffer.from(signature);
        const expectedBuffer = Buffer.from(expectedSignature);
        if (sigBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(sigBuffer, expectedBuffer)) {
            return null;
        }

        const payload = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
        if (!Number.isFinite(payload.exp) || Date.now() >= payload.exp || !["user","admin","employee"].includes(payload.role) || typeof payload.identifier !== "string") return null;
        return {
            identifier: payload.identifier,
            role: payload.role,
            isOrganization: !!payload.isOrganization,
        };
    } catch {
        return null;
    }
}

/**
 * Helper to determine whether the secure flag should be set for cookies.
 * Prevents dropping cookies on localhost or HTTP deployments.
 */
export function shouldSetSecureCookie(req?: NextRequest | Request): boolean {
    return process.env.NODE_ENV === "production";
}

const digest = (token: string) => crypto.createHash("sha256").update(token).digest("hex");

async function accounts(role: AccountType) {
    const {default: connectDB} = await import("./db");
    await connectDB();
    const model = role === "admin" ? (await import("@/models/OrgAdmin")).default :
        role === "employee" ? (await import("@/models/OrgEmployee")).default : (await import("@/models/User")).default;
    return model.db.getClient().db(model.db.name).collection<{
        identifier:string; isVerified:boolean; sessions:string[]; isOnline?:boolean;
    }>(model.collection.name);
}

// The client only stores a selector. The matching secret stays in an HttpOnly cookie.
// Separate cookies preserve concurrent tabs without making the selector a bearer credential.
export async function setSessionCookie(payload: SessionPayload, isPwa?: boolean, req?: Request) {
    const token = createToken(payload);
    const selector = digest(token);
    const collection = await accounts(payload.role);
    const saved = await collection.updateOne({identifier:payload.identifier, isVerified:true},
        {$push:{sessions:{$each:[selector],$slice:-10}}});
    if (!saved.matchedCount) throw new Error("No verified account");
    const jar = await cookies();
    const options = {httpOnly:true, secure:shouldSetSecureCookie(req), sameSite:"lax" as const, path:"/", maxAge:604800};
    jar.set("pi_"+selector,token,options);
    jar.set("session",selector,options);
    jar.set("userLoggedIn","true",{...options,httpOnly:false});
    return selector;
}

async function cookieValue(name:string, req?:Request) {
    const raw = req?.headers?.get("cookie");
    if (raw) return raw.split(";").map(s=>s.trim()).find(s=>s.startsWith(name+"="))?.slice(name.length+1);
    try {return (await cookies()).get(name)?.value} catch {return undefined}
}

export async function sessionSelector(req?:Request) {
    const h = req?.headers ?? await headers();
    const explicit = h.get("x-tab-selector");
    if (!explicit && (h.has("authorization") || h.has("x-session-token"))) return null;
    const value = explicit || await cookieValue("session",req);
    return value && /^[0-9a-f]{64}$/.test(value) ? value : null;
}

export async function getVerifiedSession(req?: NextRequest | Request): Promise<SessionPayload | null> {
    const selector = await sessionSelector(req);
    if (!selector) return null;
    const token = await cookieValue("pi_"+selector,req);
    if (!token || digest(token)!==selector) return null;
    const payload = verifyToken(token);
    if (!payload) return null;
    const collection = await accounts(payload.role);
    const found = await collection.findOne({identifier:payload.identifier,isVerified:true,sessions:selector},{projection:{_id:1}});
    return found ? payload : null;
}

export async function clearSessionCookie(req?:Request, response?: import("next/server").NextResponse) {
    const selector = await sessionSelector(req);
    const session = await getVerifiedSession(req);
    if (session && selector) {
        const collection = await accounts(session.role);
        await collection.updateOne({identifier:session.identifier},{$pull:{sessions:selector},
            ...(session.isOrganization ? {$set:{isOnline:false}} : {})});
    }
    const jar = response?.cookies ?? await cookies();
    const options = {httpOnly:true,secure:shouldSetSecureCookie(req),sameSite:"lax" as const,path:"/",maxAge:0};
    if (selector) jar.set("pi_"+selector,"",options);
    if (!selector || selector===await cookieValue("session",req)) {
        jar.set("session","",options);
        jar.set("userLoggedIn","",{...options,httpOnly:false});
    }
}
