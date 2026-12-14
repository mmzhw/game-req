const CHANNEL = 'game-req-checkin-credential'
const VERSION = 1
const origin = window.location.origin
const opener = window.opener
const request = document.querySelector('#request')
const status = document.querySelector('#status')
const providerKinds = new Map([
    ['laowang', 'cookie'],
    ['xsijishe', 'cookie'],
    ['wnflb', 'cookie'],
    ['bbxy', 'token'],
    ['vrwanba', 'cookie']
])
let config = null
let extensionReady = 0
let requested = false
let settled = false
let timeout

function requestId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID()
    const bytes = new Uint8Array(16)
    window.crypto.getRandomValues(bytes)
    return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')
}

function update() {
    if (settled || requested) return
    if (extensionReady > 1) {
        request.disabled = true
        request.removeAttribute('data-game-req-action')
        status.textContent = '检测到凭据助手重复加载，已阻止重复读取。请关闭此窗口后重试。'
    } else if (config && extensionReady === 1) {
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
    if (event.source !== window || message.channel !== CHANNEL || message.version !== VERSION) return
    if (message.type === 'extension.ready') {
        extensionReady++
        update()
        return
    }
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
        status.textContent = '未收到凭据助手返回。请确认插件已授权当前游戏工具箱页面。'
    }, 120000)
})

document.querySelector('#close').addEventListener('click', () => window.close())
if (opener) {
    opener.postMessage({ channel: CHANNEL, version: VERSION, type: 'helper.ready' }, origin)
    window.setTimeout(() => {
        if (extensionReady === 0) status.textContent = '未检测到签到凭据助手。请安装插件并授权当前游戏工具箱页面。'
    }, 3000)
} else {
    status.textContent = '请从对应的签到配置页打开此窗口。'
}
