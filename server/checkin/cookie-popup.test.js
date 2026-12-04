import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const script = readFileSync(new URL('../../src/checkin-cookie.js', import.meta.url), 'utf8')
const origin = 'https://checkin.example.test'
const site = 'https://provider.example.test'

function openPopup() {
    const attrs = new Map()
    const handlers = new Map()
    const replies = []
    let confirmations = 0
    let clickHandler
    const request = {
        disabled: true,
        setAttribute: (key, value) => attrs.set(key, value),
        removeAttribute: (key) => attrs.delete(key),
        addEventListener: (_, handler) => { clickHandler = handler }
    }
    const status = { textContent: '' }
    const opener = { postMessage: (message, targetOrigin) => replies.push({ message, targetOrigin }) }
    const window = {
        location: { origin }, opener, addEventListener: (name, handler) => handlers.set(name, handler),
        setTimeout() {}, clearTimeout() {}, close() {}
    }
    const document = { querySelector: (selector) => ({ '#request': request, '#status': status, '#close': { addEventListener() {} } })[selector] }
    runInNewContext(script, { window, document, URL })
    function message(source, info, payload = {}, senderOrigin = origin) {
        handlers.get('message')({ source, origin: senderOrigin, data: { ...payload, info } })
    }
    let copies = 0
    return {
        request, status, replies, window, opener, message,
        get confirmations() { return confirmations },
        inject() {
            copies++
            message(window, 'get-cookieModReady')
        },
        click(isTrusted = true) {
            if (request.disabled) return
            let stopped = false
            clickHandler({ isTrusted, stopPropagation: () => { stopped = true } })
            if (!stopped && attrs.get('data-toggle') === 'get-cookie') confirmations += copies
        }
    }
}

test('the popup sends one request after explicit click and forwards one local result', () => {
    const popup = openPopup()
    assert.equal(popup.replies[0].message.info, 'checkin-cookie-ready')
    assert.equal(popup.replies[0].targetOrigin, origin)
    popup.inject()
    assert.equal(popup.request.disabled, true)
    popup.message(popup.opener, 'checkin-cookie-site', { site }, 'https://unrelated.example.test')
    assert.equal(popup.request.disabled, true)
    popup.message(popup.opener, 'checkin-cookie-site', { site })
    assert.equal(popup.request.disabled, false)
    popup.message(popup.window, 'cookieRaw', { data: { sample: 'early' } })
    popup.click(false)
    assert.equal(popup.confirmations, 0)
    assert.equal(popup.replies.length, 1)
    popup.click()
    popup.click()
    assert.equal(popup.confirmations, 1)
    popup.message(popup.opener, 'cookieRaw', { data: { sample: 'wrong-source' } })
    popup.message(popup.window, 'cookieRaw', { data: { sample: 'synthetic' } })
    popup.message(popup.window, 'cookieRaw', { data: { sample: 'duplicate' } })
    assert.equal(popup.replies.length, 2)
    assert.equal(popup.replies[1].targetOrigin, origin)
    assert.equal(popup.replies[1].message.data.sample, 'synthetic')
})

test('the popup disarms the request when the extension announces a second injection', () => {
    const popup = openPopup()
    popup.message(popup.opener, 'checkin-cookie-site', { site })
    popup.inject()
    assert.equal(popup.request.disabled, false)
    popup.inject()
    popup.click()
    assert.equal(popup.request.disabled, true)
    assert.equal(popup.confirmations, 0)
    assert.match(popup.status.textContent, /扩展重复加载/)
})
