const scope = `Resolve ambiguous terms from the complete request, including language, time, region and audience. Stay within the requested subject. Begin at its own foundations unless the user specifies a higher level. Explain outside prerequisites briefly where needed. Sequence concepts before their applications. Progress to advanced synthesis within scope. Respect explicit constraints. Do not assume a software topic, country or viewpoint. Distinguish established facts, credible competing interpretations and uncertainty in proportion to evidence.`

function check(value) {
  if (typeof value !== 'string' || !value.trim()) throw Error('Incomplete chapter research')
  return value.trim()
}

export function plan(fields, count) {
  if (!Array.isArray(fields) || fields.length !== count) throw Error('Incomplete outline. Expected '+count+' sections.')
  const titles = new Set()
  return fields.map((f,index)=>{
    const label = check(f.label).replace(/^\d+[.)-]\s*/, '')
    const key = check(label).toLowerCase()
    if (titles.has(key)) throw Error('Repeated section: '+label)
    titles.add(key)
    const name = 'section_'+(index+1)
    return {id:name,name,label,type:'section',isActive:true,description:check(f.description),
      rules:check(f.rules),search:f.search===true}
  })
}

function sources(items=[]) {
  return items.map(({uri})=>uri).filter(url=>typeof url==='string' && /^https:\/\/[^\s<>]+$/.test(url))
}
function references(urls) {
  return urls.length ? '\n\n### Web sources returned\n'+urls.map(url=>'- '+url).join('\n') : ''
}
export function report(fields) {
  return fields.map((f,i)=>'## '+(i+1)+'. '+f.label+'\n\n'+f.description+'\n\n'+f.rules+
    '\n\n'+(f.notes||'Research pending')+references(f.urls||[])).join('\n\n')
}

async function request(topic,key,prompt,section='',search=false,json=false,temperature=.25) {
  const response=await fetch('/api/synthetic-data/gemini',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({topic,section,stage:json?"outline":"content",search,prompt,jsonMode:json,temperature,apiKey:key==='__INTEGRATED__'?undefined:key})})
  const result=await response.json()
  if(!response.ok) throw Error(result.error?.message||result.error||'Generation failed')
  const urls=sources(result.sources)
  if((search||result.searchRequired)&&!urls.length) throw Error('Web evidence unavailable. Retry to continue.')
  return {text:check(result.text),urls}
}

export async function research(topic,key,count,parse,progress,previous=[]) {
  let fields=previous.length===count && previous.every(f=>f.origin===topic) ? previous.slice() : []
  if(!fields.length){
    const {text}=await request(topic,key,scope+'\nDesign exactly '+count+' distinct sections for '+JSON.stringify(topic)+
      '. Plan only, no time-sensitive claims. Return JSON {"fields":[{"label":"title without number","description":"learning goal and specific subtopics","rules":"planned examples and outcome","search":false}]}. Set search true for changing, disputed, version-specific, precise historical or high-stakes facts.', '',false,true)
    fields=plan(parse(text)?.fields,count).map(f=>({...f,origin:topic}))
  }
  progress(fields.slice())
  for(let i=0;i<count;i++){
    const f=fields[i]
    if(f.notes) continue
    const section=f.label+' '+f.description
    const {text,urls}=await request(topic,key,scope+'\nResearch this section of '+topic+': '+section+' '+f.rules+
      '. Write a concise factual briefing, prerequisite, key findings, example and learning outcome. Use authoritative primary sources for changing facts and include effective dates. No invented links. No section title.',section,f.search)
    fields[i]={...f,notes:text,urls}
    progress(fields.slice())
  }
  return {fields,researchNotes:report(fields)}
}

export function validate(text) {
  const body=check(text)
  checkArithmetic(body)
  if(body.length<250 || body.split(/^\s*```/gm).length%2===0 || body.includes('%%%')) throw Error('Short or malformed chapter. Resume to retry.')
  return body
}

export async function chapter(topic,key,f,prior,temp) {
  const context=prior.map(p=>[p.title,p.content.slice(-650)])
  const prompt=scope+'\nSubject: '+topic+'\nCurrent chapter: '+JSON.stringify(f)+'\nEarlier endings for continuity: '+JSON.stringify(context)+
    '\nWrite only this chapter in detailed Markdown. Cover every planned point, define terms before use and explain why each step works. Adapt depth to complexity. Use concrete examples and interpretations. For quantitative material show derivation, units, substitution and an independent check. For programming give runnable examples, consistent paths, commands and expected output. For history separate evidence from interpretation. Choose relevant approaches only. Verify changing facts with primary sources and effective dates. Omit unsupported specifics. No fabricated references. Use ### subheadings, valid Markdown tables, fenced code and fenced text diagrams. End with a concise synthesis. Do not repeat the chapter title.'
  const {text,urls}=await request(topic,key,prompt,f.label+' '+f.description,f.search||!!f.urls?.length,false,temp)
  return [{section:f.name,title:f.label,content:validate(text)+references([...new Set([...(f.urls||[]),...urls])])}]
}

export function validateRows(records, prior, fields, expected) {
  if (!Array.isArray(records) || records.length!==expected) throw Error('Unexpected batch size. Resume to retry.')
  for (const {type,name} of fields) {
    const seen=new Set(type==='id'?prior.map(row=>String(row[name])):[])
    for(const row of records){
      if(!row || !Object.hasOwn(row,name)) throw Error('Missing field '+name)
      const value=row[name]
      if(type==='id'){
        if(value==null || !String(value).trim() || seen.has(String(value))) throw Error('Missing or duplicate ID in '+name)
        seen.add(String(value))
      }
      if(value==null) continue
      if((type==='number' && !Number.isFinite(value)) ||
          (type==='boolean' && typeof value!=='boolean') ||
          (type==='date' && !Number.isFinite(Date.parse(value))) ||
          (type==='email' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value))) throw Error('Invalid '+type+' in '+name)
    }
  }
}

// Check explicit single-operation decimal equalities only. Ignore code and rounded values.
export function checkArithmetic(text){
  for(const line of text.replace(/```[\s\S]*?```/g,'').split('\n')){
    const match=line.trim().match(/^(-?\d+(?:\.\d+)?)\s*([+*/×÷-])\s*(-?\d+(?:\.\d+)?)\s*=\s*(-?\d+(?:\.\d+)?)$/)
    if(!match) continue
    const [,left,operator,right,answer]=match
    const x=Number(left),y=Number(right)
    const result=({'+':x+y,'-':x-y,'*':x*y,'×':x*y,'/':x/y,'÷':x/y})[operator]
    if(!Number.isFinite(result)||Math.abs(result-Number(answer))>1e-10*Math.max(1,Math.abs(result))) throw Error('Check arithmetic: '+line)
  }
}
