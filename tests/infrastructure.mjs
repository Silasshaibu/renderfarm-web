import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {readFileSync} from 'node:fs'
import ts from 'typescript'
import {PGlite} from '@electric-sql/pglite'
import sharp from 'sharp'
const require=createRequire(import.meta.url)

test('private storage, scoped worker leases, EC2 budgets, outage recovery and authenticated previews',async t=>{
  const pg=new PGlite()
  t.after(()=>pg.close())
  const sql=async(parts,...values)=>(await pg.query(parts.reduce((a,b,i)=>a+'$'+i+b),values)).rows
  await pg.exec(`CREATE TABLE jobs(id serial primary key,job_number text,manifest jsonb,software text default 'blender-5-2',
    status text default 'pending',frames text default '1-1',provider text default 'aws',priority int default 5,
    held_for_debt boolean default false,held_for_card boolean default false,gcs_scene_path text,
    assets_total int default 1,assets_uploaded int default 1,worker_host text,status_description text,updated_at timestamptz,outputs jsonb);
    CREATE TABLE tasks(id serial PRIMARY KEY,job_id int,frame_index int,frame_number int,start_frame int,end_frame int,
      status text,started_at timestamptz,completed_at timestamptz,worker_host text,output_url text,unique(job_id,frame_index))`)
  const env={RF_AWS_REGION:'us-east-1',RF_S3_BUCKET:'render-test',RF_S3_ENABLED:'true',RF_EC2_TYPE:'g5.xlarge',
    RF_EC2_TEMPLATE:'lt-abcd',RF_EC2_TEMPLATE_VERSION:'1',RF_EC2_WATCHDOG:'true',CRON_SECRET:'x'.repeat(32),
    RF_EC2_HOURLY_CENTS:'120', RF_EC2_JOB_CENTS:'100', RF_EC2_DAY_CENTS:'140',RF_EC2_MONTH_CENTS:'200',
    RF_DASHBOARD_ORIGIN:'https://dashboard.example.org',CLOUDINARY_API_KEY:'test',CLOUDINARY_API_SECRET:'test',
    CLOUDINARY_CLOUD_NAME:'test',RF_CLOUDINARY_ENABLED:'true'}
  const s3=require('@aws-sdk/client-s3'),aws=require('@aws-sdk/client-ec2')
  const calls=[],objects=new Map()
  let mode='ok',state='running',credits=24,thumbnail
  class Compute{
    async send(cmd){
      calls.push(cmd)
      if(cmd instanceof aws.RunInstancesCommand && mode==='timeout')throw Error('timeout')
      if(cmd instanceof aws.DescribeInstancesCommand)return {Reservations:[{Instances:[{InstanceId:'i-test',State:{Name:state}}]}]}
      if(cmd instanceof aws.TerminateInstancesCommand)state='terminated'
      return {Instances:[{InstanceId:'i-test'}]}
    }
  }
  class Bucket extends s3.S3Client{
    constructor(opts){super({...opts,credentials:{accessKeyId:'test',secretAccessKey:'test'}})}
    async send(cmd){
      if(cmd instanceof s3.CreateMultipartUploadCommand)return {UploadId:'upload'}
      const data=objects.get(cmd.input.Key)
      if(!data) throw Object.assign(Error('missing'),{$metadata:{httpStatusCode:404}})
      return data
    }
  }
  const mocks={'next/server':{NextResponse:Response},'@/lib/db':{sql},'@/lib/auth-server':{verifyToken:async req=>req.user},
    '@aws-sdk/client-s3':{...s3,S3Client:Bucket},'@aws-sdk/client-ec2':{...aws,EC2Client:Compute},
    cloudinary:{v2:{config(){},api:{usage:async()=>({credits:{usage:credits}})},
      uploader:{upload:async(data,opts)=>{assert.equal(opts.type,'authenticated');thumbnail=data}},
      utils:{private_download_url:()=> 'private'}}}}
  function load(file){
    const output={}
    const source=readFileSync(new URL('../'+file+'.ts',import.meta.url),'utf8')
    const js=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText
    new Function('require','exports','process',js)(k=>mocks[k]??require(k),output,{env})
    return output
  }
  for(const name of ['config','storage','ec2','preview']){
    mocks['./'+name]=mocks['@/lib/infra/'+name]=load('lib/infra/'+name)
  }
  mocks['@/lib/render-monitor']=load('lib/render-monitor')
  const ec=mocks['./ec2'],store=mocks['./storage']
  const sha256='a'.repeat(64),spec={action:'asset',sha256,size:10}
  const asset=await store.transfer('1',spec)
  const signed=new URL(asset.url)
  assert.equal(signed.searchParams.get('x-amz-checksum-sha256'),Buffer.from(sha256,'hex').toString('base64'))
  assert.match(signed.searchParams.get('X-Amz-SignedHeaders'),/content-length/)
  assert.match(signed.searchParams.get('X-Amz-SignedHeaders'),/content-type/)
  assert.equal(asset.ref,'s3://render-test/owners/1/assets/'+sha256)
  const big=await store.transfer('1',{...spec,size:store.partSize+1})
  assert.equal(big.uploadId,'upload')
  await assert.rejects(store.transfer('1',{...spec,action:'complete',size:store.partSize+1,uploadId:'upload',parts:[]}))
  const manifest={layout:'blender-tree-v1',storage:'s3',frame_start:1,frame_end:1,instance_type:'CPU',
    local_owner:'1',assets:[{sha256,blob_url:asset.ref}]}
  await assert.rejects(store.resolveManifest('2',structuredClone(manifest)))
  for(const name of ['first','second','third']) await sql`INSERT INTO jobs(job_number,manifest) VALUES(${name},${JSON.stringify(manifest)}::jsonb)`
  await ec.ensureLedger()
  await assert.rejects(ec.launch('1',1),/disabled/)
  env.RF_EC2_ENABLED='true'
  await assert.rejects(ec.launch('1',1),/offline/)
  await ec.reconcile()
  await assert.rejects(ec.launch('2',1))
  await assert.rejects(ec.launch('1',1),/Job budget exhausted/)
  await pg.exec(`UPDATE jobs SET manifest=manifest || '{"budget_cents":100}'::jsonb`)
  const launches=await Promise.allSettled([ec.launch('1',1),ec.launch('1',1)])
  assert.equal(launches.filter(x=>x.status==='fulfilled').length,1)
  assert.equal(calls.length,1)
  const run=calls[0].input
  assert.equal(run.MaxCount,1)
  assert.equal(run.InstanceInitiatedShutdownBehavior,'terminate')
  assert.equal(run.InstanceMarketOptions.SpotOptions.MaxPrice,'1.20')
  const script=Buffer.from(run.UserData,'base64').toString()
  const token=script.match(/RF_EC2_TOKEN=([a-f0-9]+)/)[1]
  assert.match(script,/shutdown -h \+30/)
  await assert.rejects(ec.identity('0'.repeat(64)))
  assert.equal((await ec.identity(token)).job_id,1)
  const handler=load('app/api/workers/route')
  const req=(action,fields={},cloud=true)=>handler.POST({user:{sub:'1'},nextUrl:{pathname:cloud?'/api/aws/worker':'/api/workers'},
    headers:new Headers({authorization:'Bearer '+token}),json:async()=>({host:'desktop',action,software:'blender-5-2',gpu:false,protocol:2,...fields})}).then(r=>r.json())
  assert.equal((await req('claim',{},false)).job,null)
  const {job}=await req('claim')
  assert.equal(job.jobNumber,'first')
  assert.equal(job.storage,'s3')
  assert.match(job.manifest.assets[0].blob_url,/X-Amz-Signature=/)
  const {lease}=job
  const grant=await req('output',{lease,sha256,size:10})
  const key=store.outputKey('1',1,grant.ref)
  assert.throws(()=>store.outputKey('2',1,grant.ref))
  const png=await sharp({create:{width:1920,height:1080,channels:3,background:'#112233'}}).png().toBuffer()
  objects.set(key,{ContentLength:png.length,ChecksumSHA256:Buffer.from(sha256,'hex').toString('base64'),Body:{transformToByteArray:async()=>png}})
  assert.equal((await req('finish',{lease,url:grant.ref})).accepted,true)
  // Exercise real session checks for the dashboard, private links and desktop worker.
  env.JWT_SECRET='test-only'
  env.RF_STORAGE_USERS='2'
  await pg.exec(`ALTER TABLE jobs ADD COLUMN title text;
    CREATE TABLE users(id int, is_admin boolean, is_super_admin boolean);
    INSERT INTO users VALUES(1,true,false),(2,false,false);
    CREATE TABLE user_sessions(user_id int, jti text, expires_at timestamptz, revoked boolean);
    INSERT INTO user_sessions VALUES(1,'one',now()+interval '1 hour',false),(2,'two',now()+interval '1 hour',false)`)
  const owner={sub:'1',jti:'one'},other={sub:'2',jti:'two'}
  const dashboard=load('app/api/infrastructure/route')
  const privateLinks=load('app/api/storage/route')
  const link=user=>privateLinks.POST({user,json:async()=>({action:'download',jobNumber:'first',ref:grant.ref})})
  assert.match((await (await link(owner)).json()).url,/X-Amz-Signature=/)
  assert.equal((await link(other)).status,404)
  assert.equal((await link({...owner,jti:'two'})).status,401)
  assert.equal((await dashboard.POST({user:other,json:async()=>({action:'launch',jobId:2})})).status,403)
  const snapshot=await (await dashboard.GET({user:owner})).json()
  assert.equal(snapshot.jobs.length,3)
  assert.equal(snapshot.ec2.active,1)
  assert.equal(snapshot.ec2.daySpent,70)
  assert.equal((await (await dashboard.GET({user:other})).json()).jobs.length,0)
  const desktop=async()=> (await handler.POST({user:owner,json:async()=>({host:'desktop',storage:'s3',protocol:2,
    action:'claim',software:'blender-5-2',gpu:false})})).json()
  assert.equal((await desktop()).job,null)
  await sql`INSERT INTO jobs(job_number,manifest,provider) VALUES('local',${JSON.stringify(manifest)}::jsonb,'s3')`
  assert.equal((await desktop()).job.jobNumber,'local')
  mocks['@/lib/gcp/storage']={getSignedDownloadUrls:async id=>['https://storage.googleapis.com/test/'+id]}
  const blob='https://example.public.blob.vercel-storage.com/1.png'
  for(const [provider,field] of [['gcp','storage_owner'],['renderfarm','local_owner']]){
    const [saved]=await sql`INSERT INTO jobs(job_number,manifest,provider,status,outputs)
      VALUES(${provider},${JSON.stringify({[field]:'1'})}::jsonb,${provider},'success',${JSON.stringify([blob])}::jsonb) RETURNING id`
    const resolve=(user,action='download')=>privateLinks.POST({user,json:async()=>({action,jobId:saved.id,index:0})})
    assert.equal((await resolve(other)).status,404)
    assert.equal((await resolve(owner,'preview')).status,400)
    assert.equal((await (await resolve(owner)).json()).url,provider==='gcp'?'https://storage.googleapis.com/test/'+saved.id:blob)
  }
  assert.equal((await (await dashboard.GET({user:owner})).json()).jobs.length,6)
  if(process.env.RF_SCENE_FIXTURES) {
    for(const [scene,count] of [['simple',1],['linked',16]]){
      const tree=JSON.parse(readFileSync(process.env.RF_SCENE_FIXTURES+'/infra-'+scene+'.json','utf8'))
      assert.equal(tree.assets.length,count)
      await store.resolveManifest('1',tree)
      for(const a of tree.assets) assert.match(a.blob_url,/X-Amz-Signature=/)
    }
  }
  assert.equal((await req('claim')).job,null)
  assert.equal((await sql`SELECT status FROM jobs WHERE id=2`)[0].status,'pending')
  await assert.rejects(mocks['./preview'].preview(key),/quota/)
  credits=0
  assert.equal(await load('lib/infra/preview').preview(key),'private')
  assert.equal((await sharp(Buffer.from(thumbnail.split(',')[1],'base64')).metadata()).width,960)
  await sql`UPDATE rf_ec2_runs SET expires=now()-interval '1 second'`
  await ec.reconcile()
  assert.equal(state,'terminated')
  await ec.reconcile()
  await assert.rejects(ec.identity(token))
  await sql`UPDATE jobs SET status='pending' WHERE id=1`
  await assert.rejects(ec.launch('1',1),/Job budget/)
  mode='timeout'
  await assert.rejects(ec.launch('1',2),/unconfirmed/)
  await assert.rejects(ec.launch('1',2),/active reservation/)
  await assert.rejects(ec.launch('1',3),/capacity/)
  env.RF_EC2_MAX_WORKERS='2'
  await assert.rejects(ec.launch('1',3),/Daily/)
  env.RF_EC2_DAY_CENTS='1000'
  await assert.rejects(ec.launch('1',3),/Monthly/)
})
