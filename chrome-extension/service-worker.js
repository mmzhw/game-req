/* global chrome */

import { CHANNEL, PROTOCOL_VERSION, REQUEST_TYPE, resultEnvelope, validCredentialRequest } from './protocol.js'
import { readCredential, safeCredentialError } from './providers.js'
import { getAllowedOrigins, syncBridgeRegistration } from './registration.js'

chrome.runtime.onInstalled.addListener(() => {
    void syncBridgeRegistration()
})

chrome.runtime.onStartup.addListener(() => {
    void syncBridgeRegistration()
})

async function senderAllowed(sender) {
    if (!sender.tab || typeof sender.tab.url !== 'string') return false
    let page
    try {
        page = new URL(sender.tab.url)
    } catch {
        return false
    }
    if (!page.pathname.endsWith('/checkin-credential.html')) return false
    return (await getAllowedOrigins()).includes(page.origin)
}

const browserApi = {
    getCookies: (details) => chrome.cookies.getAll(details),
    getTabs: (query) => chrome.tabs.query(query),
    async readBbxyToken(tabId) {
        const results = await chrome.scripting.executeScript({
            target: { tabId },
            world: 'MAIN',
            func: () => window.localStorage.getItem('authorization') || window.sessionStorage.getItem('authorization') || ''
        })
        return results && results[0] ? results[0].result : ''
    }
}

async function handleMessage(message, sender) {
    if (!validCredentialRequest(message) || message.channel !== CHANNEL || message.version !== PROTOCOL_VERSION || message.type !== REQUEST_TYPE) {
        return null
    }
    if (!await senderAllowed(sender)) {
        return resultEnvelope(message, { ok: false, error: { code: 'ORIGIN_DENIED', message: '当前游戏工具箱页面未获得插件授权' } })
    }
    try {
        const credential = await readCredential(message.provider, browserApi)
        return resultEnvelope(message, { ok: true, credential })
    } catch (error) {
        return resultEnvelope(message, { ok: false, error: safeCredentialError(error) })
    }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.channel !== CHANNEL) return false
    void handleMessage(message, sender).then((response) => sendResponse(response))
    return true
})
