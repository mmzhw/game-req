import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

const manifest = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'))

function collectStrings(value, result = []) {
    if (typeof value === 'string') result.push(value)
    else if (Array.isArray(value)) value.forEach((item) => collectStrings(item, result))
    else if (value && typeof value === 'object') Object.values(value).forEach((item) => collectStrings(item, result))
    return result
}

test('uses Manifest V3 with fixed target hosts and no all-urls host permission', () => {
    assert.equal(manifest.manifest_version, 3)
    assert.equal(manifest.version, '1.1.1')
    assert.equal(manifest.background.type, 'module')
    assert.ok(manifest.permissions.includes('cookies'))
    assert.ok(manifest.permissions.includes('scripting'))
    assert.ok(!manifest.host_permissions.includes('<all_urls>'))
    assert.deepEqual(manifest.host_permissions.sort(), [
        'https://*.baidu.com/*',
        'https://bbxy.buzz/*',
        'https://kuku.baidu.com/*',
        'https://laowang.vip/*',
        'https://www.vrwanba.com/*',
        'https://www.wnflb2023.com/*',
        'https://xsijishe.net/*'
    ])
})

test('references only packaged extension entry files', () => {
    for (const file of [manifest.background.service_worker, manifest.action.default_popup, 'bridge.js']) {
        assert.equal(existsSync(new URL('./' + file, import.meta.url)), true, file)
    }
    assert.deepEqual(collectStrings(manifest).filter((value) => /^https?:\/\/.*\.(?:js|css)(?:[?#].*)?$/i.test(value)), [])
})

test('BBXY reads only the fixed authorization storage key', () => {
    const worker = readFileSync(new URL('./service-worker.js', import.meta.url), 'utf8')
    assert.match(worker, /localStorage\.getItem\('authorization'\)\s*\|\|\s*window\.sessionStorage\.getItem\('authorization'\)/)
    assert.doesNotMatch(worker, /Object\.(?:keys|entries)\(window\.(?:localStorage|sessionStorage)\)/)
})
