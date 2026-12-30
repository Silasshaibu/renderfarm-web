'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { setToken } from '@/lib/auth'
import RenderfarmMark from '@/components/RenderfarmMark'
import GoogleSignInButton from './GoogleSignInButton'
import s from './signIn.module.css'

type Method = 'email' | 'google'

export default function LoginForm({ port }: { port: string | null }) {
  const router = useRouter()
  const [visible, setVisible] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<Method | null>(null)
  const [success, setSuccess] = useState(false)
  const [setup, setSetup] = useState(false)
  const alert = useRef<HTMLParagraphElement>(null)
  const pending = useRef(false)
  const clientId = process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID?.trim()

  useEffect(() => { if (error) alert.current?.focus() }, [error])

  const signIn = useCallback(async (method: Method, fields: Record<string, string>) => {
    if (pending.current) return
    pending.current = true
    setVisible(false)
    setBusy(method)
    setError('')
    let failure = 'Could not reach the sign-in service. Check your connection and try again.'
    try {
      const google = method === 'google'
      const referralCode = google ? localStorage.getItem('rf_referral') ?? undefined : undefined
      const res = await fetch(google ? '/api/auth/google' : '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...fields, referralCode, clientType: port ? 'electron' : 'web' }),
      })
      failure = res.status === 429 ? 'Too many sign-in attempts. Wait before trying again.'
        : res.status >= 500 ? 'The sign-in service is unavailable. Try again later.'
        : 'The sign-in service returned an unexpected response. Please retry.'
      const data = await res.json()
      if (!res.ok || !data?.access_token || !data.user?.email) {
        pending.current = false
        setError(data?.message === 'Invalid credentials'
          ? 'Check your email and password and try again.'
          : typeof data?.message === 'string' && data.message ? data.message : failure)
        return
      }
      failure = 'Could not save your session. Check browser storage settings and try again.'
      setToken(data.access_token, data.user)
      setSetup(!!data.requires2faSetup)
      if (port) {
        failure = 'Signed in, but could not return to Blender. Restart sign-in from Blender.'
        if (!google) await new Promise(resolve => setTimeout(resolve, 1500))
        window.location.href = `http://127.0.0.1:${port}/callback?token=${encodeURIComponent(data.access_token)}&email=${encodeURIComponent(data.user.email)}`
      } else {
        failure = 'Signed in, but Jobs could not open. Reload the page and try again.'
        router.push('/')
      }
      setSuccess(true)
    } catch {
      pending.current = false
      setError(failure)
    } finally {
      setBusy(null)
    }
  }, [port, router])

  const googleSignIn = useCallback((credential: string) => {
    void signIn('google', { credential })
  }, [signIn])

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const fields = new FormData(e.currentTarget)
    void signIn('email', { email: String(fields.get('email')).trim(), password: String(fields.get('password')) })
  }

  return (
    <main className={s.page}>
      <section className={s.card} aria-labelledby="sign-in-title">
        <div className={s.brand}><RenderfarmMark /></div>
        <h1 id="sign-in-title">{success ? 'Signed in' : port ? 'Connect Blender' : 'Sign in'}</h1>
        {success ? (
          <div role="status">
            <p>{port ? 'Returning to Blender. Keep this tab open until Blender connects.' : 'Opening your jobs…'}</p>
            {setup && <p>Your administrator requires two-factor authentication. Contact support to finish setup.</p>}
          </div>
        ) : (
          <>
            <p className={s.intro}>{port
              ? 'Sign in with the Renderfarm account you want to use in Blender.'
              : 'Sign in to manage your jobs and downloads.'}</p>
            {error && <p role="alert" tabIndex={-1} ref={alert} className={s.error}>{error}</p>}
            {clientId ? <>
              <div inert={!!busy}>
                <GoogleSignInButton clientId={clientId} onCredential={googleSignIn} />
              </div>
              <div className={s.divider}>or use email</div>
            </> : <p className={s.intro}>Google sign-in is not configured. Use email below.</p>}
            <form onSubmit={submit} aria-busy={!!busy}>
              <label htmlFor="login-email">Email address</label>
              <input id="login-email" name="email" type="email" required autoComplete="email"
                autoCapitalize="none" spellCheck={false} readOnly={!!busy} />
              <div className={s.row}>
                <label htmlFor="login-password">Password</label>
                <a href="/forgot-password">Forgot password?</a>
              </div>
              <div className={s.password}>
                <input id="login-password" name="password" type={visible ? 'text' : 'password'}
                  required autoComplete="current-password" readOnly={!!busy} />
                <button type="button" aria-controls="login-password" disabled={!!busy}
                  aria-label={visible ? 'Hide password' : 'Show password'}
                  onClick={() => setVisible(v => !v)}>{visible ? 'Hide' : 'Show'}</button>
              </div>
              <button type="submit" className={s.submit} disabled={!!busy}>
                {busy ? 'Signing in…' : clientId ? 'Sign in with email' : 'Sign in'}
              </button>
              <span role="status" className="sr-only">{busy && 'Signing in…'}</span>
            </form>
            <p className={s.register}>New to Renderfarm? <a href="/register">Create an account</a></p>
          </>
        )}
      </section>
    </main>
  )
}
