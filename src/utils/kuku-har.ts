function isKukuRequest(url: unknown) {
    if (typeof url !== 'string') return false
    try {
        const target = new URL(url)
        return target.protocol === 'https:' && target.origin === 'https://kuku.baidu.com'
    } catch {
        return false
    }
}

export function parseKukuHar(text: string): string {
    let entries: unknown
    try {
        entries = JSON.parse(text.replace(/^\uFEFF/, ''))?.log?.entries
    } catch {
        throw new Error('无法解析 HAR 文件，请重新导出')
    }
    if (!Array.isArray(entries)) throw new Error('HAR 文件缺少请求记录')

    let bduss = ''
    function collect(value: unknown) {
        if (typeof value !== 'string' || !/^[A-Za-z0-9._~%+=/-]{1,4096}$/.test(value)) {
            throw new Error('HAR 中的 BDUSS 格式不正确，请重新导出')
        }
        if (bduss && bduss !== value) throw new Error('HAR 中有多个不同的 BDUSS，请只导出同一账号的一次请求')
        bduss = value
    }

    for (const entry of entries) {
        const request = entry?.request
        if (!isKukuRequest(request?.url)) continue
        for (const cookie of Array.isArray(request.cookies) ? request.cookies : []) {
            if (cookie?.name === 'BDUSS') collect(cookie.value)
        }
        for (const header of Array.isArray(request.headers) ? request.headers : []) {
            if (typeof header?.name !== 'string' || header.name.toLowerCase() !== 'cookie' || typeof header.value !== 'string') continue
            for (const part of header.value.split(';')) {
                const match = part.match(/^[ \t]*BDUSS[ \t]*=[ \t]*(.*)$/s)
                if (match) collect(match[1].replace(/[ \t]+$/, ''))
            }
        }
    }
    if (!bduss) throw new Error('HAR 中找不到 kuku.baidu.com 的 BDUSS，请导出已登录的请求')
    return 'BDUSS=' + bduss
}
