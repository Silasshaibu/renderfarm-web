import { scheduled, enqueue } from '@/lib/gcp/queue'
import { checkGooglePlan, googleReservation } from './budget'
import { sql } from '@/lib/db'
import { computeClient, GCP_PROJECT, GCP_ZONE, RENDER_IMAGE, GCP_BUCKET } from './clients'

export interface RenderTaskConfig {
  jobId       : string
  chunkIndex  : number   // 0-based task/chunk index
  startFrame  : number   // first frame in chunk
  endFrame    : number   // last frame in chunk (== startFrame for chunk_size=1)
  gcsScenePath: string   // e.g. jobs/abc123/scene.blend
  machineType : string   // GCP machine type string — see MACHINE_TYPE_MAP
  preemptible : boolean
  software    : string   // e.g. 'blender-4-1' — maps to /opt/blender/blender-4-1/blender
  // Legacy single-frame compat — derived from startFrame when not provided
  attempt?: number
  frameNumber?: number
}

/**
 * Map the addon's software identifier to the versioned Blender binary on the render node image.
 * Each version is installed at /opt/blender/<id>/blender during image build.
 * Falls back to /opt/blender/blender-4-1/blender if the version is not found.
 */
function blenderBin(software: string): string {
  const known = [
    'blender-5-2',
    'blender-4-2-lts',
    'blender-4-1',
    'blender-4-0',
    'blender-3-6-lts',
    'blender-3-5',
    'blender-3-4',
    'blender-3-3-lts',
  ]
  const id = known.includes(software) ? software : 'blender-4-1'
  return `/opt/blender/${id}/blender`
}

/**
 * Map the addon's human-readable machine-type identifier to the real GCP machine type string
 * plus any GPU accelerator that must be attached separately.
 *
 * A100 (a2-*) and L4 (g2-*) have the GPU baked into the machine family — no accelerators block needed.
 * T4 and V100 are attached as accelerators on top of an n1-standard-* base machine.
 *
 * Docs: https://cloud.google.com/compute/docs/gpus
 */
const MACHINE_TYPE_MAP: Record<string, {
  gcpType     : string
  accelerator?: { type: string; count: number }  // only for T4 / V100
}> = {
  // ── A100 80 GB (a2-ultragpu family) ─────────────────────────────────────────
  'a100-80gb-1': { gcpType: 'a2-ultragpu-1g' },
  // ── A100 40 GB (a2-highgpu family) ──────────────────────────────────────────
  'a100-40gb-1': { gcpType: 'a2-highgpu-1g' },
  // ── L4 24 GB (g2-standard family) ───────────────────────────────────────────
  'l4-1':        { gcpType: 'g2-standard-8' },
  // ── T4 16 GB — attached accelerator on n1-standard-4 ────────────────────────
  'n1-4': { gcpType: 'n1-standard-4' },
  'n1-8': { gcpType: 'n1-standard-8' },
  'n1-16': { gcpType: 'n1-standard-16' },
  't4-1': {
    gcpType    : 'n1-standard-4',
    accelerator: { type: `zones/${GCP_ZONE}/acceleratorTypes/nvidia-tesla-t4`, count: 1 },
  },
  // ── V100 16 GB — attached accelerator on n1-standard-8 ──────────────────────
  'v100-1': {
    gcpType    : 'n1-standard-8',
    accelerator: { type: `zones/${GCP_ZONE}/acceleratorTypes/nvidia-tesla-v100`, count: 1 },
  },
}

/**
 * Build the startup script that runs inside the VM.
 * VM boots → mounts GCS → runs Blender → writes output → calls task-complete → self-deletes.
 */
