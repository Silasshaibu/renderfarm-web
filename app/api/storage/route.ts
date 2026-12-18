import type { NextRequest } from 'next/server'
import { sql } from '@/lib/db'
import { principal, failure, respond, requireThat } from '@/lib/infra/config'
import { transfer, outputKey, readUrl } from '@/lib/infra/storage'

export async function POST(req:NextRequest){
  try{
    const {owner,allowed}=await principal(req)
    const body=await req.json().catch(()=>null)
    requireThat(body && typeof body.action==='string','Invalid request')
    if(body.action==='download' || body.action==='preview'){
      const [job]=await sql`SELECT id,outputs,provider,status FROM jobs WHERE (
        (manifest->>'local_owner'=${owner} AND provider IN ('aws','s3','renderfarm'))
        OR (provider='gcp' AND manifest->>'storage_owner'=${owner}))
        AND (id::text=${String(body.jobId||'')} OR job_number=${String(body.jobNumber||'')})`
      requireThat(job && Array.isArray(job.outputs),'No such job',404)
      const index=body.ref ? job.outputs.indexOf(body.ref) : body.index
      requireThat(Number.isSafeInteger(index) && index>=0 && index<job.outputs.length,'Missing output',404)
      if(job.provider==='gcp' || job.provider==='renderfarm'){
        requireThat(body.action==='download','Previews require S3 storage')
        if(job.provider==='gcp'){
          requireThat(['success','downloaded'].includes(job.status),'Rendering is incomplete',409)
          const {getSignedDownloadUrls}=await import('@/lib/gcp/storage')
          const urls=await getSignedDownloadUrls(String(job.id))
          requireThat(urls[index],'Output unavailable',404)
          return respond({url:urls[index]})
        }
        const url=job.outputs[index]
        requireThat(typeof url==='string' && /^https:\/\/[a-z0-9-]+\.public\.blob\.vercel-storage\.com\//i.test(url),'Unsupported legacy link')
        return respond({url})
      }
      requireThat(allowed,'Private storage access not enabled',403)
      const key=outputKey(owner,job.id,job.outputs[index])
      const url=body.action==='download'?await readUrl(key):await (await import('@/lib/infra/preview')).preview(key)
      return respond({url})
    }
    requireThat(allowed,'Private storage access not enabled',403)
    return respond(await transfer(owner,body))
  }catch(e){return failure(e)}
}

