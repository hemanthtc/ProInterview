import { NextRequest, NextResponse } from "next/server";
import { clearSessionCookie } from "@/utils/auth";

export async function POST(req: NextRequest) {
    try {
        const response = NextResponse.json({success:true});
        await clearSessionCookie(req,response);
        return response;
    } catch {
        return NextResponse.json({error:"Sign-out could not be confirmed. Please retry."},{status:503});
    }
}
