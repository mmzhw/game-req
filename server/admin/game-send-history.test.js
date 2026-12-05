import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { migrateAppDatabase } from './migrations.js'
import { GameSendHistory } from './game-send-history.js'

test('additive log migrations preserve an existing database and can run repeatedly', (t) => {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    db.exec("CREATE TABLE admin (username TEXT); INSERT INTO admin VALUES ('existing-admin');")
    migrateAppDatabase(db)
    const applied = db.prepare('SELECT * FROM app_schema_migrations ORDER BY version').all()
    migrateAppDatabase(db)
    assert.deepEqual(db.prepare('SELECT * FROM app_schema_migrations ORDER BY version').all(), applied)
    assert.deepEqual(applied.map((row) => row.version), [1, 2, 3])
    assert.equal(db.prepare('SELECT username FROM admin').get().username, 'existing-admin')
})

test('restart closes unfinished rows without replay and expiration also removes details', async (t) => {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    migrateAppDatabase(db)
    const history = new GameSendHistory(db)
    const request = { account: 'demo-account', operation: '测试操作', realReqMethod: 'POST' }
    const completed = history.create('demo', [request], 1)
    await history.execute(completed, [request], 1, 0, {
        send: async () => { throw Object.assign(new Error('private-error'), { gameOperationNotSent: true }) }, notify() {}
    })
    assert.equal(history.details('demo', completed, {}).results[0].status, 'not_sent')
    const id = history.create('demo', [request], 2)
    db.prepare("UPDATE game_send_results SET status='sending' WHERE job_id=? AND position=1").run(id)
    const restarted = new GameSendHistory(db)
    restarted.interrupt()
    restarted.interrupt()
    const { job, results } = restarted.details('demo', id, {})
    assert.equal(job.status, 'interrupted')
    assert.deepEqual(results.map((row) => row.status), ['unconfirmed', 'not_sent'])
    assert.deepEqual(results.map((row) => row.account), ['de***nt', 'de***nt'])
    assert.equal(restarted.list('demo', { status: 'completed' }).total, 1)
    assert.equal(restarted.list('other-game', {}).total, 0)
    assert.throws(() => restarted.list('demo', { from: '2026-02-30' }), { status: 400 })
    db.prepare('UPDATE game_send_jobs SET finished_at=? WHERE id=?').run('2000-01-01T00:00:00Z', id)
    restarted.prune()
    assert.throws(() => restarted.details('demo', id, {}), { status: 404 })
    assert.equal(db.prepare('SELECT count(*) AS total FROM game_send_results WHERE job_id=?').get(id).total, 0)
})
