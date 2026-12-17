// Node 24. Install @electric-sql/pglite in tests/ for this offline PostgreSQL simulation.
import { PGlite } from '@electric-sql/pglite'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { claim, release, enqueue } from '../lib/gcp/queue.ts'
import { planCloudTasks } from '../lib/utils/frames.ts'

test('job 00170 and a second job share slots, survive retries and respect holds', async t=>{
  const pg = new PGlite()
  t.after(()=>pg.close())
  const db = async (parts,...values)=>(await pg.query(parts.reduce((a,b,i)=>a+'$'+i+b),values)).rows
  await pg.exec(`CREATE TABLE jobs(id integer primary key,status text);
    CREATE TABLE tasks(job_id integer, frame_index integer, start_frame integer, end_frame integer,
      status text, started_at timestamptz, primary key(job_id,frame_index));
    INSERT INTO jobs VALUES (170,'pending'),(171,'pending');`)
  const tasks = planCloudTasks('1-168',5,true,'1,84,168')
  for(const task of tasks) await db`INSERT INTO tasks VALUES(170,${task.index},${task.startFrame},${task.endFrame},${task.isScout?'pending':'held'})`
  const ids=tasks.map(c=>c.index)
  await enqueue(db,'170',ids,{})
  await enqueue(db,'170',ids,{})
  await db`INSERT INTO tasks VALUES(171,0,1,1,'pending')`
  await enqueue(db,'171',[0],{})
  await assert.rejects(claim(db,0))
  const active=(await Promise.all([claim(db,2),claim(db,2)])).flat()
  assert.equal(active.length,2)
  assert.deepEqual(active.map(w=>w.idx).sort((a,b)=>a-b),[0,16])
  assert.equal((await claim(db,1)).length,0)
  const first=active[0]
  await release(db, first,3)
  const [third]=await claim(db,2)
  assert.equal(third.idx,33)
  await release(db,third,3)
  const [other]=await claim(db,2)
  assert.equal(Number(other.job_id),171)
  await db`UPDATE jobs SET status='killed' WHERE id=171`
  await release(db,other,3)
  const [retry]=await claim(db,2)
  assert.equal(retry.attempts,2)
  await release(db,first,3)
  assert.equal((await claim(db,2)).length,0)
  const frames=[]
  async function finish(w){
    await db`UPDATE tasks SET status='success' WHERE job_id=${w.job_id} AND frame_index=${w.idx}`
    await release(db,w,3)
    for(let i=w.start_frame;i<=w.end_frame;i++) frames.push(i)
  }
  await finish(retry)
  await finish(active[1])
  await finish((await claim(db,2))[0])
  assert.equal((await claim(db,2)).length,0)
  assert.equal(frames.length,13)
  await db`UPDATE tasks SET status='pending' WHERE status='held'`
  for(;;){
    const batch=await claim(db,2)
    if(!batch.length) break
    assert.ok(batch.length<=2)
    for(const w of batch) await finish(w)
  }
  assert.deepEqual(frames.sort((a,b)=>a-b),Array.from({length:168},(_,i)=>i+1))
  await db`UPDATE jobs SET status='pending' WHERE id=171`
  const [last]=await claim(db,2)
  assert.equal((await release(db,last,2))[0].status,'failed')
  assert.equal((await claim(db,2)).length,0)
})
