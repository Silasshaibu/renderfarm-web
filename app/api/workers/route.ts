import { NextRequest, NextResponse } from 'next/server'
import { verifyToken } from '@/lib/auth-server'
import { sql } from '@/lib/db'

async function registry() {
  await sql`CREATE TABLE IF NOT EXISTS local_workers (
    owner_id text NOT NULL, host text NOT NULL, software text NOT NULL,
    gpu boolean NOT NULL, active_job text, seen_at timestamptz NOT NULL,
    PRIMARY KEY(owner_id,host)
  )`
}

export async function GET(req: NextRequest) {
  const user = await verifyToken(req)
  if (!user) return NextResponse.json({}, {status:401})
  await registry()
  const workers = await sql`SELECT host,software,gpu,active_job,seen_at,
    seen_at > NOW() - INTERVAL '90 seconds' AS online
    FROM local_workers WHERE owner_id = ${user.sub} ORDER BY seen_at DESC`
  return NextResponse.json(workers, { headers: { 'Cache-Control': 'no-store' } })
}

export async function POST(req: NextRequest) {
  const user = await verifyToken(req)
  if (!user) return NextResponse.json({}, {status:401})
  const data = await req.json().catch(() => null)
  if (typeof data?.host !== 'string' || !/^[\w.-]{1,128}$/.test(data.host) ||
      typeof data.software !== 'string' || !/^blender-\d+-\d+$/.test(data.software) ||
      typeof data.gpu !== 'boolean' || !['claim','heartbeat'].includes(data.action) ||
      (data.active && (typeof data.active !== 'string' || data.active.length > 64))) {
    return NextResponse.json({message:'Invalid worker'}, {status:400})
  }
  await registry()
  const { host, software, gpu } = data
  await sql`INSERT INTO local_workers VALUES (${user.sub},${host},${software},${gpu},${data.active || null},NOW())
    ON CONFLICT (owner_id,host) DO UPDATE SET seen_at=NOW(), software=EXCLUDED.software,
      gpu=EXCLUDED.gpu, active_job=EXCLUDED.active_job`
  if (data.action !== 'claim' || data.active) return NextResponse.json({job:null})

  // Only fully uploaded, locally routed Blender jobs may leave the queue.
  const [job] = await sql`WITH candidate AS (
    SELECT id FROM jobs
    WHERE manifest->>'local_owner' = ${user.sub}
      AND provider='renderfarm' AND status IN ('pending','queued')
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
