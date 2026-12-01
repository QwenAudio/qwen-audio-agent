import { useId, useState } from 'react'
import { t } from './i18n.js'
import { inputFormFields, inputFormValues, inputRequestUrl } from './task-input-form.js'

export default function TaskInputRequest({ request, onRespond }) {
  const id = useId()
  const [validationError, setValidationError] = useState('')
  if (request?.status !== 'pending') return null
  const fields = request.mode === 'form' ? inputFormFields(request.schema) : null
  const unsupported = request.mode === 'form' && !fields
  const url = request.mode === 'url' ? inputRequestUrl(request.url) : null
  const submit = event => {
    event.preventDefault()
    if (request.submitting || unsupported || request.mode === 'url') return
    const data = new FormData(event.currentTarget)
    const values = request.mode === 'form' ? inputFormValues(fields, data) : null
    const text = String(data.get('response') || '').trim()
    if (request.mode === 'form' ? values === null : !text) {
      setValidationError(t('请完整填写必填项并检查输入。'))
      return
    }
    setValidationError('')
    onRespond(request.mode === 'form'
      ? { action: 'accept', values }
      : { action: 'accept', text })
  }
  return <form className="task-input-request" onSubmit={submit} aria-busy={Boolean(request.submitting)}>
    <p>{request.prompt}</p>
    <fieldset className="task-input-fields" disabled={request.submitting}>
      {request.mode === 'form' && fields?.map((field, index) => <label
        className="task-input-field" key={field.name} htmlFor={`${id}-${index}`}
      >
        <span>{field.label}{field.required ? ' *' : ''}</span>
        {field.description && <small>{field.description}</small>}
        {field.options ? <select id={`${id}-${index}`} name={field.name} required={field.required} defaultValue="">
          <option value="">{t('请选择')}</option>
          {field.options.map((option, optionIndex) => <option key={optionIndex} value={optionIndex}>
            {field.type === 'boolean' && !field.schema.enum && !field.schema.oneOf ? t(option.label) : option.label}
          </option>)}
        </select> : <input
          id={`${id}-${index}`} name={field.name} required={field.required}
          type={['number', 'integer'].includes(field.type) ? 'number'
            : field.schema.format === 'email' ? 'email' : field.schema.format === 'uri' ? 'url' : 'text'}
          step={field.type === 'integer' ? 1 : field.type === 'number' ? 'any' : undefined}
          min={field.schema.minimum} max={field.schema.maximum}
          minLength={field.schema.minLength} maxLength={field.schema.maxLength}
          pattern={field.schema.pattern}
        />}
      </label>)}
      {request.mode === 'text' && <label className="task-input-field" htmlFor={`${id}-response`}>
        <span>{t('你的回答')}</span>
        <textarea id={`${id}-response`} name="response" required maxLength={16000} rows={3} />
      </label>}
      {unsupported && <small role="alert">{t('此表单包含尚不支持的字段，无法在当前客户端提交。')}</small>}
      {request.mode === 'url' && <div className="task-input-external">
        {url ? <a href={url} target="_blank" rel="noopener noreferrer">{t('打开处理页面')}</a>
          : <small role="alert">{t('处理页面地址无效。')}</small>}
        <small>{t('请在外部页面完成操作，是否完成由后台确认。')}</small>
      </div>}
      <div className="task-input-actions">
        {request.mode !== 'url' && <button type="submit" disabled={unsupported}>{t('提交回答')}</button>}
        <button type="button" onClick={() => onRespond({ action: 'decline' })}>{t('拒绝回答')}</button>
        <button type="button" title={t('取消当前追问；后台可能同时停止任务。')}
          onClick={() => onRespond({ action: 'cancel' })}>{t('取消追问')}</button>
      </div>
    </fieldset>
    {request.submitting && <small role="status">{t('正在提交')}</small>}
    {(request.error || validationError) && <small role="alert">{request.error || validationError}</small>}
  </form>
}
