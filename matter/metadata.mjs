import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import {
  chownSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'

const component = /^[\w-]{1,96}$/
function uuid(value) {
  return typeof value === 'string'
    && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)
}
function sameId(a, b) {
  return uuid(a) && uuid(b) && a.toLowerCase() === b.toLowerCase()
}
function validText(value, limit) {
  return (
    typeof value === 'string'
    && !!value.trim()
    && !/[\p{Cc}\p{Cs}]/u.test(value)
    && Buffer.byteLength(value) <= limit
  )
}

function read(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null
    }
    throw error
  }
}

// Preserve access for the NAS account that owns the mounted exchange.
function inheritOwner(path) {
  if (process.getuid?.() === 0) {
    const owner = statSync(dirname(path))
    chownSync(path, owner.uid, owner.gid)
  }
}

function save(file, data) {
  const temp = `${file}.${randomUUID()}`
  try {
    writeFileSync(temp, JSON.stringify(data), {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    })
    inheritOwner(temp)
    renameSync(temp, file)
  } finally {
    rmSync(temp, { force: true })
  }
}

function roomCatalog(rows) {
  if (!Array.isArray(rows) || rows.length > 256) {
    throw new Error('Invalid Matter room catalog')
  }
  const keys = new Set()
  const counts = new Map()
  for (const { key, label } of rows) {
    if (!validText(key, 96) || !validText(label, 160) || keys.has(key)) {
      throw new Error(
        'Matter rooms require distinct keys and valid UTF-8 keys and labels',
      )
    }
    keys.add(key)
    counts.set(label, (counts.get(label) || 0) + 1)
  }
  const used = new Set(counts.keys())
  return rows.map(({ key, label }) => {
    if (counts.get(label) === 1) {
      return { key, label }
    }
    let n = 1
    let unique
    do {
      const suffix = ` (${key}${n === 1
        ? ''
        : ` ${n}`})`
      let prefix = ''
      for (const point of label) {
        if (Buffer.byteLength(prefix + point + suffix) > 160) {
          break
        }
        prefix += point
      }
      unique = prefix + suffix
      n++
    } while (used.has(unique))
    used.add(unique)
    return { key, label: unique }
  })
}

export class AccessoryMetadata {
  constructor({ directory, namespace, identity, name, source }) {
    if (
      typeof namespace !== 'string'
      || !component.test(namespace)
      || typeof identity !== 'string'
      || !component.test(identity)
      || !validText(name, 160)
    ) {
      throw new Error('Invalid accessory metadata identity or name')
    }
    this.source = source
    this.nextRead = Date.now() + 600000
    this.closed = false
    const privateDir = join(directory, `${namespace}-metadata`)
    const exchangeRoot = join(directory, `${namespace}-homekit`)
    this.exchange = join(exchangeRoot, identity)
    mkdirSync(privateDir, { recursive: true, mode: 0o700 })
    mkdirSync(exchangeRoot, { recursive: true, mode: 0o700 })
    if (mkdirSync(this.exchange, { recursive: true, mode: 0o700 })) {
      inheritOwner(this.exchange)
    }
    this.file = join(privateDir, `${identity}.json`)
    const previous = read(this.file)
    this.data = previous ?? {
      state: {
        identity,
        version: randomUUID(),
        name,
        roomKey: '',
        writeMask: 1,
        lastRequest: '',
        appleStatus: 0,
        sourceStatus: 0,
      },
      observed: {},
      history: [],
      binding: null,
      rooms: [],
      work: null,
    }
    this.rooms = this.data.rooms
    const initial = source.initial
    if (initial?.available !== false || !previous) {
      this.observe({ ...initial, name: initial?.name ?? name, caps: initial?.caps ?? { name: false, roomKey: false } })
    }
    this.refreshBinding()
    this.commit()
    this.inventory()
  }

  observe(snapshot) {
    const { state, observed } = this.data
    const before = JSON.stringify([observed, this.rooms])
    if (snapshot.rooms !== undefined) {
      this.rooms = roomCatalog(snapshot.rooms)
    }
    for (const field of ['name', 'roomKey']) {
      const value = snapshot[field]
      if (value === undefined || (field === 'name' && !validText(value, 160))) {
        continue
      }
      if (observed[field] !== value) {
        state[field] = value
      }
      observed[field] = value
    }
    if (!this.rooms.some(room => room.key === state.roomKey)) {
      state.roomKey = ''
    }
    observed.caps = snapshot.caps
    observed.home = snapshot.home
    if (before !== JSON.stringify([observed, this.rooms])) {
      state.version = randomUUID()
    }
  }

  commit() {
    save(this.file, this.data)
  }

  inventory() {
    save(join(this.exchange, 'inventory.json'), {
      identity: this.data.state.identity,
      name: this.data.state.name,
      rooms: this.rooms,
    })
  }

