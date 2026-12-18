import { NextRequest, NextResponse } from 'next/server'
import { verifyToken } from '@/lib/auth-server'
import { sql } from '@/lib/db'
import { ensureMonitor } from '@/lib/render-monitor'

export async function GET(req: NextRequest, context: {params: Promise<{jobNumber:string}>}) {
  const user = await verifyToken(req)
  const headers = {'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}
  if (!user) return NextResponse.json({}, {status:401,headers})
  const {jobNumber} = await context.params
  const frame = req.nextUrl.searchParams.get('frame')
  if (frame !== null && !/^\d{1,7}$/.test(frame)) return NextResponse.json({}, {status:400,headers})
  await ensureMonitor()
  if (frame !== null) {
    const [row] = await sql`SELECT encode(m.jpeg,'base64') AS jpeg FROM jobs j
      JOIN tasks t ON t.job_id=j.id JOIN rf_monitor m ON m.task_id=t.id AND m.job_id=j.id
      WHERE j.job_number=${jobNumber} AND j.manifest->>'local_owner'=${user.sub}
      AND t.frame_number=${Number(frame)} AND t.status='done' AND m.attempt=t.started_at AND m.jpeg IS NOT NULL`
    if (!row) return NextResponse.json({}, {status:404,headers})
    return new NextResponse(new Uint8Array(Buffer.from(row.jpeg,'base64')), {headers:{...headers,'Content-Type':'image/jpeg'}})
  }
  const rows = await sql`SELECT t.frame_number AS frame,t.worker_host AS host,m.metrics,
      m.jpeg IS NOT NULL AS preview,m.updated
    FROM jobs j JOIN tasks t ON t.job_id=j.id JOIN rf_monitor m ON m.task_id=t.id AND m.job_id=j.id
    WHERE j.job_number=${jobNumber} AND j.manifest->>'local_owner'=${user.sub}
      AND m.attempt=t.started_at AND (
        (j.status='running' AND t.status='running' AND m.metrics IS NOT NULL AND m.updated>now()-interval '90 seconds')
        OR (t.status='done' AND m.jpeg IS NOT NULL))
    ORDER BY t.frame_number`
  return NextResponse.json(rows,{headers})
}
