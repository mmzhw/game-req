const CHANNEL = 'game-req-checkin-credential'
const VERSION = 2
const RESPONSE_TIMEOUT_MS = 15000
const origin = window.location.origin
const opener = window.opener
const request = document.querySelector('#request')
const status = document.querySelector('#status')
const providerKinds = new Map([
    ['laowang', 'cookie'],
    ['kuku', 'cookie'],
    ['xsijishe', 'cookie'],
    ['wnflb', 'cookie'],
    ['bbxy', 'token'],
    ['vrwanba', 'cookie']
])
let config = null
let extensionReady = 0
let extensionProviders = null
let incompatibleExtension = false
let requested = false
let settled = false
let timeout

function requestId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID()
    const bytes = new Uint8Array(16)
    window.crypto.getRandomValues(bytes)
    return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')
}

function disableRequest(message) {
    request.disabled = true
    request.removeAttribute('data-game-req-action')
    status.textContent = message
}

function update() {
    if (settled || requested) return
    if (incompatibleExtension) {
        disableRequest('签到凭据助手版本过旧。请在扩展管理页重新加载插件，关闭此窗口后重试。')
    } else if (extensionReady > 1) {
        disableRequest('检测到凭据助手重复加载，已阻止重复读取。请关闭此窗口后重试。')
    } else if (config && extensionReady === 1) {
        if (!extensionProviders?.has(config.provider)) {
            disableRequest('当前签到凭据助手不支持该站点。请更新或重新加载插件后重试。')
            return
        }
        request.setAttribute('data-game-req-action', 'credential.request')
        request.setAttribute('data-request-id', config.requestId)
        request.setAttribute('data-provider', config.provider)
        request.textContent = '获取' + (config.credentialKind === 'token' ? ' Token' : ' Cookie')
        request.disabled = false
        status.textContent = '站点：' + config.siteName
    }
}

window.addEventListener('message', (event) => {
    if (event.origin !== origin || !event.data || settled) return
    const message = event.data
    if (event.source === opener && message.channel === CHANNEL && message.version === VERSION && message.type === 'helper.configure' && !config) {
        if (providerKinds.get(message.provider) !== message.credentialKind || typeof message.siteName !== 'string' || !message.siteName.trim()) return
        config = {
            provider: message.provider,
            credentialKind: message.credentialKind,
            siteName: message.siteName.trim().slice(0, 40),
            requestId: requestId()
        }
        update()
        return
    }
    if (event.source !== window || message.channel !== CHANNEL) return
    if (message.type === 'extension.ready') {
        if (message.version !== VERSION || !Array.isArray(message.providers)) {
            incompatibleExtension = true
            update()
            return
        }
        extensionProviders = new Set(message.providers.filter((provider) => typeof provider === 'string'))
        extensionReady++
        update()
        return
    }
    if (message.version !== VERSION) return
    const response = message.response
    if (message.type !== 'extension.result' || !requested || !config || !response ||
        response.channel !== CHANNEL || response.version !== VERSION || response.type !== 'credential.result' ||
        response.requestId !== config.requestId || response.provider !== config.provider) return
    settled = true
    window.clearTimeout(timeout)
    request.disabled = true
    status.textContent = response.ok ? '已获取登录凭据，正在返回配置页。' : (response.error?.message || '获取登录凭据失败')
    opener.postMessage({ channel: CHANNEL, version: VERSION, type: 'helper.result', response }, origin)
})

request.addEventListener('click', (event) => {
    if (!event.isTrusted || extensionReady !== 1 || !config || requested || settled) {
        event.stopPropagation()
        return
    }
    requested = true
    status.textContent = '正在读取浏览器登录凭据…'
    window.setTimeout(() => {
        request.disabled = true
        request.removeAttribute('data-game-req-action')
    }, 0)
    timeout = window.setTimeout(() => {
        settled = true
        disableRequest('15 秒内未收到凭据助手返回。请在扩展管理页重新加载插件，关闭此窗口后重试。')
    }, RESPONSE_TIMEOUT_MS)
})

document.querySelector('#close').addEventListener('click', () => window.close())
if (opener) {
    opener.postMessage({ channel: CHANNEL, version: VERSION, type: 'helper.ready' }, origin)
    window.setTimeout(() => {
        if (extensionReady === 0 && !incompatibleExtension) status.textContent = '未检测到签到凭据助手。请安装插件并授权当前游戏工具箱页面。'
    }, 3000)
} else {
    status.textContent = '请从对应的签到配置页打开此窗口。'
}
