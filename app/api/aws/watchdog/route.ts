import type { NextRequest } from 'next/server'
import { failure,requireThat,respond } from '@/lib/infra/config'
import { ensureLedger,reconcile } from '@/lib/infra/ec2'
export async function POST(req:NextRequest){
  try{
    const secret=process.env.CRON_SECRET
    requireThat(secret && secret.length>=32 && req.headers.get('authorization')==='Bearer '+secret,'Unauthorized',401)
    await ensureLedger()
    return respond(await reconcile())
  }catch(e){return failure(e)}
}
