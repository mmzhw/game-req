import { createServer, get as getHttp } from 'node:http'
import { get as getHttps } from 'node:https'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import { adminDatabaseFile, openDatabase } from '../admin/db.js'
import { migrateAppDatabase } from '../admin/migrations.js'
import { exists, isAuthorized, jobPath, readJson, supervisorToken, updateStep, validJobId, writeJson } from './common.js'
import { UpdateHistory } from './history.js'

const root = process.cwd()
const updates = path.join(root, '.updates')
const journal = path.join(updates, 'active.json')
const run = promisify(execFile)
const restart = () => run('pm2', ['restart', 'server'], { cwd: root, timeout: 20000 })
let busy = false
let history

function health() {
    const tls = !!process.env.GAME_REQ_TLS_DIR
    const get = tls ? getHttps : getHttp
    return new Promise((resolve, reject) => {
        const request = get(`${tls ? 'https' : 'http'}://127.0.0.1:3000/api/update/health`, { rejectUnauthorized: false, timeout: 800 }, (response) => {
            let body = ''
            response.setEncoding('utf8')
            response.on('data', (chunk) => {
                body += chunk
                if (body.length > 4096) request.destroy(new Error('健康检查响应过大'))
            })
            response.on('end', () => {
                try {
                    resolve(response.statusCode === 200 ? JSON.parse(body) : null)
                } catch {
                    resolve(null)
                }
            })
            response.on('error', reject)
        })
        request.on('timeout', () => request.destroy(new Error('健康检查超时')))
        request.on('error', reject)
    })
}

async function waitForHealth(expected, previousBoot) {
    for (let attempt = 0; attempt < 36; attempt++) {
        const state = await health().catch(() => null)
        if (state?.id && (!expected || expected === state.id) && (!previousBoot || (state.bootId && state.bootId !== previousBoot))) return
        await wait(500)
    }
    throw new Error('服务未通过健康检查')
}

const targets = (kind) => (kind === 'server' ? ['dist', 'runtime'] : ['dist'])
const readJob = (id) => readJson(path.join(jobPath(root, id), 'status.json'))
async function saveJob(state, phase, step, message) {
    const next = updateStep(state, phase, step, message)
    await writeJson(path.join(jobPath(root, state.id), 'status.json'), next)
    Object.assign(state, next)
    try {
        if (!history) {
            const db = openDatabase(adminDatabaseFile)
            try {
                migrateAppDatabase(db)
                history = new UpdateHistory(db, root)
            } catch (error) {
                db.close()
                throw error
            }
        }
        await history.sync(state.id)
    } catch (error) {
        // The runtime can import the atomic status snapshot when SQLite is available again.
        console.error('[UPDATE] history sync failed:', state.id, error.code || error.name)
    }
}

async function swap(directory, name) {
    const live = path.join(root, name)
    await fs.rename(live, path.join(directory, 'previous', name))
    await fs.rename(path.join(directory, 'next', name), live)
}

async function rollback(directory, state) {
    for (const name of targets(state.kind).reverse()) {
        const backup = path.join(directory, 'previous', name)
        if (!(await exists(backup))) continue
        const live = path.join(root, name)
        if (await exists(live)) await fs.rename(live, path.join(directory, 'rejected-' + name))
        await fs.rename(backup, live)
    }
    if (state.kind === 'server') {
        await restart()
        await waitForHealth(await liveId())
    }
}

async function liveId() {
    return (await readJson(path.join(root, 'runtime', '.release.json'))).id
}

async function restore(directory, state) {
    try {
        await saveJob(state, 'switching', 'rollback', '正在恢复原有运行文件' + (state.kind === 'server' ? '并验证原服务' : '')).catch(() => {})
        await rollback(directory, state)
        await saveJob(state, 'failed', 'rolled_back', state.kind === 'server' ? '更新失败，已恢复原版本，原服务健康检查通过' : '更新失败，已恢复原前端资源')
        return true
    } catch {
        await saveJob(state, 'rollback_failed', 'rollback_failed', '自动回退未完成，请查看容器日志；已保留备份')
        console.error('[UPDATE] rollback failed:', state.id)
        return false
    }
}

async function cleanup(directory) {
    for (const name of ['next', 'previous', 'rejected-runtime', 'rejected-dist']) await fs.rm(path.join(directory, name), { recursive: true, force: true })
}

