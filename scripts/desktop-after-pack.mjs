import { copyFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { buildDesktopComputerUse } from './build-desktop-computer-use.mjs'
import { macComputerUseExecutable } from '../desktop/src/computer-use-permissions.mjs'

// extraResources excludes its sources from app.asar, even if `files` includes
// them. This shared module is needed both inside the app and by external
// backend launchers, so copy the external instance after packing, before signing.
export default async function afterPack({ appOutDir, electronPlatformName, packager }) {
  const resources = packager.getResourcesDir(appOutDir)
  const target = join(resources, 'runtime/shared/runtime-paths.mjs')
  await mkdir(dirname(target), { recursive: true })
  await copyFile(join(packager.projectDir, 'shared/runtime-paths.mjs'), target)
  if (electronPlatformName === 'darwin') {
    const built = await buildDesktopComputerUse(packager.projectDir, { universal: true })
    const bundleDirectory = join(resources, 'app.asar.unpacked', 'node_modules', '@qwen-code', 'open-computer-use', 'dist')
    await copyFile(built, macComputerUseExecutable(bundleDirectory))
  }
}
