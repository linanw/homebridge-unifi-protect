import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const archive = resolve(process.argv[2]);
const dir = await mkdtemp(join(tmpdir(), 'protect-packed-'));
const storage = join(dir, 'storage');
const binary = join(dir, 'host/node_modules/homebridge/bin/homebridge.js');
const provider = new URL('tarball/provider.mjs', import.meta.url).href;
const json = async filename => JSON.parse(await readFile(filename, 'utf8'));
async function port() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {port} = server.address();
  await new Promise(done => server.close(done));
  return port;
}

async function boot(prefix, config, stage) {
  const modules = join(dir, prefix, 'node_modules'), probe = join(storage, 'qa-state.json');
  await rm(probe, {force: true});
  const child = spawn(process.execPath, [binary, '-P', modules,
    '--strict-plugin-resolution', '-U', storage, '-I', '-T', '-Q'], {
    env: {...process.env, NODE_PATH: join(dir, 'host/node_modules'), PROTECT_PACKAGE: join(modules, 'homebridge-unifi-protect'),
      PROTECT_STAGE: stage, NODE_OPTIONS: [process.env.NODE_OPTIONS, '--import=' + provider].filter(Boolean).join(' ')}, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const done = once(child, 'exit');
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => {output += data;});
  try {
    const deadline = Date.now() + 65000;
    while (Date.now() < deadline && child.exitCode === null) {
      const state = await json(probe).catch(() => undefined);
      if (state) {
        assert.equal(state.parentPid, child.pid, 'probe ran outside the Homebridge child');
        const childBridge = config.platforms[0]._bridge;
        const response = await fetch('http://127.0.0.1:' + childBridge.port + '/accessories');
        assert.equal(response.status, 200);
        const {accessories} = await response.json();
        const bridge = childBridge.username.replaceAll(':', '');
        assert.equal(state.cameras.length, 8);
        const devices = await Promise.all(state.cameras.map(async ({mac, uuid, uniqueId, name}) => {
          const device = accessories.find(row => row.services.some(service => service.characteristics.some(c => c.value === mac)));
          assert.ok(device, 'expected the same HAP camera');
          const hap = {aid: device.aid, services: device.services.map(service => ({
            type: service.type, iid: service.iid, characteristics: service.characteristics.map(c => [c.type, c.iid]),
          }))};
          const number = await json(join(storage, 'matter', bridge, bridge, 'root.parts.homebridge-aggregator.parts.' + uuid + '.__number__'));
          assert.ok(number > 1);
          if (stage !== 'old') {
            const inventory = await json(join(storage, 'protect-homekit', uuid, 'inventory.json'));
            assert.equal(inventory.identity, uuid);
            assert.equal(inventory.name, name);
            assert.deepEqual(inventory.rooms, [{key: 'front', label: 'Front'}]);
          }
          return {uuid, serial: mac, uniqueId, number, hap};
        }));
        assert.equal(new Set(devices.map(row => row.number)).size, 8);
        assert.equal(new Set(devices.map(row => row.uniqueId)).size, 8);
        console.log('Verified eight live child camera endpoints (' + prefix + ', ' + stage + ').');
        return devices;
      }
      await delay(250);
    }
    const errors = output.split('\n').filter(line => /error|warn|failed|matter camera|FFmpeg|Published|MatterAccessory|TypeError|QA camera state/i.test(line));
    throw Error('Homebridge ' + stage + ' failed to report expected live camera state.\n' + errors.slice(-20).join('\n'));
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
    await done;
    clearTimeout(timeout);
  }
}

try {
  // The verified .1 public release reproduces the original child-bridge regression.
  const affectedName = 'linanw-homebridge-unifi-protect-8.5.0-matter.1.tgz';
  const response = await fetch('https://github.com/linanw/homebridge-unifi-protect/releases/download/v8.5.0-matter.1/' + affectedName,
    {signal: AbortSignal.timeout(45000)});
  assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '336cea75fb70c01e899db6aa481b11512e2b496a9ef1f5e4235d413eaaec4450');
  const affected = join(dir, affectedName);
  await writeFile(affected, bytes);

  for (const [prefix, dependencies] of [
    ['host', {homebridge: '2.4.0'}],
    ['old', {'homebridge-unifi-protect': 'npm:@linanw/homebridge-unifi-protect@8.2.2-matter.2'}],
    ['affected', {'homebridge-unifi-protect': 'file:' + affected}],
    ['new', {'homebridge-unifi-protect': 'file:' + archive}],
  ]) {
    const install = join(dir, prefix);
    await mkdir(install);
    await writeFile(join(install, 'package.json'), JSON.stringify({private: true, dependencies}));
    execFileSync('npm', ['install', '--prefix', install, '--ignore-scripts', '--no-audit', '--no-fund'], {stdio: 'pipe', timeout: 240000});
  }
  await mkdir(storage);
  const childUsername = 'F2:16:04:42:04:08';
  const childConfig = {username: childUsername, port: await port(), bind: ['lo'], matter: {enabled: true, port: await port()}};
  const config = {bridge: {name: 'Test Homebridge', username: 'F2:16:04:42:04:07', pin: '047-28-163', port: await port(), bind: ['lo']},
    platforms: [{platform: 'UniFi Protect', name: 'Fixture', _bridge: childConfig, videoProcessor: 'ffmpeg',
      controllers: [{address: '127.0.0.1', username: 'fixture', password: 'fixture', matterRooms: [{key: 'front', label: 'Front'}]}]}]};
  await writeFile(join(storage, 'config.json'), JSON.stringify(config));
  const previous = await boot('old', config, 'old');
  const pristine = join(dir, 'original');
  await cp(storage, pristine, {recursive: true});
  for (const stage of ['new', 'offline', 'new']) assert.deepEqual(await boot('new', config, stage), previous);
  assert.deepEqual(await boot('old', config, 'old'), previous);

  // Start from the same isolated old storage to exercise the affected release independently.
  await rm(storage, {recursive: true});
  await cp(pristine, storage, {recursive: true});
  const broken = await boot('affected', config, 'affected');
  for (const [index, row] of broken.entries()) {
    const correct = previous[index];
    assert.deepEqual({...row, uniqueId: correct.uniqueId}, correct);
    assert.notEqual(row.uniqueId, correct.uniqueId, 'affected child build must reproduce the migration regression');
    assert.equal(row.uniqueId, createHash('sha256').update('protect/' + row.uuid).digest('hex').slice(0,32));
  }
  const bridge = childUsername.replaceAll(':', '');
  const file = join(storage, 'protect-metadata', 'restore-identities-' + bridge + '.json');
  await writeFile(file, JSON.stringify({version: 1, bridge,
    cameras: previous.map(({uuid, serial, number, uniqueId}) => ({uuid, serial, endpoint: number, uniqueId})),
  }), {mode: 0o600, flag: 'wx'});
  assert.deepEqual(await boot('new', config, 'new'), previous);
  await rm(file);
  assert.deepEqual(await boot('new', config, 'offline'), previous);
  assert.deepEqual(await boot('old', config, 'old'), previous);
  console.log('Eight child-bridge camera identities, endpoint numbers and HAP IDs survived direct upgrade, '
    + 'offline restart and rollback. The private recovery file also restored all eight identities after the affected release.');
} finally {
  await rm(dir, {recursive: true, force: true});
}
