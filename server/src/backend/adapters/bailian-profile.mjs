import { resolve } from 'node:path'
import { resolveRuntimePaths } from '../../../../shared/runtime-paths.mjs'

export function bailianProfileDirectory(backend, env = process.env) {
  return resolve(resolveRuntimePaths({ env }).stateDirectory, 'bailian', backend)
}
