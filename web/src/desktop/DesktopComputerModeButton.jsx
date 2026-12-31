import { useEffect, useState } from 'react'
import { t } from '../i18n.js'

export default function DesktopComputerModeButton() {
  const desktop = window.qwenAudioAgentDesktop
  const [enabled, setEnabled] = useState(null)
  const [silent, setSilent] = useState(false)
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!desktop?.loadComputerMode) return undefined
    let stale = false
    const unsubscribe = desktop.onComputerModeChanged((value, quiet) => {
      setSilent(quiet === true)
      stale = true
      setFailed(false)
      setEnabled(value)
    })
    void Promise.all([desktop.loadComputerMode(), desktop.computerSilent?.()]).then(([value, quiet]) => {
      if (!stale) setSilent(quiet === true)
      if (!stale) setEnabled(value)
    }).catch(() => {})
    return () => { stale = true; unsubscribe() }
  }, [desktop])

  if (typeof enabled !== 'boolean') return null
  const hint = enabled ? t('关闭 Skydive 并切回原后台') : t('切换到 Skydive 后台（主屏截图和转写将发送给后台模型，允许键鼠操作）')
  return <>
    <button type="button" className="computer-mode" disabled={pending}
      aria-label={t('Skydive 后台')} aria-pressed={enabled}
      data-error={failed} title={failed ? t('切换失败，点击重试') : hint}
      onClick={async event => {
        event.stopPropagation()
        setPending(true)
        try {
          setEnabled(await desktop.setComputerMode(!enabled))
          setFailed(false)
        } catch {
          setFailed(true)
        } finally {
          setPending(false)
        }
      }}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <rect x="2" y="3.5" width="20" height="14" rx="2.5" />
        <path d="M12 17.5v3M8 21h8" />
        {enabled ? <path d="m8 10 3 3 5-6" /> : <path d="m9 7 6.5 3.5-3 1-1 3Z" fill="currentColor" />}
      </svg>
    </button>
    {enabled && <button className="computer-silent" type="button" role="switch"
      aria-checked={silent} disabled={pending} title={failed ? t('切换失败，点击重试') : t('不播报。每句转写将直接发送给后台模型，后台可查看主屏并操作电脑')}
      onClick={async event => {
        event.stopPropagation()
        setPending(true)
        try {
          setSilent(await desktop.computerSilent(!silent))
          setFailed(false)
        } catch {
          setFailed(true)
        } finally {
          setPending(false)
        }
      }}>
      {t('静默模式')}<span aria-hidden="true" />
    </button>}
  </>
}
