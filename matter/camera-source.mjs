// Both the Matter node label (32 bytes) and metadata name (160 bytes) must contain whole UTF-8 characters.
export function cameraText(value, limit) {
  let text = '';
  for (const character of String(value ?? '').trim()) {
    if (/[\p{Cc}\p{Cs}]/u.test(character)) continue;
    if (Buffer.byteLength(text + character) > limit) break;
    text += character;
  }
  return text.trim() || 'Camera';
}

// Reuse the controller's authenticated connection. Broadcast updates alone cannot confirm a write.
const pending = new WeakMap();
async function freshBootstrap(nvr) {
  let request = pending.get(nvr);
  if (!request) {
    request = nvr.client.fetchBootstrap({signal: AbortSignal.timeout(12000)}).finally(() => pending.delete(nvr));
    pending.set(nvr, request);
  }
  return request;
}

export function cameraSource(item) {
  function snapshot(record) {
    const {camera, nvr} = item;
    const connected = nvr?.phase === 'running' && nvr.isAvailable;
    return {
      available: Boolean(camera.recordPresent),
      name: cameraText(record?.name || record?.displayName || camera.accessoryName, 160),
      home: item.controllerId,
      ...(nvr ? {rooms: nvr.config.matterRooms ?? []} : {}),
      caps: {name: Boolean(connected && nvr.client.isAdmin && camera.recordPresent), roomKey: false},
    };
  }
  return {
    get initial() { return snapshot(item.camera.ufp); },
    get canRead() { return item.nvr?.phase === 'running' && item.nvr.isAvailable && item.camera.recordPresent; },
    async read() {
      if (!this.canRead) throw Error('Protect controller is unavailable');
      const {camera, nvr} = item;
      const bootstrap = await freshBootstrap(nvr);
      const record = bootstrap.cameras?.find(row => row.id === camera.protectId && row.mac === camera.mac);
      if (!record || bootstrap.nvr?.mac !== item.controllerId) throw Error('Protect camera identity changed');
      return snapshot(record);
    },
    async write(patch) {
      if (!this.canRead || !item.nvr.client.isAdmin || typeof patch.name !== 'string' || Object.keys(patch).length !== 1) {
        throw Error('Camera name is not writable');
      }
      await item.nvr.client.camera(item.camera.protectId).update({name: patch.name}, {signal: AbortSignal.timeout(12000)});
    },
  };
}
