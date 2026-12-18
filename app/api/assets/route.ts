import { validHash, verifiedUrls, present, ownedPath } from '@/lib/asset-history'
import { randomUUID } from 'crypto'
import { NextRequest, NextResponse } from 'next/server'
import { verifyToken } from '@/lib/auth-server'
import { generateClientTokenFromReadWriteToken } from '@vercel/blob/client'
import { sql, initDB } from '@/lib/db'
import path from 'path'



// POST /api/assets?action=token
// Body: { sha256, filename, size_bytes }
// Returns: { exists: true, url } OR { exists: false, clientToken, uploadUrl, pathname }
async function handleToken(req: NextRequest, owner: string) {
  await initDB()

  const body = await req.json() as {
    force?: boolean
    resumePath?: string
    sha256?:     string
    filename?:   string
    size_bytes?: number
  }

  const { sha256, filename } = body

  if (!validHash(sha256)) {
    return NextResponse.json({ message: 'sha256 required' }, { status: 400 })
  }

  if (!body.force) {
    const url = (await verifiedUrls(owner, [sha256]))[sha256]
    if (url) return NextResponse.json({ exists: true, owner, url })
  }
  const ext = path.extname(filename || '')
  const suffix = /^\.[a-zA-Z0-9]{1,20}$/.test(ext) ? ext : ''
  const pathname = body.resumePath || `assets/${owner}/${sha256}/${randomUUID()}${suffix}`
  if (typeof pathname !== 'string' || !ownedPath(pathname, owner, sha256)) {
    return NextResponse.json({ message: 'Invalid upload path' }, { status: 400 })
  }
  if (body.resumePath) {
    const completed = await sql`SELECT blob_url FROM asset_versions WHERE owner_id=${owner}
      AND sha256=${sha256} AND right(blob_url, length(${pathname}::text)) = ${pathname} LIMIT 1`
    if (completed.length) return NextResponse.json({message:'Already finalized'}, {status:409})
  }

  try {
    const clientToken = await generateClientTokenFromReadWriteToken({
      token:           process.env.BLOB_READ_WRITE_TOKEN!,
      pathname,
      // Multipart requests share one path-scoped token across all parts and completion.
      validUntil: Date.now() + (Number(body.size_bytes) >= 32 * 1024 ** 2 ? 4 * 60 * 60 : 10 * 60) * 1000,
      addRandomSuffix: false,
    })

    return NextResponse.json({
      exists: false, owner,
      clientToken,
      uploadUrl:   `https://blob.vercel-storage.com/${pathname}`,
      pathname,
    })
  } catch (err) {
    console.error('[assets/token]', err)
    return NextResponse.json(
      { message: err instanceof Error ? err.message : 'Failed to generate upload token' },
      { status: 500 },
    )
  }
}

// POST /api/assets?action=confirm
// Body: { sha256, url, filename, size_bytes }
// Inserts the asset record into the DB
async function handleConfirm(req: NextRequest, owner: string) {
  await initDB()

  const body = await req.json() as {
    sha256?:     string
    url?:        string
    filename?:   string
    size_bytes?: number
  }

  const { sha256, url, filename, size_bytes } = body

  if (!validHash(sha256) || !url || !URL.canParse(url) || !Number.isSafeInteger(size_bytes)
      || !ownedPath(new URL(url).pathname.slice(1), owner, sha256)) {
    return NextResponse.json({message:'Invalid asset metadata'}, {status:400})
  }
  if (!await present(url, Number(size_bytes))) {
    return NextResponse.json({message:'Stored file missing or size mismatch'}, {status:409})
  }
  await sql`
    INSERT INTO asset_versions (owner_id, sha256, blob_url, filename, size_bytes)
    VALUES (${owner}, ${sha256}, ${url}, ${filename ?? null}, ${Number(size_bytes)})
    ON CONFLICT (owner_id, blob_url) DO NOTHING
  `

  return NextResponse.json({ ok: true })
}

// Route dispatcher — handles both actions in a single file
export async function POST(req: NextRequest) {
  const user = await verifyToken(req)
  if (!user) return NextResponse.json({ message: 'Unauthorized' }, { status: 401 })

  const action = req.nextUrl.searchParams.get('action')

  if (action === 'token') {
    return handleToken(req, user.sub)
  }

  if (action === 'confirm') {
    return handleConfirm(req, user.sub)
  }

  return NextResponse.json(
    { message: 'action query param must be "token" or "confirm"' },
    { status: 400 },
  )
}
