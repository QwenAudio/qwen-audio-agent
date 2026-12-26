import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { compileWakeWords, DEFAULT_WAKE_WORD } from './keywords.mjs'
import {
  ensureWakeWordModel,
  readWakeWordModelAssets,
  WAKE_WORD_MODEL_FILES,
} from './model-manager.mjs'

const require = createRequire(import.meta.url)
const engines = new Map()

function pcm16Base64ToFloat32(audio) {
  const bytes = Buffer.from(audio, 'base64')
  const sampleCount = Math.floor(bytes.length / 2)
  const samples = new Float32Array(sampleCount)
  for (let index = 0; index < sampleCount; index += 1) {
    samples[index] = bytes.readInt16LE(index * 2) / 32768
  }
  return samples
}

async function createEngine({
  modelRoot,
  wakeWord = DEFAULT_WAKE_WORD,
  createKwsImpl = null,
}) {
  const modelDirectory = await ensureWakeWordModel(modelRoot)
  const assets = readWakeWordModelAssets(modelRoot)
  const { keywordsText } = compileWakeWords(wakeWord, {
    tokens: assets?.tokens || null,
    lexicon: assets?.lexicon || null,
  })
  const createKws = createKwsImpl || require('sherpa-onnx').createKws
  const keywordSpotter = createKws({
    featConfig: { samplingRate: 16000, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: resolve(modelDirectory, WAKE_WORD_MODEL_FILES.encoder),
        decoder: resolve(modelDirectory, WAKE_WORD_MODEL_FILES.decoder),
        joiner: resolve(modelDirectory, WAKE_WORD_MODEL_FILES.joiner),
      },
      tokens: resolve(modelDirectory, WAKE_WORD_MODEL_FILES.tokens),
      numThreads: 1,
      provider: 'cpu',
      debug: 0,
      modelingUnit: 'cjkchar',
    },
    maxActivePaths: 4,
    numTrailingBlanks: 1,
    keywordsScore: 1.0,
    keywordsThreshold: 0.25,
    // WASM cannot pass a host path through the native keywords_file field.
    // Supplying the verified local file as a buffer keeps keyword loading
    // independent of the WASM virtual filesystem.
    keywords: '',
    keywordsBuf: keywordsText,
    keywordsBufSize: Buffer.byteLength(keywordsText),
  })
  return keywordSpotter
}

const customEngines = new WeakMap()

async function engineFor(options) {
  const wakeWord = options.wakeWord || DEFAULT_WAKE_WORD
  const pool = options.createKwsImpl
    ? (customEngines.get(options.createKwsImpl)
      || (() => {
        const map = new Map()
        customEngines.set(options.createKwsImpl, map)
        return map
      })())
    : engines
  const key = `${resolve(options.modelRoot)}\0${wakeWord}`
  if (!pool.has(key)) {
    pool.set(key, createEngine({ ...options, wakeWord }).catch(error => {
      pool.delete(key)
      throw error
    }))
  }
  return pool.get(key)
}

export async function createSherpaWakeWordDetector({
  modelRoot,
  wakeWord = DEFAULT_WAKE_WORD,
  createKwsImpl = null,
}) {
  const keywordSpotter = await engineFor({ modelRoot, wakeWord, createKwsImpl })
  const stream = keywordSpotter.createStream()
  return {
    accept(audio, sampleRate = 16000) {
      const samples = pcm16Base64ToFloat32(audio)
      if (!samples.length) return false
      stream.acceptWaveform(sampleRate, samples)
      while (keywordSpotter.isReady(stream)) keywordSpotter.decode(stream)
      const result = keywordSpotter.getResult(stream)
      if (!result.keyword) return false
      keywordSpotter.reset(stream)
      return true
    },
    reset() {
      keywordSpotter.reset(stream)
    },
  }
}

export { pcm16Base64ToFloat32 }
