// A deliberately small form renderer for the primitive fields used by backend
// elicitation. Unsupported schemas stay visible but cannot be submitted as {}.
const primitive = value => ['string', 'number', 'boolean'].includes(typeof value)
const fieldKeys = new Set([
  'type', 'title', 'description', 'default', 'enum', 'enumNames', 'oneOf',
  'minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'format',
])
const objectKeys = new Set(['type', 'title', 'description', 'properties', 'required', 'additionalProperties', '$schema'])

export function inputFormFields(schema) {
  if (!schema || (schema.type && schema.type !== 'object')
    || !schema.properties || typeof schema.properties !== 'object'
    || Array.isArray(schema.properties)
    || Object.keys(schema).some(key => !objectKeys.has(key))) return null
  const entries = Object.entries(schema.properties)
  if (!entries.length || entries.length > 64) return null
  const required = schema.required || []
  if (!Array.isArray(required) || required.some(name => !Object.hasOwn(schema.properties, name))) return null
  const fields = []
  for (const [name, property] of entries) {
    if (!property || typeof property !== 'object' || Array.isArray(property)
      || Object.keys(property).some(key => !fieldKeys.has(key))) return null
    const { type = 'string' } = property
    if (!['string', 'number', 'integer', 'boolean'].includes(type)) return null
    let options
    if (property.enum) {
      if (!Array.isArray(property.enum) || !property.enum.length || !property.enum.every(primitive)) return null
      options = property.enum.map((value, index) => ({ value, label: String(property.enumNames?.[index] ?? value) }))
    } else if (property.oneOf) {
      if (!Array.isArray(property.oneOf) || !property.oneOf.length
        || !property.oneOf.every(option => option && primitive(option.const)
          && Object.keys(option).every(key => ['const', 'title', 'description'].includes(key)))) return null
      options = property.oneOf.map(option => ({ value: option.const, label: String(option.title ?? option.const) }))
    } else if (type === 'boolean') {
      options = [{ value: true, label: '是' }, { value: false, label: '否' }]
    }
    if (property.format && !['email', 'uri'].includes(property.format)) return null
    if (property.pattern) {
      try { new RegExp(property.pattern, 'u') } catch { return null }
    }
    fields.push({ name, label: property.title || name, description: property.description,
      type, options, required: required.includes(name), schema: property })
  }
  return fields
}

export function inputFormValues(fields, formData) {
  if (!fields) return null
  const entries = []
  for (const field of fields) {
    const raw = formData.get(field.name)
    if (typeof raw !== 'string' || !raw.trim()) {
      if (field.required) return null
      continue
    }
    let value = raw
    if (field.options) {
      if (!/^\d+$/.test(raw) || !field.options[Number(raw)]) return null
      value = field.options[Number(raw)].value
    } else if (field.type === 'number' || field.type === 'integer') {
      value = Number(raw)
      if (!Number.isFinite(value) || (field.type === 'integer' && !Number.isInteger(value))) return null
      if (field.schema.minimum != null && value < field.schema.minimum) return null
      if (field.schema.maximum != null && value > field.schema.maximum) return null
    } else {
      const length = [...value].length
      if (field.schema.minLength != null && length < field.schema.minLength) return null
      if (field.schema.maxLength != null && length > field.schema.maxLength) return null
      if (field.schema.pattern && !new RegExp(field.schema.pattern, 'u').test(value)) return null
    }
    entries.push([field.name, value])
  }
  return Object.fromEntries(entries)
}

export function inputRequestUrl(value) {
  try {
    const url = new URL(value)
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password
      ? url.href : null
  } catch {
    return null
  }
}
