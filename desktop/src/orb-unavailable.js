const button = document.querySelector('#open-settings')
const params = new URLSearchParams(location.search)
const skin = params.get('skin')
const color = params.get('skinColor')
if (skin) document.body.dataset.orbSkin = skin
if (/^#[\da-f]{6}$/i.test(color || '')) document.body.style.setProperty('--orb-skin-color', color)

function openSettings() {
  window.qwenAudioAgentDesktop.openSettings()
}

button.addEventListener('click', openSettings)
button.addEventListener('keydown', event => {
  if (event.key === 'Enter' || event.key === ' ') openSettings()
})
