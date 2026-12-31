import { t } from './i18n.js'

export default function ToolActivity({ call }) {
  const status = {
    received: t('已接收'),
    completed: t('已完成'),
    failed: t('失败'),
    disconnected: t('状态未知'),
  }
  return <div className={`tool-activity ${call.status}`}>
    <span>{call.surface === 'backend' ? t('后台工具') : t('前台工具')}</span>
    <code>{call.name}</code>
    <strong>{status[call.status]}</strong>
    {call.durationMs != null && <span>{t('{ms} 毫秒', { ms: Math.round(call.durationMs) })}</span>}
  </div>
}
