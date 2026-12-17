import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const script = readFileSync(new URL('../../src/checkin-credential.js', import.meta.url), 'utf8')
const origin = 'https://checkin.example.test'
const channel = 'game-req-checkin-credential'
const protocolVersion = 2

function openPopup() {
    const attrs = new Map()
    const handlers = new Map()
    const timers = new Map()
    const replies = []
    let timerId = 0
    let clickHandler
    const request = {
        disabled: true,
        textContent: '',
        setAttribute: (key, value) => attrs.set(key, value),
        removeAttribute: (key) => attrs.delete(key),
        addEventListener: (_, handler) => { clickHandler = handler }
    }
    const status = { textContent: '' }
    const opener = { postMessage: (message, targetOrigin) => replies.push({ message, targetOrigin }) }
    const window = {
        location: { origin },
        opener,
        crypto: {
            randomUUID: () => '12345678-1234-4234-8234-123456789abc',
            getRandomValues: (value) => value.fill(1)
        },
        addEventListener: (name, handler) => handlers.set(name, handler),
        setTimeout(handler, delay) {
            const id = ++timerId
            timers.set(id, { handler, delay })
            return id
        },
        clearTimeout: (id) => timers.delete(id),
        close() {}
    }
    const document = { querySelector: (selector) => ({ '#request': request, '#status': status, '#close': { addEventListener() {} } })[selector] }
    runInNewContext(script, { window, document, Uint8Array, Array, Set })
    function message(source, data, senderOrigin = origin) {
        handlers.get('message')({ source, origin: senderOrigin, data })
    }
    return {
        attrs,
        request,
        status,
        replies,
        window,
        opener,
        message,
        configure(provider = 'bbxy', credentialKind = 'token') {
            message(opener, { channel, version: protocolVersion, type: 'helper.configure', provider, credentialKind, siteName: '测试站点' })
        },
        inject(version = protocolVersion, providers = ['bbxy', 'kuku', 'laowang']) {
            message(window, { channel, version, type: 'extension.ready', providers })
        },
        click(isTrusted = true) {
            if (request.disabled) return
            clickHandler({ isTrusted, stopPropagation() {} })
        },
        runTimer(delay) {
            const entry = [...timers.entries()].find(([, timer]) => timer.delay === delay)
            if (!entry) return false
            timers.delete(entry[0])
            entry[1].handler()
            return true
        },
        result(response) {
            message(window, { channel, version: protocolVersion, type: 'extension.result', response })
        }
    }
}

test('the credential popup requires configuration and one trusted extension click', () => {
    const popup = openPopup()
    assert.equal(popup.replies[0].message.type, 'helper.ready')
    assert.equal(popup.replies[0].targetOrigin, origin)
    popup.inject()
    assert.equal(popup.request.disabled, true)
    popup.message(popup.opener, { channel, version: protocolVersion, type: 'helper.configure', provider: 'bbxy', credentialKind: 'token', siteName: 'wrong origin' }, 'https://unrelated.example.test')
    assert.equal(popup.request.disabled, true)
    popup.configure()
    assert.equal(popup.request.disabled, false)
    assert.equal(popup.attrs.get('data-game-req-action'), 'credential.request')
    assert.equal(popup.attrs.get('data-provider'), 'bbxy')
    popup.click(false)
    assert.equal(popup.status.textContent, '站点：测试站点')
    popup.click()
    assert.match(popup.status.textContent, /正在读取/)
})

test('the credential popup forwards only the matching provider and request id', () => {
    const popup = openPopup()
    popup.configure()
    popup.inject()
    popup.click()
    const requestId = popup.attrs.get('data-request-id')
    const result = {
        channel,
        version: protocolVersion,
        type: 'credential.result',
        requestId,
        provider: 'bbxy',
        ok: true,
        credential: { kind: 'token', value: 'test-token-value-with-at-least-twenty' }
    }
    popup.result({ ...result, requestId: 'wrong-request-id-0000' })
    popup.result({ ...result, provider: 'laowang' })
    popup.message(popup.opener, { channel, version: protocolVersion, type: 'extension.result', response: result })
    assert.equal(popup.replies.length, 1)
    popup.result(result)
    popup.result(result)
    assert.equal(popup.replies.length, 2)
    assert.equal(popup.replies[1].message.type, 'helper.result')
    assert.equal(popup.replies[1].message.response.credential.kind, 'token')
})

test('the credential popup blocks duplicate extension bridges', () => {
    const popup = openPopup()
    popup.configure('laowang', 'cookie')
    popup.inject()
    assert.equal(popup.request.disabled, false)
    popup.inject()
    popup.click()
    assert.equal(popup.request.disabled, true)
    assert.match(popup.status.textContent, /重复加载/)
})

test('the credential popup rejects outdated and unsupported extension bridges', () => {
    const outdated = openPopup()
    outdated.configure('kuku', 'cookie')
    outdated.inject(1, ['laowang'])
    assert.equal(outdated.request.disabled, true)
    assert.match(outdated.status.textContent, /版本过旧/)

    const unsupported = openPopup()
    unsupported.configure('kuku', 'cookie')
    unsupported.inject(protocolVersion, ['laowang'])
    assert.equal(unsupported.request.disabled, true)
    assert.match(unsupported.status.textContent, /不支持该站点/)
})

test('the credential popup reports an unresponsive extension after fifteen seconds', () => {
    const popup = openPopup()
    popup.configure('kuku', 'cookie')
    popup.inject()
    popup.click()
    assert.equal(popup.runTimer(15000), true)
    assert.equal(popup.request.disabled, true)
    assert.match(popup.status.textContent, /15 秒内未收到/)
    assert.match(popup.status.textContent, /重新加载插件/)
})
