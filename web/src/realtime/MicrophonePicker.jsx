import { useEffect, useState } from 'react'
import { t } from '../i18n.js'

const preferenceKey = 'qwen-audio-agent.microphone'

export function savedMicrophone() {
  try {
    return localStorage.getItem(preferenceKey) || ''
  } catch {
    return ''
  }
}

export default function MicrophonePicker({ deviceId, active, onChange }) {
  const [inputs, setInputs] = useState([])
  const devices = navigator.mediaDevices
  useEffect(() => {
    if (!devices?.enumerateDevices) return
    let revision = 0
    const refresh = async () => {
      const request = ++revision
      const all = await devices.enumerateDevices().catch(() => [])
      if (request !== revision) return
      setInputs(all.filter(device => (
        device.kind === 'audioinput' && device.deviceId && device.deviceId !== 'default'
      )))
    }
    void refresh()
    devices.addEventListener?.('devicechange', refresh)
    return () => {
      revision++
      devices.removeEventListener?.('devicechange', refresh)
    }
  }, [devices, active])

  if (!inputs.length && !deviceId) return null
  const selected = inputs.find(input => input.deviceId === deviceId)
  const fallback = deviceId && active?.deviceId && active.deviceId !== deviceId
  const label = active?.label || selected?.label || t('系统默认')
  const title = fallback
    ? t('首选麦克风不可用，正在使用 {name}', { name: label })
    : t('麦克风：{name}', { name: label })

  const choose = event => {
    const next = event.target.value
    onChange(next)
    try {
      if (next) localStorage.setItem(preferenceKey, next)
      else localStorage.removeItem(preferenceKey)
    } catch {
      // The selection still works for this page when browser storage is disabled.
    }
  }

  return <label className={fallback ? 'microphone-picker fallback' : 'microphone-picker'} title={title}>
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.8" />
    </svg>
    <select aria-label={t('选择麦克风')} aria-description={title} value={deviceId} onChange={choose}>
      <option value="">{t('系统默认')}</option>
      {deviceId && !selected && <option disabled value={deviceId}>
        {fallback ? title : t('首选麦克风不可用')}
      </option>}
      {inputs.map((input, index) => <option key={input.deviceId} value={input.deviceId}>
        {input.label || t('麦克风 {number}', { number: index + 1 })}
      </option>)}
    </select>
  </label>
}
