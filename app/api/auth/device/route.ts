import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'
import jwt from 'jsonwebtoken'
import { NextRequest, NextResponse } from 'next/server'
import { initDB, sql } from '@/lib/db'
import { JWT_SECRET, SESSION_TTL_MS, verifyToken } from '@/lib/auth-server'
import { getIP, rateLimit } from '@/lib/rateLimit'

const hash = (v:string) => createHash('sha256').update(v).digest('hex')
const reply = (value:object,status=200) => NextResponse.json(value,{status,headers:{'Cache-Control':'no-store'}})
const expired = () => reply({state:'expired'})
let schema: Promise<void> | undefined
async function prepare() {
  await initDB()
  await sql`CREATE TABLE IF NOT EXISTS desktop_requests (
    id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, network TEXT NOT NULL,
    app TEXT NOT NULL, match TEXT NOT NULL, parent_jti TEXT,
    expires_at TIMESTAMPTZ NOT NULL, UNIQUE(network,match))`
}

export async function POST(req:NextRequest) {
  const body = await req.json().catch(()=>null)
  const action = body?.action
  const ip = getIP(req.headers)
  const network = hash(ip)
  const invalid = () => reply({message:'Invalid device request'},400)
  if (!['start','pending','approve','reject','poll','finish','cancel'].includes(action)) return invalid()
  if (ip==='unknown') return reply({message:'Use the manual pairing code on this network'},400)
  await (schema ??= prepare().catch(err=>{ schema=undefined; throw err }))
  if (action==='start') {
    if (!['Blender','Companion'].includes(body.app)) return invalid()
    if (!(await rateLimit('device:start:'+network,12,300)).allowed) return reply({message:'Wait before retrying'},429)
    const secret=randomBytes(32).toString('hex')
    const match=String(randomInt(100000,1000000))
    await sql`DELETE FROM desktop_requests WHERE expires_at<=NOW()`
    await sql`INSERT INTO desktop_requests(id,digest,network,app,match,expires_at)
      VALUES (${randomUUID()},${hash(secret)},${network},${body.app},${match},NOW()+interval '5 minutes')`
    return reply({state:'waiting',secret,match})
  }
  if (['pending','approve','reject'].includes(action)) {
    const u=await verifyToken(req)
    if (!u?.jti) return reply({message:'Sign in on the dashboard'},401)
    const valid=await sql`SELECT 1 FROM user_sessions WHERE jti=${u.jti} AND user_id=${Number(u.sub)}
      AND source IN ('web','dashboard') AND NOT revoked AND expires_at>NOW()`
    if (!valid.length) return reply({message:'Use a signed-in dashboard'},403)
    if (action==='pending'){
      const devices=await sql`SELECT id, app, match FROM desktop_requests WHERE network=${network}
        AND expires_at>NOW() AND parent_jti IS NULL ORDER BY expires_at DESC LIMIT 12`
      return reply({devices})
    }
    if (typeof body.id!=='string' || typeof body.match!=='string') return invalid()
    const changed = action==='approve'
      ? await sql`UPDATE desktop_requests SET parent_jti=${u.jti} WHERE id=${body.id}
        AND match=${body.match} AND network=${network} AND expires_at>NOW() AND parent_jti IS NULL RETURNING id`
      : await sql`DELETE FROM desktop_requests WHERE id=${body.id} AND match=${body.match}
        AND network=${network} AND parent_jti IS NULL RETURNING id`
    return changed.length ? reply({ok:true}) : reply({message:'Request ended. Refresh and try again.'},409)
  }
  if(typeof body.secret!=='string'||!/^[0-9a-f]{64}$/.test(body.secret))return invalid()
  const digest=hash(body.secret)
  if(action==='cancel'){
    await sql`DELETE FROM desktop_requests WHERE digest=${digest}`
    return reply({ok:true})
  }
  if(action==='poll'){
    const rows=await sql`SELECT d.parent_jti,u.email FROM desktop_requests d
      LEFT JOIN user_sessions s ON s.jti=d.parent_jti AND NOT s.revoked AND s.expires_at>NOW()
      LEFT JOIN users u ON u.id=s.user_id WHERE d.digest=${digest} AND d.network=${network} AND d.expires_at>NOW()`
    if (!rows.length || (rows[0].parent_jti && !rows[0].email)) return expired()
    return rows[0].email ? reply({state:'approved',email:rows[0].email}) : reply({state:'waiting'})
  }
  if (typeof body.email!=='string') return invalid()
  const jti=randomUUID()
  const expires=new Date(Date.now()+SESSION_TTL_MS).toISOString()
  const rows=await sql`WITH consumed AS (
    DELETE FROM desktop_requests WHERE digest=${digest} AND network=${network}
    AND expires_at>NOW() AND parent_jti IS NOT NULL RETURNING parent_jti,app
  ), issued AS (
    INSERT INTO user_sessions(user_id,jti,ip_address,user_agent,expires_at,source,last_used_at)
    SELECT u.id,${jti},${ip},d.app || ' / approved device',${expires},'electron',NOW()
    FROM consumed d JOIN user_sessions s ON s.jti=d.parent_jti JOIN users u ON u.id=s.user_id
    WHERE NOT s.revoked AND s.expires_at>NOW() AND s.source IN ('web','dashboard')
    AND u.email=${body.email} AND (to_jsonb(u)->>'status') IS DISTINCT FROM 'suspended'
    RETURNING user_id
  ) SELECT u.id,u.email,u.is_admin,u.is_super_admin FROM issued JOIN users u ON u.id=issued.user_id`
  const u=rows[0]
  if (!u) return expired()
  const user={id:String(u.id),email:u.email,isAdmin:Boolean(u.is_admin)}
  const access_token=jwt.sign({sub:user.id,email:user.email,isAdmin:user.isAdmin,
    isSuperAdmin:Boolean(u.is_super_admin),jti},JWT_SECRET,{expiresIn:'90d'})
  return reply({state:'connected',access_token,user})
}
