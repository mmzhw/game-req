import test from 'node:test'
import assert from 'node:assert/strict'
import { BrowserHttpTransport } from './browser-http.js'

test('browser transport keeps a Chrome session, proxy and cookie jar without exposing the explicit user agent', async () => {
    const calls = []
    const cookies = {}
    let closed = false
    const session = {
        setCookie(name, value) {
            cookies[name] = value
        },
        getCookies() {
            return { ...cookies, renewed: 'session' }
        },
        async fetch(url, init) {
            calls.push({ url: String(url), init })
            return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json', 'cf-ray': '0123456789abcdef-SIN' } })
        },
        async close() {
            closed = true
        }
    }
    let sessionOptions
    const transport = new BrowserHttpTransport({
        origin: 'https://forum.example',
        proxy: 'http://proxy.example:7890',
        sessionFactory: async (options) => {
            sessionOptions = options
            return session
        }
    })
    const response = await transport.request({
        method: 'GET',
        url: 'https://forum.example/sign',
        params: { page: '1' },
        headers: { 'User-Agent': 'must-not-override-profile', Cookie: 'auth=secret', Referer: 'https://forum.example/' },
        timeout: 1234
    })
    assert.deepEqual(sessionOptions, { browser: 'chrome_144', os: 'windows', proxy: 'http://proxy.example:7890', timeout: 30000 })
    assert.equal(cookies.auth, 'secret')
    assert.equal(calls[0].url, 'https://forum.example/sign?page=1')
    assert.equal(calls[0].init.headers.has('user-agent'), false)
    assert.equal(calls[0].init.headers.get('referer'), 'https://forum.example/')
    assert.equal(calls[0].init.timeout, 1234)
    assert.deepEqual(response.data, { ok: true })
    assert.equal(response.headers['cf-ray'], '0123456789abcdef-SIN')
    assert.deepEqual(response.headers['set-cookie'].sort(), ['auth=secret', 'renewed=session'])
    transport.close()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(closed, true)
})

test('browser transport preserves an explicit template user agent only when requested', async () => {
    let requestHeaders
    const transport = new BrowserHttpTransport({
        origin: 'https://forum.example',
        preserveUserAgent: true,
        sessionFactory: async () => ({
            setCookie() {},
            getCookies() { return {} },
            async fetch(_url, init) {
                requestHeaders = init.headers
                return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
            },
            async close() {}
        })
    })
    await transport.request({
        method: 'GET',
        url: 'https://forum.example/sign',
        headers: { 'User-Agent': 'HeadlessChrome/144.0.0.0' }
    })
    assert.equal(requestHeaders.get('user-agent'), 'HeadlessChrome/144.0.0.0')
    transport.close()
})

test('browser transport falls back to one direct session when the configured proxy tunnel cannot be established', async () => {
    const options = []
    let firstClosed = false
    const transport = new BrowserHttpTransport({
        origin: 'https://forum.example',
        proxy: 'http://proxy.example:7890',
        sessionFactory: async (value) => {
            options.push(value)
            if (options.length === 1) {
                return {
                    setCookie() {},
                    getCookies() { return {} },
                    fetch: async () => { throw new Error('client error (ProxyConnect): tunnel error: unexpected end of file') },
                    close: async () => { firstClosed = true }
                }
            }
            return {
                setCookie() {},
                getCookies() { return {} },
                fetch: async () => new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } }),
                close: async () => {}
            }
        }
    })
    const response = await transport.request({ url: 'https://forum.example/sign' })
    assert.equal(response.status, 200)
    assert.equal(firstClosed, true)
    assert.equal(options[0].proxy, 'http://proxy.example:7890')
    assert.equal('proxy' in options[1], false)
    assert.equal(transport.connectionLabel(), '浏览器直连（代理不可用）')
    transport.close()
})

test('browser transport rejects cross-origin requests before creating a native session', async () => {
    let created = false
    const transport = new BrowserHttpTransport({ origin: 'https://forum.example', sessionFactory: async () => { created = true } })
    await assert.rejects(() => transport.request({ url: 'https://attacker.example/' }), { code: 'REQUEST_INVALID' })
    assert.equal(created, false)
})
