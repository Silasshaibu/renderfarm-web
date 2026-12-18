export function validBudget(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 100000000
}

export function validLanTree(m: Record<string, unknown>, total: unknown, ready: boolean) {
  if (m.layout !== 'blender-tree-v1' || m.storage !== 'lan' || !Array.isArray(m.assets) ||
      !m.assets.length || m.assets.length !== total || typeof m.scene_path !== 'string' ||
      !/\.blend$/i.test(m.scene_path)) return false
  const paths = new Set<string>()
  let scene = false
  for (const a of m.assets) {
    if (!a || typeof a.path !== 'string' || typeof a.sha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(a.sha256) || !Number.isSafeInteger(a.size_bytes) || a.size_bytes < 0 ||
        a.path.split('/').some((s: string) => !s || /[\\:\x00-\x1f]|[. ]$/.test(s) ||
          /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(s)) ||
        paths.has(a.path.toLowerCase()) || ((ready || a.blob_url) && a.blob_url !== 'lan://sha256/' + a.sha256)) return false
    paths.add(a.path.toLowerCase())
    if (a.path === m.scene_path) scene = true
  }
  return scene
}
