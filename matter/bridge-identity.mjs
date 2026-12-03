import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

const usernamePattern = /^(?:[a-f\d]{2}:){5}[a-f\d]{2}$/i;
const uuidPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const uniqueId = value => typeof value === 'string' && value.trim() && !/[\p{Cc}\p{Cs}]/u.test(value) && Buffer.byteLength(value) <= 32;
const json = file => JSON.parse(readFileSync(file, 'utf8'));

function controllers(entries) {
  return [...new Set((Array.isArray(entries) ? entries : [])
    .filter(row => typeof row?.address === 'string' && typeof row.username === 'string' && row.address.trim())
    .map(row => JSON.stringify([row.address.trim().toLowerCase(), row.username])))].sort();
}

export function storageUsername(config, instance, explicit) {
  if (usernamePattern.test(explicit)) return explicit;
  // Homebridge's child fork removes _bridge before constructing the plugin. Its original entry remains in config.json.
  const platforms = (config.platforms ?? []).filter(row => typeof row?.platform === 'string' && row.platform.split('.').at(-1) === 'UniFi Protect');
  const expected = JSON.stringify(controllers(instance.controllers));
  let matching = platforms.length === 1 ? platforms : platforms.filter(row => JSON.stringify(controllers(row.controllers)) === expected);
  if (matching.length > 1 && typeof instance.name === 'string') matching = matching.filter(row => row.name === instance.name);
  if (matching.length !== 1) throw Error('Cannot uniquely identify the configured UniFi Protect bridge for camera identity restoration');
  const profile = matching[0];
  const name = profile._bridge ? profile._bridge.username : config.bridge?.username;
  if (!usernamePattern.test(name)) throw Error('Missing or invalid configured bridge username for camera identity restoration');
  return name;
}

function recoveryMap(directory, bridge) {
  let fd;
  try {
    fd = openSync(join(directory, 'protect-metadata', 'restore-identities-' + bridge + '.json'), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw error;
  }
  let input;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 1024 * 1024) {
      throw Error('Camera identity recovery requires a private regular file');
    }
    input = JSON.parse(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
  if (input.version !== 1 || input.bridge !== bridge || !Array.isArray(input.cameras) || !input.cameras.length) {
    throw Error('Invalid camera identity recovery file for this bridge');
  }
  const result = new Map(), endpoints = new Set(), serials = new Set(), identifiers = new Set();
  for (const row of input.cameras) {
    if (!row || !uuidPattern.test(row.uuid) || typeof row.serial !== 'string' || !row.serial ||
        !Number.isInteger(row.endpoint) || row.endpoint < 2 || row.endpoint > 65534 || !uniqueId(row.uniqueId) ||
        result.has(row.uuid.toLowerCase()) || endpoints.has(row.endpoint) || serials.has(row.serial) || identifiers.has(row.uniqueId)) {
      throw Error('Invalid or duplicate camera identity recovery entry');
    }
    result.set(row.uuid.toLowerCase(), row);
    endpoints.add(row.endpoint); serials.add(row.serial); identifiers.add(row.uniqueId);
  }
  return result;
}

export function cameraIdentities(directory, username) {
  const given = username.replaceAll(':', ''), bridge = given.toUpperCase();
  const spellings = [...new Set([given, bridge, given.toLowerCase()])];
  const existing = spellings.filter(id => existsSync(join(directory, 'matter', id, id)));
  if (existing.length > 1 && new Set(existing.map(id => realpathSync(join(directory, 'matter', id, id)))).size > 1) {
    throw Error('Multiple Matter storage directories match the Protect bridge');
  }
  const chosen = existing[0] ?? given;
  const folder = join(directory, 'matter', chosen, chosen);
  const recovery = recoveryMap(directory, bridge);
  return (uuid, serial) => {
    if (!uuidPattern.test(uuid)) throw Error('Invalid Matter camera UUID');
    const basename = join(folder, 'root.parts.homebridge-aggregator.parts.' + uuid);
    const row = recovery.get(uuid.toLowerCase());
    let current;
    try {
      current = json(basename + '.bridgedDeviceBasicInformation.uniqueId');
      if (!uniqueId(current)) throw Error('Invalid stored Matter camera unique ID');
    } catch (error) {
      if (error.code !== 'ENOENT' || row) throw error;
    }
    if (!row) return current;
    if (row.serial !== serial || json(basename + '.__number__') !== row.endpoint) {
      throw Error('Camera identity recovery does not match this camera serial and endpoint');
    }
    const affected = createHash('sha256').update('protect/' + uuid).digest('hex').slice(0, 32);
    if (current !== affected && current !== row.uniqueId) throw Error('Camera identity recovery refuses to overwrite an unrelated unique ID');
    return row.uniqueId;
  };
}
