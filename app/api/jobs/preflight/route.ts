import { validHash, verifiedUrls } from '@/lib/asset-history'
import { NextRequest, NextResponse } from 'next/server'
import { verifyToken } from '@/lib/auth-server'
import { sql, initDB } from '@/lib/db'



// POST /api/jobs/preflight
// Body: { assets: [{ sha256: string }] }
// Returns: { missing: string[] } — SHA256s not yet in the assets table
export async function POST(req: NextRequest) {
  const user = await verifyToken(req)
  if (!user) return NextResponse.json({ message: 'Unauthorized' }, { status: 401 })

  await initDB()

  const body = await req.json() as { assets?: { sha256: string }[] }
  const assets = body.assets ?? []

  if (!Array.isArray(assets)) {
    return NextResponse.json({ message: 'assets must be an array' }, { status: 400 })
  }

  const requested = Array.from(new Set(assets.map(a => a?.sha256).filter(validHash)))
  const urls = await verifiedUrls(user.sub, requested)
  return NextResponse.json({ owner: user.sub, urls, missing: requested.filter(h => !urls[h]) })
}
