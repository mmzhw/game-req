/* global chrome */

(() => {
    const CHANNEL = 'game-req-checkin-credential'
    const VERSION = 2
    const ACTION = 'credential.request'
    const READY = 'extension.ready'
    const RESULT = 'extension.result'
    const ORIGINS_KEY = 'allowedOrigins'
    const PROVIDERS = new Set(['laowang', 'kuku', 'xsijishe', 'wnflb', 'bbxy', 'vrwanba'])

    async function start() {
        if (!window.location.pathname.endsWith('/checkin-credential.html')) return
        if (document.querySelector('meta[name="game-req-checkin-extension"]')?.getAttribute('content') !== '1') return
        const stored = await chrome.storage.local.get(ORIGINS_KEY)
        const origins = Array.isArray(stored[ORIGINS_KEY]) ? stored[ORIGINS_KEY] : []
        if (!origins.includes(window.location.origin) || window.__gameReqCredentialBridge) return
        window.__gameReqCredentialBridge = true
        const handled = new Set()

        window.postMessage({ channel: CHANNEL, version: VERSION, type: READY, providers: [...PROVIDERS] }, window.location.origin)
        document.addEventListener('click', async (event) => {
            const target = event.target instanceof Element ? event.target.closest('[data-game-req-action="credential.request"]') : null
            if (!event.isTrusted || !target || target.disabled) return
            const requestId = target.getAttribute('data-request-id') || ''
            const provider = target.getAttribute('data-provider') || ''
            if (!/^[A-Za-z0-9_-]{16,80}$/.test(requestId) || handled.has(requestId)) return
            handled.add(requestId)
            let response
            if (!PROVIDERS.has(provider)) {
                response = {
                    channel: CHANNEL,
                    version: VERSION,
                    type: 'credential.result',
                    requestId,
                    provider,
                    ok: false,
                    error: { code: 'UNKNOWN_PROVIDER', message: '当前插件版本不支持该签到站点' }
                }
            } else {
                try {
                    response = await chrome.runtime.sendMessage({ channel: CHANNEL, version: VERSION, type: ACTION, requestId, provider })
                } catch {
                    response = {
                        channel: CHANNEL,
                        version: VERSION,
                        type: 'credential.result',
                        requestId,
                        provider,
                        ok: false,
                        error: { code: 'EXTENSION_UNAVAILABLE', message: '插件后台暂时不可用' }
                    }
                }
            }
            window.postMessage({ channel: CHANNEL, version: VERSION, type: RESULT, response }, window.location.origin)
        }, true)
    }

    void start()
})()
