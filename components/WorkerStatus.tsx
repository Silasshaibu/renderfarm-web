'use client'

import { useEffect, useState } from 'react'
import { getToken } from '@/lib/auth'

type Worker = { protocol:number; paused:boolean; threads:number; minutes:number; allow_gpu:boolean; host: string; software: string; online: boolean; active_job: string | null; gpu: boolean }

export default function WorkerStatus() {
  const [workers, setWorkers] = useState<Worker[] | null>(null)
  useEffect(() => {
    let live = true
    async function refresh() {
      try {
        const token = getToken()
        if (!token) return
        const r = await fetch('/api/workers', {headers:{Authorization:'Bearer ' + token},cache:'no-store'})
        const data = r.ok ? await r.json() : null
        if (live) setWorkers(data)
      } catch { if (live) setWorkers(null) }
    }
    void refresh()
    const timer = setInterval(refresh, 30000)
    return () => { live = false; clearInterval(timer) }
  }, [])
  const online = workers?.filter(w => w.online) ?? []
  return <details className="relative">
    <summary className="cursor-pointer text-gray-300">{workers ? online.length + ' workers online' : 'Worker status unavailable'}</summary>
    <div className="absolute top-full right-0 z-50 mt-2 w-80 max-h-[70vh] overflow-auto rounded border border-gray-600 bg-gray-900 p-3 shadow-xl">
      {!workers?.length && <p>Open the paired Companion to register a Blender worker.</p>}
      {workers?.map(w => <div className="py-1" key={w.host}><strong>{w.host}</strong> · {w.online ? w.active_job || (w.paused ? 'Paused' : 'Idle') : 'Offline'}
        <p className="text-gray-400">{w.software} · {w.gpu ? 'GPU available' : 'CPU'}</p><Controls worker={w} /></div>)}
    </div>
  </details>
}

function Controls({worker:w}: {worker:Worker}) {
  const [message, setMessage] = useState('')
  if (w.protocol !== 2) return <p>Update Companion for frame scheduling.</p>
  return <form className="grid gap-2 pt-2" onSubmit={async event => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    setMessage('Saving…')
    try {
      const response = await fetch('/api/workers', {
        method:'POST', headers:{Authorization:'Bearer ' + getToken(),'Content-Type':'application/json'},
        body:JSON.stringify({action:'configure',host:w.host,threads:Number(fields.get('threads')),
          minutes:Number(fields.get('minutes')),paused:fields.has('paused'),allow_gpu:fields.has('gpu')})
      })
      setMessage(response.ok ? 'Saved for the next frame.' : 'Could not save settings.')
    } catch { setMessage('Connection failed.') }
  }}>
    <label><input name="paused" type="checkbox" defaultChecked={w.paused} /> Pause after current frame</label>
    <label><input name="gpu" type="checkbox" defaultChecked={w.allow_gpu} /> Accept GPU jobs</label>
    <label>CPU threads (0 = auto) <input name="threads" className="w-16 bg-gray-800" type="number" min={0} max={1024} required defaultValue={w.threads} /></label>
    <label>Minutes per frame <input name="minutes" className="w-16 bg-gray-800" type="number" min={1} max={1440} required defaultValue={w.minutes} /></label>
    <button className="rounded bg-blue-700 py-1 text-white">Save settings</button>
    <span role="status">{message}</span>
  </form>
}
