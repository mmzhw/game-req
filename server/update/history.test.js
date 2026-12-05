import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import Koa from 'koa'
import Router from 'koa-router'
import { openDatabase } from '../admin/db.js'
import { migrateAppDatabase } from '../admin/migrations.js'
import { jobPath, readJson, updateStep, writeJson } from './common.js'
import { UpdateHistory } from './history.js'
import { registerUpdateRoutes } from './routes.js'

const date = '2026-12-05T08:00:00.000Z'
const id = (x) => x.repeat(32)
const status = (root, jobId) => path.join(jobPath(root, jobId), 'status.json')

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'game-req-update-history-'))
    const dbs = []
    t.after(async () => {
        for (const db of dbs) db.close()
        const target = path.resolve(root)
        assert.equal(path.dirname(target), path.resolve(os.tmpdir()))
        assert.ok(path.basename(target).startsWith('game-req-update-history-'))
        await fs.rm(target, { recursive: true, force: true })
    })
    function open() {
        const db = openDatabase(path.join(root, 'app.db'))
        dbs.push(db)
        migrateAppDatabase(db)
        return new UpdateHistory(db, root)
    }
    async function snapshot(state) {
        await fs.mkdir(jobPath(root, state.id), { recursive: true })
        await writeJson(status(root, state.id), state)
    }
    return { root, open, snapshot }
}

test('complete timeline persists across DB reopen; an older connection cannot overwrite a terminal result', async (t) => {
    const { open, snapshot } = await fixture(t)
    const api = open()
    const supervisor = open()
    const created = updateStep({ id: id('a'), kind: 'server', createdAt: date, fromVersion: '3.7.2', version: '3.7.3', filename: 'release.zip', bytes: 1000 }, 'queued', 'validated', '已校验', date)
    api.save(created)
    const started = updateStep(created, 'installing', 'install', '安装生产依赖', date)
    const checking = updateStep(started, 'switching', 'health_check', '验证新版', date)
    const failed = updateStep(checking, 'switching', 'apply_failed', '新版服务未通过健康检查', date)
    const rolledBack = updateStep(failed, 'failed', 'rolled_back', '原服务健康检查通过', date)
    await snapshot(rolledBack)
    await supervisor.sync(created.id)

    assert.equal(api.save(started).phase, 'failed')
    const reloaded = open()
    const list = reloaded.list({})
    assert.equal(list.total, 1)
    assert.equal(list.jobs[0].filename, 'release.zip')
    assert.equal(list.jobs[0].events, undefined)
    assert.deepEqual(reloaded.get(created.id).events.map(({ step }) => step), ['validated', 'install', 'health_check', 'apply_failed', 'rolled_back'])
    await reloaded.importSnapshots()
    assert.equal(reloaded.get(created.id).events.length, 5)
})

test('legacy snapshots are imported once and never fabricate earlier steps or duration', async (t) => {
    const { open, snapshot } = await fixture(t)
    await snapshot({ id: id('b'), kind: 'frontend', version: '3.7.2', phase: 'success', message: '前端已更新' })
    const first = open()
    await first.importSnapshots()
    await first.importSnapshots()
    assert.equal(first.list({}).total, 1)
    const record = first.get(id('b'))
    assert.equal(record.dateEstimated, true)
    assert.equal(record.events.length, 1)
    assert.equal(record.createdAt, record.finishedAt)

    const queued = first.save(updateStep({ id: id('c'), kind: 'server', createdAt: date }, 'queued', 'validated', '已校验', date))
    await snapshot({ ...queued, version: '3.7.3', phase: 'installing', message: '正在安装' })
    await first.sync(queued.id)
    await first.sync(queued.id)
    assert.equal(first.get(queued.id).events.length, 2)
    await snapshot({ ...queued, version: '3.7.3', phase: 'success', message: '新版健康检查通过' })
    const done = await first.sync(queued.id)
    assert.equal(done.dateEstimated, false)
    assert.equal(done.events.length, 3)
    assert.equal(done.phase, 'success')
})

test('interrupted upload is closed without replay and accepted in-flight work is not closed', async (t) => {
    const { root, open, snapshot } = await fixture(t)
    const history = open()
    const upload = history.save(updateStep({ id: id('d'), kind: 'frontend', createdAt: date }, 'uploading', 'accepted', '上传中', date))
    const active = history.save(updateStep({ id: id('e'), kind: 'server', createdAt: date }, 'switching', 'switch', '正在切换', date))
    await snapshot(active)
    await writeJson(path.join(root, '.updates', 'active.json'), { id: active.id })
    await history.reconcile({ startup: true })
    assert.equal(history.get(upload.id).phase, 'failed')
    assert.equal(history.get(active.id).phase, 'switching')
})

test('routes preserve a rejected upload; tracked and legacy restart results remain distinct', async (t) => {
    const { root, open, snapshot } = await fixture(t)
    const router = new Router()
    let tracked = true
    await registerUpdateRoutes(router, {
        root, build: { id: 'build', version: '3.7.3', bootId: 'original' }, history: open(), enabled: () => true,
        async dispatch(route, jobId) {
            assert.equal(route, '/restart')
            const queued = await readJson(status(root, jobId))
            assert.equal(queued.fromBootId, 'original')
            if (!tracked) return { message: '已提交重启' }
            const restarting = updateStep(queued, 'restarting', 'restart', '正在重启服务')
            await snapshot(updateStep(restarting, 'success', 'completed', '服务已重启，健康检查通过'))
            return { tracked: true }
        }
    })
    const server = new Koa().use(router.routes()).listen(0, '127.0.0.1')
    t.after(() => new Promise((resolve) => server.close(resolve)))
    await once(server, 'listening')
    const base = `http://127.0.0.1:${server.address().port}`
    const upload = new FormData()
    upload.append('file', new Blob(['not-a-zip']), 'corrupt.zip')
    const rejected = await fetch(base + '/upload', { method: 'POST', body: upload })
    assert.equal(rejected.status, 400)
    const badId = (await rejected.json()).id
    const restart = async () => {
        const response = await fetch(base + '/restart', { method: 'POST' })
        assert.equal(response.status, 202)
        return response.json()
    }
    const accepted = await restart()
    assert.equal(accepted.phase, 'queued')
    tracked = false
    const legacy = await restart()
    assert.equal(legacy.phase, 'unconfirmed')
    const history = await (await fetch(base + '/api/update/jobs')).json()
    assert.equal(history.total, 3)
    assert.equal(history.jobs[0].id, legacy.id)
    const record = await (await fetch(base + '/api/update/jobs/' + accepted.id)).json()
    assert.equal(record.phase, 'success')
    assert.deepEqual(record.events.map(({ step }) => step), ['accepted', 'restart', 'completed'])
    const stored = open().get(badId)
    assert.equal(stored.phase, 'failed')
    assert.equal(stored.filename, 'corrupt.zip')
    assert.equal(stored.events.at(-1).step, 'validation_failed')
})
