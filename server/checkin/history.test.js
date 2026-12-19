import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { openDatabase } from '../admin/db.js'
import { migrateAppDatabase } from '../admin/migrations.js'
import { CheckinHistory } from './history.js'
import { CheckinService, recordName } from './service.js'
import { CheckinError } from './laowang.js'

test('same-day failure and retry remain distinct, restart imports legacy snapshots without duplicates', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'game-req-history-'))
    const db = openDatabase(path.join(dir, 'app.db'))
    t.after(async () => {
        db.close()
        assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()))
        assert.ok(path.basename(dir).startsWith('game-req-history-'))
        await fs.rm(dir, { recursive: true, force: true })
    })
    migrateAppDatabase(db)
    const historyStore = new CheckinHistory(db)
    const account = 'test-account'
    const date = '2026-12-05'
    const now = '2026-12-04T16:03:00Z'
    let sign = 0
    let draws = 0
    let mailEvents = 0
    const options = {
        dataDir: dir, historyStore, clock: () => new Date(now),
        mail: { enabledGeneration: 1, enqueue() { mailEvents++ } },
        site: { id: 'fnat', supportsLottery: true, supportsPassword: true, passwordOnly: true, requiresInsecureLogin: false },
        clientFactory: () => ({
            close() {},
            async execute({ beforePost }) {
                if (++sign === 1) throw new CheckinError('SESSION_EXPIRED', '登录已过期')
                await beforePost()
                return { status: 'success', message: '签到完成', checkinPosts: 1 }
            },
            async draw({ beforePost }) {
                draws++
                await beforePost()
                return { status: 'success', message: 'FNAT 免费抽奖：private-upstream-value', checkinPosts: 1 }
            }
        })
    }
    const service = await new CheckinService(options).init()
    await service.saveConfig({ account, password: 'fixture-password', time: '08:00', enabled: false })
    assert.equal((await service.run()).record.status, 'failed')
    const [retried, blocked] = await Promise.allSettled([service.run(), service.run()])
    assert.equal(retried.value.record.status, 'success')
    assert.equal(blocked.reason.code, 'BUSY')
    assert.equal((await service.run()).duplicate, true)
    const newest = service.historyPage({ size: '1' })
    const oldest = service.historyPage({ page: '2', size: '1' })
    assert.equal(newest.total, 2)
    assert.equal(newest.records[0].attemptNumber, 2)
    assert.equal(oldest.records[0].attemptNumber, 1)
    assert.equal(oldest.records[0].status, 'failed')
    assert.equal(oldest.records[0].date, date)
    assert.notEqual(newest.records[0].attemptId, oldest.records[0].attemptId)
    const draw = await service.run('manual', true)
    assert.ok(draw.record.attemptId)
    assert.equal(service.historyPage({ kind: 'draw' }).total, 1)
    assert.match(JSON.stringify(service.historyPage({ kind: 'draw' })), /private-upstream-value/)

    const legacy = { date: '2026-12-04', account, startedAt: '2026-12-03T16:00:00Z', status: 'success', phase: 'finished', checkinPosts: 1, submissionTrace: {
        request: { method: 'POST', url: 'https://fixture.invalid/submit?token=private-query', fields: ['token'] },
        response: { status: 200, location: 'https://fixture.invalid/?token=private-location', body: { kind: 'text', bytes: 10, text: 'private-body' } }
    } }
    await fs.writeFile(path.join(service.runsDir, recordName(account, legacy.date)), JSON.stringify(legacy))
    const abandoned = { ...legacy, date: '2026-12-03', startedAt: '2026-12-02T16:00:00Z', status: 'running', phase: 'post_reserved' }
    await fs.writeFile(path.join(service.runsDir, recordName(account, abandoned.date)), JSON.stringify(abandoned))
    const beforeRestartMail = mailEvents
    const restarted = await new CheckinService(options).init()
    await new CheckinService(options).init()
    const history = restarted.historyPage()
    assert.equal(history.total, 4)
    assert.equal(history.records[2].attemptId.startsWith('legacy-'), true)
    assert.equal(history.records[2].submissionTrace.request.url, 'https://fixture.invalid/submit?token=private-query')
    assert.match(JSON.stringify(history), /private-query|private-location|private-body/)
    assert.doesNotMatch(JSON.stringify(history), /fixture-password/)
    assert.equal(history.records[3].status, 'unconfirmed')
    assert.equal(restarted.historyPage({ kind: 'draw' }).total, 1)
    assert.equal(mailEvents, beforeRestartMail)
    assert.equal(sign, 2)
    assert.equal(draws, 1)
})
