import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import ts from 'typescript'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
const require = createRequire(import.meta.url)

test('desktop pairing is single use and respects session expiry, revocation and suspension', async t => {
  const pg = new PGlite()
  t.after(() => pg.close())
  const sql = async (parts,...values) => (await pg.query(parts.reduce((a,b,i)=>a+'$'+i+b),values)).rows
  await pg.exec(`CREATE TABLE users(id int, email text, status text, is_admin boolean, is_super_admin boolean);
    INSERT INTO users VALUES(5,'test@example.org','active',false,false);
    CREATE TABLE user_sessions(user_id int,jti text unique,ip_address text,user_agent text,expires_at timestamptz,source text,last_used_at timestamptz,revoked boolean default false);
    INSERT INTO user_sessions(user_id,jti,expires_at,source) VALUES(5,'parent',NOW()+interval '1 hour','web')`)
  let authorized = false
  const mocks = {
    '@/lib/db': {sql, initDB: async()=>{}},
    '@/lib/auth-server': {makeJti:randomUUID, SESSION_TTL_MS:86400000, JWT_SECRET:'test', verifyToken: async()=> authorized ? {jti:'parent'} : null},
    '@/lib/rateLimit': {getIP:()=> 'local', rateLimit:async()=>({allowed:true})},
    'next/server': {NextResponse:Response}
  }
  const handler = {}
  const source=readFileSync(new URL('../app/api/auth/pair/route.ts',import.meta.url),'utf8')
  const js=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText
  new Function('require','exports',js)(name=>mocks[name]??require(name),handler)
  const post=(action,code)=>handler.POST({json:async()=>({action,code})})
  assert.equal((await post('issue')).status,401)
  authorized=true
  const issue=async()=> (await (await post('issue')).json()).code
  const redeem=code=>post('redeem',code)
  const first=await issue(), second=await issue()
  assert.equal((await redeem(first)).status,400)
  const results=await Promise.all([redeem(second),redeem(second)])
  assert.deepEqual(results.map(r=>r.status).sort(),[200,400])
  assert.equal(require('jsonwebtoken').verify((await results.find(r=>r.ok).json()).access_token,'test').sub,'5')
  for (const statement of ["UPDATE desktop_pairings SET expires_at=NOW()", "UPDATE users SET status='suspended'", "UPDATE users SET status='active'; UPDATE user_sessions SET revoked=true"]) {
    const code=await issue()
    await pg.exec(statement)
    assert.equal((await redeem(code)).status,400)
  }
  assert.equal((await sql`SELECT * FROM user_sessions`).length,2)
})
