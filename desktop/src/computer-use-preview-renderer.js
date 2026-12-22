const status = document.querySelector('#status')
const close = document.querySelector('#close')
const snapshot = document.querySelector('#snapshot')
const video = document.querySelector('#live')
const content = document.querySelector('main')
const waiting = document.querySelector('#waiting')
let sourceId = null
let sourceGeneration = 0
let streamReady
let frame

function showLive(live) {
  if (!frame) return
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

function updateSource(id) {
  if (sourceId === id) return streamReady
  const generation = ++sourceGeneration
  sourceId = id
  stopStream()
  showLive(false)
  streamReady = id ? startStream(id, generation) : null
  return streamReady
}

async function startStream(id, generation) {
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
      sourceId = null
      showLive(false)
    }, { once: true })
    await video.play()
    if (video.srcObject === stream && track.readyState === 'live') {
      showLive(true)
      return stream
    }
  } catch (error) {
    if (sourceGeneration === generation) {
      stopStream()
      sourceId = null
      showLive(false)
      console.debug('Computer Use window stream unavailable:', error.name, error.message)
    }
  }
}

window.computerUsePreview.onCapture(async ({ id, sourceId: requestedSource }) => {
  let data = null
  try {
    const stream = await updateSource(requestedSource)
    if (stream && video.srcObject === stream && sourceId === requestedSource && video.videoWidth && video.videoHeight) {
      const scale = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight))
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height)
      data = canvas.toDataURL('image/jpeg', 0.82).split(',')[1]
    }
  } catch (error) {
    console.debug('Computer Use screenshot unavailable:', error.name, error.message)
  } finally {
    window.computerUsePreview.captured(id, requestedSource, data)
  }
})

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
