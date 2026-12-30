import { useCallback, useEffect, useRef, useState } from 'react'
import {
  MAX_INPUT_FILE_BYTES,
  MAX_INPUT_PARTS,
  MAX_INPUT_TOTAL_FILE_BYTES,
  createInputFilePart,
  inputFileParts,
  inputPartLabel,
  withAttachmentAnchors,
} from '../../../shared/input-parts.mjs'
import { t } from '../i18n.js'
import PhotoCapture from './PhotoCapture.jsx'
import { blobToBase64 } from './camera-input.js'

function filePart(file, sourceType = 'file') {
  return new Promise((resolve, reject) => {
    if (file.size > MAX_INPUT_FILE_BYTES) {
      reject(new Error(t('文件 {name} 超过 8 MB 限制', { name: file.name })))
      return
    }
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error || new Error(t('无法读取文件')))
    reader.onload = () => {
      resolve({
        id: crypto.randomUUID(),
        size: file.size,
        file: {
          mime: file.type || 'application/octet-stream',
          filename: file.name,
          url: String(reader.result || ''),
          sourceType,
        },
      })
    }
    reader.readAsDataURL(file)
  })
}

// Reserve one part for the text anchors, even for a files-only message.
function attachmentError(attachments) {
  if (attachments.length >= MAX_INPUT_PARTS) {
    return t('每次最多发送 {count} 个附件，请移除部分附件。', { count: MAX_INPUT_PARTS - 1 })
  }
  if (attachments.reduce((bytes, item) => bytes + item.size, 0) > MAX_INPUT_TOTAL_FILE_BYTES) {
    return t('附件总大小超过 {limit} MB，请移除部分附件。', { limit: MAX_INPUT_TOTAL_FILE_BYTES / 1024 / 1024 })
  }
  return ''
}

function appendAttachments(current, added) {
  // Removing an earlier image can leave a gap in the ordinals. Use the
  // same unique references for the visible chips and the submitted files.
  const files = inputFileParts(withAttachmentAnchors([
    ...current.map(item => item.part),
    ...added.map(({ file }, index) => createInputFilePart(file, current.length + index)),
  ]))
  return [...current, ...added.map(({ id, size }, index) => ({
    id, size, part: files[current.length + index],
  }))]
}

export default function MultimodalComposer({
  onSend,
  compact = false,
}) {
  const [text, setText] = useState('')
  const [attachments, setAttachments] = useState([])
  const [error, setError] = useState('')
  const [photoOpen, setPhotoOpen] = useState(false)
  const limitError = attachmentError(attachments)
  const picker = useRef(null)
  const draftGeneration = useRef(0)
  useEffect(() => () => { draftGeneration.current += 1 }, [])

  const addFiles = useCallback(async (fileList, sourceType = 'file') => {
    const files = [...fileList]
    if (!files.length) return
    const generation = draftGeneration.current
    try {
      const next = await Promise.all(files.map(file => filePart(file, sourceType)))
      if (generation !== draftGeneration.current) return
      setAttachments(current => generation === draftGeneration.current
        ? appendAttachments(current, next)
        : current)
      setError('')
    } catch (reason) {
      if (generation !== draftGeneration.current) return
      setError(reason?.message || String(reason))
    }
  }, [])

  const submit = event => {
    event.preventDefault()
    if (limitError) return
    const content = text.trim()
    if (!content && !attachments.length) return
    const parts = withAttachmentAnchors([
      ...(content ? [{ type: 'text', text: content }] : []),
      ...attachments.map(item => item.part),
    ])
    if (!onSend(parts)) {
      setError(t('Gateway 尚未连接'))
      return
    }
    // Reads started for the submitted draft must not populate the next one.
    draftGeneration.current += 1
    setText('')
    setAttachments([])
    setError('')
  }

  return <form
    className="multimodal-composer"
    onSubmit={submit}
    onDragOver={event => event.preventDefault()}
    onDrop={event => {
      event.preventDefault()
      addFiles(event.dataTransfer.files)
    }}
  >
    {attachments.length > 0 && <div className="composer-attachments">
      {attachments.map((item, index) => <span className="composer-attachment" key={item.id}>
        <span>{inputPartLabel(item.part, index)}</span>
        <button
          type="button"
          aria-label={t('移除附件')}
          onClick={() => setAttachments(current => current.filter(entry => entry.id !== item.id))}
        >×</button>
      </span>)}
    </div>}
    {photoOpen && <PhotoCapture
      onClose={() => setPhotoOpen(false)}
      onCapture={async (blob, isCurrent) => {
        const image = await blobToBase64(blob)
        if (!isCurrent()) return false
        const id = crypto.randomUUID()
        const filename = `photo-${Date.now()}.jpg`
        setAttachments(current => isCurrent() ? appendAttachments(current, [{
          id, size: blob.size, file: { mime: 'image/jpeg', filename, url: `data:image/jpeg;base64,${image}` },
        }]) : current)
        setError('')
        return true
      }}
    />}
    <div className="composer-row">
      <button
        className="composer-attach"
        type="button"
        title={t('添加图片或文件')}
        aria-label={t('添加图片或文件')}
        onClick={() => picker.current?.click()}
      >＋</button>
      <button className="composer-photo" type="button" title={t('拍照')} aria-label={t('拍照')}
        onClick={() => setPhotoOpen(true)}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 6l2-3h4l2 3h4v15H4V6z" /><circle cx="12" cy="13" r="4" /></svg>
      </button>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        onChange={event => {
          addFiles(event.target.files)
          event.target.value = ''
        }}
      />
      <textarea
        value={text}
        rows="1"
        placeholder={compact
          ? t('输入文字或图片')
          : t('输入文字，或粘贴、拖入图片和文件')}
        onChange={event => setText(event.target.value)}
        onPaste={event => {
          const files = event.clipboardData?.files
          if (!files?.length) return
          event.preventDefault()
          addFiles(files, 'clipboard')
        }}
        onKeyDown={event => {
          // Enter may confirm an IME candidate instead of sending the draft.
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
          if (event.key === 'Enter' && !event.shiftKey) submit(event)
        }}
      />
      <button className="composer-send" type="submit" disabled={Boolean(limitError)}>{t('发送')}</button>
    </div>
    {(limitError || error) && <small className="composer-error" role="alert">{limitError || error}</small>}
  </form>
}
