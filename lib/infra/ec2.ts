import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { EC2Client, DescribeInstancesCommand, RunInstancesCommand, TerminateInstancesCommand, type RunInstancesCommandInput } from '@aws-sdk/client-ec2'
import { sql } from '@/lib/db'
import { requireThat, settings, InfraError } from './config'
import { assetKey,ref } from './storage'

let schema:Promise<void>|undefined
export function ensureLedger(){
  return schema ??= install().catch(error=>{ schema=undefined; throw error })
}
async function install(){
  await sql`CREATE TABLE IF NOT EXISTS rf_ec2_runs(
    id uuid PRIMARY KEY, owner_id text NOT NULL, job_id int NOT NULL, job_number text NOT NULL,
    region text NOT NULL, instance_id text, status text NOT NULL, cents int NOT NULL,
    token_hash text UNIQUE NOT NULL, created_at timestamptz DEFAULT now(), expires timestamptz NOT NULL)`
  await sql`CREATE TABLE IF NOT EXISTS rf_ec2_guard(id integer PRIMARY KEY, checked timestamptz)`
  await sql`INSERT INTO rf_ec2_guard(id) VALUES(1) ON CONFLICT DO NOTHING`
  const [found]=await sql`SELECT to_regprocedure('rf_book_ec2_v2(jsonb)') IS NOT NULL AS ready`
  if(found.ready) return
  // One global lock for this AWS account. Never release a reservation on a network timeout.
  await sql`CREATE OR REPLACE FUNCTION rf_book_ec2_v2(r jsonb) RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE watch timestamptz; j jobs%ROWTYPE; cost integer := (r->>'estimateCents')::int;
    BEGIN
      SELECT checked INTO watch FROM rf_ec2_guard WHERE id=1 FOR UPDATE;
      IF watch IS NULL OR watch < now()-interval '3 minutes' THEN RETURN 'Watchdog is offline'; END IF;
      SELECT * INTO j FROM jobs WHERE id=(r->>'jobId')::int AND provider='aws'
        AND manifest->>'local_owner'=r->>'owner' AND status IN ('pending','running')
        AND assets_total>0 AND assets_total=assets_uploaded AND NOT coalesce(held_for_card,false)
        AND NOT coalesce(held_for_debt,false) AND coalesce(gcs_scene_path,'')='' FOR UPDATE;
      IF NOT FOUND THEN RETURN 'Job unavailable, incomplete or held'; END IF;
      IF EXISTS(SELECT 1 FROM rf_ec2_runs WHERE status<>'terminated' AND job_id=j.id)
        THEN RETURN 'Job already has an active reservation'; END IF;
      IF (SELECT count(*) FROM rf_ec2_runs WHERE status<>'terminated') >= (r->>'maxWorkers')::int
        THEN RETURN 'Worker capacity reached'; END IF;
      IF cost<=0 OR cost + (SELECT coalesce(sum(cents),0) FROM rf_ec2_runs WHERE job_id=j.id) > LEAST((r->>'jobLimit')::int, coalesce((j.manifest->>'budget_cents')::int,0))
        THEN RETURN 'Job budget exhausted'; END IF;
      IF cost + (SELECT coalesce(sum(cents),0) FROM rf_ec2_runs WHERE created_at >= date_trunc('day',now(),'UTC')) > (r->>'dayLimit')::int
        THEN RETURN 'Daily budget exhausted'; END IF;
      IF cost + (SELECT coalesce(sum(cents),0) FROM rf_ec2_runs WHERE created_at >= date_trunc('month',now(),'UTC')) > (r->>'monthLimit')::int
        THEN RETURN 'Monthly budget exhausted'; END IF;
      INSERT INTO rf_ec2_runs(id,owner_id,job_id,job_number,region,status,cents,token_hash,expires)
        VALUES((r->>'id')::uuid,r->>'owner',j.id,j.job_number,r->>'region','reserved',cost,r->>'hash',
          now()+make_interval(mins=>(r->>'minutes')::int));
      RETURN 'ok';
    END $body$`
}

