import test from 'node:test'
import assert from 'node:assert/strict'
import ts from 'typescript'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import * as queue from '../lib/gcp/queue.ts'

test('scheduler POST respects capacity, uncertain probes, cancellation and recovery', async t=>{
  const pg = new PGlite()
  t.after(()=>pg.close())
  const sql=async(parts,...values)=>(await pg.query(parts.reduce((a,b,i)=>a+'$'+i+b),values)).rows
  await pg.exec(`CREATE TABLE jobs(id integer PRIMARY KEY,status text);
    CREATE TABLE tasks(job_id int,frame_index int,start_frame int,end_frame int,status text,started_at timestamptz);
    INSERT INTO jobs VALUES (170,'pending');
    INSERT INTO tasks VALUES (170,0,1,5,'pending'),(170,1,6,10,'pending');`)
  await queue.enqueue(sql,'170',[0,1],{})
  let code=503
  const launches=[],deletes=[]
  const computeClient={
    get:async()=>{if(code) throw {code};return [{status:'RUNNING',labels:{'managed-by':'renderfarm','job-id':'170',attempt:'1'}}]},
    delete:async ref=>deletes.push(ref.instance)
  }
  const modules={
    '@/lib/db':{sql},
    '@/lib/gcp/queue':{...queue,scheduled:()=>true},
    '@/lib/gcp/compute':{spawnRenderVM:async cfg=>{launches.push(cfg);return 'worker'}},
    '@/lib/gcp/clients':{computeClient,GCP_PROJECT:'test',GCP_ZONE:'test',INTERNAL_SECRET:'test'},
    '@/lib/jobs/sync':{syncJobStatus:async()=>{}}
  }
  const source=readFileSync(new URL('../app/api/gcp/scheduler/route.ts', import.meta.url),'utf8')
  const js=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText
  const handler={}
  new Function('require','exports','process',js)(name=>modules[name],handler,{env:{
    GCP_MAX_WORKERS:'1',RENDER_SCHEDULER_SECRET:'test',NEXT_PUBLIC_APP_URL:'https://example.invalid'
  }})
  const tick=(key='test')=>handler.POST(new Request('https://example.invalid',{method:'POST',headers:{authorization:'Bearer '+key}}))
  assert.equal((await tick('wrong')).status,403)
  await tick()
  assert.equal(launches.length,1)
  await pg.exec("UPDATE render_queue SET claimed_at=now()-interval '6 minutes'")
  await tick()
  assert.equal(launches.length,1)
  await pg.exec("UPDATE tasks SET status='success' WHERE frame_index=0")
  code=404
  await tick()
  assert.deepEqual(launches.map(w=>w.startFrame),[1,6])
  code=0
  await pg.exec("UPDATE jobs SET status='killed'")
  await tick()
  assert.deepEqual(deletes,['render-170-c1'])
  assert.equal(launches.length,2)
})