function buildStartupScript(
  config        : RenderTaskConfig,
  appUrl        : string,
  internalSecret: string,
  useGpu        : boolean,
): string {
  const { jobId, chunkIndex, startFrame, endFrame, gcsScenePath, software } = config
  const outputPath   = `/mnt/render/output/${jobId}`
  const blender      = blenderBin(software)
  const isMultiFrame = endFrame > startFrame
  const cyclesDevice = useGpu ? '-- --cycles-device CUDA' : ''
  const gpuInit      = useGpu ? `
# ── GPU: initialise CUDA / verify driver ──────────────────────────────────────
nvidia-smi || { echo "ERROR: nvidia-smi failed — GPU driver not ready"; exit 1; }
` : ''

  // For a single frame use -f; for a range use -s/-e/-a (animation mode)
  const renderCmd = isMultiFrame
    ? `${blender} -b /mnt/render/${gcsScenePath} \\
  -o "${outputPath}/####" \\
  -s ${startFrame} -e ${endFrame} \\
  -j 1 -a ${cyclesDevice}`
    : `${blender} -b /mnt/render/${gcsScenePath} \\
  -o "${outputPath}/####" \\
  -f ${startFrame} ${cyclesDevice}`

  // Local paths — all work done on fast local NVMe disk
  const localScene  = `/tmp/scene_${jobId}_${chunkIndex}.blend`
  const localOutput = `/tmp/output_${jobId}_${chunkIndex}`

  // Rewrite render command to use local paths.
  // --python rf_remap.py runs after the file loads and before render, remapping
  // dependency asset paths to where we downloaded them (no-op if none).
  const renderCmdLocal = isMultiFrame
    ? `${blender} -b "$RF_SCENE" \\
  --python /tmp/rf_remap.py \\
  -o "${localOutput}/####" \\
  -s ${startFrame} -e ${endFrame} \\
  -j 1 -a ${cyclesDevice}`
    : `${blender} -b "$RF_SCENE" \\
  --python /tmp/rf_remap.py \\
  -o "${localOutput}/####" \\
  -f ${startFrame} ${cyclesDevice}`

  return `#!/bin/bash
set -e
# Clean up failed startup/render attempts as well as successful renders.
cleanup_worker() {
  local meta=http://metadata.google.internal/computeMetadata/v1/instance
  local name=$(curl -fsS --max-time 10 "$meta/name" -H "Metadata-Flavor: Google")
  local zone=$(curl -fsS --max-time 10 "$meta/zone" -H "Metadata-Flavor: Google" | awk -F/ '{print $NF}')
  if [ -n "$name" ] && [ -n "$zone" ]; then
    gcloud compute instances delete "$name" --zone="$zone" --quiet
  fi
}
trap cleanup_worker EXIT
${gpuInit}
# ── 1. Signal render start (retry up to 5×, never abort render if it fails) ───
for _i in 1 2 3 4 5; do
  _r=$(curl -s -o /dev/null -w "%{http_code}" -X POST ${appUrl}/api/gcp/task-start \\
    -H "Content-Type: application/json" \\
    -H "Authorization: Bearer ${internalSecret}" \\
    -d '{"jobId":"${jobId}","chunkIndex":${chunkIndex},"attempt":${config.attempt ?? 0},"startFrame":${startFrame},"endFrame":${endFrame}}')
  [ "$_r" = "200" ] && break
  echo "task-start attempt $_i failed (HTTP $_r), retrying in 3s..."
  sleep 3
done || true

# ── 2. Download scene file from GCS to local disk (fast internal network) ──────
mkdir -p "${localOutput}"
echo "Downloading scene: gs://${GCP_BUCKET}/${gcsScenePath}"
gsutil cp "gs://${GCP_BUCKET}/${gcsScenePath}" "${localScene}"
echo "Scene downloaded: $(du -sh ${localScene} | cut -f1)"

# ── 2b. Download dependency assets + build a path-remap map ────────────────────
mkdir -p /tmp/rf_assets
curl --retry 3 -fsS -H "Authorization: Bearer ${internalSecret}" \\
  "${appUrl}/api/gcp/job-assets?jobId=${jobId}" -o /tmp/rf_assets.json

cat > /tmp/rf_fetch.py <<'PYEOF'
import hashlib, json, os, shutil, urllib.request, subprocess
from pathlib import Path

def target(root, rel):
    if not isinstance(rel, str) or any(c in rel for c in ('\\\\', ':', '\\n', '\\r')) or any(p in ('', '.', '..') for p in rel.split('/')):
        raise ValueError('Invalid dependency path')
    dest = (root / rel).resolve()
    dest.relative_to(root)
    dest.parent.mkdir(parents=True, exist_ok=True)
    return dest

def stage(payload, scene, root):
    root = Path(root).resolve()
    structured = isinstance(payload, dict) and payload.get("layout") == "blender-tree-v1"
    assets = payload["assets"] if structured else payload
    mapping = {}
    if structured:
        dest = target(root, payload["scene_path"])
        if dest.suffix.lower() != '.blend':
            raise ValueError('Invalid main scene')
        shutil.move(str(scene), str(dest))
        scene = dest
        if payload.get('scene_sha256'):
            digest = hashlib.sha256()
            with scene.open("rb") as stream:
                for block in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(block)
            if digest.hexdigest() != payload["scene_sha256"]:
                raise ValueError("Main scene hash mismatch")
    for item in assets:
        dest = target(root, item["rel_path"] if structured else item["name"])
        if structured and dest.exists():
            raise ValueError('Duplicate dependency path')
        if "gcs_path" in item:
            subprocess.run(["gsutil", "cp", "gs://${GCP_BUCKET}/" + item["gcs_path"], str(dest)], check=True)
        else:
            urllib.request.urlretrieve(item["blob_url"], str(dest))
        if structured:
            digest = hashlib.sha256()
            with dest.open("rb") as stream:
                for block in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(block)
            if digest.hexdigest() != item["sha256"]:
                raise ValueError("Asset hash mismatch: " + item["rel_path"])
        else:
            mapping[item["name"]] = str(dest)
    return str(scene), mapping
with open("/tmp/rf_assets.json") as f:
    scene, mapping = stage(json.load(f), "${localScene}", "/tmp/rf_assets")
with open("/tmp/rf_remap_map.json", "w") as f:
    json.dump(mapping, f)
with open("/tmp/rf_scene_path", "w") as f:
    f.write(scene)
PYEOF
python3 /tmp/rf_fetch.py
RF_SCENE=$(cat /tmp/rf_scene_path)

# remap.py runs inside Blender (--python) before the render to fix asset paths
cat > /tmp/rf_remap.py <<'PYEOF'
import bpy, os, json
try:
    m = json.load(open("/tmp/rf_remap_map.json"))
except Exception:
    m = {}
def fix(block):
    try:
        fp = getattr(block, "filepath", "")
        if not fp:
            return
        base = os.path.basename(fp.replace("\\\\", "/"))
        if base in m:
            block.filepath = m[base]
    except Exception:
        pass
for coll in (bpy.data.images, bpy.data.libraries, bpy.data.fonts,
             bpy.data.sounds, bpy.data.cache_files):
    for b in coll:
        fix(b)
for v in getattr(bpy.data, "volumes", []):
    fix(v)
if m:
    try:
        bpy.ops.file.make_paths_absolute()
    except Exception:
        pass
print("path remap applied for", len(m), "asset(s)")
PYEOF

# ── 3. Run Blender render on local disk (frames ${startFrame}–${endFrame}) ────
echo "Rendering job=${jobId} chunk=${chunkIndex} frames=${startFrame}-${endFrame} software=${software} gpu=${useGpu}"
echo "Using Blender binary: ${blender}"
${renderCmdLocal}
echo "Render complete: frames ${startFrame}-${endFrame}"

# ── 4. Upload rendered frames to GCS ─────────────────────────────────────────
echo "Uploading output frames to GCS..."
gsutil -m cp "${localOutput}/*" "gs://${GCP_BUCKET}/output/${jobId}/"
echo "Upload complete"

# ── 5. Signal completion back to the API (retry up to 5×) ─────────────────────
for _i in 1 2 3 4 5; do
  _r=$(curl -s -o /dev/null -w "%{http_code}" -X POST ${appUrl}/api/gcp/task-complete \\
    -H "Content-Type: application/json" \\
    -H "Authorization: Bearer ${internalSecret}" \\
    -d '{"jobId":"${jobId}","chunkIndex":${chunkIndex},"attempt":${config.attempt ?? 0},"startFrame":${startFrame},"endFrame":${endFrame},"status":"complete","machineType":"${config.machineType}"}')
  [ "$_r" = "200" ] && break
  echo "task-complete attempt $_i failed (HTTP $_r), retrying in 3s..."
  sleep 3
done || true

# ── 6. Clean up local files ────────────────────────────────────────────────────
rm -f "${localScene}"
rm -rf "${localOutput}"

# ── 7. Self-delete this VM (billing stops immediately) ────────────────────────
`
}

