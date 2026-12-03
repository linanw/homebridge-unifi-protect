import assert from 'node:assert/strict';
import test from 'node:test';
import { cameraSource } from '../matter/camera-source.mjs';

test('Protect name edits use only the selected controller camera and fresh provider readback', async () => {
  const record = {id: 'camera', mac: 'AABBCCDDEEFF', name: 'Garden'};
  let reads = 0;
  const writes = [];
  const nvr = {phase: 'running', isAvailable: true, config: {matterRooms: [{key: 'outdoors', label: 'Outdoors'}]}, client: {
    isAdmin: true,
    async fetchBootstrap() { reads++; return {nvr: {mac: 'CONTROLLER'}, cameras: [{...record, id: 'other'}, {...record}]}; },
    camera(id) { assert.equal(id, record.id); return {async update(patch) { writes.push(patch); Object.assign(record, patch); }}; },
  }};
  const item = {nvr, controllerId: 'CONTROLLER', camera: {ufp: record, protectId: record.id, mac: record.mac, recordPresent: true}};
  const source = cameraSource(item);
  assert.deepEqual(source.initial.caps, {name: true, roomKey: false});
  const [first, second] = await Promise.all([source.read(), source.read()]);
  assert.deepEqual(first, second);
  assert.equal(reads, 1);
  await source.write({name: 'Garden entrance'});
  assert.equal((await source.read()).name, 'Garden entrance');
  assert.equal(reads, 2);
  assert.deepEqual(writes, [{name: 'Garden entrance'}]);
  await assert.rejects(source.write({roomKey: 'outdoors'}));
  nvr.client.isAdmin = false;
  assert.equal((await source.read()).caps.name, false);
  await assert.rejects(source.write({name: 'Other'}));
  item.controllerId = 'CHANGED';
  await assert.rejects(source.read(), /identity/);
  nvr.isAvailable = false;
  assert.equal(source.canRead, false);
  await assert.rejects(source.read(), /unavailable/);
});
