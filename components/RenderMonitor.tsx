'use client'

import { useEffect, useRef, useState } from 'react'
import { getToken } from '@/lib/auth'

type Row = {frame:number; host:string; preview:boolean; updated:string; metrics:Record<string,string|number>}
function request(url:string,signal:AbortSignal) {
  return fetch(url,{signal,cache:'no-store',headers:{Authorization:'Bearer '+getToken()}})
}

function Telemetry({row}:{row:Row}) {
  const m = row.metrics
  const labels = [
    m.device,m.stage,
    m.sample != null && 'Sample '+m.sample+' / '+(m.samples ?? '—'),
    m.gpuPct != null && 'GPU '+m.gpuPct+'%',
    m.tempC != null && m.tempC+' °C',
    m.vramMiB != null && 'VRAM '+m.vramMiB+' / '+(m.vramTotalMiB ?? '—')+' MiB',
    m.ramMiB != null && 'RAM '+m.ramMiB+' / '+(m.ramTotalMiB ?? '—')+' MiB',
    m.elapsedSec != null && m.elapsedSec+'s elapsed',
    m.etaSec != null && 'ETA '+m.etaSec+'s',
  ]
  return <div className="mb-3">
    <strong>Frame {row.frame} · {row.host}</strong> · Updated {new Date(row.updated).toLocaleTimeString()}
    <p className="text-gray-300">{labels.filter(Boolean).join(' · ')}</p>
  </div>
}

export default function RenderMonitor({job,live}:{job:string;live:boolean}) {
  const url = '/api/jobs/'+encodeURIComponent(job)+'/monitor'
  const [rows,setRows] = useState<Row[]>([])
  const [index,setIndex] = useState(0)
  const [playing,setPlaying] = useState(false)
  const [image,setImage] = useState({key:'',src:''})
  const cache = useRef(new Map<string,string>())
  const frames = rows.filter(r=>r.preview)
  const count = frames.length
  const pos = Math.min(index,count-1)
  const frame = frames[pos]?.frame
  const key = frame+'-'+frames[pos]?.updated

  useEffect(()=>{
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const res = await request(url,controller.signal)
        const result = res.ok ? await res.json() : []
        if (!controller.signal.aborted) setRows(result)
      } catch { if (!controller.signal.aborted) setRows([]) }
      if (live && !controller.signal.aborted) timer = setTimeout(load,10000)
    }
    void load()
    return ()=>{ controller.abort(); clearTimeout(timer) }
  },[url,live])

  useEffect(()=>{
    const saved = cache.current
    return ()=>{ saved.forEach(src=>URL.revokeObjectURL(src)); saved.clear() }
  },[])

  useEffect(()=>{
    if (frame == null) { setPlaying(false); return }
    const controller = new AbortController()
    const saved = cache.current
    async function show() {
      try {
        let src = saved.get(key)
        if (!src) {
          const response = await request(url+'?frame='+frame,controller.signal)
          if (!response.ok) throw Error()
          const blob = await response.blob()
          if (controller.signal.aborted) return
          src = URL.createObjectURL(blob)
          saved.set(key,src)
          if (saved.size > 32) {
            const first = saved.keys().next().value!
            URL.revokeObjectURL(saved.get(first)!)
            saved.delete(first)
          }
        }
        setImage({key,src})
      } catch {
        if (!controller.signal.aborted) { setPlaying(false); setImage({key,src:''}) }
      }
    }
    void show()
    return ()=>controller.abort()
  },[url,key,frame])

  useEffect(()=>{
    if (!playing || count<2 || image.key!==key || !image.src) return
    const timer = setTimeout(()=>setIndex((pos+1)%count),250)
    return ()=>clearTimeout(timer)
  },[playing,count,image,key,pos])

  if (!rows.length) return null
  return <section className="mb-5 rounded border border-gray-700 p-4 text-sm text-gray-200" aria-label="Render monitor">
    {rows.filter(r=>!r.preview).map(r=><Telemetry key={r.frame} row={r}/>)}
    {count>0 && <>
      <div className="flex flex-wrap items-center gap-3 mb-2">
        <strong>Frame {frame}</strong> · {count} private {count===1?'preview':'previews'}
        {count>1 && <>
          <button className="rounded border px-3 py-1" type="button" onClick={()=>setPlaying(!playing)}>{playing?'Pause':'Play'}</button>
          <input aria-label="Preview frame" type="range" min={0} max={count-1} value={pos}
            onChange={e=>{ setPlaying(false); setIndex(Number(e.target.value)) }}/>
        </>}
      </div>
      {image.key!==key ? 'Loading preview…' : !image.src ? 'Preview unavailable' :
        <img className="max-h-80 max-w-full" src={image.src} alt={'Preview of frame '+frame}/>}
    </>}
  </section>
}
