import { NextResponse } from "next/server";
import { randomInt } from "node:crypto";
import { z } from "zod";
import { getVerifiedSession } from "@/utils/auth";
import { assessmentTargets, enforceRateLimit } from "@/utils/http";
import { variant } from "@/utils/assessmentVariants";
import { attempts } from "@/utils/assessmentStore";
import { CODING_PROBLEMS, getProblemPublic } from "@/data/codingProblems";

export async function POST(req:Request) {
    const session=await getVerifiedSession(req);
    if(!session) return NextResponse.json({error:"Sign in to prepare an assessment."},{status:401});
    const blocked=enforceRateLimit("assessment:"+session.identifier,{limit:12,windowMs:900000},"assessments");
    if(blocked) return blocked;
    const parsed=assessmentTargets.extend({level:z.enum(["mixed","easy","medium","hard"])}).safeParse(await req.json().catch(()=>null));
    if(!parsed.success) return NextResponse.json({error:"Check your selections."},{status:400});
    const {roles,companies,level}=parsed.data;
    const context=roles.join(", ")+" at "+companies.join(", ");
    const levels=level==="mixed" ? ["easy","medium","hard"] as const : [level,level,level] as const;
    const pool=CODING_PROBLEMS.filter(p=>p.difficulty===levels[0]);
    const relevant=pool.filter(p=>[p.domain,...p.topics].some(topic=>roles.join(" ").toLowerCase().includes(topic.toLowerCase())));
    const choices=relevant.length?relevant:pool;
    const first=getProblemPublic(choices[randomInt(choices.length)].id);
    const offset=randomInt(2);
    const generated=[variant(levels[1],context,offset),variant(levels[2],context,1-offset)];
    const owner=session.role+":"+session.identifier;
    await (await attempts()).insertMany(generated.map(problem=>({owner,problem,expiresAt:new Date(Date.now()+90*60000)})));
    return NextResponse.json({problems:[first,...generated.map(({hiddenTests,...rest})=>({...rest,source:"generated",hiddenTestCount:hiddenTests.length}))]});
}
