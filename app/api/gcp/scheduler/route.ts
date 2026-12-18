import { sql } from '@/lib/db'
import { computeClient, GCP_PROJECT, GCP_ZONE, INTERNAL_SECRET } from '@/lib/gcp/clients'
import { spawnRenderVM, type RenderTaskConfig } from '@/lib/gcp/compute'
import { scheduled, initQueue, claim, release } from '@/lib/gcp/queue'
import { syncJobStatus } from '@/lib/jobs/sync'

export const maxDuration = 120

// Called by a trusted timer. Failed probes never free capacity.
export async function POST(req: Request) {
  const key = process.env.RENDER_SCHEDULER_SECRET
  if (!scheduled() || !key || req.headers.get('authorization') !== 'Bearer ' + key)
    return new Response(null, { status: 403 })
  const url = process.env.NEXT_PUBLIC_APP_URL
  if (!url || !INTERNAL_SECRET || !GCP_PROJECT || !GCP_ZONE)
    return Response.json({ error: 'Missing worker configuration' }, { status: 503 })

  await initQueue(sql)
  const workers = await sql`
    SELECT q.*, j.status AS job_status,t.status AS task_status,
      q.claimed_at < now() - interval '5 minutes' AS overdue
    FROM render_queue q LEFT JOIN jobs j ON j.id=q.job_id
    LEFT JOIN tasks t ON t.job_id=q.job_id AND t.frame_index=q.idx
    WHERE q.slot IS NOT NULL`
  const observed = await Promise.all(workers.map(async row => {
    const name = 'render-' + row.job_id + '-c' + row.idx
    const ref = { project: GCP_PROJECT, zone: GCP_ZONE, instance: name }
    let state = 'unknown'
    try {
      const [vm] = await computeClient.get(ref)
      state = vm.status || 'unknown'
      if (vm.labels?.['managed-by'] !== 'renderfarm' || vm.labels?.['job-id'] !== String(row.job_id) || vm.labels?.attempt !== String(row.attempts)) return { name, state: 'label mismatch' }
      if (state === 'TERMINATED' || row.job_status === 'killed' || row.task_status === 'killed' ||
          (row.overdue && ['success','complete','downloaded'].includes(String(row.task_status)))) {
        await computeClient.delete(ref)
        state = 'deleting'
      }
    } catch (error) {
      const code = (error as { code?: number }).code
      if ((code === 404 || code === 5) && (row.overdue || ['complete','success','downloaded'].includes(String(row.task_status)))) {
        const result = await release(sql, row, 3)
        state = String(result[0]?.status ?? 'released')
        if (state === 'failed') await syncJobStatus(Number(row.job_id),String(row.job_id),String(row.job_status))
      }
    }
    return { name, state }
  }))

  const limit = Number(process.env.GCP_MAX_WORKERS ?? 2)
  const claims = await claim(sql, limit)
  const started = await Promise.allSettled(claims.map(async row => {
    const jobId = String(row.job_id)
    const [task] = await sql`SELECT t.start_frame FROM tasks t JOIN jobs j ON j.id=t.job_id
      WHERE t.job_id=${jobId} AND t.frame_index=${row.idx} AND t.status IN ('pending','queued')
      AND j.status IN ('pending','running','queued')`
    if (!task) return null
    return spawnRenderVM({
      ...(row.config as RenderTaskConfig), jobId, chunkIndex: Number(row.idx),
      startFrame: Number(row.start_frame), endFrame: Number(row.end_frame), attempt: Number(row.attempts)
    }, url, INTERNAL_SECRET)
  }))
  return Response.json({ limit, observed, launches: started.map(r =>
    r.status === 'fulfilled' ? r.value : 'Launch uncertain. Reservation retained for reconciliation.') })
}
