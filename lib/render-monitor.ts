import { sql } from '@/lib/db'

let ready: Promise<void> | undefined
export function ensureMonitor() {
  return ready ??= sql`CREATE TABLE IF NOT EXISTS rf_monitor (
    task_id integer PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    job_id integer NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    attempt timestamptz NOT NULL,
    metrics jsonb,
    jpeg bytea,
    updated timestamptz NOT NULL DEFAULT now()
  )`.then(() => undefined).catch(error => { ready = undefined; throw error })
}

export function metrics(value: unknown) {
  const data = value as Record<string,unknown>
  const output: Record<string,number|string> = {}
  for (const key of ['gpuPct','vramMiB','vramTotalMiB','ramMiB','ramTotalMiB','tempC','sample','samples','elapsedSec','etaSec']) {
    const n = data?.[key]
    if (typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= (key === 'gpuPct' ? 100 : 1e9)) output[key] = Math.round(n)
  }
  for (const key of ['device','stage']) {
    const label = data?.[key]
    if (typeof label === 'string') output[key] = label.slice(0,96)
  }
  return Object.keys(output).length ? output : null
}

export async function preview(value: unknown) {
  if (typeof value !== 'string' || value.length > 87384 || !value.startsWith('/9j/')) return null
  const bytes = Buffer.from(value,'base64')
  if (bytes.length > 65536) return null
  const sharp = (await import('sharp')).default
  const input = sharp(bytes,{limitInputPixels:640*640,failOn:'warning'})
  const info = await input.metadata()
  if (info.format !== 'jpeg' || info.width > 640 || info.height > 640) return null
  // Decode and re-encode without camera data, embedded profiles or other metadata.
  return (await input.resize({width:480,withoutEnlargement:true}).jpeg({quality:68}).toBuffer()).toString('base64')
}

export async function recordAttempt(start: string, job: number, task: number, action: string, data: Record<string,unknown>) {
  const jpeg = action === 'finish' ? await preview(data.previewJpeg) : null
  const telemetry = action === 'renew' ? metrics(data.telemetry) : null
  if (!jpeg && !telemetry) return
  await ensureMonitor()
  await sql`INSERT INTO rf_monitor(task_id,job_id,attempt,metrics,jpeg)
    SELECT id,job_id,started_at,${telemetry ? JSON.stringify(telemetry) : null}::jsonb,decode(${jpeg},'base64')
    FROM tasks WHERE id=${task} AND job_id=${job} AND started_at=${start}::timestamptz
      AND status=${jpeg ? 'done' : 'running'}
    ON CONFLICT(task_id) DO UPDATE SET job_id=excluded.job_id,attempt=excluded.attempt,
      metrics=excluded.metrics,jpeg=excluded.jpeg,updated=now()
    WHERE rf_monitor.attempt<excluded.attempt OR (rf_monitor.attempt=excluded.attempt AND rf_monitor.jpeg IS NULL)`
}