  refreshBinding() {
    const raw = read(join(this.exchange, 'binding.json'))
    let binding = null
    if (
      raw?.identity === this.data.state.identity
      && uuid(raw.home)
      && uuid(raw.accessory)
      && raw.rooms
      && typeof raw.rooms === 'object'
      && !Array.isArray(raw.rooms)
    ) {
      const rooms = Object.fromEntries(
        this.rooms
          .filter(
            ({ key }) => Object.hasOwn(raw.rooms, key) && uuid(raw.rooms[key]),
          )
          .map(({ key }) => [
            key,
            raw.rooms[key].toLowerCase(),
          ]),
      )
      binding = {
        home: raw.home.toLowerCase(),
        accessory: raw.accessory.toLowerCase(),
        rooms,
      }
    }
    if (
      JSON.stringify(binding) !== JSON.stringify(this.data.binding)
      || JSON.stringify(this.rooms) !== JSON.stringify(this.data.rooms)
    ) {
      this.data.binding = binding
      this.data.rooms = this.rooms
      this.data.state.version = randomUUID()
      this.commit()
    }
  }

  projection() {
    const { state, binding } = this.data
    // Include the current source room for discovery even before Apple is bound.
    const rooms = this.rooms.filter(
      r =>
        r.key === state.roomKey || Object.hasOwn(binding?.rooms ?? {}, r.key),
    )
    const writeMask = Object.keys(binding?.rooms ?? {}).length
      ? 3
      : 1
    return {
      state: { ...state, writeMask },
      rooms,
    }
  }

  async accept(fabric, request) {
    const { identity, expectedVersion, requestKey, name, roomKey } = request
    if (
      !fabric
      || identity !== this.data.state.identity
      || !uuid(requestKey)
      || !validText(expectedVersion, 64)
      || (name === undefined && roomKey === undefined)
    ) {
      throw new Error('Invalid metadata request')
    }
    const fingerprint = JSON.stringify([expectedVersion, name, roomKey])
    const id = requestKey.toLowerCase()
    const prior = this.data.history.find(
      entry => entry.fabric === fabric && entry.id === id,
    )
    if (prior) {
      if (prior.fingerprint !== fingerprint) {
        throw new Error('Request key already used for another edit')
      }
      return
    }
    this.refreshBinding()
    const { state, binding } = this.data
    if (expectedVersion !== state.version) {
      throw new Error('Stale metadata version')
    }
    if (this.data.work) {
      throw new Error('Another metadata change is pending')
    }
    if (name !== undefined && (!validText(name, 160) || name === state.name)) {
      throw new Error('Invalid or unchanged name')
    }
    if (
      roomKey !== undefined
      && (!validText(roomKey, 96)
        || !Object.hasOwn(binding?.rooms ?? {}, roomKey)
        || roomKey === state.roomKey)
    ) {
      throw new Error('Invalid, unbound or unchanged room')
    }
    if (this.source.canRead) {
      const priorVersion = state.version
      let snapshot
      try {
        snapshot = await this.source.read()
      } catch {
        /* A temporary outage can be reconciled after acceptance. */
      }
      if (this.closed) {
        throw new Error('Accessory retired')
      }
      if (priorVersion !== state.version || this.data.work) {
        const replay = this.data.history.find(
          entry => entry.fabric === fabric && entry.id === id,
        )
        if (replay?.fingerprint === fingerprint) {
          return
        }
        throw new Error('Stale metadata version')
      }
      if (snapshot) {
        this.observe(snapshot)
      }
      this.refreshBinding()
      if (expectedVersion !== state.version) {
        this.commit()
        this.inventory()
        throw new Error('Stale metadata version')
      }
    }
    const apple = binding && {
      home: binding.home,
      accessory: binding.accessory,
      ...(roomKey !== undefined
        ? { room: binding.rooms[roomKey] }
        : {}),
    }
    const before = structuredClone(this.data)
    this.data.work = {
      id: randomUUID(),
      identity,
      name,
      roomKey,
      apple,
      expires: Date.now() + 300000,
      before: {
        name: this.data.observed.name,
        roomKey: this.data.observed.roomKey,
        home: this.data.observed.home,
      },
      caps: { ...this.data.observed.caps },
      verified: {},
      nextAttempt: 0,
    }
    this.data.history.push({ fabric, id, fingerprint })
    Object.assign(state, {
      lastRequest: requestKey,
      version: randomUUID(),
      appleStatus: apple ? 1 : 4,
      sourceStatus: 1,
    })
    try {
      this.commit()
    } catch (error) {
      this.data = before
      throw error
    }
  }

