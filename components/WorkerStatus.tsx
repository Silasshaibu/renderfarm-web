'use client'

import { useEffect, useState } from 'react'
import { getToken } from '@/lib/auth'

type Worker = { host: string; software: string; online: boolean; active_job: string | null; gpu: boolean }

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
    <div className="absolute top-full right-0 z-50 mt-2 w-72 rounded border border-gray-600 bg-gray-900 p-3 shadow-xl">
      {!workers?.length && <p>Open the paired Companion to register a Blender worker.</p>}
      {workers?.map(w => <div className="py-1" key={w.host}><strong>{w.host}</strong> · {w.online ? w.active_job || 'Idle' : 'Offline'}
        <p className="text-gray-400">{w.software} · {w.gpu ? 'GPU available' : 'CPU'}</p></div>)}
    </div>
  </details>
}
