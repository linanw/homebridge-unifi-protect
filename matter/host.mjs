import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

// Plugins may live in a different npm prefix from the running Homebridge.
// Resolve matter.js from the host so behavior classes share its model and actor context.
function resolveHost() {
  if (process.argv[1]) {
    try {
      return createRequire(realpathSync(process.argv[1])).resolve('homebridge')
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND' && error.code !== 'ENOENT') {
        throw error
      }
    }
  }
  return createRequire(import.meta.url).resolve('homebridge')
}
const fromBridge = createRequire(resolveHost())
export function hostImport(name) {
  return import(
    pathToFileURL(fromBridge.resolve(name).replace('/dist/cjs/', '/dist/esm/'))
      .href,
  )
}
