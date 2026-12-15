const status = document.querySelector('#status')
const close = document.querySelector('#close')
const snapshot = document.querySelector('#snapshot')
const video = document.querySelector('#live')
const content = document.querySelector('main')
const waiting = document.querySelector('#waiting')
let sourceId = null
let sourceGeneration = 0
let frame

function showLive(live) {
  video.hidden = !live
  snapshot.hidden = live || !frame.image
  const label = live ? frame.liveLabel : frame.snapshotLabel
  content.setAttribute('aria-label', label)
  waiting.hidden = live || Boolean(frame.image) || frame.phase === 'failed'
  waiting.textContent = waiting.hidden ? '' : label
}

function stopStream(stream = video.srcObject) {
  for (const track of stream?.getTracks() ?? []) track.stop()
  if (stream === video.srcObject) video.srcObject = null
}

async function updateSource(id) {
  if (sourceId === id) return
  const generation = ++sourceGeneration
  sourceId = id
  stopStream()
  showLive(false)
  if (!id) return
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: id, maxFrameRate: 15 } },
    })
    if (sourceGeneration !== generation) {
      stopStream(stream)
      return
    }
    video.srcObject = stream
    const track = stream.getVideoTracks()[0]
    track.addEventListener('ended', () => {
      if (video.srcObject !== stream) return
      stopStream(stream)
      showLive(false)
    }, { once: true })
    await video.play()
    if (video.srcObject === stream && track.readyState === 'live') showLive(true)
  } catch (error) {
    if (sourceGeneration === generation) {
      stopStream()
      showLive(false)
      console.debug('Computer Use window stream unavailable:', error.name, error.message)
    }
  }
}

window.computerUsePreview.onFrame(next => {
  frame = next
  document.body.dataset.orbSkin = frame.skin
  if (frame.skinColor) document.body.style.setProperty('--orb-skin-color', frame.skinColor)
  else document.body.style.removeProperty('--orb-skin-color')
  if (status.textContent !== frame.label) status.textContent = frame.label
  status.dataset.phase = frame.phase
  status.title = frame.label
  close.setAttribute('aria-label', frame.closeLabel)
  close.title = frame.closeLabel
  if (!frame.image) snapshot.removeAttribute('src')
  else if (snapshot.getAttribute('src') !== frame.image) snapshot.src = frame.image
  showLive(!video.hidden && sourceId === frame.sourceId)
  void updateSource(frame.sourceId)
})
close.addEventListener('click', () => window.computerUsePreview.close())
window.addEventListener('pagehide', () => { sourceGeneration += 1; stopStream() })
window.computerUsePreview.ready()
