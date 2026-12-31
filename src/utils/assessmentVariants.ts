import {randomInt,randomUUID} from "node:crypto";
import type { CodingProblem } from "@/data/codingProblems";

type Level = CodingProblem["difficulty"];
// Generate the prompt and expected output together. Never execute model-generated reference code.
export function variant(level: Level, target: string, offset: number): CodingProblem {
    const k=randomInt(3,12)+offset*10;
    const threshold=randomInt(20,80);
    const rules = {
        easy:[
            ["Threshold count","Count values at least "+threshold, (a:number[])=>a.filter(n=>n>=threshold).length],
            ["Overflow","Sum the excess above "+threshold+" for each value, ignoring smaller values", (a:number[])=>a.reduce((s,n)=>s+Math.max(0,n-threshold),0)]
        ],
        medium:[
            ["Peak window","Return the largest sum over exactly "+k+" consecutive values",(a:number[])=>Math.max(...a.slice(k-1).map((_,i)=>a.slice(i,i+k).reduce((s,n)=>s+n,0)))],
            ["Threshold streak","Find the longest consecutive run of values at least "+threshold+" (0 if none)",(a:number[])=>{
                let run=0,best=0;
                for(const n of a){run=n>=threshold?run+1:0; best=Math.max(run,best)}
                return best;
            }]
        ],
        hard:[
            ["Balanced intervals","Count nonempty contiguous intervals whose sum is divisible by "+k,(a:number[])=>{
                const counts=new Map([[0,1]]);let sum=0,total=0;
                for(const n of a){sum=(sum+n)%k;const count=counts.get(sum)||0;total+=count;counts.set(sum,count+1)}
                return total;
            }],
            ["Distinct pairs","Count index pairs i < j where the absolute difference between the two values is "+k,(a:number[])=>{
                const seen=new Map<number,number>();let total=0;
                for(const n of a){total+=(seen.get(n-k)||0)+(seen.get(n+k)||0);seen.set(n,(seen.get(n)||0)+1)}
                return total;
            }]
        ]
    } as const;
    const [title,task,solve]=rules[level][offset%2];
    const sample=(a:number[])=>({input:a.join(" "),expected:String(solve(a))});
    const values=(size:number)=>Array.from({length:size},()=>randomInt(0,101));
    return {
        id:"variant-"+randomUUID(),title,difficulty:level,domain:"assessment",source:"codechef",sourceLabel:"Generated practice",
        ioMode:"stdio",prompt:target+" practice. "+task+". Read one space-separated line of integers from stdin. Print only the integer result.",
        constraints:k+" to 10000 values, each from 0 to 100.",topics:["Arrays",title],
        starterCode:{javascript:'const values = require("fs").readFileSync(0,"utf8").trim().split(/\\s+/).map(Number);\n',python:"values = list(map(int, input().split()))\n"},
        publicTests:[sample(values(k+2))],hiddenTests:[sample(Array(k).fill(0)),sample(Array(k+2).fill(threshold)),sample(values(120)),sample(values(500))]
    };
}
