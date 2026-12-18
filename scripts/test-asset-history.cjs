const assert = require('node:assert/strict')
const ts = require('typescript')
const src = require('fs').readFileSync('lib/asset-history.ts','utf8')
const js = ts.transpileModule(src,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
const api = {}
const hash = 'a'.repeat(64)
const path = 'assets/4/'+hash+'/11111111-2222-3333-4444-555555555555.blend'
const url = 'https://store.public.blob.vercel-storage.com/'+path
class BlobNotFoundError extends Error {}
let lookup = async () => ({url,size:20})
const sql = async (query, owner, hashes) => {
  assert.match(query.join('?'),/WHERE owner_id = \? AND sha256/)
  assert.deepEqual(hashes,[hash])
  return owner === '4' ? [{sha256:hash,blob_url:url,size_bytes:20}] : []
}
new Function('require','exports',js)(name=>name==='./db'?{sql}:{head:u=>lookup(u),BlobNotFoundError},api)
async function run(){
  assert(api.ownedPath(path,'4',hash))
  assert(!api.ownedPath(path,'5',hash))
  assert(!api.ownedPath(path+'/..','4',hash))
  assert.equal((await api.verifiedUrls('4',[hash]))[hash],url)
  assert.equal((await api.verifiedUrls('5',[hash]))[hash],undefined)
  assert.equal(await api.present(url,10),false)
  lookup = async ()=>{throw new BlobNotFoundError()}
  assert.equal((await api.verifiedUrls('4',[hash]))[hash],undefined)
  lookup = async ()=>{throw new Error('offline')}
  await assert.rejects(api.verifiedUrls('4',[hash]),/offline/)
  console.log('asset history checks passed')
}
run().catch(error=>{console.error(error);process.exitCode=1})
