const assert=require('node:assert/strict')
const ts=require('typescript')
const src=require('fs').readFileSync('app/api/auth/device/route.ts','utf8')
const js=ts.transpileModule(src,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText
let active=true, request, allowed=true, issued=0
const sql=async (strings,...v)=>{
 const q=strings.join('?').trim()
 if(q.startsWith('CREATE')||q.startsWith('DELETE FROM desktop_requests WHERE expires'))return []
 if(q.startsWith('INSERT INTO desktop_requests')){request={id:v[0],digest:v[1],network:v[2],app:v[3],match:v[4]};return []}
 if(q.startsWith('SELECT 1'))return active?[{}]:[]
 if(q.startsWith('SELECT id,'))return request&&request.network===v[0]?[{id:request.id,match:request.match}]:[]
 if(q.startsWith('UPDATE desktop')){if(request.parent_jti||request.id!==v[1]||request.match!==v[2]||request.network!==v[3])return [];request.parent_jti=v[0];return [{}]}
 if(q.startsWith('SELECT d.'))return request&&request.digest===v[0]&&request.network===v[1]?[{parent_jti:request.parent_jti,email:request.parent_jti?'test@example.invalid':null}]:[]
 if(q.startsWith('WITH consumed')){if(!active||!request?.parent_jti||request.digest!==v[0]||request.network!==v[1]||v.at(-1)!=='test@example.invalid')return [];request=null;issued++;return [{id:1,email:'test@example.invalid'}]}
 if(q.startsWith('DELETE FROM desktop_requests WHERE digest')){if(request?.digest===v[0])request=null;return []}
 throw Error('Unhandled statement')
}
const mock={'@/lib/db':{sql,initDB:async()=>{}},'@/lib/rateLimit':{getIP:h=>h.ip,rateLimit:async()=>({allowed})},'@/lib/auth-server':{JWT_SECRET:'test-only',SESSION_TTL_MS:60000,verifyToken:async r=>r.auth?{jti:'dashboard',sub:'1'}:null}}
const mod={}
new Function('exports','require',js)(mod,n=>mock[n]||require(n))
async function call(action,values={},auth=false,ip='test'){
 const response=await mod.POST({json:async()=>({action,...values}),headers:{ip},auth})
 assert.equal(response.headers.get('Cache-Control'),'no-store')
 return {status:response.status,...await response.json()}
}
;(async()=>{
 assert.equal((await call('pending')).status,401)
 assert.equal((await call('start',{app:'bad'})).status,400)
 allowed=false;assert.equal((await call('start',{app:'Blender'})).status,429);allowed=true
 for(const app of ['Blender','Companion']){
 const d=await call('start',{app})
 assert.equal(d.secret.length,64)
 assert.equal((await call('pending',{},true,'other')).devices.length,0)
 const dev=(await call('pending',{},true)).devices[0]
 assert.equal(dev.secret,undefined)
 assert.equal((await call('approve',dev)).status,401)
 assert.equal((await call('approve',{...dev,match:'000000'},true)).status,409)
 assert.equal((await call('poll',d)).state,'waiting')
 assert.equal((await call('approve',dev,true)).ok,true)
 assert.equal((await call('approve',dev,true)).status,409)
 assert.equal((await call('poll',{secret:'b'.repeat(64)})).state,'expired')
 const approved=await call('poll',d)
 assert.equal(approved.state,'approved')
 assert.equal(approved.access_token,undefined)
 const finish={secret:d.secret,email:approved.email}
 const res=await Promise.all([call('finish',finish),call('finish',finish)])
 assert.equal(res.filter(x=>x.access_token).length,1)
 const canceled=await call('start',{app});await call('cancel',canceled)
 assert.equal((await call('poll',canceled)).state,'expired')
 }
 assert.equal(issued,2)
 console.log('PASS device flow, cancellation, account confirmation, network isolation, replay, limits')
})().catch(e=>{console.error(e);process.exitCode=1})

