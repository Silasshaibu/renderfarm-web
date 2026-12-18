import { v2 as cloud } from 'cloudinary'
import sharp from 'sharp'
import { createHash } from 'node:crypto'
import { GetObjectCommand } from '@aws-sdk/client-s3'
import { checkObject,store } from './storage'
import { settings,requireThat } from './config'

function configure(){
  const {cloudinary:c}=settings()
  requireThat(c.enabled && c.ready,'Cloudinary previews are disabled or unconfigured',503)
  cloud.config({cloud_name:process.env.CLOUDINARY_CLOUD_NAME,api_key:process.env.CLOUDINARY_API_KEY,
    api_secret:process.env.CLOUDINARY_API_SECRET,secure:true})
}
let cached:{at:number;credits:number}|undefined
export async function usage() {
  configure()
  if(cached && Date.now()-cached.at<60000) return cached.credits
  const info=await cloud.api.usage()
  const credits=info?.credits?.usage
  requireThat(typeof credits==='number' && Number.isFinite(credits) && credits>=0,'Cloudinary usage unavailable',503)
  cached={at:Date.now(),credits}
  return credits
}
export async function preview(key:string){
  configure()
  const credits=await usage()
  requireThat(credits+0.01<=settings().cloudinary.limit,'Preview quota reached. Download the S3 frame instead.',429)
  const head=await checkObject(key)
  requireThat(head?.ContentLength && head.ContentLength<=32*1024**2,'Preview source must be under 32 MiB')
  const {client,Bucket}=store()
  const image=await client.send(new GetObjectCommand({Bucket,Key:key,IfMatch:head.ETag}))
  const bytes=await image.Body?.transformToByteArray()
  requireThat(bytes && bytes[0]===137 && bytes[1]===80,'Expected a PNG')
  const jpg=await sharp(bytes,{limitInputPixels:50000000}).resize(960,540,{fit:'inside',withoutEnlargement:true})
    .jpeg({quality:75}).toBuffer()
  const public_id='renderfarm/'+createHash('sha256').update(key).digest('hex')
  await cloud.uploader.upload('data:image/jpeg;base64,'+jpg.toString('base64'),{
    public_id,type:'authenticated',overwrite:false,resource_type:'image'
  })
  // Allow for delayed usage reporting during the one-minute cache interval.
  if(cached) cached.credits+=0.01
  return cloud.utils.private_download_url(public_id,'jpg',{
    type:'authenticated',expires_at:Math.floor(Date.now()/1000)+300,attachment:false
  })
}

