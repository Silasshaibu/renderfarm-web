import { recordAttempt } from '@/lib/render-monitor'
import { NextRequest, NextResponse } from 'next/server'
import { verifyToken } from '@/lib/auth-server'
import { sql } from '@/lib/db'

let ready: Promise<void> | undefined
function registry() {
  return ready ??= setup().catch(err => { ready = undefined; throw err })
}

async function setup() {
  const [installed] = await sql`SELECT to_regprocedure('rf_local_frame_v4(text,text,text,text,text,integer,boolean,jsonb)') IS NOT NULL AS ready`
  if (installed.ready) return
  await sql`CREATE TABLE IF NOT EXISTS local_workers (
    owner_id text NOT NULL, host text NOT NULL, software text NOT NULL,
    gpu boolean NOT NULL, active_job text, seen_at timestamptz NOT NULL,
    PRIMARY KEY(owner_id,host)
  )`
  await sql`ALTER TABLE local_workers ADD COLUMN IF NOT EXISTS paused boolean DEFAULT false,
    ADD COLUMN IF NOT EXISTS threads integer DEFAULT 0,
    ADD COLUMN IF NOT EXISTS allow_gpu boolean DEFAULT true,
    ADD COLUMN IF NOT EXISTS minutes integer DEFAULT 120,
    ADD COLUMN IF NOT EXISTS protocol integer DEFAULT 1`
  await sql`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS rf_ticket text,
    ADD COLUMN IF NOT EXISTS rf_until timestamptz, ADD COLUMN IF NOT EXISTS rf_attempt integer`
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS rf_active_ticket ON tasks(rf_ticket) WHERE rf_ticket IS NOT NULL`
  await sql`CREATE OR REPLACE FUNCTION rf_local_frame_v4(owner_key text, machine text, operation text, ticket text, result_url text, scope_id integer, lan_ready boolean, cached_jobs jsonb)
RETURNS jsonb LANGUAGE plpgsql AS $body$
DECLARE
  node local_workers%ROWTYPE;
  j jobs%ROWTYPE;
  t tasks%ROWTYPE;
  first_frame int;
  last_frame int;
  remaining int;
  files jsonb;
BEGIN
  SELECT * INTO node FROM local_workers WHERE owner_id=owner_key AND host=machine FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF operation='claim' THEN
    IF node.paused OR EXISTS (
      SELECT 1 FROM tasks x JOIN jobs y ON y.id=x.job_id WHERE x.worker_host=machine
      AND y.manifest->>'local_owner'=owner_key AND y.status='running'
      AND x.status='running' AND x.rf_until>now()
    ) THEN RETURN NULL; END IF;
    SELECT * INTO j FROM jobs q
      WHERE q.manifest->>'local_owner'=owner_key AND (
        (scope_id<=0 AND q.provider='renderfarm' AND (operation <> 'claim' OR lan_ready OR cached_jobs ? q.job_number OR q.manifest->>'storage' IS DISTINCT FROM 'lan')) OR
        (scope_id=-1 AND (q.provider='s3' OR (q.provider='aws' AND q.manifest->>'render_mode'='hybrid'))) OR
        (scope_id>0 AND q.provider='aws' AND q.id=scope_id))
      AND NOT coalesce(q.held_for_card,false) AND NOT coalesce(q.held_for_debt,false)
      AND coalesce(q.gcs_scene_path,'')='' AND q.software=node.software
      AND q.manifest->>'layout'='blender-tree-v1'
      AND (upper(q.manifest->>'instance_type')='CPU' OR (node.gpu AND node.allow_gpu))
      AND q.assets_total>0 AND q.assets_uploaded=q.assets_total
      AND jsonb_typeof(q.manifest->'assets')='array'
      AND (q.status IN ('pending','queued') OR (q.status='running' AND EXISTS (
        SELECT 1 FROM tasks x WHERE x.job_id=q.id AND x.rf_attempt IS NOT NULL
        AND (x.status='pending' OR (x.status='running' AND x.rf_until<=now())))))
      ORDER BY q.priority DESC NULLS LAST,q.id LIMIT 1 FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF j.status IN ('pending','queued') THEN
      IF coalesce(j.manifest->>'frame_start','') !~ '^[0-9]{1,7}$'
         OR coalesce(j.manifest->>'frame_end','') !~ '^[0-9]{1,7}$' THEN
        UPDATE jobs SET status='failed',status_description='Invalid Blender frame range' WHERE id=j.id;
        RETURN NULL;
      END IF;
      first_frame := (j.manifest->>'frame_start')::int;
      last_frame := (j.manifest->>'frame_end')::int;
      IF last_frame<first_frame OR last_frame-first_frame>=100000 THEN
        UPDATE jobs SET status='failed',status_description='Invalid or oversized Blender range' WHERE id=j.id;
        RETURN NULL;
      END IF;
      UPDATE tasks SET rf_attempt=NULL,rf_ticket=NULL,rf_until=NULL
        WHERE job_id=j.id AND rf_attempt IS NOT NULL AND frame_index>last_frame-first_frame;
      INSERT INTO tasks(job_id,frame_index,frame_number,start_frame,end_frame,status,rf_attempt)
        SELECT j.id,n-first_frame,n,n,n,'pending',0 FROM generate_series(first_frame,last_frame) n
        ON CONFLICT(job_id,frame_index) DO UPDATE SET status='pending',rf_attempt=0,rf_until=NULL,
        rf_ticket=NULL,started_at=NULL,completed_at=NULL,output_url='',worker_host='',
        frame_number=excluded.frame_number,start_frame=excluded.start_frame,end_frame=excluded.end_frame;
    END IF;
    SELECT * INTO t FROM tasks WHERE job_id=j.id AND rf_attempt IS NOT NULL AND
      (status='pending' OR (status='running' AND rf_until<=now()))
      ORDER BY frame_index LIMIT 1 FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF t.rf_attempt>=3 THEN
      UPDATE tasks SET status='failed',rf_ticket=NULL WHERE id=t.id;
      UPDATE jobs SET status='failed',status_description='Retry limit reached at frame '||t.frame_number,updated_at=now() WHERE id=j.id;
      RETURN NULL;
    END IF;
    UPDATE tasks SET status='running',started_at=now(),worker_host=machine,rf_ticket=ticket,
      rf_until=now()+interval '90 seconds',rf_attempt=rf_attempt+1 WHERE id=t.id;
    UPDATE jobs SET status='running',worker_host=machine,updated_at=now(),
      status_description='Rendering frame '||t.frame_number||' on '||machine WHERE id=j.id;
    UPDATE local_workers SET active_job=j.job_number||' / '||t.frame_number WHERE owner_id=owner_key AND host=machine;
    RETURN jsonb_build_object('id',j.id,'provider',j.provider,'jobNumber',j.job_number,'manifest',j.manifest,'frame',t.frame_number,
      'lease',ticket,'attempt',t.rf_attempt+1,'threads',node.threads,'minutes',node.minutes,'allowGpu',node.allow_gpu AND node.gpu);
  END IF;
  SELECT q.* INTO j FROM jobs q JOIN tasks x ON x.job_id=q.id WHERE x.rf_ticket=ticket AND x.worker_host=machine
    AND q.manifest->>'local_owner'=owner_key AND q.status='running'
    AND ((scope_id<=0 AND q.provider='renderfarm' AND (operation <> 'claim' OR lan_ready OR cached_jobs ? q.job_number OR q.manifest->>'storage' IS DISTINCT FROM 'lan')) OR (scope_id=-1 AND (q.provider='s3' OR (q.provider='aws' AND q.manifest->>'render_mode'='hybrid')))
      OR (scope_id>0 AND q.provider='aws' AND q.id=scope_id)) FOR UPDATE OF q;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO t FROM tasks WHERE job_id=j.id AND rf_ticket=ticket AND status='running'
    AND worker_host=machine AND rf_until>clock_timestamp() FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF operation='renew' THEN
    UPDATE tasks SET rf_until=now()+interval '90 seconds' WHERE id=t.id;
    RETURN 'true'::jsonb;
  END IF;
  UPDATE local_workers SET active_job=NULL WHERE owner_id=owner_key AND host=machine;
  IF operation='fail' THEN
    UPDATE tasks SET status=CASE WHEN rf_attempt>=3 THEN 'failed' ELSE 'pending' END,
      rf_ticket=NULL,rf_until=NULL WHERE id=t.id;
    UPDATE jobs SET status=CASE WHEN t.rf_attempt>=3 THEN 'failed' ELSE 'running' END,
      status_description=CASE WHEN t.rf_attempt>=3 THEN 'Retry limit reached' ELSE 'Retry queued' END||' for frame '||t.frame_number,
      updated_at=now() WHERE id=j.id;
    RETURN 'true'::jsonb;
  END IF;
  IF coalesce(j.manifest->>'storage'='lan',false) <> (result_url ~ '^lan://sha256/[0-9a-f]{64}$') THEN RETURN NULL; END IF;
  IF (j.provider IN ('s3','aws')) <> (result_url LIKE 's3://%') THEN RETURN NULL; END IF;
  UPDATE tasks SET status='done',completed_at=now(),output_url=result_url,rf_ticket=NULL,rf_until=NULL WHERE id=t.id;
  SELECT count(*) FILTER (WHERE status<>'done'), jsonb_agg(output_url ORDER BY frame_index) FILTER (WHERE status='done')
    INTO remaining,files FROM tasks WHERE job_id=j.id AND rf_attempt IS NOT NULL;
  UPDATE jobs SET outputs=files,status=CASE WHEN remaining=0 THEN 'success' ELSE 'running' END,
    status_description=CASE WHEN remaining=0 THEN 'All frames uploaded' ELSE remaining||' frames remaining' END,
    updated_at=now() WHERE id=j.id;
  RETURN 'true'::jsonb;
END
$body$`
}

export async function GET(req: NextRequest) {
  const user = await verifyToken(req)
  if (!user) return NextResponse.json({}, {status:401})
  await registry()
  const workers = await sql`SELECT host,software,gpu,active_job,seen_at,paused,threads,minutes,allow_gpu,protocol,
    seen_at > NOW() - INTERVAL '90 seconds' AS online
    FROM local_workers WHERE owner_id = ${user.sub} ORDER BY seen_at DESC`
  return NextResponse.json(workers, { headers: { 'Cache-Control': 'no-store' } })
}

export async function POST(req: NextRequest) {
  try {
    if (req.nextUrl?.pathname==='/api/aws/worker') {
      const {identity,reconcile}=await import('@/lib/infra/ec2')
      const run=await identity((req.headers.get('authorization')||'').replace(/^Bearer /,''))
      const body=await req.json().catch(()=>null)
      if(body?.action==='idle') return NextResponse.json(await reconcile(run.owner_id,run.id))
      if(body?.protocol!==2 || body.action==='configure') return NextResponse.json({}, {status:403})
      return await workerRequest({sub:run.owner_id},{...body,host:'ec2-'+run.id},run.job_id)
    }
    const user=await verifyToken(req)
    if(!user) return NextResponse.json({}, {status:401})
    const body=await req.json().catch(()=>null)
    if(body?.storage==='s3' && body.protocol===2 && process.env.RF_S3_ENABLED==='true'){
      const {principal}=await import('@/lib/infra/config')
      const caller=await principal(req)
      if(caller.allowed) return await workerRequest(user,body,-1)
    }
    return await workerRequest(user,body,0)
  } catch(error) {
    const {failure}=await import('@/lib/infra/config')
    return failure(error)
  }
}

// scope 0 = existing local storage, -1 = S3-capable desktop, positive = one reserved AWS job.
async function workerRequest(user:{sub:string},data:Record<string,any>,scope:number) {
  if (data?.action === 'configure') {
    const { host, threads, paused, minutes, allow_gpu } = data
    if (typeof host !== 'string' || !Number.isInteger(threads) || threads < 0 || threads > 1024 ||
        !Number.isInteger(minutes) || minutes < 1 || minutes > 1440 ||
        typeof paused !== 'boolean' || typeof allow_gpu !== 'boolean') return NextResponse.json({}, {status:400})
    await registry()
    const rows = await sql`UPDATE local_workers SET threads=${threads}, paused=${paused}, minutes=${minutes},
      allow_gpu=${allow_gpu} WHERE host=${host} AND owner_id=${user.sub} AND protocol=2 RETURNING host`
    return NextResponse.json({ok:!!rows.length}, {status:rows.length ? 200 : 404})
  }
  if (typeof data?.host !== 'string' || !/^[\w.-]{1,128}$/.test(data.host) ||
      typeof data.software !== 'string' || !/^blender-\d+-\d+$/.test(data.software) ||
      typeof data.gpu !== 'boolean' || !['claim','heartbeat','renew','finish','fail','register','output'].includes(data.action) ||
      (data.active && (typeof data.active !== 'string' || data.active.length > 64))) {
    return NextResponse.json({message:'Invalid worker'}, {status:400})
  }
  await registry()
  const { host, software, gpu } = data
  await sql`INSERT INTO local_workers(owner_id,host,software,gpu,active_job,seen_at) VALUES (${user.sub},${host},${software},${gpu},${data.active || null},NOW())
    ON CONFLICT (owner_id,host) DO UPDATE SET seen_at=NOW(), software=EXCLUDED.software,
      gpu=EXCLUDED.gpu, active_job=EXCLUDED.active_job`
  if (data.protocol === 2) {
    await sql`UPDATE local_workers SET protocol=2 WHERE owner_id=${user.sub} AND host=${host}`
    if (data.action === 'heartbeat' || data.action === 'register') return NextResponse.json({job:null, protocol:2})
    const ticket = data.action === 'claim' ? crypto.randomUUID() : data.lease
    if(typeof ticket!=='string' || !/^[a-f0-9-]{36}$/.test(ticket)) return NextResponse.json({}, {status:400})
    if (data.action==='output' || (data.action==='finish' && data.url?.startsWith('s3://'))) {
      const [task]=await sql`SELECT j.id,j.provider,t.frame_number FROM jobs j JOIN tasks t ON t.job_id=j.id
        WHERE j.manifest->>'local_owner'=${user.sub} AND t.rf_ticket=${ticket} AND t.worker_host=${host}
          AND t.status='running' AND t.rf_until>now() AND j.status='running'
          AND (((j.provider='s3' OR (j.provider='aws' AND j.manifest->>'render_mode'='hybrid')) AND ${scope}=-1) OR (j.provider='aws' AND j.id=${scope}))`
      if(!task) return NextResponse.json({accepted:false},{status:409})
      const store=await import('@/lib/infra/storage')
      if(data.action==='output'){
        return NextResponse.json(await store.outputUpload(user.sub,task.id,ticket,task.frame_number,data.size,data.sha256))
      }
      const key=store.outputKey(user.sub,task.id,data.url)
      if(!key.includes('/'+ticket+'/') || !key.endsWith('/frame_'+String(task.frame_number).padStart(4,'0')+'.png')
          || !(await store.checkObject(key,undefined,key.split('/').at(-2)))) return NextResponse.json({accepted:false},{status:409})
    } else if (data.action==='finish' && (scope>0 || typeof data.url!=='string' ||
        !/^lan:\/\/sha256\/[a-f0-9]{64}$/.test(data.url) && !/^https:\/\/[a-z0-9-]+\.public\.blob\.vercel-storage\.com\//i.test(data.url))) {
      return NextResponse.json({}, {status:400})
    }
    const [row] = await sql`SELECT
      (SELECT json_build_object('task',id,'job',job_id,'start',started_at::text)
       FROM tasks WHERE rf_ticket=${ticket} AND worker_host=${host} AND status='running') AS attempt,
      rf_local_frame_v4(${user.sub},${host},${data.action},${ticket},${data.action === 'finish' ? data.url : ''},${scope},${data.lanReady===true || data.lan===true},${JSON.stringify(Array.isArray(data.cachedJobs) ? data.cachedJobs.slice(0,256).filter((id:unknown)=>typeof id==='string' && /^RF-[0-9]{1,18}$/.test(id)) : [])}::jsonb) AS result`
    // The statement snapshot captures the attempt before finish clears its ticket.
    // Optional monitoring failures must never cause an accepted render to be retried.
    if (row.result === true && row.attempt && ((data.action === 'renew' && data.telemetry) ||
        (data.action === 'finish' && data.previewJpeg))) {
      const {start,job,task} = row.attempt
      try { await recordAttempt(start,job,task,data.action,data) }
      catch { console.warn('Skipped optional render monitor update') }
    }
    if(data.action!=='claim') return NextResponse.json({accepted:row.result===true})
    const job=row.result
    if(job?.manifest?.storage==='lan') job.storage='lan'
    if(job && ['aws','s3'].includes(job.provider)){
      const {resolveManifest}=await import('@/lib/infra/storage')
      await resolveManifest(user.sub,job.manifest)
      job.storage='s3'
    }
    if(!job && scope>0){
      const [waiting]=await sql`SELECT id FROM jobs WHERE id=${scope} AND status='running'`
      if(waiting) return NextResponse.json({job:null,retryAfter:20})
    }
    return NextResponse.json({job})
  }
  if (data.action !== 'claim' || data.active) return NextResponse.json({job:null})

  // Only fully uploaded, locally routed Blender jobs may leave the queue.
  const [job] = await sql`WITH candidate AS (
    SELECT id FROM jobs
    WHERE NOT EXISTS (SELECT 1 FROM local_workers WHERE owner_id=${user.sub} AND protocol=2)
      AND manifest->>'local_owner' = ${user.sub}
      AND provider='renderfarm' AND manifest->>'storage' IS DISTINCT FROM 'lan' AND status IN ('pending','queued')
      AND NOT COALESCE(held_for_card,false) AND NOT COALESCE(held_for_debt,false)
      AND COALESCE(gcs_scene_path,'')='' AND software=${software}
      AND manifest->>'layout'='blender-tree-v1'
      AND (UPPER(manifest->>'instance_type')='CPU' OR ${gpu}::boolean)
      AND assets_total > 0 AND assets_uploaded=assets_total
      AND jsonb_typeof(manifest->'assets')='array'
    ORDER BY priority DESC NULLS LAST, id ASC LIMIT 1 FOR UPDATE SKIP LOCKED
  ) UPDATE jobs j SET status='running', worker_host=${host},
    status_description='Picked up by local worker', updated_at=NOW()
    FROM candidate WHERE j.id=candidate.id
    RETURNING j.id,j.job_number AS "jobNumber",j.frames,j.software,j.manifest,j.status`
  return NextResponse.json({job:job ?? null})
}
