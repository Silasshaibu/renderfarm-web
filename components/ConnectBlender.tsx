'use client'

import { useEffect, useState } from 'react'
import ApproveDevice from './ApproveDevice'
import { getToken } from '@/lib/auth'

export default function ConnectBlender() {
  const [code, setCode] = useState('')
  const [message, setMessage] = useState('')
  useEffect(() => {
    if (!code) return
    const timer = setTimeout(() => { setCode(''); setMessage('Code expired. Request a new code.') }, 120000)
    return () => clearTimeout(timer)
  }, [code])

  async function connect() {
    setMessage('Creating codeâ€¦')
    try {
      const response = await fetch('/api/auth/pair', {
        method: 'POST', headers: { Authorization: 'Bearer ' + getToken(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'issue' })
      })
      const data = await response.json()
      if (!response.ok) throw Error(data.message)
      setCode(data.code)
      setMessage('')
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Could not create a code')
    }
  }

  return <><ApproveDevice /><div className="relative">
    <button type="button" className="text-blue-400 hover:underline" disabled={!!code || message === 'Creating codeâ€¦'} onClick={connect}>Connect Blender</button>
    {(code || message) && <section role="status" className="absolute right-0 top-full z-50 mt-3 w-72 rounded-lg border border-gray-600 bg-gray-900 p-4 text-sm text-white shadow-xl">
      {code ? <>
        <p>Paste this code into Connect in Blender or Companion on this PC. Both apps will use your account.</p>
        <code className="block select-all py-3 text-base text-cyan-300">{code}</code>
        <p>Single use. Expires in two minutes. Keep it private.</p>
      </> : message}
      <button className="mt-3 block underline" onClick={() => { setCode(''); setMessage('') }}>Close</button>
    </section>}
  </div></>
}