/**
 * Spawn ONE VM for ONE chunk (one or more frames).
 * VM name is based on chunkIndex so it's stable and unique.
 */
export async function spawnRenderVM(
  config: RenderTaskConfig,
  appUrl: string,
  internalSecret: string
): Promise<string> {
  const [job] = await sql`SELECT user_id, manifest, gcs_scene_path FROM jobs
    WHERE id=${config.jobId} AND provider='gcp' AND status NOT IN ('failed','killed','complete','success')`
  if (!job || job.gcs_scene_path !== config.gcsScenePath || job.manifest?.machine_type !== config.machineType)
    throw Error('Google Cloud job configuration mismatch')
  const error = checkGooglePlan(job.manifest, config.machineType, 1, String(job.user_id), config.gcsScenePath)
  if (error) throw Error(error)
  const reservation = googleReservation(config.machineType)
  const vmName = `render-${config.attempt ? config.jobId : config.jobId.slice(0, 8)}-c${config.chunkIndex}`.toLowerCase()

  const resolved    = MACHINE_TYPE_MAP[config.machineType]
  const gcpType     = resolved?.gcpType    ?? config.machineType
  const accelerator = resolved?.accelerator ?? null
  const useGpu      = accelerator != null || (resolved != null && !config.machineType.startsWith('n1-'))

  const startupScript = buildStartupScript(config, appUrl, internalSecret, useGpu)
  const mustTerminate = config.preemptible || useGpu

  const instanceResource: Record<string, unknown> = {
    name       : vmName,
    machineType: `zones/${GCP_ZONE}/machineTypes/${gcpType}`,

    disks: [{
      boot      : true,
      autoDelete: true,
      initializeParams: { sourceImage: RENDER_IMAGE },
    }],

    networkInterfaces: [{
      network      : 'global/networks/default',
      accessConfigs: [{ name: 'External NAT', type: 'ONE_TO_ONE_NAT' }],
    }],

    metadata: {
      items: [{ key: 'startup-script', value: startupScript }],
    },

    serviceAccounts: [{
      email : `renderfarm-backend@${GCP_PROJECT}.iam.gserviceaccount.com`,
      scopes: [
        'https://www.googleapis.com/auth/compute',
        'https://www.googleapis.com/auth/devstorage.read_write',
      ],
    }],

    scheduling: {
      provisioningModel: config.preemptible ? 'SPOT' : 'STANDARD',
      maxRunDuration: {seconds: reservation.seconds},
      instanceTerminationAction: 'DELETE',
      automaticRestart: false,
      onHostMaintenance: mustTerminate ? 'TERMINATE' : 'MIGRATE',
    },

    labels: {
      'job-id'     : config.attempt ? config.jobId : config.jobId.slice(0, 8),
      'attempt'    : String(config.attempt ?? 0),
      'chunk'      : String(config.chunkIndex),
      'start-frame': String(config.startFrame),
      'end-frame'  : String(config.endFrame),
      'managed-by' : 'renderfarm',
      'gpu'        : useGpu ? 'true' : 'false',
    },
  }

  if (accelerator) {
    instanceResource.guestAccelerators = [{
      acceleratorType : accelerator.type,
      acceleratorCount: accelerator.count,
    }]
  }

  // One atomic debit per launch, including retries. An ambiguous insert keeps its reservation.
  await sql`CREATE TABLE IF NOT EXISTS gcp_job_reservations (
    job_id TEXT PRIMARY KEY, budget_cents BIGINT NOT NULL, reserved_cents BIGINT NOT NULL)`
  const debited = await sql`INSERT INTO gcp_job_reservations(job_id,budget_cents,reserved_cents)
    VALUES (${config.jobId}, ${job.manifest.budget_cents}, ${reservation.cents})
    ON CONFLICT (job_id) DO UPDATE SET reserved_cents = gcp_job_reservations.reserved_cents + EXCLUDED.reserved_cents
    WHERE gcp_job_reservations.reserved_cents + EXCLUDED.reserved_cents <= LEAST(gcp_job_reservations.budget_cents,EXCLUDED.budget_cents)
    RETURNING reserved_cents`
  if (!debited.length) throw Error('Google Cloud compute budget exhausted')
  await computeClient.insert({ project: GCP_PROJECT, zone: GCP_ZONE, instanceResource })
  console.log(`VM spawned: ${vmName} (frames ${config.startFrame}-${config.endFrame}, gcpType=${gcpType}, gpu=${useGpu})`)
  return vmName
}

