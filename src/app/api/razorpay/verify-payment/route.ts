import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/utils/db";
import User from "@/models/User";
import Razorpay from "razorpay";
import crypto from "crypto";
import { getVerifiedSession } from "@/utils/auth";

export async function POST(req: NextRequest) {
    try {
        const session = await getVerifiedSession(req);
        if (!session || session.role !== "user") {
            return NextResponse.json({ error: "Unauthorized access: Please sign in." }, { status: 401 });
        }

        await connectDB();

        const {
            razorpay_payment_id,
            razorpay_order_id,
            razorpay_signature,
            planName,
            billingCycle,   // "monthly" | "yearly"
            userIdentifier,
        } = await req.json();

        const targetIdentifier = session.identifier;

        if (
            !/^pay_[a-zA-Z0-9]+$/.test(razorpay_payment_id) ||
            !/^order_[a-zA-Z0-9]+$/.test(razorpay_order_id) ||
            !razorpay_signature ||
            !["Pro Plan","Elite Plan","Enterprise Plan"].includes(planName) ||
            !["monthly","yearly"].includes(billingCycle) ||
            !targetIdentifier
        ) {
            return NextResponse.json(
                { error: "Payment verification details and user identifier are required." },
                { status: 400 }
            );
        }

        const keySecret = process.env.RAZORPAY_KEY_SECRET;

        const keyId = process.env.RAZORPAY_KEY_ID;
        if (!keySecret || !keyId) {
            console.error("Razorpay Environment variable RAZORPAY_KEY_SECRET is missing.");
            return NextResponse.json(
                { error: "Razorpay credentials are not configured on the server." },
                { status: 500 }
            );
        }

        // Verify the payment signature
        const expectedSignature = crypto
            .createHmac("sha256", keySecret)
            .update(`${razorpay_order_id}|${razorpay_payment_id}`)
            .digest("hex");

        if (expectedSignature !== razorpay_signature) {
            return NextResponse.json(
                { error: "Invalid payment signature. Verification failed." },
                { status: 400 }
            );
        }

        // Signature is valid. Find and update the user's plan + billing cycle.
        const finalPlanName = planName === "Enterprise Plan" ? "Elite Plan" : planName;
        const finalCycle: "monthly" | "yearly" | null =
            billingCycle === "yearly" ? "yearly" : billingCycle === "monthly" ? "monthly" : null;

        const provider = new Razorpay({key_id:keyId,key_secret:keySecret});
        const [order,payment,account] = await Promise.all([
            provider.orders.fetch(razorpay_order_id), provider.payments.fetch(razorpay_payment_id),
            User.findOne({identifier:targetIdentifier})
        ]);
        const notes = order.notes as Record<string,unknown> | undefined;
        if (!account || !notes || notes.accountId !== String(account._id) || notes.userIdentifier !== targetIdentifier ||
            notes.planName !== finalPlanName || notes.billingCycle !== finalCycle ||
            payment.order_id !== order.id || order.status !== "paid" || payment.status !== "captured" ||
            payment.currency !== "INR" || order.currency !== "INR" || Number(payment.amount)!==Number(order.amount) ||
            Number(payment.amount_refunded)>0) {
            return NextResponse.json({error:"Payment does not match this account and plan."},{status:409});
        }
        const now = new Date(Number(payment.created_at)*1000);
        let expiresAt: Date | null = null;
        if (finalPlanName !== "Free Tier") {
            expiresAt = new Date(now);
            if (finalCycle === "yearly") {
                expiresAt.setFullYear(expiresAt.getFullYear() + 1);
            } else {
                expiresAt.setDate(expiresAt.getDate() + 30);
            }
        }

        const user = await User.findOneAndUpdate(
            { _id: account._id, paidOrders: {$ne:order.id},
              $or:[{subscriptionStartedAt:null},{subscriptionStartedAt:{$lte:now}}] },
            { $addToSet:{paidOrders:order.id}, $set:{
                subscriptionPlan: finalPlanName, 
                billingCycle: finalCycle,
                subscriptionStartedAt: finalPlanName === "Free Tier" ? null : now,
                subscriptionExpiresAt: expiresAt }
            },
            { returnDocument: 'after' }
        );

        if (!user) {
            return NextResponse.json({ error: "Order already processed or superseded." }, { status: 409 });
        }

        return NextResponse.json({
            success: true,
            message: "Payment verified successfully.",
            subscriptionPlan: user.subscriptionPlan,
            billingCycle: user.billingCycle,
            subscriptionStartedAt: user.subscriptionStartedAt,
            subscriptionExpiresAt: user.subscriptionExpiresAt,
        });
    } catch (error: any) {
        console.error("Razorpay verification error:", error);
        return NextResponse.json(
            { error: "Payment verification failed." },
            { status: 500 }
        );
    }
}
