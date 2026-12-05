import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { koaBody } from 'koa-body'
import { stageBundle } from './bundle.js'
import { jobPath, managed, MAX_ZIP_BYTES, supervisorToken, tokenConfigured, updateAuthorization, updateStep, validJobId, writeJson } from './common.js'

const uploadKinds = new Map([['/upload', 'frontend'], ['/uploadServer', 'server']])
const JOBS = '/api/update/jobs'
const canUpdate = () => managed() && tokenConfigured(supervisorToken())
export const isUpdateUpload = (ctx) => ctx.method === 'POST' && /^\/(?:upload|uploadServer)\/?$/i.test(ctx.path)

async function supervisor(route, id) {
    const secret = supervisorToken()
    const send = (authorization) => fetch('http://127.0.0.1:3001' + route, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
        signal: AbortSignal.timeout(3000)
    }).catch(() => null)
    let response = await send(updateAuthorization(secret))
    // Older images still run the Bearer-only supervisor after a web update.
    if (response?.status === 401 && /^[!-~](?:[ -~]*[!-~])?$/.test(secret)) response = await send('Bearer ' + secret)
    const body = await response?.json().catch(() => null)
    if (response?.ok) return body
    const error = new Error(body?.message || '更新管理进程未响应')
    error.status = response?.status || 503
    error.uncertain = !response || response.status >= 500
    throw error
}

export async function registerUpdateRoutes(router, { root, build, history, dispatch = supervisor, enabled = canUpdate }) {
    let stagingId, syncing
    const refresh = () => syncing ??= history.reconcile({ stagingId }).finally(() => { syncing = null })
    if (enabled()) {
        await history.importSnapshots()
        await history.reconcile({ startup: true })
        setInterval(() => refresh().catch((error) => console.error('[UPDATE] history sync failed:', error.code || error.name)), 3000).unref()
    }

    const statusFile = (id) => path.join(jobPath(root, id), 'status.json')
    function start(kind, phase, step, message) {
        const now = new Date().toISOString()
        return history.save(updateStep({ id: randomUUID().replaceAll('-', ''), kind, createdAt: now, fromVersion: build.version }, phase, step, message, now))
    }
    async function ensureManaged(ctx, next) {
        ctx.set('Cache-Control', 'no-store')
        if (!enabled()) ctx.throw(503, '页面更新仅在具有更新进程的 Docker 部署中可用')
        await next()
    }
    router.get('/api/update/health', (ctx) => {
        ctx.set('Cache-Control', 'no-store')
        ctx.body = build
    })
    router.get('/api/update/status', (ctx) => {
        ctx.set('Cache-Control', 'no-store')
        ctx.body = { enabled: enabled(), version: build.version }
    })
    router.get(JOBS, async (ctx) => {
        ctx.set('Cache-Control', 'no-store')
        if (enabled()) await refresh()
        ctx.body = history.list(ctx.query)
    })
    router.get(JOBS + '/:id', async (ctx) => {
        ctx.set('Cache-Control', 'no-store')
        if (!validJobId(ctx.params.id)) ctx.throw(404)
        if (enabled()) await refresh()
        const job = history.get(ctx.params.id)
        if (!job) ctx.throw(404, '没有找到这次操作')
        ctx.body = job
    })
    router.post('/restart', ensureManaged, async (ctx) => {
        let job = start('restart', 'queued', 'accepted', '已收到重启请求，等待更新管理进程接管')
        try {
            await fs.mkdir(jobPath(root, job.id), { recursive: true, mode: 0o700 })
            await writeJson(statusFile(job.id), { ...job, fromBootId: build.bootId, fromReleaseId: build.id })
            const result = await dispatch('/restart', job.id)
            if (result?.tracked !== true) job = history.save(updateStep(job, 'unconfirmed', 'legacy_restart', '已提交重启；当前镜像的更新进程不回报恢复结果'))
            ctx.status = 202
            ctx.body = job
        } catch (error) {
            const message = error.status ? error.message : '无法准备重启请求'
            if (!error.uncertain) history.save(updateStep(job, 'failed', 'dispatch_failed', message))
            ctx.status = error.status || 500
            ctx.body = { id: job.id, message }
        }
    })
    for (const [route, kind] of uploadKinds) {
        router.post(route, ensureManaged, async (ctx) => {
            if (stagingId) ctx.throw(409, '已有更新包正在处理，请稍后再试')
            let job = start(kind, 'uploading', 'accepted', '已收到更新请求，等待上传更新包')
            const { id } = job
            stagingId = id
            const directory = jobPath(root, id)
            let stage = 'upload'
            let dispatched = false
            try {
                await fs.mkdir(directory, { recursive: true, mode: 0o700 })
                await koaBody({ multipart: true, formidable: { uploadDir: directory, maxFiles: 1, maxFileSize: MAX_ZIP_BYTES, maxTotalFileSize: MAX_ZIP_BYTES, maxFields: 1 } })(ctx, async () => {})
                const uploaded = ctx.request.files?.file
                const file = Array.isArray(uploaded) ? uploaded[0] : uploaded
                if (!file?.originalFilename?.toLowerCase().endsWith('.zip')) ctx.throw(400, '请选择对应的 ZIP 更新包')
                const filename = path.win32.basename(file.originalFilename).replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 255)
                job = history.save(updateStep({ ...job, filename, bytes: file.size }, 'uploading', 'uploaded', '更新包上传完成，开始校验结构和版本清单'))
                stage = 'validation'
                const manifest = await stageBundle(file.filepath, directory, kind, id)
                await fs.unlink(file.filepath)
                job = history.save(updateStep({ ...job, ...manifest }, 'queued', 'validated', '更新包已校验，等待更新管理进程应用'))
                await writeJson(statusFile(id), job)
                stage = 'dispatch'
                await dispatch('/apply', id)
                dispatched = true
                ctx.status = 202
                ctx.body = job
            } catch (error) {
                dispatched = stage === 'dispatch' && error.uncertain === true
                const status = error.status || error.httpCode || 400
                const message = stage === 'dispatch' ? error.message : status === 413 ? '更新包过大（上限 32 MB）' : error.expose === true ? error.message : stage === 'validation' ? '更新包校验失败，请检查 ZIP 类型、版本清单及必要文件' : '无法接收更新包'
                if (!dispatched) history.save(updateStep(job, 'failed', stage + '_failed', message))
                ctx.status = status
                ctx.body = { id, message }
            } finally {
                if (!dispatched) await fs.rm(directory, { recursive: true, force: true }).catch(() => {})
                stagingId = undefined
            }
        })
    }
}
