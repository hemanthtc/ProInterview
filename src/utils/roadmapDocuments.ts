// Roadmap adapter only. Keep the document editor and its export pipeline independent.
async function request(url: string, body?: object) {
    const result = await fetch(url, body ? {
        method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(body)
    } : {cache:"no-store"});
    if (!result.ok) {
        if (result.status === 401) throw new Error("Sign in again, then retry. Completed files are saved.");
        throw new Error("Could not complete this stage (" + result.status + "). Retry to resume.");
    }
    return result.json();
}

type Folder = {id:string; name:string; type:string; parentId:string|null; description:string};
export async function stageDocuments(id:string, title:string, index:number, phase:string) {
    const folder = async (label:string, parentId:string|null, marker:string): Promise<Folder> => {
        const folders:Folder[] = await request("/api/synthetic/folders");
        const siblings=folders.filter(f=>f.type==="document" && (f.parentId||null)===parentId);
        const match=siblings.find(f=>f.description===marker);
        if(match) return match;
        let name=label.trim().slice(0,120);
        for(let n=2;siblings.some(f=>f.name.toLowerCase()===name.toLowerCase());n++){
            name=label.trim().slice(0,108)+" ("+n+")";
        }
        const created=await request("/api/synthetic/folders",{name,type:"document",parentId,description:marker});
        if(!created.id) throw new Error("Folder creation was not confirmed.");
        return created;
    };
    const root=await folder(title,null,"Roadmap: "+id);
    const subtitle=phase.replace(/^(stage|phase)\s*\d+\s*[-:–—.]*\s*/i,"").trim();
    const stage=await folder("Stage "+(index+1)+(subtitle?" - "+subtitle:""),root.id,"Roadmap: "+id+" / "+index);
    const url="/api/synthetic/files";
    const list=async()=>await request(url+"?scope=my&folderId="+encodeURIComponent(stage.id)) as
        {topic:string;id:string;folderId:string;isOwner:boolean;contentType:string}[];
    const normalize=(x:string)=>x.trim().toLowerCase();
    const files=await list();
    const contains=(topic:string)=>files.some(f=>f.isOwner && f.folderId===stage.id && f.contentType==="document" && normalize(f.topic)===normalize(topic));
    return {
        path:root.name+" → "+stage.name, contains,
        async save(topic:string,content:string){
            if(!content.trim()) throw new Error("Empty document. Retry to resume.");
            const name=topic.replace(/[\\/:*?"<>|]/g,"-").slice(0,180);
            const saved=await request(url,{title:topic,topic,filename:name,fileType:"markdown",
                format:"markdown",contentType:"document",language:"Markdown",visibility:"private",
                folderId:stage.id,textContent:content,data:[{section:"content",title:topic,content}]});
            if(!saved.id || !saved.isOwner || saved.folderId!==stage.id || saved.visibility!=="private") throw new Error("File save was not confirmed.");
            files.push(saved);
        },
        async verify(topics:string[]){
            const confirmed=await list();
            if(!topics.every(topic=>confirmed.some(f=>f.id && f.isOwner && f.folderId===stage.id && normalize(f.topic)===normalize(topic))))
                throw new Error("Incomplete stage. Retry to resume.");
        }
    };
}
