'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { getToken } from '@/lib/auth'

type Job = {
  id: number
  jobNumber: string
  title: string
  provider: string
  mode: string | null
  storage: string | null
  budget: number | null
  status: string
  assets: number
  outputs: number
  spent: number
}

type Snapshot = {
  admin: boolean
  storage: { s3: boolean; blob: boolean; gcs: boolean; bucket: string; region: string }
  ec2: {
    enabled: boolean; ready: boolean; watchdog: boolean | null; type: string; market: string; minutes: number
    rateCents: number; estimateCents: number; maxWorkers: number; active: number
    jobLimit: number; dayLimit: number; monthLimit: number; daySpent: number; monthSpent: number
  }
  cloudinary: { enabled: boolean; ready: boolean; used: number | null; limit: number }
  jobs: Job[]
  instances: {
    id: string; instanceId: string | null; status: string; jobNumber: string; expires: string; cents: number
  }[]
}

type Command = { action: 'launch'; jobId: number } | { action: 'stop'; id: string } | { action: 'reconcile' }
type Confirmation = { command: Command; title: string; description: string; label: string }
type StorageRequest = { action: 'preview' | 'download'; jobId: number; index: number }
const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
const usd = (cents: number) => currency.format(cents / 100)

const button = 'rounded-md border border-white/15 bg-white/5 px-3 py-2 text-xs font-medium text-gray-100 hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-50'
const primary = 'rounded-md bg-blue-600 px-3 py-2 text-xs font-medium text-white hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50'
const card = 'usage-summary-card min-w-0 space-y-4'
const label = 'text-xs font-medium uppercase tracking-wider text-gray-400'

async function request<T>(payload?: Command | StorageRequest): Promise<T> {
  const token = getToken()
  if (!token) throw Error('Sign in to see your infrastructure.')
  const storage = payload?.action === 'download' || payload?.action === 'preview'
  const response = await fetch(storage ? '/api/storage' : '/api/infrastructure', {
    method: payload ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    cache: 'no-store', body: payload && JSON.stringify(payload),
  })
  const result = await response.json().catch(() => null)
  if (!response.ok || !result) {
    throw Error(result?.message || (response.status === 401 ? 'Sign in again to continue.' : 'Request failed. Refresh to check current status.'))
  }
  return result
}

function Badge({ text, ok }: { text: string; ok: boolean }) {
  return <span className={'inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-xs ' +
    (ok ? 'bg-emerald-400/10 text-emerald-300' : 'bg-white/5 text-gray-300')}>
    <span className="h-1.5 w-1.5 rounded-full bg-current" />{text}
  </span>
}

function Meter({ title, value, cap, credits = false }: { title: string; value: number | null; cap: number; credits?: boolean }) {
  const ratio = value !== null && cap > 0 ? Math.min(100, 100 * value / cap) : 0
  const format = credits ? (n: number) => n.toLocaleString() : usd
  return <div>
    <div className="mb-2 flex flex-wrap justify-between gap-1 text-xs text-gray-300">
      <span>{title}</span>
      <span className="tabular-nums">{value === null ? 'Unavailable' : format(value)} / {format(cap)}</span>
    </div>
    <div className="h-1.5 overflow-hidden rounded-full bg-white/10" aria-hidden="true">
      <div className={'h-full rounded-full ' + (ratio >= 80 ? 'bg-amber-400' : 'bg-blue-400')} style={{width: ratio + '%'}} />
    </div>
  </div>
}

function launchBlock(job: Job, data: Snapshot) {
  const { admin, ec2, instances, storage } = data
  if (!admin) return 'An administrator can launch this job.'
  if (ec2.enabled && !ec2.watchdog) return 'Launch blocked until the EC2 watchdog checks in.'
  if (!ec2.enabled || !ec2.ready || !storage.s3) return 'Configure S3 and enable EC2 on the server first.'
  if (instances.some(i => i.jobNumber === job.jobNumber && i.status !== 'terminated')) return 'Existing EC2 reservation'
  if (ec2.active >= ec2.maxWorkers) return 'Worker limit reached'
  if (!job.budget) return 'Resubmit with a compute budget'
  if (job.spent + ec2.estimateCents > Math.min(job.budget, ec2.jobLimit)) return 'Would exceed job limit'
  if (ec2.daySpent + ec2.estimateCents > ec2.dayLimit) return 'Would exceed daily limit'
  if (ec2.monthSpent + ec2.estimateCents > ec2.monthLimit) return 'Would exceed monthly limit'
  return ''
}

