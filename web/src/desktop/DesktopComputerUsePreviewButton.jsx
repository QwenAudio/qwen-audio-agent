import { useEffect, useState } from 'react'
import { t } from '../i18n.js'

export default function DesktopComputerUsePreviewButton({ showOrb }) {
  const [activity, setActivity] = useState(null)
  const desktop = window.qwenAudioAgentDesktop
  useEffect(() => {
    if (!desktop?.loadComputerUseActivity) return undefined
    let stale = false
    const unsubscribe = desktop.onComputerUseActivity(next => {
      stale = true
      setActivity(next)
    })
    void desktop.loadComputerUseActivity().then(next => {
      if (!stale) setActivity(next)
    }).catch(() => {})
    return () => { stale = true; unsubscribe() }
  }, [desktop])

  if (!activity || activity.previewOpen) return null
  const label = t('打开桌面预览')
  return <button className="desktop-preview-button" type="button" aria-label={label} title={label}
    onClick={async event => {
      event.stopPropagation()
      await showOrb?.()
      desktop.setComputerUsePreview(true)
    }}>
    <svg aria-hidden="true" viewBox="0 0 20 20"><rect x="2.5" y="4" width="15" height="12" rx="2" /><rect x="10" y="9" width="5" height="4" rx=".6" /></svg>
  </button>
}