import type { TaskChunk } from '@/lib/utils/frames'

/**
 * Spawn VMs for a list of TaskChunks simultaneously.
 * Each chunk gets exactly one VM — one Blender process rendering startFrame..endFrame.
 */
export async function spawnChunkVMs(
  jobId         : string,
  chunks        : TaskChunk[],
  gcsScenePath  : string,
  machineType   : string  = 'n1-standard-4',
  preemptible   : boolean = true,
  appUrl        : string,
  internalSecret: string,
  software      : string  = 'blender-4-1',
): Promise<string[]> {
  if (scheduled()) {
    await enqueue(sql, jobId, chunks.map(c => c.index), { gcsScenePath, machineType, preemptible, software })
    return []
  }
  const vmNames = await Promise.all(
    chunks.map(chunk =>
      spawnRenderVM(
        { jobId, chunkIndex: chunk.index, startFrame: chunk.startFrame, endFrame: chunk.endFrame, gcsScenePath, machineType, preemptible, software },
        appUrl,
        internalSecret,
      )
    )
  )
  console.log(`Spawned ${vmNames.length} VMs for job ${jobId} (software=${software})`)
  return vmNames
}

/**
 * Legacy: spawn one VM per individual frame (chunk_size=1 compat).
 * Each frame becomes a single-frame chunk.
 */
