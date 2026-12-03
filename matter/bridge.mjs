import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cameraAccessory, matterLabel } from './camera.mjs';
import { cameraSource, cameraText } from './camera-source.mjs';
import { MatterMedia } from './media.mjs';
import { attachMetadata, retireMetadata } from './cluster.mjs';

const plugin = 'homebridge-unifi-protect', platform = 'UniFi Protect';

function previousUniqueId(api, username, uuid) {
  // 8.2.2 let matter.js generate these IDs. Its persisted ID must win over the new deterministic default.
  if (!username) username = JSON.parse(readFileSync(api.user.configPath(), 'utf8')).bridge?.username;
  if (!/^(?:[a-f\d]{2}:){5}[a-f\d]{2}$/i.test(username)) return;
  const bridge = username.replaceAll(':', '');
  const key = 'root.parts.homebridge-aggregator.parts.' + uuid + '.bridgedDeviceBasicInformation.uniqueId';
  try {
    const value = JSON.parse(readFileSync(join(api.user.storagePath(), 'matter', bridge, bridge, key), 'utf8'));
    if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 32) throw Error('Invalid stored Matter camera unique ID');
    return value;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

// Restore the original camera endpoint even while the controller is unavailable. Media starts only after discovery.
function offlineCamera(accessory) {
  const name = accessory.context?.sourceName ?? accessory.displayName;
  return {
    mac: accessory.serialNumber, accessoryName: name, recordPresent: false, isReachable: false,
    ufp: {name, marketName: accessory.model, featureFlags: {hasMic: Boolean(accessory.clusters?.cameraAvStreamManagement?.microphoneCapabilities)}},
    hasFeature: () => true, selectChannel: () => null, selectSubstrateChannel: () => null,
  };
}

export function startMatterCameras(api, controllers, ffmpegPath, log, cache = new Map(), bridgeUsername) {
  const active = new Map();
  let stopping = false, pending, timer;

  async function create(uuid, camera, nvr, old) {
    const media = new MatterMedia({camera, ffmpegPath, config: {enableAudio: camera.ufp.featureFlags.hasMic && camera.hasFeature('Audio')}});
    const item = {...cameraAccessory(camera, uuid, media), camera, media, nvr, reachable: undefined,
      controllerId: nvr?.phase === 'running' ? nvr.ufp.mac : old?.context?.controllerId};
    const accessory = item.accessory;
    accessory.context = {controllerId: item.controllerId, sourceName: cameraText(camera.ufp.name || camera.accessoryName, 160)};
    accessory.clusters.bridgedDeviceBasicInformation = {reachable: Boolean(camera.isReachable)};
    const source = cameraSource(item);
    const state = await api.matter.getAccessoryState(uuid, 'bridgedDeviceBasicInformation');
    item.metadata = attachMetadata(accessory, {
      directory: api.user.storagePath(), namespace: 'protect', identity: uuid, name: accessory.context.sourceName,
      uniqueId: previousUniqueId(api, bridgeUsername, uuid) ?? state?.uniqueId, source, label: matterLabel,
      update: (cluster, attrs) => api.matter.updateAccessoryState(uuid, cluster, attrs),
      warn: error => log.warn('Matter camera metadata: %s', error.message),
    });
    return item;
  }

  async function reconcile() {
    const present = new Map();
    for (const nvr of controllers) {
      for (const camera of nvr.configuredDevices.values()) {
        if (typeof camera.livestream !== 'function' || !camera.recordPresent) continue;
        present.set(api.hap.uuid.generate(plugin + ':camera:' + camera.mac), {camera, nvr});
      }
    }
    const additions = [];
    for (const uuid of new Set([...cache.keys(), ...present.keys()])) {
      const old = cache.get(uuid);
      const discovered = present.get(uuid);
      const item = active.get(uuid);
      if (!discovered && old && api.hap.uuid.generate(plugin + ':camera:' + old.serialNumber) !== uuid) continue;
      if (item) {
        if (discovered) {
          if (item.camera !== discovered.camera) item.refresh = true;
          item.camera = item.media.camera = discovered.camera;
          item.nvr = discovered.nvr;
          item.controllerId = discovered.nvr.ufp.mac;
          const sourceName = cameraText(discovered.camera.ufp.name || discovered.camera.accessoryName, 160);
          if (item.accessory.context.controllerId !== item.controllerId || item.accessory.context.sourceName !== sourceName) {
            item.accessory.context = {controllerId: item.controllerId, sourceName};
            await api.matter.updatePlatformAccessories([item.accessory]);
            item.refresh = true;
          }
        }
        continue;
      }
      const nvr = discovered?.nvr ?? controllers.find(row => row.phase === 'running' && row.ufp.mac === old?.context?.controllerId)
        ?? (controllers.length === 1 ? controllers[0] : undefined);
      additions.push(await create(uuid, discovered?.camera ?? offlineCamera(old), nvr, old));
    }

    if (additions.length) {
      try {
        await api.matter.registerPlatformAccessories(plugin, platform, additions.map(row => row.accessory));
        for (const item of additions) active.set(item.accessory.UUID, item);
      } catch (error) {
        for (const item of additions) { item.metadata.stop(); await item.close(); }
        throw error;
      }
    }

    for (const [uuid, item] of active) {
      const nvr = item.nvr;
      const seen = present.has(uuid);
      if (!seen && !item.camera.recordPresent) item.media.camera = offlineCamera(item.accessory);
      const owners = nvr ? [nvr] : controllers;
      // Follow Protect's own confirmed HAP removal, including its restart/recovery grace period.
      if (!seen && owners.length && owners.every(row => row.phase === 'running' && row.isAvailable && row.removals.removalStable &&
          !row.platform.accessories.some(accessory => accessory.context.mac === item.camera.mac))) {
        await api.matter.unregisterPlatformAccessories(plugin, platform, [item.accessory]);
        item.metadata.stop();
        await item.close();
        active.delete(uuid);
        cache.delete(uuid);
        retireMetadata(api.user.storagePath(), 'protect', uuid);
        continue;
      }
      if (!item.started) {
        const state = await api.matter.getAccessoryState(uuid, 'matterDeskPluginMetadata');
        if (state?.state?.identity !== uuid) continue;
        await item.metadata.start();
        item.started = true;
      }
      if (seen && item.refresh) {
        item.refresh = false;
        await item.metadata.refresh();
      }
      const reachable = Boolean(seen && item.camera.isReachable);
      if (item.reachable !== reachable) {
        await api.matter.updateAccessoryState(uuid, 'bridgedDeviceBasicInformation', {reachable});
        item.reachable = reachable;
      }
    }
  }
  async function poll() {
    try { await reconcile(); } catch (error) { log.warn('Matter camera registration: %s', error.message); }
    finally { if (!stopping) timer = setTimeout(() => { pending = poll(); }, 5000); }
  }
  pending = poll();
  api.on('shutdown', async () => {
    stopping = true;
    clearTimeout(timer);
    await pending;
    for (const item of active.values()) item.metadata.stop();
    await Promise.allSettled([...active.values()].map(item => item.close()));
  });
}
