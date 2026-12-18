'use client'

import { useEffect, useState } from 'react'
import { getToken } from '@/lib/auth'

type Device={id:string;app:string;match:string}
async function request(action:string,device?:Device){
  const r=await fetch('/api/auth/device',{method:'POST',headers:{
    Authorization:'Bearer '+getToken(),'Content-Type':'application/json'
  },body:JSON.stringify({action,id:device?.id,match:device?.match})})
  const data=await r.json()
  if(!r.ok) throw Error(data.message || 'Could not check devices')
  return data
}

export default function ApproveDevice(){
  const [open,toggle]=useState(false)
  const [devices,setDevices]=useState<Device[]>([])
  const [message,setMessage]=useState('')
  const [busy,lock]=useState(false)
  useEffect(()=>{
    if(!open || busy)return
    let active=true
    let timer:ReturnType<typeof setTimeout>
    async function refresh(){
      try{
        const result=await request('pending')
        if(active)setDevices(result.devices)
      }catch{if(active)setMessage('Could not check requests. Refresh the dashboard and retry.')}
      finally{if(active)timer=setTimeout(refresh,4000)}
    }
    void refresh()
    return ()=>{active=false;clearTimeout(timer)}
  },[open,busy])

  async function decide(action:'approve'|'reject',device:Device){
    lock(true)
    try{
      await request(action,device)
      setDevices(old=>old.filter(d=>d.id!==device.id))
      setMessage(action==='approve'?'Approved. Confirm your account on the requesting PC.':'Request declined.')
    }catch(err){setMessage(err instanceof Error?err.message:'Request failed')}
    finally{lock(false)}
  }

  return <div className="relative">
    <button type="button" className="text-cyan-300 hover:underline" aria-expanded={open}
      onClick={()=>{setDevices([]);setMessage('');toggle(!open)}}>Approve Device</button>
    {open && <section className="absolute right-0 top-full z-50 mt-3 w-80 max-w-[90vw] rounded-lg border border-gray-600 bg-gray-900 p-4 text-left text-sm text-white shadow-xl">
      <h2 className="font-semibold">Connect Blender and Companion</h2>
      <p className="my-2 text-gray-300">Choose Connect on the other PC on this network. Only approve a number you see on your own device. Both apps will have account access.</p>
      <p role="status" className="text-cyan-200">{message || (!devices.length && 'Waiting for a request…')}</p>
      <div className="max-h-60 overflow-y-auto">{devices.map(d=><div className="border-t border-gray-600 py-3" key={d.id}>
        <div>{d.app} <strong className="ml-3 font-mono text-lg tracking-widest">{d.match}</strong></div>
        <button type="button" disabled={busy} className="my-1 rounded bg-teal-700 px-3 py-2" onClick={()=>decide('approve',d)}>Approve Device</button>
        <button type="button" disabled={busy} className="ml-4 underline" onClick={()=>decide('reject',d)}>Decline</button>
      </div>)}</div>
      <button className="mt-2 underline" type="button" onClick={()=>toggle(false)}>Close</button>
    </section>}
  </div>
}