const hash=(v:string)=>createHash('sha256').update(v).digest('hex')
export function launchInput(id:string,token:string):RunInstancesCommandInput {
  const {template,version,origin,ec2}=settings()
  requireThat(ec2.enabled && ec2.ready,'EC2 provisioning disabled or incomplete',503)
  const script=[
    '#!/bin/bash','set -eu','umask 077',
    'trap "shutdown -h now" EXIT',
    'shutdown -h +'+ec2.minutes,
    'export HOME=/home/renderfarm','cd "$HOME"',
    'export RF_API_BASE='+origin+'/api',
    'export RF_EC2_TOKEN='+token,
    'export RF_MAX_MINUTES='+ec2.minutes,
    'export RF_WORKER_NAME=ec2-'+id,
    'runuser -u renderfarm --preserve-environment -- timeout -k 10s '+ec2.minutes+'m /usr/bin/python3 -u /opt/renderfarm/aws_agent.py'
  ].join('\n')
  return {
    ClientToken:id, MinCount:1, MaxCount:1, InstanceType:ec2.type as RunInstancesCommandInput['InstanceType'],
    LaunchTemplate:{LaunchTemplateId:template,Version:version},
    InstanceInitiatedShutdownBehavior:'terminate', DisableApiTermination:false,
    MetadataOptions:{HttpTokens:'required',HttpPutResponseHopLimit:1},
    UserData:Buffer.from(script).toString('base64'),
    TagSpecifications:[{ResourceType:'instance',Tags:[{Key:'RenderfarmRun',Value:id},{Key:'ManagedBy',Value:'Renderfarm'}]}],
    ...(ec2.market==='spot'?{InstanceMarketOptions:{MarketType:'spot',SpotOptions:{
      MaxPrice:(ec2.rateCents/100).toFixed(2),SpotInstanceType:'one-time',InstanceInterruptionBehavior:'terminate'
    }}}:{})
  }
}
export async function launch(owner:string,jobId:number) {
  const {ec2,region}=settings()
  const id=randomUUID(),token=randomBytes(32).toString('hex')
  const input=launchInput(id,token)
  const [job]=await sql`SELECT manifest FROM jobs WHERE id=${jobId} AND provider='aws' AND manifest->>'local_owner'=${owner}`
  const m=job?.manifest
  requireThat(m?.layout==='blender-tree-v1' && m.storage==='s3' && Array.isArray(m.assets) && m.assets.length,'Missing S3 project')
  for(const a of m.assets) requireThat(a.blob_url===ref(assetKey(owner,a.sha256)),'Invalid private asset')
  const request=JSON.stringify({...ec2,id,hash:hash(token),jobId,owner,region})
  const [booking]=await sql`SELECT rf_book_ec2_v2(${request}::jsonb) AS result`
  requireThat(booking.result==='ok',String(booking.result),409)
  try{
    const response=await new EC2Client({region}).send(new RunInstancesCommand(input))
    const instanceId=response.Instances?.[0]?.InstanceId
    if(!instanceId) throw Error('Missing instance')
    await sql`UPDATE rf_ec2_runs SET instance_id=${instanceId},status='running' WHERE id=${id} AND status IN ('reserved','unknown')`
    return {id,instanceId}
  } catch {
    await sql`UPDATE rf_ec2_runs SET status='unknown' WHERE id=${id} AND status='reserved'`
    throw new InfraError('Launch unconfirmed. Reservation retained. Reconcile before retrying.',502)
  }
}
export async function reconcile(owner?:string,stopId?:string){
  const rows=await sql`SELECT id,instance_id,region,expires<=now() AS expired,status FROM rf_ec2_runs
    WHERE status<>'terminated' AND (${owner??null}::text IS NULL OR owner_id=${owner??null})
    AND (${stopId??null}::text IS NULL OR id::text=${stopId??null}) ORDER BY expires`
  if(stopId) requireThat(rows.length===1,'No active reservation',404)
  let failed=false
  for(const row of rows){
    try{
      const client=new EC2Client({region:row.region})
      const snapshot=await client.send(new DescribeInstancesCommand({Filters:[
        {Name:'tag:RenderfarmRun',Values:[row.id]},{Name:'tag:ManagedBy',Values:['Renderfarm']}
      ]}))
      const machines=snapshot.Reservations?.flatMap(r=>r.Instances??[])??[]
      const machine=machines.find(m=>m.InstanceId && (!row.instance_id || m.InstanceId===row.instance_id))
      if(!machine?.InstanceId){
        // Absence after an ambiguous launch is not evidence of termination.
        if(stopId) await sql`UPDATE rf_ec2_runs SET status='stopping' WHERE id=${row.id}`
        if(row.expired || stopId) failed=true
        continue
      }
      const instanceId=machine.InstanceId
      let state='running'
      if(machine.State?.Name==='terminated') state='terminated'
      else if(stopId || row.expired || row.status==='stopping' || !settings().ec2.enabled){
        state='stopping'
        await sql`UPDATE rf_ec2_runs SET status='stopping' WHERE id=${row.id}`
        await client.send(new TerminateInstancesCommand({InstanceIds:[instanceId]}))
      }
      await sql`UPDATE rf_ec2_runs SET status=${state},instance_id=${instanceId}
        WHERE id=${row.id} AND status<>'terminated' AND (status<>'stopping' OR ${state}<>'running')`
    }catch{ failed=true }
  }
  requireThat(!failed,'AWS state unconfirmed. Inspect tagged instances in EC2.',502)
  if(!owner) await sql`UPDATE rf_ec2_guard SET checked=now() WHERE id=1`
  return {ok:true}
}
export async function identity(token:string) {
  requireThat(settings().ec2.enabled && /^[0-9a-f]{64}$/.test(token),'Unauthorized worker',401)
  const [run]=await sql`SELECT id,owner_id,job_id FROM rf_ec2_runs WHERE token_hash=${hash(token)}
    AND status IN ('reserved','running','unknown') AND expires>now()`
  requireThat(run,'Worker reservation expired',401)
  return run
}

