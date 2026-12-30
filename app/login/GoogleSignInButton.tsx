'use client'

import { useEffect, useRef, useState } from 'react'
import s from './signIn.module.css'

interface GoogleCredentialResponse { credential: string }
interface GoogleAccountsId {
  initialize: (cfg: { client_id: string; callback: (r: GoogleCredentialResponse) => void }) => void
  renderButton: (el: HTMLElement, opts: Record<string, unknown>) => void
  prompt: () => void
}
declare global {
  interface Window {
    google?: { accounts: { id: GoogleAccountsId } }
  }
}

export default function GoogleSignInButton({ clientId, onCredential }: {
  clientId: string
  onCredential: (credential: string) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'failed' | 'help'>('loading')
  useEffect(() => {
    const el = host.current
    if (!el) return
    let active = true
    let width = 0
    let observer: ResizeObserver | undefined
    const fail = () => { if (active) setState('failed') }
    let timeout = window.setTimeout(fail, 12000)
    // A visible cross-origin frame is opaque. Show help only for an empty frame.
    const check = () => {
      if (!active) return
      const control = host.current?.querySelector('iframe, button, [role="button"]')
      if (!control) return fail()
      const rect = control.getBoundingClientRect()
      if (!rect.height || !rect.width || getComputedStyle(control).visibility === 'hidden') return fail()
      if (control instanceof HTMLIFrameElement && !control.srcdoc &&
          (!control.src || control.src === 'about:blank')) {
        setState(current => current === 'failed' ? current : 'help')
      }
    }
    el.addEventListener('error', fail, true)
    function init() {
      const id = window.google?.accounts?.id
      if (!active || !id || !el) return fail()
      try {
        id.initialize({ client_id: clientId, callback: r => { if (active) onCredential(r.credential) } })
        const draw = () => {
          const next = Math.min(400, el.clientWidth)
          if (!next || width === next) return
          width = next
          el.replaceChildren()
          try {
            id.renderButton(el, { theme: 'outline', size: 'large', text: 'signin_with',
              shape: 'rectangular', width, logo_alignment: 'center' })
          } catch { return fail() }
          window.clearTimeout(timeout)
          timeout = window.setTimeout(check, 12000)
          setState('ready')
        }
        draw()
        observer = new ResizeObserver(draw)
        observer.observe(el)
      } catch { fail() }
    }
    const existing = document.getElementById('google-gsi-script')
    const script = existing ?? document.createElement('script')
    if (window.google?.accounts?.id) init()
    else {
      script.addEventListener('load', init)
      script.addEventListener('error', fail)
      if (!existing && script instanceof HTMLScriptElement) {
        script.id = 'google-gsi-script'
        script.src = 'https://accounts.google.com/gsi/client'
        script.async = true
        document.body.appendChild(script)
      }
    }
    return () => {
      active = false
      window.clearTimeout(timeout)
      script.removeEventListener('load', init)
      script.removeEventListener('error', fail)
      el.removeEventListener('error', fail, true)
      observer?.disconnect()
    }
  }, [clientId, onCredential])

  return <div className={s.google}>
    <div ref={host} />
    {state !== 'ready' && <p role="status">{state === 'failed'
      ? 'Google sign-in is unavailable. Reload the page to retry or use email below.'
      : state === 'help' ? 'Google button missing? Reload or use email below.'
      : 'Loading Google sign-in…'}</p>}
  </div>
}
