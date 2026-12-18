import type { NextRequest } from 'next/server'
import { sql } from '@/lib/db'
import { settings, principal, requireThat, respond, failure } from '@/lib/infra/config'
import { ensureLedger, launch, reconcile } from '@/lib/infra/ec2'

export async function GET(req:NextRequest){
  try{
    const {owner,admin}=await principal(req)
    await ensureLedger()
    const {ec2,cloudinary,s3,region,bucket}=settings()
    const [summary]=await sql`SELECT
      coalesce(sum(cents) FILTER(WHERE created_at>=date_trunc('day',now(),'UTC')),0)::int AS "daySpent",
      coalesce(sum(cents) FILTER(WHERE created_at>=date_trunc('month',now(),'UTC')),0)::int AS "monthSpent",
      count(*) FILTER(WHERE status<>'terminated')::int AS active,
      (SELECT checked>now()-interval '3 minutes' FROM rf_ec2_guard WHERE id=1) AS watchdog
      FROM rf_ec2_runs`
    const jobs=await sql`SELECT j.id,j.job_number AS "jobNumber",j.title,j.status,j.provider,
      j.manifest->>'storage' AS storage, j.manifest->>'render_mode' AS mode,
      CASE WHEN j.manifest->>'budget_cents' ~ '^[0-9]{1,9}$' THEN (j.manifest->>'budget_cents')::int END AS budget,
      j.assets_uploaded AS assets,jsonb_array_length(coalesce(j.outputs,'[]'::jsonb)) AS outputs,
      (SELECT coalesce(sum(r.cents),0)::int FROM rf_ec2_runs r WHERE r.job_id=j.id) AS spent
      FROM jobs j WHERE (j.manifest->>'local_owner'=${owner} AND j.provider IN ('aws','s3','renderfarm'))
        OR (j.provider='gcp' AND j.manifest->>'storage_owner'=${owner})
      ORDER BY j.id DESC LIMIT 100`
    const instances=await sql`SELECT id,instance_id AS "instanceId",status,job_number AS "jobNumber",expires,cents
      FROM rf_ec2_runs WHERE owner_id=${owner} ORDER BY created_at DESC LIMIT 100`
    let used=null
    if(cloudinary.enabled && cloudinary.ready) used=await (await import('@/lib/infra/preview')).usage().catch(()=>null)
    return respond({admin,storage:{s3,region,bucket,blob:!!process.env.BLOB_READ_WRITE_TOKEN,
      gcs:!!(process.env.GCP_BUCKET_NAME && process.env.GCP_SERVICE_ACCOUNT_KEY)},
      ec2:{...ec2,...summary,ready:ec2.ready && !!summary.watchdog},cloudinary:{...cloudinary,used},jobs,instances})
  }catch(e){ return failure(e) }
}

export async function POST(req:NextRequest){
  try{
    const {owner,admin}=await principal(req)
    requireThat(admin,'Administrator required',403)
    const data=await req.json().catch(()=>null)
    await ensureLedger()
    if(data?.action==='launch' && Number.isSafeInteger(data.jobId)) return respond(await launch(owner,data.jobId))
    if(data?.action==='stop' && typeof data.id==='string' && data.id.length===36) return respond(await reconcile(owner,data.id))
    requireThat(data?.action==='reconcile','Unknown action')
    return respond(await reconcile(owner))
  }catch(e){ return failure(e) }
}

