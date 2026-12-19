/* global setImmediate */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const script = readFileSync(new URL('./bridge.js', import.meta.url), 'utf8')
const origin = 'https://tools.example.test'

async function loadBridge({ pathname = '/checkin-credential.html', marker = true } = {}) {
    const posts = []
    const messages = []
    let clickHandler
    class Element {
        constructor(attrs) {
            this.attrs = attrs
            this.disabled = false
        }
        closest(selector) {
            return selector === '[data-game-req-action="credential.request"]' ? this : null
        }
        getAttribute(name) {
            return this.attrs[name] || null
        }
    }
    const document = {
        querySelector: () => marker ? { getAttribute: () => '1' } : null,
        addEventListener: (name, handler) => {
            if (name === 'click') clickHandler = handler
        }
    }
    const window = {
        location: { origin, pathname },
        postMessage: (message, targetOrigin) => posts.push({ message, targetOrigin })
    }
    const chrome = {
        storage: { local: { get: async () => ({ allowedOrigins: [origin] }) } },
        runtime: {
            sendMessage: async (message) => {
                messages.push(message)
                return { ...message, type: 'credential.result', ok: true, credential: { kind: 'token', value: 'test-token-value-with-at-least-twenty' } }
            }
        }
    }
    runInNewContext(script, { window, document, chrome, Element, Set })
    await new Promise((resolve) => setImmediate(resolve))
    return {
        posts,
        messages,
        click: async ({ trusted = true, provider = 'bbxy', requestId = '12345678-1234-4234-8234-123456789abc' } = {}) => {
            if (!clickHandler) return
            await clickHandler({
                isTrusted: trusted,
                target: new Element({
                    'data-request-id': requestId,
                    'data-provider': provider
                })
            })
        }
    }
}

test('runs only on the marked credential helper page', async () => {
    const wrongPath = await loadBridge({ pathname: '/index.html' })
    const missingMarker = await loadBridge({ marker: false })
    assert.deepEqual(wrongPath.posts, [])
    assert.deepEqual(missingMarker.posts, [])
})

test('requires one trusted click for one supported provider request', async () => {
    const bridge = await loadBridge()
    assert.equal(bridge.posts[0].message.type, 'extension.ready')
    assert.equal(bridge.posts[0].message.version, 2)
    assert.ok(bridge.posts[0].message.providers.includes('laowang'))
    assert.equal(bridge.posts[0].targetOrigin, origin)

    await bridge.click({ trusted: false })
    await bridge.click({ provider: '__proto__', requestId: 'unsupported-provider-request-0001' })
    assert.equal(bridge.messages.length, 0)
    assert.equal(bridge.posts[1].message.type, 'extension.result')
    assert.equal(bridge.posts[1].message.response.error.code, 'UNKNOWN_PROVIDER')

    await bridge.click()
    await bridge.click()
    assert.equal(bridge.messages.length, 1)
    assert.equal(bridge.messages[0].provider, 'bbxy')
    assert.equal(bridge.messages[0].version, 2)
    assert.equal(bridge.posts[2].message.type, 'extension.result')
})
