import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const view = readFileSync(new URL('../../src/views/CheckinConfig.vue', import.meta.url), 'utf8')
const helper = readFileSync(new URL('../../src/checkin-credential.js', import.meta.url), 'utf8')
const bridge = readFileSync(new URL('../../chrome-extension/bridge.js', import.meta.url), 'utf8')
const protocol = readFileSync(new URL('../../chrome-extension/protocol.js', import.meta.url), 'utf8')

function providerDefinition(provider) {
    return view.match(new RegExp('^\\s*' + provider + ': \\{.*$', 'm'))?.[0] || ''
}

test('front end and helper use one credential kind per provider', () => {
    for (const provider of ['laowang', 'kuku', 'xsijishe', 'wnflb', 'vrwanba']) {
        assert.match(providerDefinition(provider), /browserCredential: 'cookie'/, provider)
        assert.match(helper, new RegExp(`\\['${provider}', 'cookie'\\]`), provider)
    }
    assert.match(providerDefinition('bbxy'), /passwordOnly: true.*browserCredential: 'token'/)
    assert.match(helper, /\['bbxy', 'token'\]/)
    for (const provider of ['fnat', 'vrmoo']) {
        assert.doesNotMatch(providerDefinition(provider), /browserCredential:/, provider)
    }
})

test('browser credentials only fill their matching form field', () => {
    assert.match(view, /if \(credential\.kind === 'token'\)[\s\S]*?form\.password = credential\.value/)
    assert.match(view, /const cookie = pairs\.join\('; '\)[\s\S]*?form\.cookie = cookie/)
    assert.match(view, /请点击保存配置/)
})

test('credential protocol versions stay aligned and advertise provider capabilities', () => {
    assert.match(view, /CREDENTIAL_VERSION = 2/)
    assert.match(helper, /const VERSION = 2/)
    assert.match(bridge, /const VERSION = 2/)
    assert.match(protocol, /PROTOCOL_VERSION = 2/)
    assert.match(bridge, /providers: \[\.\.\.PROVIDERS\]/)
    assert.match(helper, /extensionProviders\?\.has\(config\.provider\)/)
})

test('legacy third-party credential protocol is absent from runtime files', () => {
    const runtime = [view, helper, bridge].join('\n')
    assert.doesNotMatch(runtime, /get-cookie|cookieRaw|checkin-cookie/)
})
