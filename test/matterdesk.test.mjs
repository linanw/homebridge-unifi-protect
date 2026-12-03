/* eslint-disable test/no-import-node-test -- This suite runs with node --test. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  AccessoryMetadata,
  retireMetadata,
} from '../matter/metadata.mjs'

function provider(initial) {
  const row = structuredClone(initial)
  return {
    initial: row,
    canRead: true,
    read: async () => structuredClone(row),
    write: async patch => Object.assign(row, patch),
  }
}

function fixture(t, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'hb-plugin-metadata-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const options = {
    directory,
    namespace: 'test',
    identity: 'device-42',
    name: 'Desk',
    rooms: [
      { key: 'study', label: 'Study' },
      { key: 'lobby', label: 'Lobby' },
    ],
    ...overrides,
  }
  options.source = provider({
    name: options.name,
    roomKey: options.roomKey ?? '',
    rooms: options.rooms,
    home: 'family',
    caps: { name: true, roomKey: true },
  })
  const record = new AccessoryMetadata(options)
  const bind = {
    identity: options.identity,
    home: randomUUID(),
    accessory: randomUUID(),
    rooms: Object.fromEntries(options.rooms.map(r => [
      r.key,
      randomUUID(),
    ])),
  }
  const write = (file, value) =>
    writeFileSync(join(record.exchange, `${file}.json`), JSON.stringify(value))
  const read = file =>
    JSON.parse(readFileSync(join(record.exchange, `${file}.json`), 'utf8'))
  const request = patch => ({
    identity: options.identity,
    expectedVersion: record.projection().state.version,
    requestKey: randomUUID(),
    ...patch,
  })
  return {
    options,
    record,
    write,
    read,
    bind,
    request,
  }
}

test('a vendor rename survives missing Apple authorization, restart, lost replies and version conflicts', async (t) => {
  const { options, record, request } = fixture(t)
  const other = new AccessoryMetadata({ ...options, identity: 'unrelated' })
  const original = other.projection()
  const rename = request({ name: '书桌' })
  const stale = request({ name: 'Other' })
  await assert.rejects(() => record.accept('', rename))
  await assert.rejects(() =>
    record.accept('a', { ...rename, identity: 'unrelated' }),
  )
  await assert.rejects(() =>
    record.accept('a', {
      ...rename,
      name: '书'.repeat(54),
    }),
  )
  await assert.rejects(() =>
    record.accept('a', { ...rename, roomKey: 'study' }),
  )
  await record.accept('a', rename)
  const restart = new AccessoryMetadata(options)
  await restart.reconcile()
  assert.equal(restart.projection().state.name, '书桌')
  assert.equal(restart.projection().state.sourceStatus, 2)
  assert.equal(restart.projection().state.appleStatus, 4)
  await restart.accept('a', rename)
  await assert.rejects(() =>
    restart.accept('a', { ...rename, name: 'Changed' }),
  )
  await assert.rejects(() => restart.accept('b', rename))
  await assert.rejects(() => restart.accept('b', stale))
  assert.deepEqual(other.projection(), original)
  assert.equal(new AccessoryMetadata(options).projection().state.name, '书桌')
  rmSync(record.file)
  assert.notEqual(
    new AccessoryMetadata(options).projection().state.version,
    rename.expectedVersion,
  )
})

for (const [title, patch] of Object.entries({
  rename: { name: 'Evening' },
  move: { roomKey: 'study' },
  combined: { name: 'Evening', roomKey: 'study' },
})) {
  test(
    `${title
    } uses the confirmed binding, verifies source fields and waits for actual Apple readback`,
    async (t) => {
      const { record, options, request, write, read, bind } = fixture(t)
      const stale = request(patch)
      write('binding', bind)
      await assert.rejects(() => record.accept('fabric', stale), /Stale/)
      const edit = request(patch)
      await record.accept('fabric', edit)
      await assert.rejects(
        () => record.accept('b', request({ name: 'Overlapping' })),
        /pending/,
      )
      await record.reconcile()
      const job = read('request')
      assert.equal(job.name, patch.name)
      assert.equal(job.room, bind.rooms[patch.roomKey])
      assert.equal(record.projection().state.appleStatus, 1)
      const receipt = {
        ...job,
        name: patch.name || options.name,
        room: job.room || '',
      }
      write('receipt', {
        ...receipt,
        accessory: randomUUID(),
      })
      await record.reconcile()
      assert.equal(record.projection().state.appleStatus, 1)
      write('receipt', receipt)
      const restored = new AccessoryMetadata(options)
      await restored.reconcile()
      const { state } = restored.projection()
      assert.equal(state.name, patch.name || options.name)
      assert.equal(state.roomKey, patch.roomKey || '')
      assert.equal(state.lastRequest, edit.requestKey)
      assert.equal(state.sourceStatus, 2)
      assert.equal(state.appleStatus, 2)
      assert.deepEqual(read('request'), {})
      assert.equal(read('inventory').name, state.name)
    },
  )
}

test('Apple partial, rebind and delivery timeout preserve independently verified source edits', async (t) => {
  const { record, options, request, write, read, bind } = fixture(t)
  write('binding', bind)
  await record.reconcile()
  await record.accept('a', request({ name: 'Read', roomKey: 'study' }))
  await record.reconcile()
  write('receipt', {
    ...read('request'),
    room: bind.rooms.lobby,
  })
  await record.reconcile()
  assert.equal(record.projection().state.appleStatus, 5)
  await record.accept('a', request({ roomKey: 'lobby' }))
  write('binding', {
    ...bind,
    accessory: randomUUID(),
  })
  await record.reconcile()
  assert.equal(record.projection().state.appleStatus, 4)
  await record.accept('a', request({ name: 'Timeout' }))
  await record.reconcile()
  record.data.work.expires = Date.now() - 1
  await record.reconcile()
  assert.deepEqual(
    [
      record.projection().state.appleStatus,
      record.projection().state.sourceStatus,
    ],
    [4, 2],
  )
  options.source.initial.name = 'Changed in app'
  assert.equal(
    new AccessoryMetadata(options).projection().state.name,
    'Changed in app',
  )
})

test('rooms use stable keys, disambiguate equal labels, and expose the reported room before binding', async (t) => {
  const rooms = [
    { key: 'a', label: 'Office' },
    { key: 'b', label: 'Office' },
    { key: 'c', label: 'Other' },
  ]
  const { record, options, write, bind, request } = fixture(t, {
    rooms,
    roomKey: 'a',
  })
  assert.equal(record.projection().rooms[0].key, 'a')
  assert.equal(record.projection().state.writeMask, 1)
  write('binding', {
    ...bind,
    rooms: { b: bind.rooms.b },
  })
  await record.reconcile()
  assert.deepEqual(
    record.projection().rooms.map(r => r.key),
    ['a', 'b'],
  )
  assert.equal(new Set(record.projection().rooms.map(r => r.label)).size, 2)
  await assert.rejects(() => record.accept('fabric', request({ roomKey: 'c' })))
  assert.equal(
    new AccessoryMetadata({
      ...options,
      identity: 'd2',
      source: provider({ ...options.source.initial, roomKey: '' }),
    }).projection().rooms.length,
    0,
  )
})

test('removing a device retires Apple inventory and jobs and invalidates the old edit baseline', async (t) => {
  const { record, options, write, read, bind, request } = fixture(t)
  write('binding', bind)
  await record.reconcile()
  await record.accept('a', request({ roomKey: 'study' }))
  await record.reconcile()
  const stale = request({ name: 'From old binding' })
  assert.ok(read('request').id)
  retireMetadata(options.directory, options.namespace, options.identity)
  for (const file of ['inventory', 'binding', 'request']) {
    assert.throws(() => read(file), { code: 'ENOENT' })
  }
  const restored = new AccessoryMetadata(options)
  assert.equal(restored.projection().state.appleStatus, 4)
  assert.equal(restored.projection().state.writeMask, 1)
  await assert.rejects(() => restored.accept('a', stale), /Stale/)
})

test('vendor conflict rejects stale metadata before queuing Apple work', async (t) => {
  const { record, options, request, read } = fixture(t)
  const old = request({ name: 'Old edit' })
  options.source.initial.name = 'Changed in vendor app'
  await assert.rejects(() => record.accept('fabric', old), /Stale/)
  assert.equal(record.projection().state.name, 'Changed in vendor app')
  assert.throws(() => read('request'), { code: 'ENOENT' })
})

test('readback retries only outstanding fields and preserves partial results at expiry', async (t) => {
  const { record, options, request, write, bind } = fixture(t)
  write('binding', bind)
  await record.reconcile()
  const attempts = []
  options.source.write = async (patch) => {
    attempts.push(patch)
    if (patch.name) {
      options.source.initial.name = patch.name
    }
    throw new Error('lost response')
  }
  await record.accept('fabric', request({ name: 'Rename', roomKey: 'study' }))
  await record.reconcile()
  assert.equal(record.projection().state.sourceStatus, 1)
  const restart = new AccessoryMetadata(options)
  restart.data.work.nextAttempt = 0
  await restart.reconcile()
  assert.deepEqual(attempts, [
    { name: 'Rename', roomKey: 'study' },
    { roomKey: 'study' },
  ])
  restart.data.work.expires = 0
  await restart.reconcile()
  assert.equal(restart.projection().state.sourceStatus, 5)
  assert.equal(restart.projection().state.roomKey, '')
})

test('unsupported fields report the vendor limitation and preserve the local alias', async (t) => {
  const { record, options, request, write, bind } = fixture(t)
  options.source.initial.caps.roomKey = false
  write('binding', bind)
  record.nextRead = 0
  await record.reconcile()
  await record.accept('fabric', request({ name: 'New name', roomKey: 'study' }))
  await record.reconcile()
  assert.equal(record.projection().state.sourceStatus, 5)
  assert.equal(options.source.initial.roomKey, '')
  assert.equal(
    new AccessoryMetadata(options).projection().state.roomKey,
    'study',
  )
})
