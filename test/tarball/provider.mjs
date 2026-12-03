// Replace only network-facing controller login. The installed plugin registers against real HAP and Matter servers.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const {ProtectNvr} = await import(pathToFileURL(join(process.env.PROTECT_PACKAGE, 'dist/nvr/nvr.js')));
ProtectNvr.prototype.login = async function () {
  const {api} = this.platform;
  const controller = '02400000FFFF';
  const online = process.env.PROTECT_STAGE !== 'offline';
  const metadata = process.env.PROTECT_STAGE !== 'old';
  const records = Array.from({length: 8}, (_, index) => ({
    id: 'test-camera-' + index, mac: '02400000000' + index, name: 'Test camera ' + index, marketName: 'Fixture',
    featureFlags: {hasMic: false},
  }));
  if (online) {
    Object.defineProperties(this, {
      phase: {get: () => 'running'}, isAvailable: {get: () => true}, ufp: {get: () => ({mac: controller})},
    });
    this.client = {isAdmin: true, fetchBootstrap: async () => ({nvr: {mac: controller}, cameras: records})};
    for (const record of metadata ? records.toReversed() : records) {
      const {id, mac, name} = record;
      const uuid = api.hap.uuid.generate(mac);
      let hap = this.platform.accessories.find(accessory => accessory.UUID === uuid);
      if (!hap) {
        hap = new api.platformAccessory(name, uuid);
        hap.context.mac = mac;
        hap.context.nvr = controller;
        hap.getService(api.hap.Service.AccessoryInformation).setCharacteristic(api.hap.Characteristic.SerialNumber, mac);
        hap.addService(api.hap.Service.MotionSensor, name);
        this.platform.accessories.push(hap);
        api.registerPlatformAccessories('homebridge-unifi-protect', 'UniFi Protect', [hap]);
      }
      this.configuredDevices.set(uuid, {mac, protectId: id, ufp: record, hasFeature: () => false, recordPresent: true,
        isReachable: true, accessoryName: name, livestream() { throw Error('Camera streaming is not part of this fixture'); }});
    }
  }
  let previous;
  const timer = setInterval(async () => {
    const result = [], observed = [];
    for (const {mac, name} of records) {
      const uuid = api.hap.uuid.generate('homebridge-unifi-protect:camera:' + mac);
      const basic = await api.matter.getAccessoryState(uuid, 'bridgedDeviceBasicInformation');
      const av = await api.matter.getAccessoryState(uuid, 'cameraAvStreamManagement');
      const editor = await api.matter.getAccessoryState(uuid, 'matterDeskPluginMetadata');
      observed.push([Boolean(basic?.uniqueId), basic?.reachable, av?.maxConcurrentEncoders, editor?.state?.identity === uuid, editor?.rooms?.length]);
      if (basic?.uniqueId && basic.reachable === online && basic.nodeLabel === name && av?.maxConcurrentEncoders === 2 &&
          (!metadata || (editor?.state?.identity === uuid && editor.state.writeMask === 1 && editor.rooms?.length === 0))) {
        result.push({mac, uuid, uniqueId: basic.uniqueId, name: basic.nodeLabel});
      }
    }
    if (JSON.stringify(observed) !== previous) {
      previous = JSON.stringify(observed);
      console.log('QA camera state ' + previous);
    }
    if (result.length === records.length) {
      clearInterval(timer);
      await writeFile(join(api.user.storagePath(), 'qa-state.json'), JSON.stringify({parentPid: process.ppid, cameras: result}));
    }
  }, 250);
  timer.unref();
  api.on('shutdown', () => clearInterval(timer));
};
