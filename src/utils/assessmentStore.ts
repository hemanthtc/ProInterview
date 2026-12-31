import mongoose from "mongoose";
import connectDB from "@/utils/db";
import type {CodingProblem} from "@/data/codingProblems";

export async function attempts() {
    await connectDB();
    const db=mongoose.connection.collection("assessment_variants");
    await db.createIndex({expiresAt:1},{expireAfterSeconds:0});
    return db;
}
export async function lookupVariant(id:string,owner:string): Promise<CodingProblem|undefined> {
    const record=await (await attempts()).findOne({owner,"problem.id":id,expiresAt:{$gt:new Date()}});
    return record?.problem;
}
