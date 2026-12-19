import { Buffer } from 'node:buffer'

export const TRACE_BODY_LIMIT = 64 * 1024
const EXCHANGE_LIMIT = 40
const TEXTUAL_CONTENT = /^(?:text\/|application\/(?:json|xml|javascript|ecmascript|x-www-form-urlencoded|graphql|problem\+json|ld\+json)|image\/svg\+xml)/i
const BINARY_MIME = /^(?:image\/|audio\/|video\/|font\/|application\/(?:octet-stream|pdf|zip|gzip|x-gzip|x-tar|wasm|protobuf|vnd\.))/i

/** Keep the real response body as text; binary payloads keep their real byte count. */
export function traceBody(input, contentType = '') {
    const body = Buffer.isBuffer(input)
        ? input
        : Buffer.from(typeof input === 'string' ? input : input == null ? '' : JSON.stringify(input), 'utf8')
    const bytes = body.length
    if (!bytes) return { bytes, kind: 'empty' }
    const mime = String(contentType || '').split(';')[0].trim().toLowerCase()
    if ((mime && mime !== 'image/svg+xml' && !TEXTUAL_CONTENT.test(mime) && BINARY_MIME.test(mime)) || body.includes(0)) return { bytes, kind: 'binary' }
    const text = body.toString('utf8')
    return { bytes, kind: 'text', text: text.slice(0, TRACE_BODY_LIMIT), truncated: text.length > TRACE_BODY_LIMIT }
}

/** Serialize a parsed transport payload for the real response view. */
export function traceData(data, contentType = '') {
    if (typeof data === 'string' || Buffer.isBuffer(data)) return traceBody(data, contentType)
    if (data instanceof ArrayBuffer) return traceBody(Buffer.from(data), contentType)
    return traceBody(JSON.stringify(data ?? null, null, 2), contentType)
}

/** Name/value pairs actually sent in the URL query or form body. */
export function sentFields(method, url, body, explicit) {
    if (Array.isArray(explicit)) return explicit
    const fields = []
    if (method === 'GET' || method === 'HEAD') {
        for (const [name, value] of new URL(url).searchParams) fields.push(`${name}=${value}`)
        return fields
    }
    if (typeof body === 'string') {
        try {
            for (const [name, value] of new URLSearchParams(body)) fields.push(`${name}=${value}`)
        } catch {
            if (body) fields.push(body)
        }
        return fields
    }
    if (body instanceof URLSearchParams) {
        for (const [name, value] of body) fields.push(`${name}=${value}`)
    } else if (body instanceof FormData) {
        for (const [name, value] of body) fields.push(`${name}=${typeof value === 'string' ? value : `[文件 ${value.name || 'blob'} ${value.size ?? ''} 字节]`}`)
    } else if (body && typeof body === 'object' && !Buffer.isBuffer(body)) {
        for (const [name, value] of Object.entries(body)) fields.push(`${name}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
    }
    return fields
}

/** Request headers worth showing in the execution details (credentials stay out). */
export function visibleHeaders(headers = {}) {
    const hidden = new Set(['cookie', 'set-cookie', 'authorization', 'proxy-authorization'])
    return Object.fromEntries(Object.entries(headers).filter(([name, value]) => value !== undefined && !hidden.has(name.toLowerCase())))
}

export function pushExchange(client, exchange) {
    if (!Array.isArray(client.exchanges)) client.exchanges = []
    client.exchanges.push(exchange)
    if (client.exchanges.length > EXCHANGE_LIMIT) client.exchanges.splice(0, client.exchanges.length - EXCHANGE_LIMIT)
    return exchange
}

export function requestTrace({ method, url, contentType = null, headers = {}, fields = [], body }) {
    return {
        method: method.toUpperCase(),
        url,
        contentType: contentType || null,
        fields,
        ...(body !== undefined && typeof body === 'string' && body ? { body } : {}),
        ...(Object.keys(headers).length ? { headers } : {})
    }
}
