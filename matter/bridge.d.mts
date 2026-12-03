import type { API, Logging, MatterAccessory } from "homebridge";
import type { ProtectNvr } from "../src/nvr/nvr.ts";
export function startMatterCameras(api: API, controllers: ProtectNvr[], ffmpegPath: string, log: Logging,
  cache?: Map<string, MatterAccessory>, bridgeUsername?: string, instanceName?: string): void;
