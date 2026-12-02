import test from 'node:test'
import assert from 'node:assert/strict'
import { PycurlHttpTransport } from './pycurl-http.js'

test('PycURL transport preserves same-origin headers, proxy and bounded response data', async () => {
    let payload
    const client = new PycurlHttpTransport({
        origin: 'https://xsijishe.net',
        proxy: 'http://proxy.example:7890',
        runner: async (value) => {
            payload = value
            return {
                status: 403,
                headers: { 'content-type': 'text/html; charset=UTF-8', server: 'cloudflare', 'set-cookie': ['renewed=session'] },
                bodyBase64: Buffer.from('<title>Just a moment...</title>').toString('base64')
            }
        }
    })
    const response = await client.request({
        url: 'https://xsijishe.net/k_misign-sign.html',
        method: 'GET',
        headers: { 'User-Agent': 'HeadlessChrome/144', Cookie: 'auth=secret' },
        timeout: 30000,
        maxContentLength: 2 * 1024 * 1024
    })
    assert.equal(payload.proxy, 'http://proxy.example:7890')
    assert.equal(payload.headers.Cookie, 'auth=secret')
    assert.equal(payload.headers['User-Agent'], 'HeadlessChrome/144')
    assert.equal(response.status, 403)
    assert.equal(response.headers['set-cookie'][0], 'renewed=session')
    assert.match(response.data, /Just a moment/)
    client.close()
    await assert.rejects(() => client.request({ url: 'https://xsijishe.net/' }), { code: 'TRANSPORT_CLOSED' })
})

test('PycURL transport rejects cross-origin requests before invoking Python', async () => {
    let calls = 0
    const client = new PycurlHttpTransport({ origin: 'https://xsijishe.net', runner: async () => { calls += 1 } })
    await assert.rejects(() => client.request({ url: 'https://attacker.example/' }), { code: 'REQUEST_INVALID' })
    assert.equal(calls, 0)
})
