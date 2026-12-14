/* global chrome */

import { normalizeOrigin, permissionPattern } from './origin.js'
import { getAllowedOrigins, setAllowedOrigins, syncBridgeRegistration } from './registration.js'

const currentOrigin = document.querySelector('#current-origin')
const currentStatus = document.querySelector('#current-status')
const authorize = document.querySelector('#authorize')
const originList = document.querySelector('#origin-list')
const empty = document.querySelector('#empty')
document.querySelector('#version').textContent = 'v' + chrome.runtime.getManifest().version

let activeTab = null
let activeOrigin = ''
let activeIsGameReq = false
let origins = []

function status(message) {
    currentStatus.textContent = message
}

async function pageMarker(tabId) {
    try {
        const results = await chrome.scripting.executeScript({
            target: { tabId },
            func: () => document.querySelector('meta[name="game-req-checkin-extension"]')?.getAttribute('content') === '1'
        })
        return results && results[0] && results[0].result === true
    } catch {
        return false
    }
}

function renderOrigins() {
    originList.replaceChildren()
    empty.hidden = origins.length > 0
    for (const origin of origins) {
        const item = document.createElement('li')
        const label = document.createElement('span')
        const remove = document.createElement('button')
        label.textContent = origin
        remove.type = 'button'
        remove.textContent = '移除'
        remove.addEventListener('click', () => void removeOrigin(origin))
        item.append(label, remove)
        originList.append(item)
    }
}

async function removeOrigin(origin) {
    const oldPattern = permissionPattern(origin)
    const previous = origins
    const next = origins.filter((item) => item !== origin)
    try {
        origins = await setAllowedOrigins(next)
        await syncBridgeRegistration(origins)
    } catch {
        origins = await setAllowedOrigins(previous).catch(() => previous)
        await syncBridgeRegistration(origins).catch(() => {})
        status('移除授权失败，原授权已保留')
        return
    }
    if (!origins.some((item) => permissionPattern(item) === oldPattern)) {
        await chrome.permissions.remove({ origins: [oldPattern] }).catch(() => false)
    }
    renderOrigins()
    await renderCurrent()
}

async function renderCurrent() {
    currentOrigin.textContent = activeOrigin || '当前标签页不支持授权'
    if (!activeOrigin) {
        authorize.disabled = true
        status('请打开游戏工具箱页面后再点击插件图标')
        return
    }
    if (!activeIsGameReq) {
        authorize.disabled = true
        status('当前页面不是游戏工具箱')
        return
    }
    const allowed = origins.includes(activeOrigin)
    authorize.disabled = allowed
    authorize.textContent = allowed ? '当前页面已授权' : '授权当前页面'
    status(allowed ? '可以返回签到配置获取登录凭据' : '授权后插件只响应这个游戏工具箱来源')
}

authorize.addEventListener('click', async () => {
    if (!activeTab || !activeOrigin || !activeIsGameReq) return
    authorize.disabled = true
    status('正在请求浏览器授权…')
    const granted = await chrome.permissions.request({ origins: [permissionPattern(activeOrigin)] }).catch(() => false)
    if (!granted) {
        status('未获得页面访问权限')
        authorize.disabled = false
        return
    }
    const previous = origins
    try {
        origins = await setAllowedOrigins([...origins, activeOrigin])
        await syncBridgeRegistration(origins)
    } catch {
        origins = await setAllowedOrigins(previous).catch(() => previous)
        await syncBridgeRegistration(origins).catch(() => {})
        if (!previous.some((item) => permissionPattern(item) === permissionPattern(activeOrigin))) {
            await chrome.permissions.remove({ origins: [permissionPattern(activeOrigin)] }).catch(() => false)
        }
        status('插件注册当前页面失败，请重新授权')
        authorize.disabled = false
        return
    }
    await chrome.scripting.executeScript({ target: { tabId: activeTab.id }, files: ['bridge.js'] }).catch(() => null)
    renderOrigins()
    await renderCurrent()
})

async function init() {
    origins = await getAllowedOrigins()
    renderOrigins()
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
    activeTab = tabs[0] || null
    if (activeTab && Number.isInteger(activeTab.id) && typeof activeTab.url === 'string') {
        try {
            activeOrigin = normalizeOrigin(activeTab.url)
            activeIsGameReq = await pageMarker(activeTab.id)
        } catch {
            activeOrigin = ''
        }
    }
    await renderCurrent()
}

void init()
