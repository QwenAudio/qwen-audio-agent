import { REALTIME_PROVIDERS, REALTIME_SETTING_SLOTS, realtimeRequiredConfiguration, realtimeSettingsProfileState, realtimeSettingsFromProfileState, realtimeProfileFieldKey, mergeRealtimeSettings } from '../../shared/realtime-provider-definitions.mjs'
import { realtimeModelCatalog, resolveRealtimeModelProfile } from '../../shared/realtime-model-catalog.mjs'
import { createSettingsPicker } from './settings-picker.mjs'

export function realtimeSettingsFields(provider, values, catalogs) {
  const model = provider.settings.find(field => field.type === 'model')
  const profile = model ? resolveRealtimeModelProfile(values[model.key], provider.key, catalogs) : null
  const required = realtimeRequiredConfiguration(provider, profile)
  return REALTIME_SETTING_SLOTS.map(slot => {
    const field = provider.settings.find(field => field.slot === slot.slot
      && (slot.slot !== 'voice' || !model || profile?.api))
    if (!field) {
      const serviceManaged = !model && ['model', 'voice'].includes(slot.slot)
      return {
        ...slot, key: undefined, disabled: true,
        displayValue: slot.slot === 'model' ? provider.modelLabel || '由服务端配置'
          : serviceManaged ? '由服务端配置'
            : slot.slot === 'voice' && model ? '当前模型未提供音色配置' : '当前前台不支持配置',
        displayHint: serviceManaged ? '由服务端配置' : '当前前台不支持配置',
      }
    }
    return {
      ...field, disabled: false, required: field.key === required?.field,
      placeholder: field.slot === 'voice'
        ? profile?.sessionDefaults.voice || field.placeholder || field.default || '模型默认音色'
        : field.slot === 'endpoint' ? profile?.endpoint || field.placeholder || field.default
          : field.slot === 'credential' && field.key === required?.field ? 'API Key'
            : field.placeholder || field.default,
    }
  })
}

