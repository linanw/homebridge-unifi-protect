import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const archive = resolve(process.argv[2]);
const dir = await mkdtemp(join(tmpdir(), 'protect-packed-'));
const storage = join(dir, 'storage');
const binary = join(dir, 'host/node_modules/homebridge/bin/homebridge.js');
const provider = fileURLToPath(new URL('tarball/provider.mjs', import.meta.url));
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
  const child = spawn(process.execPath, ['--import', provider, binary, '-P', modules,
    '--strict-plugin-resolution', '-U', storage, '-I', '-T', '-Q'], {
    env: {...process.env, NODE_PATH: join(dir, 'host/node_modules'), PROTECT_PACKAGE: join(modules, 'homebridge-unifi-protect'),
      PROTECT_STAGE: stage}, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const done = once(child, 'exit');
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => {output += data;});
  try {
    const deadline = Date.now() + 65000;
    while (Date.now() < deadline && child.exitCode === null) {
      const state = await json(probe).catch(() => undefined);
      if (state) {
        const response = await fetch('http://127.0.0.1:' + config.bridge.port + '/accessories');
        assert.equal(response.status, 200);
        const {accessories} = await response.json();
        const bridge = config.bridge.username.replaceAll(':', '');
        assert.equal(state.length, 8);
        const devices = await Promise.all(state.map(async ({mac, uuid, uniqueId, name}) => {
          const device = accessories.find(row => row.services.some(service => service.characteristics.some(c => c.value === mac)));
          assert.ok(device, 'expected the same HAP camera');
          const hap = {aid: device.aid, services: device.services.map(service => [service.type, service.iid])};
          const number = await json(join(storage, 'matter', bridge, bridge, 'root.parts.homebridge-aggregator.parts.' + uuid + '.__number__'));
          assert.ok(number > 1);
          if (stage !== 'old') {
            const inventory = await json(join(storage, 'protect-homekit', uuid, 'inventory.json'));
            assert.equal(inventory.identity, uuid);
            assert.equal(inventory.name, name);
            assert.deepEqual(inventory.rooms, [{key: 'front', label: 'Front'}]);
          }
          return {uuid, uniqueId, number, hap};
        }));
        assert.equal(new Set(devices.map(row => row.number)).size, 8);
        assert.equal(new Set(devices.map(row => row.uniqueId)).size, 8);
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
  for (const [prefix, dependencies] of [
    ['host', {homebridge: '2.4.0'}],
    ['old', {'homebridge-unifi-protect': 'npm:@linanw/homebridge-unifi-protect@8.2.2-matter.2'}],
    ['new', {'homebridge-unifi-protect': 'file:' + archive}],
  ]) {
    const install = join(dir, prefix);
    await mkdir(install);
    await writeFile(join(install, 'package.json'), JSON.stringify({private: true, dependencies}));
    execFileSync('npm', ['install', '--prefix', install, '--ignore-scripts', '--no-audit', '--no-fund'], {stdio: 'pipe', timeout: 240000});
  }
  await mkdir(storage);
  const config = {bridge: {name: 'Test Protect', username: 'F2:16:04:42:04:07', pin: '047-28-163', port: await port(),
    bind: ['lo'], matter: {enabled: true, port: await port()}}, platforms: [{platform: 'UniFi Protect', name: 'Fixture', videoProcessor: 'ffmpeg',
      controllers: [{address: '127.0.0.1', username: 'fixture', password: 'fixture', matterRooms: [{key: 'front', label: 'Front'}]}]}]};
  await writeFile(join(storage, 'config.json'), JSON.stringify(config));
  const previous = await boot('old', config, 'old');
  for (const stage of ['new', 'offline', 'new']) assert.deepEqual(await boot('new', config, stage), previous);
  assert.deepEqual(await boot('old', config, 'old'), previous);
  console.log('Packed upgrade, offline restart, recovery and rollback preserved HAP IDs, Camera endpoint number and bridged unique ID.');
} finally {
  await rm(dir, {recursive: true, force: true});
}
