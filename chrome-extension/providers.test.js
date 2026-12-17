import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CredentialError, PROVIDERS, normalizeCookieEntries, readCredential, validateBbxyToken } from './providers.js'

test('declares all check-in providers and keeps password sites manual', () => {
    assert.deepEqual(Object.keys(PROVIDERS).sort(), ['bbxy', 'fnat', 'kuku', 'laowang', 'vrmoo', 'vrwanba', 'wnflb', 'xsijishe'])
    assert.equal(PROVIDERS.fnat.kind, 'manual')
    assert.equal(PROVIDERS.vrmoo.kind, 'manual')
    assert.equal(PROVIDERS.bbxy.kind, 'token')
})

test('reads and validates a fixed cookie provider URL', async () => {
    let requested
    const credential = await readCredential('xsijishe', {
        async getCookies(details) {
            requested = details
            return [
                { name: 'SgL6_2132_auth', value: 'auth-value' },
                { name: 'SgL6_2132_saltkey', value: 'salt-value' },
                { name: 'SgL6_2132_auth', value: 'lower-priority-duplicate' }
            ]
        }
    })
    assert.deepEqual(requested, { url: 'https://xsijishe.net/k_misign-sign.html' })
    assert.deepEqual(credential, {
        kind: 'cookie',
        entries: [
            { name: 'SgL6_2132_auth', value: 'auth-value' },
            { name: 'SgL6_2132_saltkey', value: 'salt-value' }
        ]
    })
})

for (const item of [
    {
        provider: 'kuku',
        url: 'https://kuku.baidu.com/',
        cookies: [{ name: 'BDUSS', value: 'baidu-session' }, { name: 'unrelated', value: 'discard-me' }],
        expected: [{ name: 'BDUSS', value: 'baidu-session' }]
    },
    {
        provider: 'laowang',
        url: 'https://laowang.vip/plugin.php?id=k_misign:sign',
        cookies: [{ name: 'X9wU_2132_auth', value: 'auth' }, { name: 'X9wU_2132_saltkey', value: 'salt' }]
    },
    {
        provider: 'wnflb',
        url: 'https://www.wnflb2023.com/plugin.php?id=fx_checkin:list',
        cookies: [{ name: 'forum_auth', value: 'auth' }, { name: 'forum_saltkey', value: 'salt' }]
    },
    {
        provider: 'vrwanba',
        url: 'https://www.vrwanba.com/',
        cookies: [{ name: 'wordpress_logged_in_test', value: 'auth' }]
    }
]) {
    test('uses the fixed target and required Cookie for ' + item.provider, async () => {
        let requested
        const credential = await readCredential(item.provider, {
            async getCookies(details) {
                requested = details
                return item.cookies
            }
        })
        assert.deepEqual(requested, { url: item.url })
        assert.deepEqual(credential, { kind: 'cookie', entries: item.expected || item.cookies })
    })
}

test('rejects incomplete cookies and manual providers', async () => {
    await assert.rejects(
        readCredential('kuku', { getCookies: async () => [{ name: 'BAIDUID', value: 'browser-id' }] }),
        (error) => error instanceof CredentialError && error.code === 'CREDENTIAL_MISSING' && /baidu\.com/.test(error.message) && !error.message.includes('browser-id')
    )
    await assert.rejects(
        readCredential('vrwanba', { getCookies: async () => [{ name: 'other', value: 'value' }] }),
        (error) => error instanceof CredentialError && error.code === 'CREDENTIAL_MISSING'
    )
    await assert.rejects(
        readCredential('fnat', {}),
        (error) => error instanceof CredentialError && error.code === 'MANUAL_ONLY'
    )
})

test('reads one unique BBXY token from logged-in tabs', async () => {
    const token = 'token-value-with-at-least-twenty-characters'
    const visited = []
    const credential = await readCredential('bbxy', {
        getTabs: async () => [{ id: 4, active: false, lastAccessed: 1 }, { id: 9, active: true, lastAccessed: 2 }],
        readBbxyToken: async (tabId) => {
            visited.push(tabId)
            return token
        }
    })
    assert.deepEqual(visited, [9, 4])
    assert.deepEqual(credential, { kind: 'token', value: token })
})

test('rejects missing, conflicting and malformed BBXY tokens without echoing them', async () => {
    await assert.rejects(
        readCredential('bbxy', { getTabs: async () => [] }),
        (error) => error.code === 'TARGET_TAB_MISSING'
    )
    const first = 'first-token-value-with-at-least-twenty'
    const second = 'second-token-value-with-at-least-twenty'
    await assert.rejects(
        readCredential('bbxy', {
            getTabs: async () => [{ id: 1 }, { id: 2 }],
            readBbxyToken: async (id) => id === 1 ? first : second
        }),
        (error) => error.code === 'CREDENTIAL_CONFLICT' && !error.message.includes(first) && !error.message.includes(second)
    )
    assert.throws(() => validateBbxyToken('contains whitespace and is invalid'), (error) => error.code === 'CREDENTIAL_INVALID')
})

test('rejects object prototype keys before invoking any browser API', async () => {
    for (const provider of ['__proto__', 'constructor', 'toString']) {
        let calls = 0
        await assert.rejects(
            readCredential(provider, {
                getCookies: async () => { calls++; return [] },
                getTabs: async () => { calls++; return [] },
                readBbxyToken: async () => { calls++; return '' }
            }),
            (error) => error instanceof CredentialError && error.code === 'UNKNOWN_PROVIDER'
        )
        assert.equal(calls, 0)
    }
})

test('normalizes Cookie API output without retaining duplicate names', () => {
    assert.deepEqual(normalizeCookieEntries([
        { name: 'a', value: '1' },
        { name: 'a', value: '2' },
        { name: 'b', value: '3' }
    ]), [
        { name: 'a', value: '1' },
        { name: 'b', value: '3' }
    ])
})