function OutputActions({ job, data, refresh }: { job: Job; data: Snapshot; refresh: () => void }) {
  const [position, setPosition] = useState('1')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [media, setMedia] = useState<{ action: StorageRequest['action']; url: string }>()
  const { cloudinary } = data
  const index = Number(position) - 1
  const valid = Number.isInteger(index) && index >= 0 && index < job.outputs
  const allowPreview = cloudinary.enabled && cloudinary.ready &&
    cloudinary.used !== null && cloudinary.used + 0.01 <= cloudinary.limit

  async function open(action: StorageRequest['action']) {
    if (busy || !valid) return
    setBusy(true)
    setError('')
    setMedia(undefined)
    try {
      const { url } = await request<{ url: string }>({ action, jobId: job.id, index })
      if (new URL(url).protocol !== 'https:') throw Error('A secure link is unavailable.')
      setMedia({ url, action })
      if (action === 'preview') refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to open output.')
    } finally {
      setBusy(false)
    }
  }

  return <div className="space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <label className="text-xs text-gray-300">Output{' '}
        <input type="number" min={1} max={job.outputs} value={position} disabled={busy}
          className="w-20 rounded border border-white/15 bg-black/25 px-2 py-1.5 text-white"
          onChange={e => { setPosition(e.target.value); setMedia(undefined); setError('') }} /> of {job.outputs}
      </label>
      <button className={button} disabled={busy || !valid} onClick={() => open('download')}>{job.provider === 'renderfarm' ? 'Get public Blob link' : 'Get private link'}</button>
      {['aws','s3'].includes(job.provider) &&
        <button className={button} disabled={busy || !valid || !allowPreview} onClick={() => open('preview')}>Generate preview</button>}
    </div>
    {busy && <p role="status">Preparing output…</p>}
    {error && <p role="alert" className="text-amber-300">{error}</p>}
    {media && <a className="block text-blue-300 hover:underline" href={media.url} target="_blank" rel="noopener noreferrer">
      {media.action === 'download' ? 'Download original ↗' : (
        // Signed URLs must bypass the image optimizer and its shared cache.
        // eslint-disable-next-line @next/next/no-img-element
        <img referrerPolicy="no-referrer" src={media.url} alt={job.jobNumber + ' output ' + position}
          className="max-h-64 rounded-md" onError={() => setError('Preview unavailable. Request a new preview.')} />
      )}
    </a>}
  </div>
}

