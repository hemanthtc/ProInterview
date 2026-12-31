import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/utils/db";
import User from "@/models/User";
import OrgAdmin from "@/models/OrgAdmin";
import OrgEmployee from "@/models/OrgEmployee";
import mongoose from "mongoose";
import bcryptjs from "bcryptjs";
import { verifyOtp } from "@/utils/otp";
import { rateLimit } from "@/utils/rateLimit";
import type { AccountType } from "@/types/auth";

function getModel(accountType: string): mongoose.Model<mongoose.Document> {
    switch (accountType) {
        case "admin":    return OrgAdmin as unknown as mongoose.Model<mongoose.Document>;
        case "employee": return OrgEmployee as unknown as mongoose.Model<mongoose.Document>;
        default:         return User as unknown as mongoose.Model<mongoose.Document>;
    }
}

export async function POST(req: NextRequest) {
    try {
        await connectDB();
        const { identifier, otp, newPassword, accountType = "user" } = await req.json() as {
            identifier?: string;
            otp?: string;
            newPassword?: string;
            accountType?: AccountType;
        };

        if (!identifier || !otp || !newPassword) {
            return NextResponse.json({ error: "Missing required password reset fields." }, { status: 400 });
        }

        if (typeof newPassword !== "string" || Buffer.byteLength(newPassword) > 72 || newPassword.length < 8) {
            return NextResponse.json({ error: "Password must be at least 8 characters." }, { status: 400 });
        }

        if (typeof identifier !== "string" || !["user","admin","employee"].includes(accountType)) {
            return NextResponse.json({error:"Invalid account."},{status:400});
        }
        const rl = rateLimit(`reset:${identifier.toLowerCase()}`, { limit: 8, windowMs: 15 * 60 * 1000 });
        if (!rl.allowed) {
            return NextResponse.json(
                { error: `Too many reset attempts. Try again in ${rl.retryAfterSec}s.` },
                { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
            );
        }

        const Model = getModel(accountType);
        const lookupFilter = { $or: [{ identifier }, { identifier: identifier.toLowerCase() }] };
        const account = await Model.findOne(lookupFilter) as {
            _id: mongoose.Types.ObjectId;
            otpPurpose?: string;
            otpCode?: string;
            otpExpires?: Date;
            password?: string;
            isVerified?: boolean;
            save: () => Promise<unknown>;
        } | null;

        if (!account) {
            return NextResponse.json({ error: "No account found for this credential." }, { status: 404 });
        }

        // Check expiry FIRST (same fix as verify-otp)
        if (typeof otp !== "string" || account.otpPurpose !== "forgot_password" || !account.otpExpires || new Date() > account.otpExpires) {
            return NextResponse.json({ error: "Verification code has expired. Please request a new one." }, { status: 400 });
        }

        const otpValid = await verifyOtp(otp, account.otpCode);
        if (!otpValid) {
            return NextResponse.json({ error: "Invalid verification code for password reset." }, { status: 400 });
        }

        const result = await Model.collection.updateOne({
            _id: account._id, otpCode: account.otpCode, otpPurpose: "forgot_password", otpExpires: { $gt: new Date() }
        }, { $set: { password: await bcryptjs.hash(newPassword, 10), isVerified: true, sessions: [] },
            $unset: { otpPurpose: "", otpCode: "", otpExpires: "" } });
        if (!result.modifiedCount) return NextResponse.json({error:"Request a new code."},{status:400});

        return NextResponse.json({
            success: true,
            message: "Password reset successful. You can now log in with your new password."
        });

    } catch (error: unknown) {
        console.error("Reset password API error:", error);
        const message = error instanceof Error ? error.message : "Internal server error";
        return NextResponse.json({ error: message }, { status: 500 });
    }
}
