// Run on one trusted, always-on machine. Ctrl+C stops polling, not running workers.
import { setTimeout as wait } from 'node:timers/promises'
const key = process.env.RENDER_SCHEDULER_SECRET
const url = new URL('/api/gcp/scheduler', process.env.NEXT_PUBLIC_APP_URL)
if (!key || url.protocol !== 'https:') throw Error('Set a scheduler secret and HTTPS application URL')
do {
  try {
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(125000),
      headers: { authorization: 'Bearer ' + key }
    })
    if (!response.ok) throw Error('Scheduler HTTP ' + response.status)
    console.log(new Date().toISOString(), await response.json())
  } catch (error) {
    console.error(new Date().toISOString(), error.message)
    if (process.argv.includes('--once')) process.exitCode = 1
  }
  if (process.argv.includes('--once')) break
  await wait(30000)
} while (true)
