import { Buffer } from 'node:buffer'
import { createSession } from 'wreq-js'

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024

function headerObject(headers) {
    const result = {}
    for (const [name, value] of headers) result[name.toLowerCase()] = value
    return result
}

function cookiePairs(value) {
    if (!value) return []
    return String(value)
        .split(';')
        .map((part) => {
            const index = part.indexOf('=')
            return index > 0 ? [part.slice(0, index).trim(), part.slice(index + 1).trim()] : null
        })
        .filter((pair) => pair && HEADER_NAME.test(pair[0]))
}

export class BrowserHttpTransport {
    constructor({ origin, proxy = '', preserveUserAgent = false, sessionFactory = createSession } = {}) {
        this.origin = new URL(origin).origin
        this.proxy = proxy
        this.preserveUserAgent = preserveUserAgent
        this.sessionFactory = sessionFactory
        this.sessionPromise = null
        this.directFallback = false
        this.closed = false
    }
    connectionLabel() {
        if (this.directFallback) return '浏览器直连（代理不可用）'
        return this.proxy ? '浏览器代理' : '浏览器直连'
    }
    async resetSession() {
        const current = this.sessionPromise
        this.sessionPromise = null
        if (current) await current.then((session) => session.close()).catch(() => {})
    }
    async session() {
        if (this.closed) throw Object.assign(new Error('browser transport is closed'), { code: 'TRANSPORT_CLOSED' })
        if (!this.sessionPromise) {
            this.sessionPromise = this.sessionFactory({
                browser: 'chrome_144',
                os: 'windows',
                ...(this.proxy && !this.directFallback ? { proxy: this.proxy } : {}),
                timeout: 30000
            })
        }
        return this.sessionPromise
    }
    async request(options = {}) {
        const url = new URL(options.url)
        if (url.origin !== this.origin) throw Object.assign(new Error('request origin is not allowed'), { code: 'REQUEST_INVALID' })
        for (const [name, value] of new URLSearchParams(options.params || {})) url.searchParams.append(name, value)

        const session = await this.session()
        const headers = new Headers()
        let cookieHeader = ''
        for (const [name, value] of Object.entries(options.headers || {})) {
            if (value === undefined || value === null) continue
            if (name.toLowerCase() === 'cookie') cookieHeader = String(value)
            else if (name.toLowerCase() !== 'user-agent' || this.preserveUserAgent) headers.set(name, String(value))
        }
        for (const [name, value] of cookiePairs(cookieHeader)) session.setCookie(name, value, this.origin)

        let response
        try {
            response = await session.fetch(url, {
                method: options.method || 'GET',
                headers,
                ...(options.data === undefined ? {} : { body: options.data }),
                redirect: 'manual',
                signal: options.signal,
                timeout: options.timeout || 30000
            })
        } catch (error) {
            const message = String(error?.message || error)
            if (this.proxy && !this.directFallback && /ProxyConnect|tunnel error|proxy connect|unexpected end of file/i.test(message)) {
                this.directFallback = true
                await this.resetSession()
                return this.request(options)
            }
            if (error?.name === 'AbortError') error.code = error.code || 'ERR_CANCELED'
            throw error
        }
        const body = Buffer.from(await response.arrayBuffer())
        const maxBytes = Number(options.maxContentLength) || MAX_RESPONSE_BYTES
        if (body.length > maxBytes) throw Object.assign(new Error('response body exceeded the configured limit'), { code: 'ERR_BAD_RESPONSE' })

        const responseHeaders = headerObject(response.headers)
        const storedCookies = session.getCookies(url)
        if (Object.keys(storedCookies).length) responseHeaders['set-cookie'] = Object.entries(storedCookies).map(([name, value]) => `${name}=${value}`)
        const contentType = responseHeaders['content-type'] || ''
        let data = body
        if (options.responseType !== 'arraybuffer') {
            const text = body.toString('utf8')
            if (/\b(?:application|text)\/(?:[^;]+\+)?json\b/i.test(contentType)) {
                try {
                    data = JSON.parse(text)
                } catch {
                    data = text
                }
            } else data = text
        }
        return { status: response.status, headers: responseHeaders, data }
    }
    close() {
        this.closed = true
        if (this.sessionPromise) void this.sessionPromise.then((session) => session.close()).catch(() => {})
    }
}

export function createBrowserHttpTransport(options) {
    return new BrowserHttpTransport(options)
}
