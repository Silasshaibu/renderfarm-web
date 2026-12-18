import { AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client, UploadPartCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { settings, requireThat, integer } from './config'

export const partSize=64*1024**2
let client:S3Client
export function store() {
  const {region,s3,bucket}=settings()
  requireThat(s3,'Private S3 storage is disabled or incomplete',503)
  client ??= new S3Client({region,requestChecksumCalculation:'WHEN_REQUIRED',maxAttempts:3})
  return {client,Bucket:bucket}
}
function validSize(size:number) {
  const max=integer('RF_S3_MAX_FILE_MIB',16384,512000)
  requireThat(Number.isSafeInteger(size) && size>=0 && max && size<=max*1024**2,'File exceeds the storage policy')
}
export function assetKey(owner:string,hash:string) {
  requireThat(/^[0-9]+$/.test(owner) && typeof hash==='string' && /^[0-9a-f]{64}$/.test(hash),'Invalid asset identity')
  return `owners/${owner}/assets/${hash}`
}
export const ref=(key:string)=>`s3://${store().Bucket}/${key}`
export async function readUrl(key:string) {
  const {client,Bucket}=store()
  return getSignedUrl(client,new GetObjectCommand({Bucket,Key:key}),{expiresIn:1800})
}
export async function checkObject(Key:string,size?:number,sha?:string) {
  const {client,Bucket}=store()
  try {
    const head=await client.send(new HeadObjectCommand({Bucket,Key,ChecksumMode:'ENABLED'}))
    requireThat(size===undefined || head.ContentLength===size,'Uploaded size mismatch',409)
    if(sha) requireThat(head.ChecksumSHA256===Buffer.from(sha,'hex').toString('base64'),'Checksum mismatch',409)
    return head
  } catch(e) {
    if((e as { $metadata?:{httpStatusCode:number} }).$metadata?.httpStatusCode===404) return null
    throw e
  }
}
async function signPut(Key:string,hash:string,size:number,ContentType:string) {
  validSize(size)
  const {Bucket,client}=store()
  const ChecksumSHA256=Buffer.from(hash,'hex').toString('base64')
  const cmd=new PutObjectCommand({Bucket,Key,ContentLength:size,ContentType,ChecksumSHA256})
  return getSignedUrl(client,cmd,{expiresIn:1800,signableHeaders:new Set(['content-type','content-length'])})
}
type Transfer={action:string;sha256:string;size:number;uploadId?:string;partNumber?:number;parts?:{PartNumber:number;ETag:string}[]}
export async function transfer(owner:string,body:Transfer) {
  const {action,sha256,size,uploadId:UploadId,parts}=body
  const {client,Bucket}=store()
  validSize(size)
  const Key=assetKey(owner,sha256)
  const pointer=ref(Key)
  if(action==='asset' || action==='confirm') {
    const existing=await checkObject(Key,size,size<=partSize?sha256:undefined)
    if(existing) return {exists:true,ref:pointer}
    requireThat(action==='asset','Object not found',409)
    if(size<=partSize) return {exists:false,ref:pointer,url:await signPut(Key,sha256,size,'application/octet-stream')}
    const init=await client.send(new CreateMultipartUploadCommand({Bucket,Key,ContentType:'application/octet-stream'}))
    return {exists:false,ref:pointer,uploadId:init.UploadId,partSize}
  }
  requireThat(size>partSize && typeof UploadId==='string' && UploadId.length>0 && UploadId.length<=2048,'Invalid multipart upload')
  const count=Math.ceil(size/partSize)
  if(action==='part') {
    const n=Number(body.partNumber)
    requireThat(Number.isInteger(n) && n>=1 && n<=count,'Invalid part number')
    const ContentLength=Math.min(partSize,size-(n-1)*partSize)
    const cmd=new UploadPartCommand({Bucket,Key,UploadId,PartNumber:n,ContentLength})
    return {url:await getSignedUrl(client,cmd,{expiresIn:1800})}
  }
  if(action==='complete'){
    requireThat(Array.isArray(parts) && parts.length===count && parts.every((p,i)=>p.PartNumber===i+1 &&
      typeof p.ETag==='string' && p.ETag.length>0 && p.ETag.length<256),'Incomplete multipart upload')
    await client.send(new CompleteMultipartUploadCommand({Bucket,Key,UploadId,MultipartUpload:{Parts:parts.map(({PartNumber,ETag})=>({PartNumber,ETag}))}}))
  } else {
    requireThat(action==='abort','Unknown storage action')
    await client.send(new AbortMultipartUploadCommand({Bucket,Key,UploadId}))
  }
  return {ok:true,ref:pointer}
}

export function outputKey(owner:string,id:number,pointer:string) {
  const prefix=`owners/${owner}/outputs/${id}/`
  requireThat(typeof pointer==='string' && pointer.startsWith(ref(prefix)),'Invalid private frame',403)
  const tail=pointer.slice(ref(prefix).length)
  requireThat(/^[a-f0-9-]{36}\/[a-f0-9]{64}\/frame_\d+\.png$/.test(tail),'Invalid output key')
  return prefix+tail
}
export async function outputUpload(owner:string,id:number,lease:string,frame:number,size:number,hash:string){
  requireThat(typeof hash==='string' && /^[a-f0-9]{64}$/.test(hash) && size>0 && size<=5*1024**3,'Invalid frame')
  const key=`owners/${owner}/outputs/${id}/${lease}/${hash}/frame_${String(frame).padStart(4,'0')}.png`
  return {ref:ref(key),url:await signPut(key,hash,size,'image/png')}
}
export async function resolveManifest(owner:string,manifest:{assets:{sha256:string;blob_url:string}[]}) {
  for(const a of manifest.assets){
    const key=assetKey(owner,a.sha256)
    requireThat(a.blob_url===ref(key),'Foreign or invalid asset reference',403)
    a.blob_url=await readUrl(key)
  }
}