async function update(state) {
    const directory = jobPath(root, state.id)
    let switching = false,
        canClean = true,
        failure = '无法准备更新，原服务未切换'
    try {
        if (state.kind === 'server') {
            failure = '生产依赖安装失败，原服务未切换；请检查容器网络和依赖锁文件'
            await saveJob(state, 'installing', 'install', '正在当前容器安装生产依赖')
            const runtime = path.join(directory, 'next', 'runtime')
            await run('pnpm', ['install', '--prod', '--frozen-lockfile', '--ignore-scripts', '--prefer-offline'], { cwd: runtime, timeout: 300000, maxBuffer: 1024 * 1024 })
            failure = '新版服务入口语法检查失败，原服务未切换'
            await saveJob(state, 'installing', 'syntax_check', '生产依赖安装成功，正在检查新版服务入口语法')
            await run(process.execPath, ['--check', 'server.js'], { cwd: runtime, timeout: 5000 })
            failure = '无法准备切换目录，原服务未切换'
        }
        await fs.mkdir(path.join(directory, 'previous'), { mode: 0o700 })
        failure = '切换运行文件失败'
        await saveJob(state, 'switching', 'switch', state.kind === 'server' ? '服务入口语法检查通过，正在切换运行文件' : '正在切换前端资源')
        switching = true
        for (const name of targets(state.kind)) {
            await swap(directory, name)
            await saveJob(state, 'switching', 'swapped_' + name, name === 'dist' ? '前端资源已切换' : '服务端运行文件已切换')
        }
        if (state.kind === 'server') {
            failure = '新版服务重启失败'
            await saveJob(state, 'switching', 'restart', '正在重启服务')
            await restart()
            failure = '新版服务未通过健康检查'
            await saveJob(state, 'switching', 'health_check', '已执行重启，等待新版服务通过健康检查')
            await waitForHealth(state.id)
        }
        await saveJob(state, 'success', 'completed', state.kind === 'server' ? '服务端已更新，新版本健康检查通过' : '前端已更新，刷新页面后生效')
    } catch (error) {
        console.error('[UPDATE] apply failed:', state.id, state.kind, switching ? 'switching' : 'preparing', error.code || error.name)
        if (switching) {
            canClean = false
            await saveJob(state, 'switching', 'apply_failed', failure).catch(() => {})
            canClean = await restore(directory, state)
        } else await saveJob(state, 'failed', 'prepare_failed', failure)
    } finally {
        if (canClean) {
            await cleanup(directory).catch(() => {})
            await fs.unlink(journal).catch(() => {})
        }
        busy = false
    }
}

async function restartJob(state) {
    try {
        await saveJob(state, 'restarting', 'restart', '正在重启服务')
        await restart()
        await saveJob(state, 'restarting', 'health_check', '已执行重启，等待服务恢复并确认进程已更换')
        await waitForHealth(state.fromReleaseId, state.fromBootId)
        await saveJob(state, 'success', 'completed', '服务已重启，健康检查通过')
    } catch (error) {
        const message = state.events?.at(-1)?.step === 'health_check' ? '重启后未通过健康检查，请检查容器日志' : '执行重启失败，请检查容器日志'
        console.error('[UPDATE] manual restart failed:', state.id, error.code || error.name)
        await saveJob(state, 'failed', 'restart_failed', message)
    } finally {
        await fs.unlink(journal).catch(() => {})
        busy = false
    }
}

await fs.mkdir(updates, { recursive: true, mode: 0o700 })
if (await exists(journal)) {
    const { id } = await readJson(journal)
    const directory = jobPath(root, id)
    const state = await readJob(id)
    const recovered = state.phase !== 'switching' || (await restore(directory, state))
    if (state.kind === 'restart' && ['queued', 'restarting'].includes(state.phase)) {
        await saveJob(state, 'unconfirmed', 'interrupted', '更新管理进程中断，无法确认重启结果')
    } else if (['queued', 'installing'].includes(state.phase)) await saveJob(state, 'failed', 'interrupted', '更新中断，未修改运行文件')
    if (recovered && state.phase !== 'rollback_failed') {
        await cleanup(directory).catch(() => {})
        await fs.unlink(journal)
    }
}

const server = createServer(async (request, response) => {
    const send = (status, message, extra) => {
        response.writeHead(status, { 'Content-Type': 'application/json; charset=UTF-8', 'Cache-Control': 'no-store' })
        response.end(JSON.stringify({ message, ...extra }))
    }
    if (request.method !== 'POST' || !['/apply', '/restart'].includes(request.url)) return send(404, '没有找到操作')
    if (!isAuthorized(request.headers.authorization, supervisorToken())) return send(401, '无权执行此操作')
    if (busy) return send(409, '已有更新或重启正在执行')
    busy = true
    try {
        if (await exists(journal)) return send(409, '上一次更新尚未恢复，请查看容器日志')
        let body = ''
        for await (const chunk of request) {
            body += chunk
            if (body.length > 4096) return send(413, '请求过大')
        }
        const { id } = JSON.parse(body || '{}')
        if (request.url === '/restart' && id === undefined) {
            send(202, '已提交重启')
            setTimeout(() => restart().catch(() => console.error('[UPDATE] manual restart failed')).finally(() => (busy = false)), 600)
            return
        }
        if (!validJobId(id)) return send(400, '无效的更新编号')
        const state = await readJob(id)
        const isRestart = request.url === '/restart'
        if (state.id !== id || state.phase !== 'queued' || !(isRestart ? state.kind === 'restart' : ['server', 'frontend'].includes(state.kind))) return send(409, '更新状态无效')
        await writeJson(journal, { id })
        send(202, isRestart ? '已提交重启' : '已提交更新', { tracked: true })
        setTimeout(() => (isRestart ? restartJob(state) : update(state)).catch(() => console.error('[UPDATE] unexpected failure:', id)), 600)
    } catch {
        send(500, '无法提交更新')
    } finally {
        if (response.statusCode !== 202) busy = false
    }
})

server.listen(3001, '127.0.0.1', () => console.log('[UPDATE] supervisor ready'))
