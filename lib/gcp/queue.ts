// One persistent reservation per task and per farm slot. Never store callback secrets.
type Query = (strings: TemplateStringsArray, ...args: unknown[]) => Promise<Record<string, unknown>[]>
export const scheduled = () => process.env.GCP_SCHEDULER === 'true'

export async function initQueue(db: Query) {
  await db`CREATE TABLE IF NOT EXISTS render_queue (
    job_id bigint NOT NULL, idx integer NOT NULL, config jsonb NOT NULL,
    slot integer UNIQUE, claimed_at timestamptz, attempts integer NOT NULL DEFAULT 0,
    queued_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(job_id,idx)
  )`
}

export async function enqueue(db: Query, job: string, indices: number[], config: object) {
  await initQueue(db)
  await db`INSERT INTO render_queue(job_id,idx,config)
    SELECT ${job}, i::int, ${JSON.stringify(config)}::jsonb
    FROM jsonb_array_elements_text(${JSON.stringify(indices)}::jsonb) AS ids(i)
    ON CONFLICT(job_id,idx) DO NOTHING`
}

export async function claim(db: Query, limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64) throw Error('Invalid GCP_MAX_WORKERS')
  // Row locks exclude overlapping ticks. The slot constraint also fences concurrent inserts.
  return db`WITH free AS (
    SELECT n, row_number() OVER (ORDER BY n) AS pos FROM generate_series(1,${limit}::int) n
    WHERE NOT EXISTS (SELECT 1 FROM render_queue WHERE slot=n)
  ), candidates AS (
    SELECT q.job_id,q.idx,q.queued_at,t.start_frame,t.end_frame
    FROM render_queue q JOIN jobs j ON j.id=q.job_id
    JOIN tasks t ON t.job_id=q.job_id AND t.frame_index=q.idx
    WHERE q.slot IS NULL AND t.status IN ('pending','queued')
      AND j.status IN ('running','pending','queued') AND t.start_frame IS NOT NULL AND t.end_frame IS NOT NULL
    ORDER BY q.queued_at,q.job_id,q.idx
    LIMIT (SELECT greatest(0,${limit}::int-count(slot)) FROM render_queue)
    FOR UPDATE OF q SKIP LOCKED
  ), ranked AS (
    SELECT *,row_number() OVER (ORDER BY queued_at,job_id,idx) AS pos FROM candidates
  )
  UPDATE render_queue q SET slot=f.n,claimed_at=now(),attempts=q.attempts+1
    FROM ranked r JOIN free f ON f.pos=r.pos
    WHERE q.job_id=r.job_id AND q.idx=r.idx
    RETURNING q.*,r.start_frame,r.end_frame`
}

// Only call after provider-confirmed absence. Stale probes must never release newer attempts.
export async function release(db: Query, row: Record<string, unknown>, maxAttempts: number) {
  return db`WITH released AS (
    UPDATE render_queue SET slot=NULL,claimed_at=NULL,queued_at=now()
    WHERE job_id=${row.job_id} AND idx=${row.idx} AND attempts=${row.attempts} AND slot=${row.slot}
    RETURNING job_id,idx,attempts
  ) UPDATE tasks t SET status=CASE WHEN r.attempts >= ${maxAttempts} THEN 'failed' ELSE 'pending' END,
    started_at=NULL FROM released r WHERE t.job_id=r.job_id AND t.frame_index=r.idx
    AND t.status IN ('running','pending','queued') RETURNING t.status`
}