  async reconcileSource(work) {
    const { state } = this.data
    const fields = ['name', 'roomKey'].filter(
      field => work[field] !== undefined,
    )
    const supported = fields.filter(field => work.caps[field])
    for (const field of fields.filter(field => !work.caps[field])) {
      // Save a plugin-local label/assignment while reporting vendor limitations.
      state[field] = work[field]
    }
    if (!supported.length) {
      state.sourceStatus = 3
      return
    }
    if (Date.now() < work.nextAttempt && Date.now() < work.expires) {
      return
    }
    work.nextAttempt = Date.now() + 15000
    const finish = () => {
      const count = fields.filter(field => work.verified[field]).length
      state.sourceStatus = count === fields.length
        ? 2
        : count ? 5 : 4
    }
    try {
      let row = await this.source.read()
      if (this.closed) {
        return
      }
      const sameHome = row.home === work.before.home
      const patch = Object.fromEntries(
        supported
          .filter(
            field =>
              sameHome
              && row.caps[field]
              && !work.verified[field]
              && row[field] !== work[field]
              && row[field] === work.before[field]
              && (field !== 'roomKey'
                || row.rooms?.some(r => r.key === work[field])),
          )
          .map(field => [field, work[field]]),
      )
      if (Object.keys(patch).length && Date.now() < work.expires) {
        // After a lost response read the source before considering another write.
        try {
          await this.source.write(patch)
        } catch {
          /* Readback decides the outcome. */
        }
        if (this.closed) {
          return
        }
        row = await this.source.read()
        if (this.closed) {
          return
        }
      }
      this.observe(row)
      for (const field of supported) {
        if (row.home === work.before.home && row[field] === work[field]) {
          state[field] = work[field]
          work.verified[field] = true
        }
      }
      const retryable = supported.some(
        field =>
          !work.verified[field]
          && row.home === work.before.home
          && row.caps[field]
          && row[field] === work.before[field]
          && (field !== 'roomKey'
            || row.rooms?.some(r => r.key === work[field])),
      )
      if (!retryable || Date.now() >= work.expires) {
        finish()
      }
    } catch {
      if (Date.now() >= work.expires) {
        finish()
      }
    }
  }

  async reconcile() {
    const prior = JSON.stringify(this.data)
    this.refreshBinding()
    const { work, state, binding } = this.data
    if (!work) {
      if (this.source.canRead && Date.now() >= this.nextRead) {
        this.nextRead = Date.now() + 600000
        const snapshot = await this.source.read()
        if (this.closed || this.data.work) {
          return
        }
        this.observe(snapshot)
        this.refreshBinding()
        if (prior !== JSON.stringify(this.data)) {
          this.commit()
          this.inventory()
        }
      }
      return
    }
    if (state.appleStatus === 1) {
      const receipt = read(join(this.exchange, 'receipt.json'))
      const apple = work.apple
      if (
        !sameId(apple.home, binding?.home)
        || !sameId(apple.accessory, binding?.accessory)
        || (apple.room && !sameId(apple.room, binding.rooms[work.roomKey]))
      ) {
        state.appleStatus = 4
      } else if (
        sameId(receipt?.id, work.id)
        && receipt.identity === work.identity
        && sameId(receipt.home, apple.home)
        && sameId(receipt.accessory, apple.accessory)
      ) {
        const checks = []
        if (work.name !== undefined) {
          checks.push(receipt.name === work.name)
        }
        if (apple.room) {
          checks.push(sameId(receipt.room, apple.room))
        }
        state.appleStatus = checks.every(Boolean)
          ? 2
          : checks.some(Boolean)
            ? 5
            : 4
      } else if (Date.now() >= work.expires) {
        state.appleStatus = 4
      } else {
        save(join(this.exchange, 'request.json'), {
          id: work.id,
          identity: work.identity,
          ...apple,
          name: work.name,
          expires: work.expires,
        })
      }
    }
    if (state.appleStatus !== 1) {
      save(join(this.exchange, 'request.json'), {})
    }
    if (state.sourceStatus === 1) {
      await this.reconcileSource(work)
    }
    if (this.closed) {
      return
    }
    this.refreshBinding()
    if (state.appleStatus !== 1 && state.sourceStatus !== 1) {
      this.data.work = null
      state.version = randomUUID()
    }
    if (prior !== JSON.stringify(this.data)) {
      this.commit()
      this.inventory()
    }
  }
}

// Called only after authoritative removal. Keep the plugin profile for a later
// return of the same device, but require fresh Apple authorization and binding.
export function retireMetadata(directory, namespace, identity) {
  if (
    typeof namespace !== 'string'
    || !component.test(namespace)
    || typeof identity !== 'string'
    || !component.test(identity)
  ) {
    throw new Error('Invalid metadata path')
  }
  const exchange = join(directory, `${namespace}-homekit`, identity)
  for (const name of [
    'request',
    'display-request',
    'inventory',
    'binding',
    'receipt',
    'display-receipt',
  ]) {
    rmSync(join(exchange, `${name}.json`), { force: true })
  }
  const file = join(directory, `${namespace}-metadata`, `${identity}.json`)
  const data = read(file)
  if (!data) {
    return
  }
  if (data.state.appleStatus === 1) {
    data.state.appleStatus = 4
  }
  if (data.state.sourceStatus === 1) {
    data.state.sourceStatus = 4
  }
  data.binding = null
  data.work = null
  data.state.version = randomUUID()
  save(file, data)
}
