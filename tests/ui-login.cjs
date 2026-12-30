// Run after next build: node tests/ui-login.cjs 390. Open the generated
// HTML in a disposable headless browser profile. All auth effects are intercepted.
const fs = require('node:fs'), ts = require('typescript')
const read = f => fs.readFileSync(f, 'utf8')
const css = fs.readdirSync('.next/static/css').map(n => read('.next/static/css/' + n)).join('\n')
const styles = {}
for(const [full,key] of css.matchAll(/\.signIn_(\w+?)__[\w-]+/g)) styles[key]=full.slice(1)
if (!styles.card) throw Error('Build the sign-in CSS first')
const defs = []
function add(key, src) { defs.push('mods['+JSON.stringify(key)+']=(require,module,exports)=>{'+src+'\n};') }
for (const [name,path] of Object.entries({
  react:'react/cjs/react', 'react/jsx-runtime':'react/cjs/react-jsx-runtime',
  'react-dom':'react-dom/cjs/react-dom', 'react-dom/client':'react-dom/cjs/react-dom-client',
  scheduler:'scheduler/cjs/scheduler'
})) add(name, read('node_modules/'+path+'.production.js'))
for (const [name,file] of Object.entries({
  login:'app/login/LoginForm', './GoogleSignInButton':'app/login/GoogleSignInButton',
  '@/components/RenderfarmMark':'components/RenderfarmMark', sidebar:'components/Sidebar'
})) {
  const src=read(file+'.tsx').replace('window.location.href =','window.testHandoff =')
  add(name,ts.transpileModule(src,{fileName:file+'.tsx',compilerOptions:{
    target:ts.ScriptTarget.ES2020,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX
  }}).outputText)
}
async function run(){
  const result=[], requests=[], sessions=[], paths=[]
  const finish=msg=>parent.document.body.textContent=JSON.stringify({width:innerWidth,result,msg})
  window.onerror=m=>finish(String(m))
  const check=(ok,label)=>{if(!ok)throw Error(label); result.push(label)}
  const q=s=>document.querySelector(s)
  const wait=(ms=100)=>new Promise(resolve=>setTimeout(resolve,ms))
  let callback, reject=true
  const google={accounts:{id:{
    initialize(opts){callback=opts.callback},
    renderButton(el,opts){
      const b=document.createElement('button')
      b.id='gis'
      b.textContent='Sign in with Google'
      b.style.cssText='background:white;color:black;height:40px;border-radius:4px;width:'+opts.width+'px'
      b.onclick=()=>callback({credential:'sample'})
      el.appendChild(b)
    }
  }}}
  Object.defineProperty(window,'localStorage',{value:{getItem:key=>key==='rf_referral'?'example':null}})
  window.fetch=async (url,opts)=>{
    requests.push([url,JSON.parse(opts.body)])
    await wait(40)
    return reject?new Response(JSON.stringify({message:'Invalid credentials'}),{status:401}):
      new Response(JSON.stringify({access_token:'fixture/+','user':{id:'1',email:'a+b@example.invalid'}}))
  }
  cache['@/lib/auth']={setToken:(...args)=>sessions.push(args)}
  cache['next/navigation']={useRouter:()=>({push:p=>paths.push(p)}),usePathname:()=>'/'}
  cache['next/link']={default:'a'}
  cache['./RenderfarmMark']=require('@/components/RenderfarmMark')
  const React=require('react'), root=require('react-dom/client').createRoot(q('#root'))
  let key=0
  const mount=async(port=null)=>{
    root.render(React.createElement(require('login').default,{port,key:++key}))
    await wait(220)
  }
  function fill(){
    q('#login-email').value='a+b@example.invalid'
    q('#login-password').value='synthetic'
  }
  try{
    window.google=google
    process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID='fixture'
    await mount()
    if(location.hash==='#inspect')return
    check(q('h1').textContent==='Sign in'&&q('main').innerText.includes('Renderfarm'),'brand')
    check(q('#gis')&&q('section').scrollWidth<=q('section').clientWidth+1&&
      q('section').getBoundingClientRect().right<=innerWidth,'fits')
    await wait(12100)
    check(q('#gis')&&!q('main').innerText.includes('Google button missing?')&&!q('main').innerText.includes('unavailable'),'healthy Google stays quiet')
    check(q('label[for="login-email"]').control===q('#login-email')&&q('#login-password').labels.length===1,'labels')
    check(!q('form').checkValidity()&&q('#login-password').autocomplete==='current-password','validation')
    check(q('a[href="/forgot-password"]')&&q('a[href="/register"]'),'links')
    fill()
    q('button[type="button"]').click();await wait()
    check(q('#login-password').type==='text'&&q('button[aria-label="Hide password"]'),'reveal')
    q('button[type="button"]').click();await wait()
    check(q('#login-password').type==='password','conceal')
    q('button[type="button"]').click();await wait()
    q('form').requestSubmit();callback({credential:'overlap'});await wait()
    check(requests.length===1&&!sessions.length&&q('[role=alert]')===document.activeElement,'error and lock')
    check(q('#login-password').type==='password','masked on failure')
    reject=false
    q('form').requestSubmit();await wait()
    const [url,body]=requests.at(-1)
    check(url==='/api/auth/login'&&body.clientType==='web'&&body.email==='a+b@example.invalid'&&
      body.password==='synthetic'&&!body.referralCode&&paths.at(-1)==='/'&&sessions.length===1,'email retry')
    await mount();q('#gis').click();await wait()
    const [gu,gb]=requests.at(-1)
    check(gu==='/api/auth/google'&&gb.credential==='sample'&&gb.referralCode==='example'&&
      gb.clientType==='web'&&paths.length===2,'google web')
    for(const method of ['email','google']){
      window.testHandoff=null
      await mount('12345')
      check(q('h1').textContent==='Connect Blender'&&!q('main').textContent.includes('12345'),method+' context')
      if(method==='email'){fill();q('form').requestSubmit()}else q('#gis').click()
      await wait(1750)
      check(requests.at(-1)[1].clientType==='electron'&&
        window.testHandoff==='http://127.0.0.1:12345/callback?token=fixture%2F%2B&email=a%2Bb%40example.invalid'&&
        paths.length===2,method+' callback')
    }
    Object.defineProperty(window,'testHandoff',{configurable:true,set(){throw Error('blocked')}})
    for(const method of ['google','email']){
      await mount('12345')
      if(method==='google')q('#gis').click()
      else {fill();q('form').requestSubmit()}
      await wait(1700)
      check(q('[role=alert]')?.innerText.includes('Blender')&&q('form')&&!q('button[type=submit]').disabled,method+' handoff failure')
    }
    await mount()
    const savedFetch=window.fetch
    window.fetch=async()=>new Response('not JSON',{status:429})
    fill();q('form').requestSubmit();await wait()
    check(q('[role=alert]')?.innerText.includes('Too many'),'rate limit')
    window.fetch=async()=>new Response('not JSON',{status:503})
    q('form').requestSubmit();await wait()
    check(q('[role=alert]')?.innerText.includes('unavailable'),'server unavailable')
    window.fetch=async()=>{throw Error('offline')}
    q('form').requestSubmit();await wait()
    check(q('[role=alert]')?.innerText.includes('connection'),'offline')
    window.fetch=savedFetch
    google.accounts.id.renderButton=el=>{const f=document.createElement('iframe');el.append(f);setTimeout(()=>f.dispatchEvent(new Event('error')),40)}
    await mount()
    check(q('main').innerText.includes('Google sign-in is unavailable'),'late iframe error')
    google.accounts.id.renderButton=()=>{}
    await mount()
    await wait(12100)
    check(q('main').innerText.includes('Google sign-in is unavailable')&&!q('button[type=submit]').disabled,'silent render timeout')
    google.accounts.id.renderButton=el=>{
      const frame=document.createElement('iframe')
      frame.srcdoc='<button>Test provider</button>'
      el.append(frame)
    }
    await mount();await wait(12100)
    check(q('iframe')&&!q('main').innerText.includes('Google button missing?')&&!q('main').innerText.includes('unavailable'),'sized provider frame stays quiet')
    google.accounts.id.renderButton=el=>el.append(document.createElement('iframe'))
    await mount();await wait(12100)
    check(q('main').innerText.includes('Google button missing?')&&!q('button[type=submit]').disabled,'blank iframe fallback')
    delete window.google
    await mount()
    check(q('main').innerText.includes('Google sign-in is unavailable')&&!q('button[type=submit]').disabled,'GIS blocked')
    delete process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID
    await mount()
    check(!q('#gis')&&q('main').innerText.includes('Google sign-in is not configured')&&q('form'),'email only')
    root.render(React.createElement(require('sidebar').default,{isOpen:true,onClose(){}}))
    await wait()
    check(q('aside').innerText.includes('Renderfarm')&&!/conductor/i.test(q('aside').innerText)&&
      q('aside').firstElementChild.scrollWidth<=220,'sidebar')
    finish('PASS')
  }catch(e){finish(e.message+' '+e.stack.slice(0,150))}
}
const script = "const process={env:{}},mods={},cache={};function require(k){if(!cache[k]){const m={exports:{}};cache[k]=m.exports;mods[k](require,m,m.exports);cache[k]=m.exports}return cache[k]}\n"+defs.join('\n')+'\ncache["./signIn.module.css"]={default:'+JSON.stringify(styles)+'};('+run.toString()+')()'
const page = '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\';script-src \'unsafe-inline\';style-src \'unsafe-inline\'"><style>'+css+'</style><div id="root"></div><script>'+script.replaceAll('</script','<\\/script')+'</script>'
const width=Number(process.argv[2]||0)
const html = width ? '<!doctype html><iframe height="760" width="'+width+'" srcdoc="'+
  page.replaceAll('&','&amp;').replaceAll('"','&quot;')+'"></iframe>' : page
fs.writeFileSync('../login-browser-test.html',html)
