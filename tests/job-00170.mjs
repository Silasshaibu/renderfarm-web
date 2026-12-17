// Node 24: node --test tests/job-00170.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { planCloudTasks as plan } from '../lib/utils/frames.ts'

test('00170 covers 168 frames in 34 ordered tasks', () => {
  const tasks = plan('1-168', 5, false, '')
  assert.equal(tasks.length, 34)
  assert.deepEqual(tasks.flatMap(t => t.frames), Array.from({length:168}, (_,i)=>i+1))
  assert.deepEqual(tasks[33].frames, [166,167,168])
  assert.equal(tasks[33].index, 33)
  assert.ok(tasks.every(t => !t.isScout))
})
test('only chosen chunks start, sparse ranges never fill gaps', () => {
  const tasks = plan('1-168',5,true,'1,84,168')
  assert.deepEqual(tasks.filter(t=>t.isScout).map(t=>t.index),[0,16,33])
  assert.deepEqual(plan('1-9x4',5,false,'').map(t=>[t.startFrame,t.endFrame]),[[1,1],[5,5],[9,9]])
  assert.equal(plan('1-240',1,true,'1,120,240').filter(t=>!t.isScout).length,237)
})
test('invalid plans cannot expand into a full render', () => {
  for (const expr of ['', '999', '0-10x0','auto:0']) assert.throws(()=>plan('1-168',5,true,expr))
  for (const size of [0,NaN,1.5]) assert.throws(()=>plan('1-168',size,false,''))
})