export async function spawnJobVMs(
  jobId         : string,
  frames        : number[],
  gcsScenePath  : string,
  machineType   : string  = 'n1-standard-4',
  preemptible   : boolean = true,
  appUrl        : string,
  internalSecret: string,
  software      : string  = 'blender-4-1',
): Promise<string[]> {
  const chunks: TaskChunk[] = frames.map((f, i) => ({
    index: i, frames: [f], startFrame: f, endFrame: f, isScout: false,
  }))
  return spawnChunkVMs(jobId, chunks, gcsScenePath, machineType, preemptible, appUrl, internalSecret, software)
}

/**
 * Kill the specific VM for a single frame task.
 * Silently ignores 404 — VM may have already self-deleted after rendering.
 */
export async function killTaskVM(jobId: string, frameNumber: number): Promise<void> {
  const vmName = `render-${jobId.slice(0, 8)}-f${frameNumber}`.toLowerCase()
  try {
    await computeClient.delete({ project: GCP_PROJECT, zone: GCP_ZONE, instance: vmName })
    console.log(`Killed VM: ${vmName}`)
  } catch (err) {
    // 404 = VM already gone (self-deleted after render) — not an error
    console.log(`[killTaskVM] ${vmName} not found or already deleted:`, err)
  }
}

/**
 * Kill all VMs for a job (user clicked Kill in dashboard).
 */
export async function killJobVMs(jobId: string): Promise<void> {
  const [instances] = await computeClient.list({
    project: GCP_PROJECT,
    zone   : GCP_ZONE,
    filter : `labels.job-id=${jobId.slice(0, 8)}`,
  })

  await Promise.all(
    (instances ?? []).map(instance =>
      computeClient.delete({
        project : GCP_PROJECT,
        zone    : GCP_ZONE,
        instance: instance.name!,
      })
    )
  )

  console.log(`Killed all VMs for job ${jobId}`)
}
