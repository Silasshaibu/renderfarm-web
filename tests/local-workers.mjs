import sharp from 'sharp'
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
    assets_total int default 1,assets_uploaded int default 1,worker_host text,status_description text,updated_at timestamptz, outputs jsonb);
    CREATE TABLE tasks(id serial PRIMARY KEY, job_id int,frame_index int,frame_number int,start_frame int,end_frame int,
      status text,started_at timestamptz,completed_at timestamptz,worker_host text,output_url text,unique(job_id,frame_index))`)
  const modules={'next/server':{NextResponse:Response},'@/lib/db':{sql},'@/lib/auth-server':{verifyToken:async req=>req.user}}
  modules.sharp={default:sharp}
  function load(path) {
    const out={}
    const src=readFileSync(new URL(path,import.meta.url),'utf8')
    new Function('require','exports',ts.transpileModule(src,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText)(k=>modules[k],out)
    return out
  }
  modules['@/lib/render-monitor']=load('../lib/render-monitor.ts')
  const monitor=load('../app/api/jobs/[jobNumber]/monitor/route.ts')
  const view=(sub,search='')=>monitor.GET({user:sub?{sub}:null,nextUrl:new URL('https://example.test/'+search)},{params:Promise.resolve({jobNumber:'shared'})})
  const previewJpeg=(await sharp({create:{width:20,height:20,channels:3,background:'#ff0000'}}).jpeg().toBuffer()).toString('base64')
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
  const frame = (host,fields={})=>poll(host,{protocol:2,...fields})
  const action = async(host,action,fields={})=>(await handler.POST(request(host,{protocol:2,action,...fields}))).json()
  const config = {threads:2,minutes:5,allow_gpu:false,paused:true}
  await action('A','heartbeat')
  assert.equal((await action('A','configure',config)).ok,true)
  const m=JSON.stringify({layout:'blender-tree-v1',local_owner:'1',instance_type:'CPU',assets:[{}],frame_start:11,frame_end:12})
  await sql`INSERT INTO jobs(job_number,manifest) VALUES ('shared',${m}::jsonb)`
  assert.equal(await frame('A'),null)
  await action('A','configure',{...config,paused:false})
  const a=await frame('A'), b=await frame('B')
  assert.deepEqual([a.frame,b.frame,a.threads,a.minutes,a.allowGpu],[11,12,2,5,false])
  assert.equal(await frame('A'),null)
  const url='https://test.public.blob.vercel-storage.com/'
  assert.equal((await action('A','finish',{lease:b.lease,previewJpeg,url:url+'12'})).accepted,false)
  assert.equal((await view()).status,401)
  assert.deepEqual(await (await view('1')).json(),[])
  assert.equal((await action('B','finish',{lease:b.lease,previewJpeg,url:url+'12'})).accepted,true)
  assert.equal((await action('A','renew',{lease:a.lease,telemetry:{gpuPct:96,stage:'Rendering',secret:'omit',sample:-1}})).accepted,true)
  const rows=await (await view('1')).json()
  assert.deepEqual(rows.map(r=>r.frame),[11,12])
  assert.deepEqual(rows[0].metrics,{gpuPct:96,stage:'Rendering'})
  assert.equal((await view('2','?frame=12')).status,404)
  assert.deepEqual(await (await view('2')).json(),[])
  const image=await view('1','?frame=12')
  assert.equal(image.headers.get('cache-control'),'private, no-store')
  assert.equal((await sharp(Buffer.from(await image.arrayBuffer())).metadata()).format,'jpeg')
  await pg.exec("UPDATE tasks SET rf_until=now()-interval '1 second' WHERE status='running'")
  const retry=await frame('B')
  assert.deepEqual((await (await view('1')).json()).map(r=>r.frame),[12])
  assert.deepEqual([retry.frame,retry.attempt],[11,2])
  assert.equal((await action('A','finish',{lease:a.lease,url:url+'late'})).accepted,false)
  await action('B','fail',{lease:retry.lease})
  const third=await frame('A')
  assert.equal(third.attempt,3)
  await action('A','finish',{lease:third.lease,previewJpeg,url:url+'11'})
  assert.deepEqual((await (await view('1')).json()).filter(r=>r.preview).map(r=>r.frame),[11,12])
  assert.deepEqual(await sql`SELECT status,outputs FROM jobs WHERE job_number='shared'`,[{status:'success',outputs:[url+'11',url+'12']}])
  await sql`INSERT INTO jobs(job_number,manifest) VALUES ('broken',${m}::jsonb)`
  for(let i=0;i<3;i++) await action('A','fail',{lease:(await frame('A')).lease})
  assert.equal((await sql`SELECT status FROM jobs WHERE job_number='broken'`)[0].status,'failed')
  assert.equal((await action('B','register')).protocol,2)
  assert.equal((await handler.POST(request('A',{...config,threads:-1,action:'configure'}))).status,400)
  const gpu=JSON.stringify({...JSON.parse(m),instance_type:'GPU'})
  await sql`INSERT INTO jobs(job_number,manifest) VALUES ('gpu',${gpu}::jsonb)`
  assert.equal(await frame('A',{gpu:true}),null)
  assert.equal((await frame('B',{gpu:true})).jobNumber,'gpu')
  assert.equal(await poll('legacy',{gpu:true}),null)
  const local=JSON.stringify({...JSON.parse(m),storage:'lan'})
  await sql`INSERT INTO jobs(job_number,manifest) VALUES ('RF-0024',${local}::jsonb)`
  assert.equal(await frame('A',{cachedJobs:['RF-0023']}),null)
  const offline=await frame('A',{cachedJobs:['RF-0024']})
  assert.equal(offline.jobNumber,'RF-0024')
  assert.equal((await action('A','renew',{lease:offline.lease})).accepted,true)
  assert.equal((await action('A','finish',{lease:offline.lease,url:'lan://sha256/'+'a'.repeat(64)})).accepted,true)
})
