import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeOrigin, permissionPattern } from './origin.js'

test('normalizes an application URL to an exact origin', () => {
    assert.equal(normalizeOrigin('http://127.0.0.1:5173/#/checkin/bbxy'), 'http://127.0.0.1:5173')
    assert.equal(normalizeOrigin('https://example.test/path'), 'https://example.test')
    assert.throws(() => normalizeOrigin('chrome://extensions/'))
    assert.throws(() => normalizeOrigin('https://user:secret@example.test/'))
})

test('converts an exact origin to a Chrome host permission pattern', () => {
    assert.equal(permissionPattern('http://127.0.0.1:5173'), 'http://127.0.0.1/*')
    assert.equal(permissionPattern('https://example.test:8443'), 'https://example.test/*')
})
