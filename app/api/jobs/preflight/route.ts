import { validHash, verifiedUrls } from '@/lib/asset-history'
import { NextRequest, NextResponse } from 'next/server'
import { verifyToken } from '@/lib/auth-server'
import { initDB } from '@/lib/db'
import { googleReservation } from '@/lib/gcp/budget'
import { validBudget } from '@/lib/infra/routing'
import { planCloudTasks } from '@/lib/utils/frames'



// POST /api/jobs/preflight
// Body: { assets: [{ sha256: string }] }
// Returns: { missing: string[] } — SHA256s not yet in the assets table
export async function POST(req: NextRequest) {
  const user = await verifyToken(req)
  if (!user) return NextResponse.json({ message: 'Unauthorized' }, { status: 401 })

  await initDB()

  const body = await req.json() as { assets?: { sha256: string }[], farm?: string,
    frames?: string, machine_type?: string, chunk_size?: number, budget_cents?: number,
    use_scout_frames?: boolean, scout_frames?: string }
  if (body.farm) {
    const farm = body.farm
    const deny = (message: string) => NextResponse.json({ farm, ready: false, message })
    if (!['lan','hybrid','aws','gcp','s3'].includes(farm)) return deny('Unknown render mode')
    if (['aws','hybrid','gcp'].includes(farm) && !validBudget(body.budget_cents))
      return deny('Choose a positive compute budget.')
    if (farm === 'gcp') {
      if (!process.env.GCP_BUCKET_NAME || !process.env.GCP_SERVICE_ACCOUNT_KEY)
        return deny('Google Cloud storage is not configured.')
      try {
        const cost = googleReservation(body.machine_type)
        const tasks = planCloudTasks(String(body.frames || ''), Number(body.chunk_size || 1),
          body.use_scout_frames === true, String(body.scout_frames || ''))
        const total = cost.cents * tasks.length
        if (!tasks.length || total > Number(body.budget_cents))
          return deny('Google Cloud reservation requires ' + total + ' cents.')
      } catch (e) { return deny(e instanceof Error ? e.message : 'Invalid Google Cloud plan') }
    } else if (farm !== 'lan') {
      const { settings, principal } = await import('@/lib/infra/config')
      if (!settings().s3 || !(await principal(req)).allowed) return deny('S3 access is disabled.')
    }
    return NextResponse.json({ farm, ready: true })
  }
  const assets = body.assets ?? []

  if (!Array.isArray(assets)) {
    return NextResponse.json({ message: 'assets must be an array' }, { status: 400 })
  }

  const requested = Array.from(new Set(assets.map(a => a?.sha256).filter(validHash)))
  const urls = await verifiedUrls(user.sub, requested)
  return NextResponse.json({ owner: user.sub, urls, missing: requested.filter(h => !urls[h]) })
}