export default function Infrastructure() {
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [refreshCount, setRefreshCount] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [pending, setPending] = useState<Confirmation>()
  const [busy, setBusy] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const refresh = () => setRefreshCount(c => c + 1)

  useEffect(() => {
    let live = true
    setLoading(true)
    request<Snapshot>().then(data => {
      if (live) { setSnapshot(data); setError('') }
    }).catch(e => {
      if (live) { setSnapshot(undefined); setError(e.message) }
    }).finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [refreshCount])

  useEffect(() => {
    if (pending) dialog.current?.showModal()
  }, [pending])

  async function submit() {
    if (!pending || busy) return
    setBusy(true)
    setNotice('')
    setPending(undefined)
    dialog.current?.close()
    try {
      const result = await request<{ message?: string }>(pending.command)
      setNotice(result.message || 'Request accepted. Check the instance list for current status.')
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Request failed. Check instance status before retrying.')
    } finally {
      setBusy(false)
      refresh()
    }
  }

  const ec2 = snapshot?.ec2
  const cloudinary = snapshot?.cloudinary
  const storage = snapshot?.storage
  return <div className="mx-auto max-w-7xl space-y-6 text-sm text-gray-300">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-white">Infrastructure</h1>
        <p className="mt-1 text-gray-400">Local and cloud workers, storage and spending limits</p>
      </div>
      <button className={button} disabled={loading || busy} onClick={refresh}>{loading ? 'Refreshing…' : 'Refresh'}</button>
    </div>
    {error && <p role="alert" className="text-amber-300">{error}</p>}
    {(busy || notice) && <p role="status" className="rounded-lg bg-blue-500/10 p-3 text-blue-200">
      {busy ? 'Submitting request…' : notice}
    </p>}
    {snapshot && ec2 && cloudinary && storage && <>
      <div className="grid gap-4 xl:grid-cols-3">
        <section className={card}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className={label}>Amazon EC2</h2>
            <Badge text={!ec2.enabled ? 'Disabled' : ec2.ready ? 'Configured' : 'Setup required'} ok={ec2.enabled && ec2.ready} />
          </div>
          <p className="text-2xl font-semibold text-white">{ec2.active} / {ec2.maxWorkers} <span className="text-sm font-normal text-gray-400">worker slots</span></p>
          <p>{ec2.type || 'No instance type'} · {ec2.market} · {storage.region || 'No region'}</p>
          <p className="text-xs text-gray-400">{usd(ec2.rateCents)}/hour · {ec2.minutes} min limit · {usd(ec2.estimateCents)} per launch including a 5-minute buffer</p>
          {ec2.enabled && <p className={ec2.watchdog ? 'text-xs text-emerald-300' : 'text-xs text-amber-200'}>
            {ec2.watchdog ? 'Watchdog online' : 'Launches blocked. No recent watchdog check.'}
          </p>}
        </section>
        <section className={card}>
          <h2 className={label}>Storage</h2>
          {[['Amazon S3',storage.s3],['Google Cloud Storage',storage.gcs],['Vercel Blob',storage.blob]].map(([name,ok]) =>
            <div className="flex flex-wrap items-center justify-between gap-2" key={String(name)}>
              {name}<Badge text={ok ? 'Configured' : 'Setup required'} ok={Boolean(ok)} />
            </div>)}
          {storage.s3 && <p className="break-all font-mono text-xs text-gray-400">{storage.bucket}</p>}
        </section>
        <section className={card}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className={label}>Cloudinary Free</h2>
            <Badge text={!cloudinary.enabled ? 'Disabled' : cloudinary.ready ? 'Configured' : 'Setup required'} ok={cloudinary.enabled && cloudinary.ready} />
          </div>
          <Meter title="Credits used / preview limit" value={cloudinary.used} cap={cloudinary.limit} credits />
          {cloudinary.enabled && cloudinary.ready && (cloudinary.used === null || cloudinary.used + 0.01 > cloudinary.limit) &&
            <p className="text-xs text-amber-200">{cloudinary.used === null ? 'Previews paused until usage is available.' : 'Preview limit reached. Download originals from S3.'}</p>}
          <p className="text-xs leading-5 text-gray-400">Generate a preview to send a reduced image to Cloudinary. Full-resolution outputs stay in S3.</p>
        </section>
      </div>
      <section className={card}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-white">EC2 spending safeguards</h2>
          <span className="text-xs">{usd(ec2.jobLimit)} per job · USD</span>
        </div>
        <div className="grid gap-5 md:grid-cols-2">
          <Meter title="Today (UTC)" value={ec2.daySpent} cap={ec2.dayLimit} />
          <Meter title="This month (UTC)" value={ec2.monthSpent} cap={ec2.monthLimit} />
        </div>
        <p className="text-xs leading-5 text-gray-400">Server limits check estimated EC2 reservations before launch. Actual charges can exceed estimates. Storage, network and GCP charges are excluded. Change limits in the server configuration.</p>
      </section>
      <section className={card}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-base font-semibold text-white">EC2 instances</h2>
          {snapshot.admin && <button className={button} disabled={busy || loading || !snapshot.instances.length} onClick={() => setPending({
            title:'Reconcile EC2 instances?',description:'Check AWS and terminate expired workers. If EC2 is disabled, all managed workers may stop. This can interrupt active renders.',
            label:'Reconcile',command:{action:'reconcile'}
          })}>Reconcile instances</button>}
        </div>
        {!snapshot.instances.length && <p className="text-gray-400">No EC2 reservations yet.</p>}
        {snapshot.instances.map(i => <div key={i.id} className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-4">
          <div>
            <p className="mb-1 flex flex-wrap items-center gap-2"><span className="font-mono">{i.jobNumber}</span> <Badge text={i.status} ok={i.status === 'running'} /></p>
            <p className="break-words text-xs text-gray-400">{i.instanceId || 'Awaiting instance ID'} · {usd(i.cents)} reserved · Expires {new Date(i.expires).toLocaleString()}</p>
          </div>
          {snapshot.admin && !['stopping','terminated'].includes(i.status) &&
            <button className={button} disabled={busy || loading} onClick={() => setPending({
              title:'Stop EC2 worker?',description:'Terminate ' + (i.instanceId || 'the reserved worker') + ' for ' + i.jobNumber + '? Any current frame may be interrupted.',
              label:'Stop worker', command:{action:'stop',id:i.id}
            })}>Stop worker</button>}
        </div>)}
      </section>
      <section className={card}>
        <h2 className="text-base font-semibold text-white">Jobs and storage</h2>
        <p className="text-xs text-gray-400">For LAN jobs, choose the same private share in Companion on every PC. Hybrid jobs use S3 and can start on local workers before an administrator adds EC2 capacity.</p>
        {!snapshot.jobs.length && <p className="text-gray-400">Your recent Blender submissions will appear here.</p>}
        {snapshot.jobs.map(job => {
          const reason = launchBlock(job, snapshot)
          return <div key={job.id} className="flex flex-wrap items-start justify-between gap-4 border-t border-white/10 pt-4">
            <div className="min-w-0 space-y-1">
              <p className="flex flex-wrap items-center gap-2">
                <Link href={'/jobs/' + encodeURIComponent(job.jobNumber)} className="font-mono text-blue-300 hover:underline">{job.jobNumber}</Link>
                <span className="break-words text-white">{job.title}</span>
              </p>
              <p className="text-xs text-gray-400">{job.storage === 'lan' ? 'Local Farm · LAN' : job.mode === 'hybrid' ? 'Hybrid · Local + EC2 · S3' : ({renderfarm:'Local + Blob',s3:'Local + S3',aws:'EC2 + S3',gcp:'GCP + GCS'} as Record<string,string>)[job.provider]} · {job.status} · {job.assets} assets · {job.outputs} outputs{job.provider === 'aws' && ' · ' + usd(job.spent) + ' reserved'}{job.budget ? ' · ' + usd(job.budget) + ' compute budget' : ''}</p>
              {job.storage === 'lan' && <p className="text-xs text-blue-200">Shared folder / renders / {job.jobNumber}</p>}
            </div>
            {job.provider === 'aws' && ['pending','running'].includes(job.status) && (reason ?
              <p className="text-xs text-amber-200">{reason}</p> :
              <button className={primary} disabled={busy || loading} onClick={() => setPending({
                title:'Launch a paid EC2 worker for ' + job.jobNumber + '?',
                description:[ec2.type,ec2.market,storage.region].join(' · ') + '. Reserve ' + usd(ec2.estimateCents) + ' for up to ' + ec2.minutes + ' minutes. AWS charges may exceed this estimate. Storage and network charges apply separately.',
                label:'Launch paid worker',command:{action:'launch',jobId:job.id}
              })}>Launch EC2 · {usd(ec2.estimateCents)}</button>)}
            {job.storage !== 'lan' && ['success','downloaded'].includes(job.status) && job.outputs > 0 &&
              <OutputActions job={job} data={snapshot} refresh={refresh} />}
          </div>
        })}
      </section>
    </>}
    <dialog ref={dialog} aria-labelledby="confirm-title" onCancel={() => setPending(undefined)}
      className="m-auto w-[calc(100%-2rem)] max-w-md space-y-4 rounded-xl border border-white/15 bg-[#242424] p-6 text-gray-200 backdrop:bg-black/70">
      <h2 className="text-lg font-semibold text-white" id="confirm-title">{pending?.title}</h2>
      <p className="leading-6">{pending?.description}</p>
      <div className="flex justify-end gap-3">
        <button className={button} onClick={() => { dialog.current?.close(); setPending(undefined) }}>Cancel</button>
        <button className={primary} onClick={submit} disabled={busy}>{pending?.label}</button>
      </div>
    </dialog>
  </div>
}
