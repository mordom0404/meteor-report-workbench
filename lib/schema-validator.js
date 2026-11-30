'use strict'
// 最小 JSON Schema 2020-12 校验器（只实现本契约用到的关键字）。
//
// 存在的意义：校验规则来自 docs/report-api/event.schema.json，而不是手写。
// 契约加字段/改枚举/改范围后，这里无需改代码就会跟着变。
//
// 支持：$ref(#/$defs/...)、type、const、enum、properties、required、
// additionalProperties、items、minItems、maxItems、uniqueItems、
// minLength、maxLength、pattern、format(date-time)、minimum、maximum、
// exclusiveMinimum、exclusiveMaximum、multipleOf、anyOf、oneOf、allOf、not。
// 未知关键字忽略（与 JSON Schema 语义一致）。

const MAX_ERRORS = 40
const MAX_DEPTH = 40

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function valueType(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return typeof value
}

function matchesType(value, type) {
  switch (type) {
    case 'null': return value === null
    case 'boolean': return typeof value === 'boolean'
    case 'string': return typeof value === 'string'
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    case 'array': return Array.isArray(value)
    case 'object': return isPlainObject(value)
    default: return true
  }
}

function deepEqual(a, b) {
  if (a === b) return true
  if (typeof a !== typeof b) return false
  if (a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every(function (item, index) { return deepEqual(item, b[index]) })
  }
  if (typeof a === 'object') {
    const keys = Object.keys(a)
    const otherKeys = Object.keys(b)
    if (keys.length !== otherKeys.length) return false
    return keys.every(function (key) {
      return Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key])
    })
  }
  return false
}

function childPath(base, key) {
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return base ? base + '.' + key : key
  return base + '[' + JSON.stringify(key) + ']'
}

function indexPath(base, index) {
  return base + '[' + index + ']'
}

function label(path) {
  return path ? path : '事件'
}

function looksLikeDateTime(value) {
  if (typeof value !== 'string') return false
  if (!/^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/.test(value)) return false
  return !isNaN(Date.parse(value))
}

function resolvePointer(ref, root) {
  if (typeof ref !== 'string' || ref.charAt(0) !== '#') return null
  const parts = ref.slice(1).split('/').filter(Boolean).map(function (part) {
    return part.replace(/~1/g, '/').replace(/~0/g, '~')
  })
  let node = root
  for (const part of parts) {
    if (node === null || typeof node !== 'object' || !Object.prototype.hasOwnProperty.call(node, part)) {
      return null
    }
    node = node[part]
  }
  return node === undefined ? null : node
}

function addError(errors, path, issue, message) {
  if (errors.length >= MAX_ERRORS) return
  errors.push({ path: path, issue: issue, message: message })
}

