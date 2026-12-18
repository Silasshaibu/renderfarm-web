import {test} from 'node:test'
import assert from 'node:assert/strict'
import ts from 'typescript'
import {readFileSync} from 'node:fs'
import {PGlite} from '@electric-sql/pglite'

test('registration, eligibility, concurrent claims, heartbeats and offline status', async t=>{
  const pg=new PGlite()
  t.after(()=>pg.close())
  const sql=async(parts,...values)=>(await pg.query(parts.reduce((a,b,i)=>a+'$'+i+b),values)).rows
  await pg.exec(`CREATE TABLE jobs(id serial primary key,job_number text,manifest jsonb,software text default 'blender-5-2',
    status text default 'pending',frames text default '1-1',provider text default 'renderfarm',priority int default 5,
    held_for_debt boolean default false, held_for_card boolean default false, gcs_scene_path text,
    assets_total int default 1,assets_uploaded int default 1,worker_host text,status_description text,updated_at timestamptz)`)
  const modules={'next/server':{NextResponse:Response},'@/lib/db':{sql},'@/lib/auth-server':{verifyToken:async req=>req.user}}
  const source=readFileSync(new URL('../app/api/workers/route.ts',import.meta.url),'utf8')
  const handler={}
  new Function('require','exports',ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText)(k=>modules[k],handler)
  const request=(host,fields={})=>({user:{sub:'1'},json:async()=>({host,action:'claim',software:'blender-5-2',gpu:false,...fields})})
  const poll=async(host,fields)=>(await (await handler.POST(request(host,fields))).json()).job
  assert.equal((await handler.POST({})).status,401)
  for(let i=1;i<=10;i++) {
    const m=JSON.stringify({layout:'blender-tree-v1',local_owner:i===1?'2':'1',instance_type:i===2?'GPU':'CPU',assets:[{}]})
    await sql`INSERT INTO jobs(job_number,manifest) VALUES (${'RF-'+i},${m}::jsonb)`
  }
  await pg.exec(`UPDATE jobs SET held_for_debt=true WHERE id=3; UPDATE jobs SET held_for_card=true WHERE id=4;
    UPDATE jobs SET status='holding' WHERE id=5; UPDATE jobs SET assets_uploaded=0 WHERE id=6;
    UPDATE jobs SET provider='gcp' WHERE id=7; UPDATE jobs SET software='blender-4-1' WHERE id=8;
    UPDATE jobs SET status='running' WHERE id=9`)
  const claims=await Promise.all([poll('A'),poll('B')])
  assert.deepEqual(claims.filter(Boolean).map(j=>j.jobNumber),['RF-10'])
  assert.equal(await poll('B'),null)
  assert.equal((await poll('A',{gpu:true})).jobNumber,'RF-2')
  await poll('A',{action:'heartbeat',active:'RF-2'})
  await pg.exec("UPDATE local_workers SET seen_at=NOW()-interval '100 seconds' WHERE host='B'")
  const list=await (await handler.GET(request('A'))).json()
  assert.deepEqual(list.map(w=>[w.online,w.active_job]),[[true,'RF-2'],[false,null]])
  assert.deepEqual(await (await handler.GET({user:{sub:'2'}})).json(),[])
})
