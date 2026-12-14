/* global globalThis */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { syncBridgeRegistration } from './registration.js'

test('registers the credential bridge at document idle for approved hosts', async () => {
    const registered = []
    globalThis.chrome = {
        scripting: {
            getRegisteredContentScripts: async () => [],
            unregisterContentScripts: async () => {},
            registerContentScripts: async (scripts) => registered.push(scripts)
        }
    }
    try {
        await syncBridgeRegistration(['http://127.0.0.1:5173', 'https://tools.example.test'])
        assert.equal(registered.length, 1)
        assert.deepEqual(registered[0], [{
            id: 'game_req_checkin_credential_bridge',
            matches: ['http://127.0.0.1/*', 'https://tools.example.test/*'],
            js: ['bridge.js'],
            runAt: 'document_idle',
            persistAcrossSessions: true
        }])
    } finally {
        delete globalThis.chrome
    }
})

test('restores the previous registration when a replacement fails', async () => {
    const previous = [{ id: 'game_req_checkin_credential_bridge', matches: ['https://old.example.test/*'], js: ['bridge.js'] }]
    const registrations = []
    globalThis.chrome = {
        scripting: {
            getRegisteredContentScripts: async () => previous,
            unregisterContentScripts: async () => {},
            registerContentScripts: async (scripts) => {
                registrations.push(scripts)
                if (registrations.length === 1) throw new Error('registration failed')
            }
        }
    }
    try {
        await assert.rejects(syncBridgeRegistration(['https://new.example.test']), /registration failed/)
        assert.deepEqual(registrations[1], previous)
    } finally {
        delete globalThis.chrome
    }
})
