import {it, expect, vi, afterEach} from "vitest";
import {placementSet} from "../src/utils/placementSet";
import {variant} from "../src/utils/assessmentVariants";
import {stageDocuments} from "../src/utils/roadmapDocuments";
import {onCampusMCQs,onCampusCodingQuestions} from "../src/data/onCampusMockTestData";
import {offCampusMCQs,offCampusCodingQuestions} from "../src/data/offCampusMockTestData";

afterEach(()=>vi.unstubAllGlobals());

it("keeps both campus banks playable when generation fails and preserves correct answers",()=>{
    for(const [bank,tasks] of [[onCampusMCQs,onCampusCodingQuestions],[offCampusMCQs,offCampusCodingQuestions]] as const){
        const set = placementSet(bank,tasks,null);
        expect(set.mcqs).toHaveLength(25);
        expect(set.coding).toHaveLength(3);
        expect(set.fallback).toBe(true);
        for(const item of set.mcqs){
            const original = bank.find(q=>q.question===item.question)!;
            expect(item.options[item.correctAnswer]).toBe(original.options[original.correctAnswer]);
        }
    }
});

it("computes generated answers for the exact threshold in each prompt",()=>{
    const a = variant("easy","Backend at Example",0);
    expect(a.id).not.toBe(variant("easy","Backend at Example",0).id);
    const threshold=Number(a.prompt.match(/at least (\d+)/)?.[1]);
    expect(threshold).toBeGreaterThan(0);
    for(const t of [...a.publicTests,...a.hiddenTests]){
        expect(t.expected).toBe(String(t.input.split(" ").filter(n=>Number(n)>=threshold).length));
    }
});

it("resumes the right private stage without overwriting another roadmap or repeating files",async()=>{
    const folders:Record<string,unknown>[]=[];
    const files:Record<string,unknown>[]=[];
    vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{
        const list=url.includes("/folders")?folders:files;
        if(!init.body)return Response.json(list);
        const value={...JSON.parse(String(init.body)),isOwner:true,id:String(list.length+1)};
        list.push(value);
        return Response.json(value);
    });
    const stage=await stageDocuments("a","Backend",11,"Phase 12: Caching");
    expect(stage.path).toBe("Backend → Stage 12 - Caching");
    await stage.save("Redis","Study notes");
    expect(files[0]).toMatchObject({folderId:"2",visibility:"private",contentType:"document",textContent:"Study notes"});
    await expect(stage.verify(["Redis","TTL"])).rejects.toThrow();
    const resumed=await stageDocuments("a","Backend",11,"Caching");
    expect(resumed.contains("Redis")).toBe(true);
    await resumed.save("TTL","Expiration");
    await resumed.verify(["Redis","TTL"]);
    expect(folders).toHaveLength(2);
    expect((await stageDocuments("b","Backend",11,"Caching")).contains("Redis")).toBe(false);
    expect(folders).toHaveLength(4);
});