function validateNode(value, schema, root, path, errors, depth, regexCache) {
  if (schema === false) {
    addError(errors, path, 'falseSchema', label(path) + ' 不允许出现')
    return
  }
  if (!schema || typeof schema !== 'object' || errors.length >= MAX_ERRORS || depth > MAX_DEPTH) return

  if (schema.$ref) {
    const target = resolvePointer(schema.$ref, root)
    if (!target) {
      addError(errors, path, 'unresolved_ref', '无法解析 $ref ' + schema.$ref)
      return
    }
    validateNode(value, target, root, path, errors, depth + 1, regexCache)
    if (!schema.type && !schema.const && !schema.enum && !schema.anyOf && !schema.oneOf && !schema.allOf) return
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    const matched = types.some(function (type) { return matchesType(value, type) })
    if (!matched) {
      addError(errors, path, 'type',
        label(path) + ' 必须是 ' + types.join(' | ') + '，实际是 ' + valueType(value))
      return
    }
  }

  if (schema.const !== undefined && !deepEqual(value, schema.const)) {
    addError(errors, path, 'const', label(path) + ' 必须是 ' + JSON.stringify(schema.const))
  }
  if (Array.isArray(schema.enum)) {
    const ok = schema.enum.some(function (item) { return deepEqual(item, value) })
    if (!ok) {
      addError(errors, path, 'enum',
        label(path) + ' 必须是 ' + schema.enum.map(function (item) { return JSON.stringify(item) }).join(' / ') + ' 之一')
    }
  }

  if (typeof value === 'string') {
    const length = Array.from(value).length
    if (typeof schema.minLength === 'number' && length < schema.minLength) {
      addError(errors, path, 'minLength', label(path) + ' 长度不能小于 ' + schema.minLength)
    }
    if (typeof schema.maxLength === 'number' && length > schema.maxLength) {
      addError(errors, path, 'maxLength', label(path) + ' 长度不能大于 ' + schema.maxLength)
    }
    if (typeof schema.pattern === 'string') {
      let regex = regexCache.get(schema.pattern)
      if (!regex) {
        try {
          regex = new RegExp(schema.pattern)
          regexCache.set(schema.pattern, regex)
        } catch (error) {
          regex = null
        }
      }
      if (regex && !regex.test(value)) {
        addError(errors, path, 'pattern', label(path) + ' 不匹配 ' + schema.pattern)
      }
    }
    if (schema.format === 'date-time' && !looksLikeDateTime(value)) {
      addError(errors, path, 'format', label(path) + ' 必须是带时区的 ISO 8601 时间')
    }
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      addError(errors, path, 'minimum', label(path) + ' 必须 >= ' + schema.minimum)
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      addError(errors, path, 'maximum', label(path) + ' 必须 <= ' + schema.maximum)
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      addError(errors, path, 'exclusiveMinimum', label(path) + ' 必须 > ' + schema.exclusiveMinimum)
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      addError(errors, path, 'exclusiveMaximum', label(path) + ' 必须 < ' + schema.exclusiveMaximum)
    }
    if (typeof schema.multipleOf === 'number' && schema.multipleOf > 0) {
      const quotient = value / schema.multipleOf
      if (Math.abs(quotient - Math.round(quotient)) > 1e-9) {
        addError(errors, path, 'multipleOf', label(path) + ' 必须是 ' + schema.multipleOf + ' 的整数倍')
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      addError(errors, path, 'minItems', label(path) + ' 至少需要 ' + schema.minItems + ' 项')
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      addError(errors, path, 'maxItems', label(path) + ' 最多允许 ' + schema.maxItems + ' 项')
    }
    if (schema.uniqueItems === true) {
      const seen = []
      for (let i = 0; i < value.length; i++) {
        if (seen.some(function (item) { return deepEqual(item, value[i]) })) {
          addError(errors, path, 'uniqueItems', label(path) + ' 不能有重复项')
          break
        }
        seen.push(value[i])
      }
    }
    if (Array.isArray(schema.items)) {
      for (let i = 0; i < value.length && i < schema.items.length; i++) {
        validateNode(value[i], schema.items[i], root, indexPath(path, i), errors, depth + 1, regexCache)
      }
    } else if (schema.items && typeof schema.items === 'object') {
      for (let i = 0; i < value.length; i++) {
        validateNode(value[i], schema.items, root, indexPath(path, i), errors, depth + 1, regexCache)
      }
    }
  }

  if (isPlainObject(value)) {
    const properties = isPlainObject(schema.properties) ? schema.properties : {}
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) {
          addError(errors, childPath(path, key), 'required', '缺少必填字段 ' + childPath(path, key))
        }
      }
    }
    for (const key of Object.keys(properties)) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        validateNode(value[key], properties[key], root, childPath(path, key), errors, depth + 1, regexCache)
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(properties, key) && key !== 'extra') {
          addError(errors, childPath(path, key), 'additionalProperties',
            '不允许未知字段 ' + childPath(path, key))
        }
      }
    } else if (isPlainObject(schema.additionalProperties)) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(properties, key)) {
          validateNode(value[key], schema.additionalProperties, root, childPath(path, key), errors, depth + 1, regexCache)
        }
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      validateNode(value, branch, root, path, errors, depth + 1, regexCache)
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const results = schema.anyOf.map(function (branch) {
      const branchErrors = []
      validateNode(value, branch, root, path, branchErrors, depth + 1, regexCache)
      return branchErrors
    })
    if (!results.some(function (item) { return item.length === 0 })) {
      addError(errors, path, 'anyOf', label(path) + ' 不匹配任何允许的结构')
      const best = results.reduce(function (a, b) { return b.length < a.length ? b : a })
      for (const item of best) {
        if (errors.length >= MAX_ERRORS) break
        addError(errors, item.path, item.issue, item.message)
      }
    }
  }
  if (Array.isArray(schema.oneOf)) {
    let matches = 0
    let best = null
    for (const branch of schema.oneOf) {
      const branchErrors = []
      validateNode(value, branch, root, path, branchErrors, depth + 1, regexCache)
      if (branchErrors.length === 0) matches++
      if (!best || branchErrors.length < best.length) best = branchErrors
    }
    if (matches === 0) {
      addError(errors, path, 'oneOf', label(path) + ' 不匹配任何允许的结构')
      for (const item of (best || [])) {
        if (errors.length >= MAX_ERRORS) break
        addError(errors, item.path, item.issue, item.message)
      }
    } else if (matches > 1) {
      addError(errors, path, 'oneOf', label(path) + ' 同时匹配了多个互斥结构')
    }
  }
  if (schema.not && typeof schema.not === 'object') {
    const notErrors = []
    validateNode(value, schema.not, root, path, notErrors, depth + 1, regexCache)
    if (notErrors.length === 0) {
      addError(errors, path, 'not', label(path) + ' 命中了禁止的结构')
    }
  }
}

function createValidator(schema) {
  return function validate(value) {
    const errors = []
    validateNode(value, schema, schema, '', errors, 0, new Map())
    return {
      ok: errors.length === 0,
      errors: errors,
    }
  }
}

module.exports = { createValidator }
