import test from 'node:test'
import assert from 'node:assert/strict'
import { syncBuiltinESMExports } from 'node:module'
import fs, { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir, hostname } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { withState, keyOf } from '../lib/state.js'

async function leaveDeadOwner(lock) {
  const child = spawnSync(process.execPath, ['-e', ''])
  assert.equal(child.status, 0)
  const token = randomUUID()
  await mkdir(lock)
  const owner = join(lock, `owner-${child.pid}-${token}`)
  await writeFile(owner, JSON.stringify({ version: 1, pid: child.pid, host: hostname(), token }))
  return owner
}

test('dead owner recovers without changing pending or dedup state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'respire-lock-'))
  try {
    await mkdir(join(root, 'sessions'))
    const file = join(root, 'sessions', keyOf('test') + '.json')
    const original = JSON.stringify({ turns: { old: { phase: 'processing', stored: 'unconfirmed' } } })
    await writeFile(file, original)
    await leaveDeadOwner(file + '.lock')
    let active = 0
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => withState(root, 'test', async state => {
      assert.equal(++active, 1, 'only one caller may hold the lock')
      assert.equal(state.turns.old.stored, 'unconfirmed')
      await new Promise(resolve => setTimeout(resolve, 10))
      active--
    })))
    for (const result of results) if (result.status === 'rejected') throw result.reason
    assert.equal(active, 0)
    assert.equal(await readFile(file, 'utf8'), original)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('Windows retries pending deletion during lock inspection and dead owner removal', { skip: process.platform !== 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'respire-lock-'))
  try {
    const directory = join(root, 'sessions')
    await mkdir(directory)
    const lock = join(directory, keyOf('test') + '.json.lock')
    const owner = await leaveDeadOwner(lock)
    const pending = new Map([['readdir', lock], ['unlink', owner]])
    for (const [method, target] of pending) {
      const original = fs[method]
      t.mock.method(fs, method, async (path, ...args) => {
        if (path === target && pending.delete(method)) throw Object.assign(new Error('pending deletion'), { code: 'EPERM' })
        return original(path, ...args)
      })
    }
    syncBuiltinESMExports()
    let calls = 0
    await withState(root, 'test', async () => {
      calls++
      assert.equal(pending.size, 0)
      const [current] = await fs.readdir(lock)
      assert.ok(current.startsWith(`owner-${process.pid}-`))
    })
    assert.equal(calls, 1)
    assert.deepEqual(await fs.readdir(directory), [])
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})

for (const [name, owner] of Object.entries({ live: { version: 1, pid: process.pid, host: hostname(), token: randomUUID() }, legacy: '', malformed: '{', foreign: { version: 1, pid: 999999, host: 'other-host', token: randomUUID() } })) {
  test(`preserves ${name} lock`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'respire-lock-'))
    try {
      await mkdir(join(root, 'sessions'))
      const lock = join(root, 'sessions', keyOf('test') + '.json.lock')
      const text = typeof owner === 'string' ? owner : JSON.stringify(owner)
      const record = name === 'legacy' ? lock : join(lock, `owner-${owner.pid ?? process.pid}-${owner.token ?? randomUUID()}`)
      if (name !== 'legacy') await mkdir(lock)
      await writeFile(record, text)
      await assert.rejects(withState(root, 'test', () => assert.fail('must not enter')), name === 'legacy' ? /state-legacy-lock/ : /state-busy/)
      assert.equal(await readFile(record, 'utf8'), text)
    } finally { await rm(root, { recursive: true, force: true }) }
  })
}

test('actual process exit leaves recoverable metadata', async () => {
  const root = await mkdtemp(join(tmpdir(), 'respire-crash-'))
  try {
    const moduleUrl = new URL('../lib/state.js', import.meta.url).href
    const script = `import {withState} from ${JSON.stringify(moduleUrl)}; await withState(${JSON.stringify(root)}, 'crash', async (s,save) => { s.turns.pending={stored:'unconfirmed'}; await save(s); process.exit(0) })`
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script])
    assert.equal(child.status, 0, child.stderr?.toString())
    const file = join(root, 'sessions', keyOf('crash') + '.json')
    const original = await readFile(file, 'utf8')
    await withState(root, 'crash', state => assert.equal(state.turns.pending.stored, 'unconfirmed'))
    assert.equal(await readFile(file, 'utf8'), original)
  } finally { await rm(root, { recursive: true, force: true }) }
})
