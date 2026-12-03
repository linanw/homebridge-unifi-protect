import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cameraIdentities, storageUsername } from '../matter/bridge-identity.mjs';

const primary = '02:AA:00:00:00:01', child = '02:BB:00:00:00:02';
const controllers = [{address: 'test.invalid', username: 'fixture'}];
const platform = {platform: 'UniFi Protect', name: 'Cameras', controllers};

test('the Homebridge child-bridge config stripped of _bridge finds its own storage', () => {
  const config = {bridge: {username: primary}, platforms: [{...platform, _bridge: {username: child}}]};
  assert.equal(storageUsername(config, platform), child);
  assert.equal(storageUsername({...config, platforms: [platform]}, platform), primary);
  config.platforms.push({...platform, name: 'Other', _bridge: {username: primary}});
  assert.equal(storageUsername(config, platform), child);
  assert.throws(() => storageUsername(config, {...platform, name: 'Unknown'}));
  config.platforms[1].name = platform.name;
  assert.throws(() => storageUsername(config, platform));
});

test('recovery is scoped to the matching child, endpoint, serial, camera UUID and affected current ID', t => {
  const dir = mkdtempSync(join(tmpdir(), 'camera-identity-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const bridge = child.replaceAll(':', ''), uuid = '01234567-1234-4abc-8cde-0123456789ab';
  const original = 'original-random-id', serial = '02AABB010001', endpoint = 3;
  const affected = createHash('sha256').update('protect/' + uuid).digest('hex').slice(0, 32);
  const storage = join(dir, 'matter', bridge, bridge), metadata = join(dir, 'protect-metadata');
  mkdirSync(storage, {recursive: true}); mkdirSync(metadata, {mode: 0o700});
  const part = join(storage, 'root.parts.homebridge-aggregator.parts.' + uuid);
  const idFile = part + '.bridgedDeviceBasicInformation.uniqueId';
  const map = join(metadata, 'restore-identities-' + bridge + '.json');
  const write = (path, value) => writeFileSync(path, JSON.stringify(value), {mode: 0o600});
  const plan = {version: 1, bridge, cameras: [{uuid, serial, endpoint, uniqueId: original}]};
  write(part + '.__number__', endpoint);
  write(idFile, affected);
  assert.equal(cameraIdentities(dir, child)(uuid, serial), affected);
  write(map, plan);
  assert.equal(cameraIdentities(dir, child)(uuid, serial), original);
  assert.throws(() => cameraIdentities(dir, child)(uuid, 'different'), /serial and endpoint/);
  write(part + '.__number__', endpoint + 1);
  assert.throws(() => cameraIdentities(dir, child)(uuid, serial), /serial and endpoint/);
  write(part + '.__number__', endpoint);
  write(idFile, 'unrelated-ID');
  assert.throws(() => cameraIdentities(dir, child)(uuid, serial), /unrelated/);
  write(idFile, original);
  assert.equal(cameraIdentities(dir, child)(uuid, serial), original);
  write(map, {...plan, bridge: primary.replaceAll(':', '')});
  assert.throws(() => cameraIdentities(dir, child), /this bridge/);
  write(map, {...plan, cameras: plan.cameras.concat(plan.cameras)});
  assert.throws(() => cameraIdentities(dir, child), /duplicate/);
  write(map, plan); chmodSync(map, 0o644);
  assert.throws(() => cameraIdentities(dir, child), /private/);
});
