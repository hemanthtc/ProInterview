import assert from 'node:assert/strict'
import {test} from 'node:test'
import {research,plan,chapter,validate} from '../public/synthetic-data-generator/assets/course.mjs'
import {needsChapterSources} from '../src/utils/topicClassifier.ts'

const field = i=>({label:'Concept '+i,description:'Explain a principle',rules:'Illustrate it'})
test('scope and freshness are independent',()=>{
  assert.equal(needsChapterSources('Statistics basic to advanced','Probability equations',false),false)
  assert.equal(needsChapterSources('Current tax law','Calculate equations',false),true)
  assert.equal(needsChapterSources('Calculus','latest measurements',false),true)
})
test('invalid chapter data',()=>{
  assert.throws(()=>plan([field(1)],20))
  assert.throws(()=>plan([field(1),field(1)],2))
  assert.throws(()=>validate('a'.repeat(260)+'\n```'))
})
for (const count of [5,14,20]) test('resume '+count+' sections',async t=>{
  let calls=0,snapshot
  t.mock.method(globalThis,'fetch',async (_,opts)=>{
    const req=JSON.parse(opts.body)
    assert.equal(req.topic,'Statistics')
    calls++
    if(calls===4)return Response.json({error:'Retry'},{status:424})
    return Response.json({text:req.jsonMode?JSON.stringify({fields:Array.from({length:count},(_,i)=>field(i))}):'Detailed explanation. '.repeat(18)})
  })
  const run=()=>research('Statistics','test',count,JSON.parse,x=>snapshot=x,snapshot)
  await assert.rejects(run,/Retry/)
  assert.equal(snapshot.filter(x=>x.notes).length,2)
  const result=await run()
  assert.equal(result.researchNotes.match(/^## /gm).length,count)
  assert.equal(calls,count+2)
  await assert.rejects(()=>chapter('Statistics','test',{...snapshot[0],search:true},[],0),/evidence/)
})
import {checkArithmetic,validateRows} from '../public/synthetic-data-generator/assets/course.mjs'
test('decimal arithmetic and IDs across batches',()=>{
 checkArithmetic('0.1 + 0.2 = 0.3')
 assert.throws(()=>checkArithmetic('6 * 9 = 41'))
 assert.throws(()=>validateRows([{id:1}],[{id:1}],[{name:'id',type:'id'}],1))
})
