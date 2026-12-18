import { createHash, randomBytes } from 'node:crypto'
import jwt from 'jsonwebtoken'
import { NextRequest, NextResponse } from 'next/server'
import { initDB, sql } from '@/lib/db'
import { JWT_SECRET, makeJti, SESSION_TTL_MS, verifyToken } from '@/lib/auth-server'
import { getIP, rateLimit } from '@/lib/rateLimit'

const digest = (code: string) => createHash('sha256').update(code).digest('hex')
const reply = (data: object, status = 200) =>
  NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } })

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null)
  if (body?.action !== 'issue' && body?.action !== 'redeem') return reply({ message: 'Invalid action' }, 400)
  const ip = getIP(req.headers)
  await initDB()
  if (!(await rateLimit('desktop:' + ip, 20, 300)).allowed) return reply({ message: 'Try again in five minutes' }, 429)
  await sql`CREATE TABLE IF NOT EXISTS desktop_pairings (
    digest TEXT PRIMARY KEY, parent_jti TEXT UNIQUE NOT NULL, expires_at TIMESTAMPTZ NOT NULL
  )`
  if (body.action === 'issue') {
    const user = await verifyToken(req)
    if (!user?.jti) return reply({ message: 'Sign in to the dashboard again' }, 401)
    const code = randomBytes(10).toString('hex').toUpperCase()
    await sql`DELETE FROM desktop_pairings WHERE expires_at <= NOW()`
    await sql`INSERT INTO desktop_pairings VALUES (${digest(code)}, ${user.jti}, NOW() + INTERVAL '2 minutes')
      ON CONFLICT (parent_jti) DO UPDATE SET digest = EXCLUDED.digest, expires_at = EXCLUDED.expires_at`
    return reply({ code })
  }

  const code = String(body.code ?? '').replace(/[\s-]/g, '').toUpperCase()
  const invalid = () => reply({ message: 'Invalid or expired pairing code' }, 400)
  if (!/^[0-9A-F]{20}$/.test(code)) return invalid()
  const jti = makeJti()
  const expiry = new Date(Date.now() + SESSION_TTL_MS).toISOString()
  // Consume once and issue an independent, revocable desktop session atomically.
  const rows = await sql`WITH used AS (
    DELETE FROM desktop_pairings WHERE digest = ${digest(code)} AND expires_at > NOW() RETURNING parent_jti
  ), issued AS (
    INSERT INTO user_sessions (user_id, jti, ip_address, user_agent, expires_at, source, last_used_at)
    SELECT u.id, ${jti}, ${ip}, 'Blender / Companion', ${expiry}, 'electron', NOW()
    FROM used JOIN user_sessions s ON s.jti = used.parent_jti JOIN users u ON u.id = s.user_id
    WHERE NOT s.revoked AND s.expires_at > NOW() AND s.source IN ('web','dashboard')
      AND (to_jsonb(u)->>'status') IS DISTINCT FROM 'suspended'
    RETURNING user_id
  ) SELECT u.id, u.email, u.is_admin, u.is_super_admin FROM issued JOIN users u ON u.id = issued.user_id`
  const u = rows[0]
  if (!u) return invalid()
  const user = { id: String(u.id), email: u.email, isAdmin: Boolean(u.is_admin) }
  const access_token = jwt.sign({ sub: user.id, email: user.email, isAdmin: user.isAdmin,
    isSuperAdmin: Boolean(u.is_super_admin), jti }, JWT_SECRET, { expiresIn: '90d' })
  return reply({ access_token, user })
}
