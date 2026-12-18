export function validSegment(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,200}$/.test(value)
}

export function ownedGcsPath(value: unknown, owner: string): value is string {
  if (typeof value !== 'string') return false
  const parts = value.split('/')
  return parts.length === 4 && parts[0] === 'jobs' && parts[1] === owner && parts.every(validSegment)
}

export function googleReservation(machine: unknown) {
  if (process.env.GCP_ALLOW_LAUNCH !== 'true') throw Error('Google Cloud launches disabled')
  const minutes = Number(process.env.GCP_MAX_VM_MINUTES ?? '60')
  let rates
  try { rates = JSON.parse(process.env.GCP_MACHINE_CENTS_PER_HOUR ?? '{}') } catch { rates = null }
  const hourly = typeof machine === 'string' && /^[a-z][a-z0-9-]*$/.test(machine) ? rates?.[machine] : null
  if (!Number.isSafeInteger(hourly) || hourly <= 0 || hourly > 100000000 ||
      !Number.isSafeInteger(minutes) || minutes < 1 || minutes > 1440)
    throw Error('Configure Google Cloud machine cost and maximum runtime')
  return { seconds: minutes * 60, cents: Math.ceil(hourly * minutes / 60) }
}

export function checkGooglePlan(manifest: Record<string, unknown>, machine: unknown, tasks: number,
                                owner: string, scene: unknown): string | null {
  if (!ownedGcsPath(scene, owner)) return 'Use a Google Cloud upload from this account'
  const budget = manifest.budget_cents
  if (typeof budget !== 'number' || !Number.isSafeInteger(budget) || budget < 1 || budget > 100000000)
    return 'Set the Google Cloud compute budget in USD cents'
  if (!Number.isSafeInteger(tasks) || tasks < 1) return 'Invalid Google Cloud task count'
  try {
    const cost = googleReservation(machine).cents * tasks
    if (cost > budget) return 'Google Cloud compute reservation exceeds budget (' + cost + ' cents required)'
  } catch (e) { return (e as Error).message }
  if (manifest.layout !== 'blender-tree-v1' || !Array.isArray(manifest.assets))
    return 'Google Cloud needs a structured Blender scene'
  const seen = new Set<string>()
  let main = false
  for (const a of manifest.assets) {
    if (!a || typeof a.path !== 'string' || /[\\:\x00-\x1f]/.test(a.path) ||
        a.path.split('/').some((p:string) => !p || p === '.' || p === '..') || seen.has(a.path) ||
        !ownedGcsPath(a.gcs_path, owner) || typeof a.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(a.sha256))
      return 'Invalid Google Cloud dependency'
    seen.add(a.path)
    if (a.path === manifest.scene_path) {
      if (a.gcs_path !== scene || !/\.blend$/i.test(a.path)) return 'Google Cloud scene mismatch'
      main = true
    }
  }
  return main ? null : 'Missing main scene'
}