export function createRealtimeSettingsForm({ pickerRoot, panel, onChange, openExternal, translate = text => text }) {
  const document = panel.ownerDocument
  const draft = settings => {
    const initial = realtimeSettingsProfileState(settings)
    return { activeProvider: initial.activeProvider, profiles: Object.fromEntries(
      Object.entries(initial.profiles).map(([key, profile]) => [key, { ...profile }]),
    ) }
  }
  let state = draft()
  let modelCatalogs = null
  let guided = false
  const values = () => realtimeSettingsFromProfileState(state)
  const currentProvider = () => REALTIME_PROVIDERS.find(provider => provider.key === state.activeProvider) || REALTIME_PROVIDERS[0]
  const picker = createSettingsPicker(pickerRoot, {
    translate,
    onSelect(value) {
      state.activeProvider = value
      // Drafts only live while this form is open. A newly selected provider
      // starts clean; saving returns just its connection settings.
      if (!state.profiles[value]) state.profiles[value] = {
        ...realtimeSettingsProfileState({ realtimeProvider: value }).profiles[value],
      }
      render()
      onChange()
    },
  })
  const make = (tag, className, text) => {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text) node.textContent = translate(text)
    return node
  }

  function configured(provider) {
    const draft = state.profiles[provider.key]
    if (!draft) return false
    const profile = resolveRealtimeModelProfile(draft.model, provider.key, modelCatalogs)
    const required = realtimeRequiredConfiguration(provider, profile)
    return Boolean(draft[provider.settings.find(field => field.key === required.field).slot]?.trim())
  }

  function renderPicker() {
    picker.render({
      title: translate('供应商'), value: state.activeProvider,
      options: REALTIME_PROVIDERS.map(provider => ({
        value: provider.key, label: translate(provider.displayLabel || provider.label),
        keywords: `${provider.label} ${translate(provider.description)} ${provider.aliases.join(' ')}`,
        status: translate(configured(provider) ? '已配置' : '待配置'),
      })),
    })
  }

  function renderField(field, provider) {
    const row = make('div', 'setting-row')
    const label = make('label', '', field.label)
    label.htmlFor = `realtime-${field.key || `${provider.key}-${field.slot}`}`
    const input = make(field.type === 'model' && !field.disabled ? 'select' : 'input')
    input.id = label.htmlFor
    input.dataset.realtimeSlot = field.slot
    if (field.disabled) {
      input.type = 'text'
      input.disabled = true
      input.dataset.settingUnavailable = ''
      input.value = translate(field.displayValue)
      input.title = translate(field.displayHint)
      row.append(label, input)
      return row
    }
    input.dataset.setting = field.key
    input.required = field.required && (guided || field.key !== provider.requiredConfiguration.field)
    const modelProfiles = field.type === 'model'
      ? realtimeModelCatalog(provider.key, modelCatalogs)?.profiles || [] : []
    if (field.type === 'model') {
      for (const profile of modelProfiles) {
        const option = make('option', '', profile.label)
        option.value = profile.id
        input.append(option)
      }
      if (![...input.options].some(option => option.value === values()[field.key])) {
        // Retain stale persisted IDs visibly, never silently select a default.
        const option = make('option')
        option.textContent = `${values()[field.key]}${translate(modelProfiles.length ? '（不支持）' : '（目录不可用）')}`
        option.value = values()[field.key]
        option.dataset.unregistered = ''
        input.append(option)
      }
    } else {
      input.type = field.type
      input.autocomplete = 'off'
      input.spellcheck = false
      input.placeholder = translate(field.placeholder || '')
    }
    input.value = values()[field.key]
    const validateModel = () => {
      if (field.type !== 'model') return
      if (!modelProfiles.length) {
        input.setCustomValidity(translate('模型目录不可用，请重新打开设置或重启应用'))
        return
      }
      const supported = modelProfiles.some(profile => profile.id === input.value)
      input.setCustomValidity(supported ? '' : translate('模型不受支持，请选择列表中的模型'))
    }
    validateModel()
    const updateValue = () => {
      if (field.type === 'model') {
        const next = realtimeSettingsProfileState(mergeRealtimeSettings(values(), { [field.key]: input.value }))
        state.profiles[provider.key] = { ...next.profiles[provider.key] }
      } else state.profiles[provider.key][realtimeProfileFieldKey(field)] = input.value
    }
    input.addEventListener('input', () => {
      updateValue()
      validateModel()
      renderPicker()
      onChange()
    })
    input.addEventListener('change', () => {
      updateValue()
      validateModel()
      if (field.type === 'model') {
        render()
        panel.querySelector(`[data-setting="${field.key}"]`)?.focus()
      }
      onChange()
    })
    row.append(label)
    if (field.helpUrl) {
      const wrapper = make('div', 'field-with-action')
      const action = make('button', 'link-button', '获取 API Key')
      action.type = 'button'
      action.addEventListener('click', () => openExternal(field.helpUrl))
      wrapper.append(input, action)
      row.append(wrapper)
    } else row.append(input)
    if (field.type === 'model') {
      const hint = make('p', 'setting-hint', '请选择当前供应商支持的模型')
      hint.id = `${input.id}-hint`
      input.setAttribute('aria-describedby', hint.id)
      row.append(hint)
    }
    return row
  }

  function render() {
    const provider = currentProvider()
    state.activeProvider = provider.key
    renderPicker()
    const fields = realtimeSettingsFields(provider, values(), modelCatalogs)
    if (guided) {
      const advanced = make('details', 'setup-disclosure setup-voice-advanced')
      advanced.open = panel.querySelector('details')?.open || false
      advanced.append(make('summary', '', '更多语音选项'))
      const required = fields.find(field => field.required)
      advanced.append(...fields.filter(field => !field.disabled && field !== required)
        .map(field => renderField(field, provider)))
      const children = [renderField(required, provider), advanced]
      if (required.slot === 'endpoint') children.push(make('p', 'provider-attribution', provider.description))
      panel.replaceChildren(...children)
      return
    }
    const children = fields.map(field => renderField(field, provider))
    children.push(make('p', 'provider-attribution', provider.description))
    panel.replaceChildren(...children)
  }

  return {
    setGuided(value) {
      guided = value
      render()
    },
    load(settings, catalogs) {
      state = draft(settings)
      // Missing IPC snapshots must not silently fall back to renderer defaults.
      modelCatalogs = catalogs ?? null
      render()
    },
    values,
    render,
  }
}
