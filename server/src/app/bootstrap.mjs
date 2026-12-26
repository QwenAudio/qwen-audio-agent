import { createGatewayApplication } from './gateway-application.mjs'

// Only the local Electron host provides this trusted port. A normal Gateway
// must remain runnable without installing the optional desktop agent.
let createInteraction
if (process.platform === 'darwin' && process.parentPort
  && ['0', '1'].includes(process.env.QWEN_AUDIO_COMPUTER_USE)) {
  const { createSkydiveInteractionFactory } = await import('../interaction/skydive.mjs')
  createInteraction = createSkydiveInteractionFactory({ port: process.parentPort })
}

const application = createGatewayApplication({ createInteraction })

export const app = application.app
export const server = application.server
export const services = application.services
export const start = application.start
export const close = application.close
