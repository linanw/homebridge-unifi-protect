/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved. */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { deviceDisplayName } from "../dist/devices/device-descriptor.js";
import { featureOptions } from "../dist/options.js";
import { isIP } from "node:net";

// Some settings check only whether a device reports a property (for example lightDeviceSettings). Preserve that fact without sending the settings themselves.
const presenceFields = new Set(Object.values(featureOptions).flatMap((entries) => entries.flatMap(({ meta }) =>
  [ ...(meta?.hasProperty ?? []), ...(meta?.hasLightProperty ?? []), ...(meta?.hasSensorProperty ?? []) ])));

function flags(raw) {

  return Object.fromEntries(Object.entries(raw ?? {}).filter(([, value]) => typeof value === "boolean"));
}

// The settings browser needs identity, panel fields and option capabilities. Protect bootstrap records can also carry RTSP aliases and credentials.
export function settingsDevice(config) {

  const row = {
    connectionType: config.connectionType,
    homeKitName: deviceDisplayName(config),
    host: [ config.host, ...(Array.isArray(config.hosts) ? config.hosts : []) ].find((address) => (typeof address === "string") && isIP(address)),
    id: config.id,
    mac: (typeof config.mac === "string") && /^(?:[\da-f]{12}|(?:[\da-f]{2}:){5}[\da-f]{2}|(?:[\da-f]{2}-){5}[\da-f]{2})$/i.test(config.mac) ? config.mac : undefined,
    marketName: config.marketName,
    modelKey: config.modelKey,
    name: config.name,
    type: config.type
  };

  if(typeof config.state === "string") {

    row.state = config.state;
  }

  for(const field of presenceFields) {

    if(Object.hasOwn(config, field)) {

      row[field] = true;
    }
  }

  if(config.featureFlags) {

    row.featureFlags = flags(config.featureFlags);

    for(const field of [ "smartDetectTypes", "smartDetectAudioTypes" ]) {

      if(Array.isArray(config.featureFlags[field])) {

        row.featureFlags[field] = config.featureFlags[field].filter((value) => typeof value === "string");
      }
    }
  }

  if(config.accessDeviceMetadata?.featureFlags) {

    row.accessDeviceMetadata = { featureFlags: flags(config.accessDeviceMetadata.featureFlags) };
  }

  if(config.airQuality) {

    row.airQuality = Object.fromEntries(Object.entries(config.airQuality).filter(([, reading]) => reading && (typeof reading.status === "string"))
      .map(([key, reading]) => [ key, { status: reading.status, value: Number.isFinite(reading.value) ? reading.value : null } ]));
  }

  if(Array.isArray(config.outputs)) {

    row.outputs = config.outputs.filter((output) => Number.isInteger(output?.id)).map(({ id, name }) => ({ id, name }));
  }

  return row;
}

// Only persist the displayed directory. A different controller or login must never inherit another account's inventory.
function cacheFile(directory, controller) {

  const key = createHash("sha256").update(JSON.stringify([ String(controller.address).trim().toLowerCase(), controller.username ])).digest("hex");

  return join(directory, key + ".json");
}

export async function rememberDirectory(directory, controller, devices) {

  const file = cacheFile(directory, controller);
  const temp = file + "." + randomUUID();
  const rows = devices.map(({ homeKitName, host, id, mac, marketName, modelKey, name }) => ({ homeKitName, host, id, mac, marketName, modelKey, name }));

  await mkdir(directory, { mode: 0o700, recursive: true });

  try {

    await writeFile(temp, JSON.stringify(rows), { flag: "wx", mode: 0o600 });
    await rename(temp, file);
  } finally {

    await rm(temp, { force: true });
  }
}

export async function previousDirectory(directory, controller) {

  try {

    return JSON.parse(await readFile(cacheFile(directory, controller), "utf8"));
  } catch {

    return [];
  }
}
