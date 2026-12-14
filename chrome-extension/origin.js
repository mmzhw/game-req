export function normalizeOrigin(value) {
    const url = new URL(String(value || ''))
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.origin === 'null') {
        throw new Error('只支持 HTTP 或 HTTPS 页面')
    }
    return url.origin
}

export function permissionPattern(value) {
    const url = new URL(normalizeOrigin(value))
    return url.protocol + '//' + url.hostname + '/*'
}
