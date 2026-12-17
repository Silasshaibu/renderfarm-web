import { NextRequest, NextResponse } from 'next/server'
import { sql, initDB } from '@/lib/db'
import { INTERNAL_SECRET } from '@/lib/gcp/clients'

// GET /api/gcp/job-assets?jobId=<dbId>
// Internal-only (render VM). Returns the job's dependency assets with resolvable
// download URLs so the VM can fetch them before rendering. Excludes the .blend.
export async function GET(req: NextRequest) {
  const auth = req.headers.get('Authorization')
  if (!INTERNAL_SECRET || auth !== `Bearer ${INTERNAL_SECRET}`) {
    return NextResponse.json({ message: 'Unauthorized' }, { status: 401 })
  }

  const jobId = req.nextUrl.searchParams.get('jobId')
  if (!jobId) return NextResponse.json({ message: 'jobId required' }, { status: 400 })

  await initDB()

  const rows = await sql`SELECT manifest FROM jobs WHERE id = ${jobId} LIMIT 1` as Record<string, unknown>[]
  if (!rows.length) return NextResponse.json({error:"Missing job"}, {status:404})

  let manifest = rows[0].manifest as unknown
  if (typeof manifest === 'string') {
    try { manifest = JSON.parse(manifest) } catch { return NextResponse.json({error:"Invalid manifest"}, {status:422}) }
  }
  const assets = ((manifest as Record<string, unknown>)?.assets ?? []) as Array<{
    path?: string; sha256?: string; type?: string
  }>

  const meta = (manifest ?? {}) as Record<string, unknown>
  const structured = meta.layout === 'blender-tree-v1'
  const dependencies = assets.filter(a => a.type !== 'blend')
  const hashes = dependencies.map(a => a.sha256).filter(Boolean)
  const urls = new Map<string,string>()
  if (hashes.length) {
    const files = await sql`SELECT sha256, blob_url FROM assets WHERE sha256 = ANY(${hashes})`
    for (const file of files) urls.set(String(file.sha256), String(file.blob_url))
  }
  const out = []
  for (const a of dependencies) {
    const url = urls.get(a.sha256 ?? '')
    const rel = a.path ?? ''
    const name = rel.replace(/\\/g, '/').split('/').pop()
    if (!url || !name) {
      if (structured) return NextResponse.json({error:'Missing asset', path:rel}, {status:422})
      continue
    }
    out.push({ rel_path: rel, name, blob_url: url, type: a.type ?? 'file', sha256: a.sha256 })
  }
  return NextResponse.json(structured
    ? {layout:meta.layout, scene_path:meta.scene_path, assets:out}
    : out)
}
