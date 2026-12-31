import { z } from "zod";
import type { MCQQuestion, CodingQuestion } from "@/data/offCampusMockTestData";

const text = z.string().trim().min(1).max(6000);
const model = z.object({
    mcqs: z.array(z.object({
        category: text, question: text, explanation: text, codeSnippet: text.nullish(),
        options: z.array(text).length(4).refine(xs => new Set(xs.map(x=>x.toLowerCase())).size === 4),
        correctAnswer: z.number().int().min(0).max(3)
    })).max(30),
    coding: z.array(z.object({
        title: text, description: text, constraints: z.array(text),
        examples: z.array(z.object({input:text,output:text,explanation:text.optional()})).min(1),
        starterTemplates: z.object({javascript:text,python:text,java:text,cpp:text})
    })).max(4)
});
function shuffle<T>(items:T[]) {
    const copy = items.slice();
    for(let i=copy.length-1;i>0;i--){
        const j=Math.floor(Math.random()*(i+1));
        [copy[i],copy[j]]=[copy[j],copy[i]];
    }
    return copy;
}
export function placementSet(bank: MCQQuestion[], tasks: CodingQuestion[], generated: unknown) {
    const parsed=model.safeParse(generated);
    const unique = <T,>(rows:T[], key:(q:T)=>string) =>
        Array.from(new Map(rows.map(q=>[key(q).trim().toLowerCase(),q])).values());
    const ai=parsed.success ? parsed.data : {mcqs:[],coding:[]};
    const mixed = unique([...shuffle(ai.mcqs).slice(0,20), ...shuffle(bank)], q=>q.question);
    const mcqs = mixed.slice(0,25).map((item,i)=>{
        const order=shuffle([0,1,2,3]);
        return {...item,id:i+1,options:order.map(k=>item.options[k]),correctAnswer:order.indexOf(item.correctAnswer)};
    });
    const coding = unique([...shuffle(ai.coding).slice(0,2), ...shuffle(tasks)], q=>q.title)
        .slice(0,3).map((q,i)=>({...q,id:101+i}));
    if(mcqs.length!==25 || coding.length!==3) throw new Error("Insufficient practice questions");
    return {mcqs,coding,fallback:!ai.mcqs.length || !ai.coding.length};
}
