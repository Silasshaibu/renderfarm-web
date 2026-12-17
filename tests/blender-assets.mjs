import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import ts from 'typescript'

test('generated worker stages Blender assets before loading the original scene', () => {
  const source = readFileSync(new URL('../lib/gcp/compute.ts', import.meta.url), 'utf8')
  const js = ts.transpileModule(source + '\nexport { buildStartupScript }', {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText
  const mod = {}
  new Function('require', 'exports', js)(() => ({}), mod)
  const script = mod.buildStartupScript({
    jobId: '170', chunkIndex: 0, startFrame: 12, endFrame: 12, software: 'blender-5-2'
  }, 'https://example.invalid', 'test', false)
  assert.ok(script.includes('blender-5-2/blender -b "$RF_SCENE"'))
  const python = script.split("cat > /tmp/rf_fetch.py <<'PYEOF'\n")[1].split('with open("/tmp/rf_assets.json")')[0]
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', python + `
import tempfile
with tempfile.TemporaryDirectory() as directory:
    root = Path(directory).resolve()
    scene = root / 'renamed.blend'
    scene.write_bytes(b'scene')
    files = {}
    assets = []
    for rel in ['assets/prop.blend','assets/set.blend','assets/maps/check.png','other/check.png'] + [
            'blendcache_linked/cloth_%06d_00.bphys' % i for i in range(1, 13)]:
        data = rel.encode()
        src = root / str(len(assets))
        src.write_bytes(data)
        assets.append(dict(blob_url=src.as_uri(), rel_path=rel, sha256=hashlib.sha256(data).hexdigest()))
        files[rel] = data
    payload = dict(layout='blender-tree-v1',scene_path='linked.blend',assets=assets)
    dest, mapping = stage(payload, scene, root / 'stage')
    assert Path(dest).name == 'linked.blend' and not mapping
    for rel, data in files.items():
        assert (Path(dest).parent / rel).read_bytes() == data
    for rel in ['../escape','/absolute','C:/escape']:
        try: target(root,rel)
        except ValueError: pass
        else: raise AssertionError(rel)
    scene.write_bytes(b'scene')
    assets[0]['sha256'] = '0'*64
    try: stage(payload, scene, root / 'corrupt')
    except ValueError: pass
    else: raise AssertionError('checksum mismatch accepted')
`], {encoding: 'utf8'})
  assert.equal(result.status, 0, result.stderr)
})
