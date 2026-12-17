const COOKIE_NAME = /^[!#$%&'*+\-.^_\x60|~0-9A-Za-z]+$/
const COOKIE_VALUE = /^[\x20-\x3A\x3C-\x7E]*$/

export const PROVIDERS = Object.freeze({
    laowang: {
        kind: 'cookie',
        url: 'https://laowang.vip/plugin.php?id=k_misign:sign'
    },
    fnat: {
        kind: 'manual'
    },
    kuku: {
        kind: 'cookie',
        url: 'https://kuku.baidu.com/',
        cookieNames: ['BDUSS', 'BDUSS_BFESS', 'STOKEN', 'BAIDUID', 'BAIDUID_BFESS', 'BIDUPSID', 'PSTM']
    },
    xsijishe: {
        kind: 'cookie',
        url: 'https://xsijishe.net/k_misign-sign.html'
    },
    wnflb: {
        kind: 'cookie',
        url: 'https://www.wnflb2023.com/plugin.php?id=fx_checkin:list'
    },
    vrmoo: {
        kind: 'manual'
    },
    bbxy: {
        kind: 'token',
        tabUrl: 'https://bbxy.buzz/*'
    },
    vrwanba: {
        kind: 'cookie',
        url: 'https://www.vrwanba.com/'
    }
})

export class CredentialError extends Error {
    constructor(code, message) {
        super(message)
        this.code = code
    }
}

function credentialError(code, message) {
    return new CredentialError(code, message)
}

export function normalizeCookieEntries(cookies) {
    if (!Array.isArray(cookies)) throw credentialError('BROWSER_API_FAILED', '浏览器没有返回有效 Cookie')
    const entries = []
    const names = new Set()
    for (const item of cookies) {
        const name = item && item.name
        const value = item && item.value
        if (typeof name !== 'string' || typeof value !== 'string' || !COOKIE_NAME.test(name) || !COOKIE_VALUE.test(value)) {
            throw credentialError('CREDENTIAL_INVALID', '浏览器返回的 Cookie 格式不正确')
        }
        if (names.has(name)) continue
        names.add(name)
        entries.push({ name, value })
    }
    const header = entries.map((item) => item.name + '=' + item.value).join('; ')
    if (!entries.length || entries.length > 80 || header.length > 32000) {
        throw credentialError('CREDENTIAL_INVALID', '浏览器返回的 Cookie 数量或长度不正确')
    }
    return entries
}

export function validateCookieCredential(provider, entries) {
    const values = Object.fromEntries(entries.map((item) => [item.name, item.value]))
    const present = (name) => typeof values[name] === 'string' && values[name].length > 0
    let valid = false
    if (provider === 'laowang') valid = present('X9wU_2132_auth') && present('X9wU_2132_saltkey')
    else if (provider === 'kuku') valid = present('BDUSS') || present('BDUSS_BFESS')
    else if (provider === 'xsijishe') valid = present('SgL6_2132_auth') && present('SgL6_2132_saltkey')
    else if (provider === 'wnflb') valid = Object.keys(values).some((name) => name.endsWith('_auth') && present(name) && present(name.slice(0, -5) + '_saltkey'))
    else if (provider === 'vrwanba') valid = Object.keys(values).some((name) => name.startsWith('wordpress_logged_in_') && present(name))
    if (!valid) {
        const message = provider === 'kuku'
            ? '未读取到百度主域登录 Cookie。请确认已登录库库，并重新加载插件以授予 baidu.com 访问权限'
            : '未获取到该站点的完整登录 Cookie'
        throw credentialError('CREDENTIAL_MISSING', message)
    }
    return entries
}

export function validateBbxyToken(value) {
    if (typeof value !== 'string' || value.length < 20 || value.length > 8192 || /\s/.test(value)) {
        throw credentialError('CREDENTIAL_INVALID', '百变小樱登录 Token 格式不正确')
    }
    return value
}

export async function readCredential(provider, api) {
    if (!Object.hasOwn(PROVIDERS, provider)) throw credentialError('UNKNOWN_PROVIDER', '不支持该签到站点')
    const definition = PROVIDERS[provider]
    if (definition.kind === 'manual') throw credentialError('MANUAL_ONLY', '该站点需要手工填写账号密码')
    if (definition.kind === 'cookie') {
        let cookies
        try {
            cookies = await api.getCookies({ url: definition.url })
        } catch {
            throw credentialError('BROWSER_API_FAILED', '浏览器未允许读取该站点 Cookie')
        }
        const entries = normalizeCookieEntries(cookies)
        const selected = Array.isArray(definition.cookieNames) ? entries.filter((item) => definition.cookieNames.includes(item.name)) : entries
        validateCookieCredential(provider, selected)
        return { kind: 'cookie', entries: selected }
    }
    if (definition.kind !== 'token') throw credentialError('UNKNOWN_PROVIDER', '不支持该签到站点')

    let tabs
    try {
        tabs = await api.getTabs({ url: definition.tabUrl })
    } catch {
        throw credentialError('BROWSER_API_FAILED', '浏览器未允许访问百变小樱标签页')
    }
    if (!Array.isArray(tabs) || !tabs.length) {
        throw credentialError('TARGET_TAB_MISSING', '请先在浏览器中打开并登录百变小樱')
    }
    const ordered = [...tabs].sort((left, right) => Number(right.active) - Number(left.active) || Number(right.lastAccessed || 0) - Number(left.lastAccessed || 0))
    const tokens = new Set()
    for (const tab of ordered) {
        if (!Number.isInteger(tab.id)) continue
        try {
            const token = await api.readBbxyToken(tab.id)
            if (token) tokens.add(validateBbxyToken(token))
        } catch (error) {
            if (error instanceof CredentialError) throw error
        }
    }
    if (!tokens.size) throw credentialError('CREDENTIAL_MISSING', '百变小樱标签页中没有有效登录 Token')
    if (tokens.size > 1) throw credentialError('CREDENTIAL_CONFLICT', '检测到多个不同的百变小樱登录 Token，请只保留需要使用的登录标签页')
    return { kind: 'token', value: [...tokens][0] }
}

export function safeCredentialError(error) {
    if (error instanceof CredentialError) return { code: error.code, message: error.message }
    return { code: 'INTERNAL', message: '插件读取登录凭据失败' }
}
