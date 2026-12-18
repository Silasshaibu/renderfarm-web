// Run from a trusted host independent of the render instances, every minute.
// Missing or failed checks stop new reservations after three minutes.
const origin=process.env.RF_DASHBOARD_ORIGIN
const secret=process.env.CRON_SECRET
if (!/^https:\/\/[a-z0-9.-]+$/.test(origin??'') || !secret || secret.length<32)
  throw Error('Set the HTTPS dashboard origin and CRON_SECRET')
async function tick(){
  const res=await fetch(origin+'/api/aws/watchdog',{
    method:'POST',headers:{Authorization:'Bearer '+secret},redirect:'error',signal:AbortSignal.timeout(45000)
  })
  if (!res.ok || !(await res.json()).ok) throw Error('Watchdog failed, HTTP '+res.status)
  console.log(new Date().toISOString(),'EC2 reconciliation complete')
}
if(process.argv.includes('--once')) await tick()
else for(;;){
  const next=Date.now()+60000
  try{await tick()}catch(error){console.error(new Date().toISOString(),error.message)}
  await new Promise(resolve=>setTimeout(resolve,Math.max(1000,next-Date.now())))
}
