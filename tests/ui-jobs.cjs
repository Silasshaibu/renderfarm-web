// Generate a local, CSP-isolated component test page. Run after compiling the app styles.
const fs = require('node:fs'), ts = require('typescript')
const read = f => fs.readFileSync(f, 'utf8')
const css = fs.readdirSync('.next/static/css').map(n => read('.next/static/css/' + n)).join('\n')
const defs = []
function add(key, src) { defs.push('mods['+JSON.stringify(key)+']=(require,module,exports)=>{'+src+'\n};') }
for (const [name,path] of Object.entries({
  react:'react/cjs/react', 'react/jsx-runtime':'react/cjs/react-jsx-runtime',
  'react-dom':'react-dom/cjs/react-dom', 'react-dom/client':'react-dom/cjs/react-dom-client',
  scheduler:'scheduler/cjs/scheduler'
})) add(name, read('node_modules/'+path+'.production.js'))
for (const file of ['app/page.tsx','components/ShellClient.tsx','components/JobsTable.tsx','components/ProgressBar.tsx',
  'components/ReRenderModal.tsx','components/StatusBadge.tsx',
  'lib/utils/frames.ts','lib/api.ts','hooks/useApiFetch.ts']) {
  add('@/'+file.split('.')[0],ts.transpileModule(read(file),{fileName:file,compilerOptions:{
    target:ts.ScriptTarget.ES2020,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX
  }}).outputText)
}
async function run(){
  const result = [], errors = [], posts = [], pushed = []
  const finish = msg => parent.document.body.textContent=JSON.stringify({width:innerWidth,result,errors,msg})
  window.onerror = m => { errors.push(String(m)); finish('error') }
  const check = (ok, label) => { if(!ok) throw Error(label); result.push(label) }
  const wait = (ms=80) => new Promise(r=>setTimeout(r,ms))
  const query = s=>document.querySelector(s)
  const button = text=>[...document.querySelectorAll('button')].find(b=>b.innerText.trim()===text)
  const click = async b=>{if(!b || b.disabled)throw Error('missing control'); b.focus(); b.click(); await wait()}
  const set = async (sel,value)=>{
    const el=query(sel)
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,value)
    el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}))
    await wait()
  }
  const jobs = Array.from({length:21},(_,i)=>({id:String(i+1), jobNumber:'RF-'+(100+i),
    title:'Fixture '+i, frames:'1-8',status:'running',taskCount:8,renderedTasks:2,viewerId:'1',
    manifest:{project:'Sample',assets:[]},provider:i===0?'gcp':'renderfarm',gcsScenePath:i===0?'fixture':'',
    createdAt:'2026-01-01',outputs:[],software:'blender',renderSettings:{chunk_size:1},costUsd:0}))
  let token=null, pathname='/login'
  let unauthorized=false,listCalls=0,delayJobs=false
  window.fetch=async(url,opts={})=>{
    if(opts.method==='POST'){posts.push(url);throw Error('Unexpected write')}
    if(url==='/api/profile'){
      const accountName=token==='fixture'?'First Studio':'Second Studio'
      if(token==='changed')await wait(200)
      return Response.json({accountName})
    }
    if(url==='/api/site-status')return Response.json({maintenanceMode:false})
    if(url==='/api/jobs'){listCalls++;if(delayJobs)await wait(200);return new Response(JSON.stringify(unauthorized?{message:'Unauthorized'}:jobs),{status:unauthorized?401:200})}
    throw Error(url)
  }
  const React=require('react'), root=require('react-dom/client').createRoot(query('#root'))
  Object.defineProperty(window,'localStorage',{value:{getItem:key=>key==='rf_token'?token:null}})
  cache['@/lib/auth']={getToken:()=> token,isLoggedIn:()=>!!token,getUser:()=>({id:'1',email:'test@example.invalid'})}
  for(const name of ['Sidebar','WorkerStatus','ConnectBlender','AnnouncementBanner'])cache['./'+name]={default:()=>null}
  cache['next/navigation']={usePathname:()=>pathname,useRouter:()=>({push:p=>pushed.push(p)})}
  cache['next/link']={default:'a'}
  cache['@/components/RenderMonitor']={default:()=>null}
  const show = async (detail,key)=>{
    root.render(React.createElement(require('@/components/ShellClient').default,null,React.createElement(require('@/app/page').default,
      {key,params:Promise.resolve({id:'RF-100',taskId:'0000'})})))
    await wait(400)
  }
  // Keep the root layout mounted across client navigation. Same-tab writes
  // do not dispatch storage events to their originating window.
  async function signInHere(value,key){
    pathname='/login'
    root.render(React.createElement(require('@/components/ShellClient').default,null,'Login'))
    await wait()
    token=value
    pathname='/'
    await show(false,key)
  }
  try{
    await signInHere('fixture',10)
    check(query('header').innerText.includes('First Studio')&&query('table'),'same-tab sign-in')
    token=null;window.dispatchEvent(new StorageEvent('storage',{key:'rf_token',oldValue:'fixture'}))
    await wait()
    check(!query('table')&&!query('header').innerText.includes('Studio')&&pushed.includes('/login'),'logout immediately after same-tab login')
    pushed.length=0
    await signInHere('fixture',11)
    await signInHere('changed',12)
    const afterLogin=listCalls
    window.dispatchEvent(new Event('focus'));await wait()
    check(listCalls===afterLogin&&query('header').innerText.includes('Second Studio'),'focus preserves new session')
    token='fixture';window.dispatchEvent(new StorageEvent('storage',{key:'rf_token',newValue:token}))
    await wait(300)
    check(listCalls===afterLogin+1&&query('table'),'switch back to prior account')
    check(query('header').innerText.includes('First Studio'),'initial greeting')
    const prev=()=>query('[aria-label="Previous page"]'), next=()=>query('[aria-label="Next page"]')
    check(prev()?.disabled && !next()?.disabled,'first')
    await click(next());check(!prev().disabled&&!next().disabled,'middle')
    await click(next());check(!prev().disabled&&next().disabled,'last')
    await set('#jobs-search','RF-100')
    check(prev().disabled&&next().disabled&&query('a[href="/jobs/RF-100"]'),'one page and detail link')
    await set('#jobs-search','absent');check(!query('a[href="/jobs/RF-100"]'),'search')
    await set('#jobs-search','')
    check(query('[aria-label="Jobs list"]')?.tabIndex===0 && !posts.length,'keyboard region and no writes')
    unauthorized=true;await show(false,4);const count=listCalls
    await wait(5200)
    check(query('a[href="/login"]')&&!query('table')&&count===listCalls,'401 stops polling')
    unauthorized=false;window.dispatchEvent(new Event('focus'));await wait()
    check(!query('table')&&listCalls===count,'unchanged focus does not retry')
    token='changed'
    window.dispatchEvent(new StorageEvent('storage',{key:'rf_token',newValue:token}))
    await wait(80)
    check(!query('header').innerText.includes('First Studio'),'old greeting clears before profile returns')
    await wait(270)
    check(listCalls===count+1&&query('table'),'other tab restores Jobs')
    check(query('header').innerText.includes('Second Studio')&&!query('header').innerText.includes('First Studio'),'greeting switches with Jobs')
    await wait(5100)
    check(listCalls===count+2,'polling resumes')
    token='focus-change';window.dispatchEvent(new Event('focus'));await wait(300)
    check(listCalls===count+3&&query('table'),'focus detects missed change')
    unauthorized=true;await show(false,7)
    const stopped=listCalls
    await click(button('Retry session'));await wait(5200)
    check(listCalls===stopped+1&&!query('table')&&button('Retry session'),'rejected retry stays paused')
    unauthorized=false;delayJobs=true;await click(button('Retry session'))
    check(!query('a[href="/jobs/RF-100"]'),'no rows before server acceptance')
    await wait(240);delayJobs=false
    check(listCalls===stopped+2&&query('table'),'transient 401 manual recovery')
    await wait(5100)
    check(listCalls===stopped+3,'retry restarts polling')
    token=null;window.dispatchEvent(new StorageEvent('storage',{key:'rf_token'}))
    await wait()
    check(!query('header').innerText.includes('Studio')&&!query('table')&&pushed.includes('/login'),'other tab logout')
    finish('PASS')
  }catch(e){finish(e.message+' '+e.stack.slice(0,180)+' '+document.body.innerText.slice(-1400,-800)+' '+document.body.innerText.slice(-180))}
}
const script = "const process={env:{}},mods={},cache={};function require(k){if(k==='./utils/frames')k='@/lib/utils/frames';if(!cache[k]){const m={exports:{}};cache[k]=m.exports;mods[k](require,m,m.exports);cache[k]=m.exports}return cache[k]}\n"+defs.join('\n')+'\n('+run.toString()+')()'
const page = '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\';script-src \'unsafe-inline\';style-src \'unsafe-inline\'"><style>'+css+'</style><div id="root"></div><script>'+script.replaceAll('</script','<\\/script')+'</script>'
const width=Number(process.argv[2]||0)
const html = width ? '<!doctype html><iframe height="810" width="'+width+'" srcdoc="'+
  page.replaceAll('&','&amp;').replaceAll('"','&quot;')+'"></iframe>' : page
fs.writeFileSync('../jobs-browser-test.html',html)
