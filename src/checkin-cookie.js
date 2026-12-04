const origin = window.location.origin
const opener = window.opener
const request = document.querySelector('#request')
const status = document.querySelector('#status')
let site
let readyCount = 0
let requested = false
let settled = false
let timeout

function update() {
    if (settled || requested) return
    if (readyCount > 1) {
        request.disabled = true
        request.removeAttribute('data-toggle')
        status.textContent = '检测到扩展重复加载，已阻止重复弹窗。请关闭此窗口后重试，或返回配置页手动粘贴。'
    } else if (site && readyCount === 1) {
        request.setAttribute('data-toggle', 'get-cookie')
        request.setAttribute('data-site', site)
        request.setAttribute('data-name', 'cookie')
        request.disabled = false
        status.textContent = '站点：' + site
    }
}

window.addEventListener('message', (event) => {
    if (event.origin !== origin || !opener || !event.data || settled) return
    if (event.source === opener && event.data.info === 'checkin-cookie-site' && !site) {
        if (typeof event.data.site !== 'string' || !URL.canParse(event.data.site) || new URL(event.data.site).protocol !== 'https:') return
        site = event.data.site
        update()
    } else if (event.source === window && event.data.info === 'get-cookieModReady') {
        readyCount++
        update()
    } else if (event.source === window && event.data.info === 'cookieRaw' && requested) {
        settled = true
        window.clearTimeout(timeout)
        opener.postMessage({ info: 'checkin-cookie-result', data: event.data.data }, origin)
    }
})

request.addEventListener('click', (event) => {
    if (!event.isTrusted || readyCount !== 1 || !site || requested || settled) {
        event.stopPropagation()
        return
    }
    requested = true
    status.textContent = '请在扩展提示中确认。若已取消，可关闭此窗口后重试。'
    // Leave the opt-in attributes visible until this click reaches the extension's window listener.
    window.setTimeout(() => {
        request.disabled = true
        request.removeAttribute('data-toggle')
    }, 0)
    timeout = window.setTimeout(() => {
        settled = true
        status.textContent = '未收到扩展返回。请关闭此窗口后重试，或返回配置页手动粘贴。'
    }, 120000)
})

document.querySelector('#close').addEventListener('click', () => window.close())
if (opener) {
    opener.postMessage({ info: 'checkin-cookie-ready' }, origin)
    window.setTimeout(() => {
        if (readyCount === 0) status.textContent = '未检测到获取 Cookies 扩展。请检查扩展的匹配地址，或返回配置页手动粘贴。'
    }, 3000)
} else {
    status.textContent = '请从对应的签到配置页打开此窗口。'
}
