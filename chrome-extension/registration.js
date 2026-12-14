/* global chrome */

import { normalizeOrigin, permissionPattern } from './origin.js'

export const ORIGINS_KEY = 'allowedOrigins'
const SCRIPT_ID = 'game_req_checkin_credential_bridge'

export async function getAllowedOrigins() {
    const stored = await chrome.storage.local.get(ORIGINS_KEY)
    const values = Array.isArray(stored[ORIGINS_KEY]) ? stored[ORIGINS_KEY] : []
    const origins = []
    for (const value of values) {
        try {
            const origin = normalizeOrigin(value)
            if (!origins.includes(origin)) origins.push(origin)
        } catch {
            // Ignore invalid values left by older extension versions.
        }
    }
    return origins.sort()
}

export async function setAllowedOrigins(values) {
    const origins = []
    for (const value of values) {
        const origin = normalizeOrigin(value)
        if (!origins.includes(origin)) origins.push(origin)
    }
    origins.sort()
    await chrome.storage.local.set({ [ORIGINS_KEY]: origins })
    return origins
}

export async function syncBridgeRegistration(origins = null) {
    const values = origins || await getAllowedOrigins()
    const previous = await chrome.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID] }).catch(() => [])
    await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] }).catch(() => {})
    const matches = [...new Set(values.map(permissionPattern))]
    if (!matches.length) return
    try {
        await chrome.scripting.registerContentScripts([{
            id: SCRIPT_ID,
            matches,
            js: ['bridge.js'],
            runAt: 'document_idle',
            persistAcrossSessions: true
        }])
    } catch (error) {
        if (previous.length) await chrome.scripting.registerContentScripts(previous).catch(() => {})
        throw error
    }
}
