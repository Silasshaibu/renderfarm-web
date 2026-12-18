import { NextRequest, NextResponse } from 'next/server'
import { verifyToken } from '@/lib/auth-server'
import { sql } from '@/lib/db'

export class InfraError extends Error {
  constructor(message:string, readonly status=400) { super(message) }
}
export function requireThat(value:unknown, message:string, status=400): asserts value {
  if (!value) throw new InfraError(message,status)
}
export function respond(body: unknown, status=200) {
  return NextResponse.json(body,{status,headers:{'Cache-Control':'private, no-store'}})
}
export function failure(error:unknown) {
  if(error instanceof InfraError) return respond({message:error.message},error.status)
  console.error('Infrastructure request failed', error instanceof Error ? error.name : 'unknown')
  return respond({message:'Provider or database unavailable. Check configuration and retry.'},502)
}

// Provider operations must fail closed even if the shared verifier is in outage fallback.
export async function principal(req:NextRequest) {
  const user=await verifyToken(req)
  requireThat(user?.jti && process.env.JWT_SECRET,'Active dashboard session required',401)
  const [row]=await sql`SELECT u.id,u.is_admin,u.is_super_admin FROM users u JOIN user_sessions s ON s.user_id=u.id
    WHERE u.id=${user.sub} AND s.jti=${user.jti} AND NOT s.revoked AND s.expires_at>NOW()
      AND (to_jsonb(u)->>'status') IS DISTINCT FROM 'suspended'`
  requireThat(row,'Session expired',401)
  const admin=Boolean(row.is_admin || row.is_super_admin)
  const allowed=admin || (process.env.RF_STORAGE_USERS || '').split(',').map(v=>v.trim()).includes(String(row.id))
  return {owner:String(row.id),admin,allowed}
}
export function integer(name:string, fallback:number, max:number) {
  const n=Number(process.env[name] ?? fallback)
  return Number.isSafeInteger(n) && n>0 && n<=max ? n : 0
}
export function settings() {
  const env=process.env
  const region=env.RF_AWS_REGION || ''
  const bucket=env.RF_S3_BUCKET || ''
  const s3=env.RF_S3_ENABLED==='true' && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)
    && /^[a-z]{2}-[a-z-]+-\d+$/.test(region)
  const origin=env.RF_DASHBOARD_ORIGIN || ''
  const template=env.RF_EC2_TEMPLATE || ''
  const version=env.RF_EC2_TEMPLATE_VERSION || ''
  const type=env.RF_EC2_TYPE || ''
  const minutes=integer('RF_EC2_MINUTES',30,720)
  const rateCents=integer('RF_EC2_HOURLY_CENTS',0,1000000)
  const estimateCents=Math.ceil(rateCents*(minutes+5)/60)
  const market=env.RF_EC2_MARKET || 'spot'
  const maxWorkers=integer('RF_EC2_MAX_WORKERS',1,32)
  const jobLimit=integer('RF_EC2_JOB_CENTS',500,10000000)
  const dayLimit=integer('RF_EC2_DAY_CENTS',1000,10000000)
  const monthLimit=integer('RF_EC2_MONTH_CENTS',5000,100000000)
  const ready=Boolean(s3 && /^https:\/\/[a-z0-9.-]+$/.test(origin) && /^lt-[a-f0-9]+$/.test(template)
    && /^[1-9]\d*$/.test(version) && /^[a-z0-9-]+\.[a-z0-9]+$/.test(type)
    && ['spot','on-demand'].includes(market) && minutes && rateCents && maxWorkers && jobLimit && dayLimit && monthLimit
    && env.RF_EC2_WATCHDOG==='true' && (env.CRON_SECRET?.length || 0)>=32)
  const limit=integer('RF_CLOUDINARY_CREDITS',20,25)
  return {region,bucket,s3,origin,template,version,
    ec2:{enabled:env.RF_EC2_ENABLED==='true',ready,type,market,minutes,rateCents,estimateCents,maxWorkers,jobLimit,dayLimit,monthLimit},
    cloudinary:{enabled:env.RF_CLOUDINARY_ENABLED==='true',ready:Boolean(limit && env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET),limit}}
}

