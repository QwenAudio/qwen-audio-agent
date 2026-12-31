import assert from 'node:assert/strict'
import test from 'node:test'
import { InputAssetRegistry } from '../src/voice/input-asset-registry.mjs'
import { inputPartRef } from '../../shared/input-parts.mjs'

const image = {
  type: 'file',
  mime: 'image/png',
  filename: 'cat.png',
  url: 'data:image/png;base64,aGVsbG8=',
  source: { type: 'clipboard', text: { value: '[Image 1]' } },
}

test('assigns stable session-scoped references and exposes safe metadata', () => {
  const registry = new InputAssetRegistry()
  const [first] = registry.registerParts({
    ownerId: 'owner',
    sessionId: 'voice',
    turnId: 'turn-one',
    parts: [image],
  })
  const [again] = registry.registerParts({
    ownerId: 'owner',
    sessionId: 'voice',
    turnId: 'turn-two',
    parts: [image],
  })

  const ref = inputPartRef(first)
  assert.match(ref, /^input_[1-9]\d*$/u)
  assert.equal(inputPartRef(again), ref)
  assert.deepEqual(registry.metadataForParts([first]), [{
    ref,
    type: 'image',
    label: '[Image 1]',
    filename: 'cat.png',
    mime: 'image/png',
  }])
})

test('resolves assets only inside the owning conversation', () => {
  const registry = new InputAssetRegistry()
  const [registered] = registry.registerParts({
    ownerId: 'owner',
    sessionId: 'voice',
    turnId: 'turn-one',
    parts: [image],
  })

  const refs = [inputPartRef(registered)]
  assert.deepEqual(
    registry.resolve({
      ownerId: 'owner',
      sessionId: 'voice',
      refs,
    }),
    [registered],
  )
  assert.throws(() => registry.resolve({
    ownerId: 'other-owner',
    sessionId: 'voice',
    refs,
  }), /已经失效/)
  assert.throws(() => registry.resolve({
    ownerId: 'owner',
    sessionId: 'other-session',
    refs,
  }), /已经失效/)
})

test('expires conversation assets without retaining stale references', () => {
  const registry = new InputAssetRegistry({ sessionTtlMs: 1 })
  const [registered] = registry.registerParts({
    ownerId: 'owner',
    sessionId: 'voice',
    parts: [image],
  })
  const state = registry.peek('owner', 'voice')
  state.lastAccessedAt = 0
  assert.equal(registry.availableRefs({ ownerId: 'owner', sessionId: 'voice' }).size, 0)

  assert.throws(() => registry.resolve({
    ownerId: 'owner',
    sessionId: 'voice',
    refs: [inputPartRef(registered)],
  }), /已经失效/)
})

for (const eviction of ['restart', 'session TTL', 'session capacity', 'asset capacity']) {
  test(`an old reference never selects another file after ${eviction}`, () => {
    const identity = { ownerId: 'owner', sessionId: 'voice' }
    let registry = new InputAssetRegistry({ maxSessions: 1, maxAssetsPerSession: 1 })
    const [first] = registry.registerParts({ ...identity, parts: [image] })
    const oldRef = inputPartRef(first)
    if (eviction === 'restart') registry = new InputAssetRegistry()
    if (eviction === 'session TTL') registry.prune(Date.now() + registry.sessionTtlMs)
    if (eviction === 'session capacity') {
      registry.registerParts({ ...identity, sessionId: 'other', parts: [image] })
    }
    const [current] = registry.registerParts({
      ...identity,
      parts: [{ ...image, filename: 'dog.png', url: 'data:image/png;base64,YQ==' }],
    })
    assert.throws(() => registry.resolve({ ...identity, refs: [oldRef] }), /找不到|失效/)
    assert.deepEqual(registry.resolve({ ...identity, refs: [inputPartRef(current)] }), [current])
  })
}
