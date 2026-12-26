import { execFileSync } from 'node:child_process'
import { copyFile, cp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { buildDesktopComputerUse } from './build-desktop-computer-use.mjs'
import { macComputerUseBundle } from '../desktop/src/computer-use-permissions.mjs'

// Compile into the host's Resources before electron-builder signs the app.
// These N-API modules must load in either slice of the universal desktop.
async function buildMacNativeAddons(projectDir, resources) {
  const output = join(resources, 'runtime/native')
  await mkdir(output, { recursive: true })
  const headers = process.env.NODE_INCLUDE_DIR || resolve(dirname(process.execPath), '../include/node')
  const compiler = [
    'clang++', '-bundle', '-undefined', 'dynamic_lookup',
    '-std=c++17', '-mmacosx-version-min=12.0',
    '-arch', 'arm64', '-arch', 'x86_64', '-I', headers,
  ]
  execFileSync('/usr/bin/xcrun', [
    ...compiler, '-fobjc-arc', '-fblocks', '-framework', 'Foundation', '-weak_framework', 'ScreenCaptureKit',
    join(projectDir, 'desktop/build/macos-screen-permission.mm'), '-o', join(output, 'screen-permission.node'),
  ], { stdio: 'inherit' })
  execFileSync('/usr/bin/xcrun', [
    ...compiler, '-framework', 'ApplicationServices',
    join(projectDir, 'packages/skydive/native/pixel-input.cc'), '-o', join(output, 'pixel-input.node'),
  ], { stdio: 'inherit' })
}

async function writeMacApplicationNames(resources) {
  const descriptions = {
    en: [
      'Qwen Audio Agent uses the microphone for real-time voice conversations.',
      'Qwen Audio Agent uses Screen Recording for live previews and window screenshots.',
    ],
    'zh-Hans': [
      'Qwen Audio Agent 需要使用麦克风进行实时语音对话。',
      'Qwen Audio Agent 需要使用屏幕录制权限提供实时预览和窗口截图。',
    ],
  }
  for (const [locale, [microphone, screen]] of Object.entries(descriptions)) {
    const directory = join(resources, `${locale}.lproj`)
    await mkdir(directory, { recursive: true })
    // System frameworks may resolve the name through the localised plist
    // rather than the unlocalised Info.plist or the Electron product name.
    const strings = {
      CFBundleDisplayName: 'Qwen Audio Agent',
      CFBundleName: 'Qwen Audio Agent',
      NSMicrophoneUsageDescription: microphone,
      NSScreenCaptureUsageDescription: screen,
    }
    await writeFile(join(directory, 'InfoPlist.strings'),
      Object.entries(strings).map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)};`).join('\n') + '\n')
  }
}

// extraResources excludes its sources from app.asar, even if `files` includes
// them. This shared module is needed both inside the app and by external
// backend launchers, so copy the external instance after packing, before signing.
export default async function afterPack({ appOutDir, electronPlatformName, packager }) {
  const resources = packager.getResourcesDir(appOutDir)
  const target = join(resources, 'runtime/shared/runtime-paths.mjs')
  await mkdir(dirname(target), { recursive: true })
  await copyFile(join(packager.projectDir, 'shared/runtime-paths.mjs'), target)
  if (electronPlatformName === 'darwin') {
    await writeMacApplicationNames(resources)
    await buildMacNativeAddons(packager.projectDir, resources)
    const built = await buildDesktopComputerUse(packager.projectDir, { universal: true })
    const bundleDirectory = join(resources, 'app.asar.unpacked', 'node_modules', '@qwen-code', 'open-computer-use', 'dist')
    const bundledApp = macComputerUseBundle(bundleDirectory)
    await cp(resolve(built, '../../..'), bundledApp, { recursive: true })
    // Bind Info.plist to the code identity even in local unsigned desktop builds.
    // Electron Builder replaces this signature when signing a release.
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', bundledApp], { stdio: 'inherit' })
    // The bundled npm launcher still resolves its original path.
    const legacyApp = join(bundleDirectory, 'Open Computer Use.app')
    await rm(legacyApp, { recursive: true, force: true })
    await symlink(basename(bundledApp), legacyApp, 'dir')
  }
}
