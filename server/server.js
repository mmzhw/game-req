import fs from 'fs'
import path from 'path'
import https from 'https'
import http from 'http'
import Koa from 'koa'
import axios from 'axios'
import qs from 'qs'
import Router from 'koa-router'
import koaStatic from 'koa-static'
import { koaBody } from 'koa-body'
import { WebSocketServer } from 'ws'
import { CheckinService, registerCheckinRoutes } from './checkin/service.js'
import { CheckinHistory } from './checkin/history.js'
import { CheckinMail } from './checkin/mail.js'
import { CheckinWechat } from './checkin/wechat.js'
import { registerNotificationRoutes } from './checkin/notifications.js'
import { FnatClient, FNAT_SITE } from './checkin/fnat.js'
import { KukuClient, KUKU_SITE, parseKukuCookie } from './checkin/kuku.js'
import {
    BbxyClient,
    VrmooClient,
    VrwanbaClient,
    WnflbClient,
    XsijisheClient,
    BBXY_SITE,
    VRMOO_SITE,
    VRWANBA_SITE,
    WNFLB_SITE,
    XSIJISHE_SITE,
    parseVrwanbaCookie,
    parseBbxyToken,
    parseWnflbCookie,
    parseXsijisheCookie
} from './checkin/community-sites.js'
import { ItemsRepository, registerItemsRoutes } from './items.js'
import { GamesRepository, registerGameRoutes } from './games.js'
import { AdminAuth } from './admin/auth.js'
import { adminDatabaseFile, dataDir, openDatabase } from './admin/db.js'
import { migrateAppDatabase } from './admin/migrations.js'
import { GameSendHistory, registerGameSendHistoryRoutes } from './admin/game-send-history.js'
import { isUpdateUpload, registerUpdateRoutes } from './update/routes.js'
import { UpdateHistory } from './update/history.js'
import { randomUUID } from 'node:crypto'

console.log('process.env.NODE_ENV', process.env.NODE_ENV)
const isDev = process.env.NODE_ENV === 'dev'

/* 创建Koa应用实例 */
const app = new Koa({ proxy: process.env.GAME_REQ_TRUST_PROXY === '1' })
const router = new Router()
const checkinDir = process.env.CHECKIN_DATA_DIR || path.join(dataDir, 'checkin')
const appDatabase = openDatabase(adminDatabaseFile)
migrateAppDatabase(appDatabase)
const checkinHistory = new CheckinHistory(appDatabase)
const gameSendHistory = new GameSendHistory(appDatabase)
gameSendHistory.interrupt()
gameSendHistory.prune()
registerGameSendHistoryRoutes(router, gameSendHistory)
const auth = new AdminAuth(appDatabase)
auth.register(router)
const notifications = [
    new CheckinMail(appDatabase, { keyFile: path.join(dataDir, 'checkin-mail.key') }),
    new CheckinWechat(appDatabase, { keyFile: path.join(dataDir, 'checkin-wechat.key') })
]
for (const channel of notifications) registerNotificationRoutes(router, channel)
const checkinOptions = { dataDir: checkinDir, notifications, historyStore: checkinHistory }
const checkinService = await new CheckinService(checkinOptions).init()
const checkinSites = [
    {
        site: { id: 'fnat', name: 'FNAT 内网穿透', url: FNAT_SITE, requiresFingerprint: false, supportsLottery: true, supportsPassword: true, passwordOnly: true, requiresInsecureLogin: true, executionTimeoutMs: 300000 },
        clientFactory: (config, sessionId) => new FnatClient(config, undefined, undefined, sessionId)
    },
    {
        site: { id: 'kuku', name: '百度库库', url: KUKU_SITE, requiresFingerprint: false, parseCookie: parseKukuCookie },
        clientFactory: (config) => new KukuClient(config)
    },
    {
        site: { id: 'xsijishe', name: '司机社', url: XSIJISHE_SITE, requiresFingerprint: false, parseCookie: parseXsijisheCookie },
        clientFactory: (config) => new XsijisheClient(config)
    },
    {
        site: { id: 'wnflb', name: '万能福利吧', url: WNFLB_SITE, requiresFingerprint: false, parseCookie: parseWnflbCookie },
        clientFactory: (config) => new WnflbClient(config)
    },
    {
        site: { id: 'vrmoo', name: 'VR魔趣网', url: VRMOO_SITE, requiresFingerprint: false, supportsPassword: true, passwordOnly: true, requiresInsecureLogin: false },
        clientFactory: (config) => new VrmooClient(config)
    },
    {
        site: { id: 'bbxy', name: '百变小樱', url: BBXY_SITE, requiresFingerprint: false, supportsPassword: true, passwordOnly: true, requiresInsecureLogin: false, credentialName: 'Token', credentialFormat: 'bbxy-token-v1', parsePassword: parseBbxyToken },
        clientFactory: (config) => new BbxyClient(config)
    },
    {
        site: { id: 'vrwanba', name: 'VR玩吧', url: VRWANBA_SITE, requiresFingerprint: false, parseCookie: parseVrwanbaCookie },
        clientFactory: (config) => new VrwanbaClient(config)
    }
]
const otherCheckinServices = await Promise.all(checkinSites.map((options) => new CheckinService({ ...checkinOptions, ...options }).init()))
registerCheckinRoutes(router, checkinService, otherCheckinServices)
const readBuildFile = (file) => JSON.parse(fs.readFileSync(new URL(file, import.meta.url), 'utf8'))
const build = { ...(process.env.GAME_REQ_MANAGED_RELEASE === '1' ? readBuildFile('./.release.json') : { id: 'local' }), bootId: randomUUID() }
await registerUpdateRoutes(router, { root: process.cwd(), build, history: new UpdateHistory(appDatabase, process.cwd()) })

const STATIC_DIST = path.resolve(process.env.GAME_REQ_STATIC_DIR || './dist')
const ITEMS_DIR = path.resolve(isDev ? './public/items' : path.join(STATIC_DIST, 'items'))
const TLS_DIR = process.env.GAME_REQ_TLS_DIR
const DEFAULT_SESSION_TTL_MS = 10 * 60 * 1000
const sessionCookieStore = new Map()

const gameDatabase = openDatabase(path.join(dataDir, 'items.db'))
const games = new GamesRepository(gameDatabase)
registerGameRoutes(router, games)
const items = new ItemsRepository(gameDatabase)
await items.seed(ITEMS_DIR)
registerItemsRoutes(router, items)

const parseBody = koaBody({ json: true, multipart: false, urlencoded: false })
const parseCatalog = koaBody({ jsonLimit: '8mb', multipart: false, urlencoded: false })
app.use(async (ctx, next) => {
    try {
        await next()
    } catch (error) {
        const status = error.status || 500
        if (status >= 500) ctx.app.emit('error', error, ctx)
        ctx.status = status
        ctx.body = { message: status < 500 ? error.message : '服务暂不可用' }
    }
})
    .use(auth.guard())
    .use((ctx, next) => {
        if (!['POST', 'PUT', 'PATCH'].includes(ctx.method) || isUpdateUpload(ctx)) return next()
        return (/^\/api\/items\/[^/]+\/import\//i.test(ctx.path) ? parseCatalog : parseBody)(ctx, next)
    })
    /* 指定一个目录作为静态资源的根目录（亦即站点根目录） */
    .use(koaStatic(STATIC_DIST))
    .use(router.routes())
    .use(router.allowedMethods())

const sleep = async (ms) => {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

const normalizeHeaders = (headers) => {
    if (!headers) {
        return {}
    }
    if (typeof headers.toJSON === 'function') {
        return headers.toJSON()
    }
    return headers
}

const notifySendHistory = (game, jobId) => {
    const message = JSON.stringify({ type: 'game-send-history', game, jobId })
    for (const client of websocketServer.clients) {
        if (client.readyState !== 1) continue
        if (!auth.requestSession(client.request)) client.close(1008)
        else client.send(message, (error) => {
            if (error) console.error('[WEBSOCKET SERVER] send error:', error.message)
        })
    }
}

const getSessionKey = (session, account) => {
    return `${session.RESOLVE_URL}|${account}`
}

const getCookieHeader = (headers) => {
    const setCookie = headers?.['set-cookie']
    if (!setCookie) {
        return ''
    }
    const cookies = Array.isArray(setCookie) ? setCookie : [setCookie]
    return cookies
        .map((cookie) => String(cookie).split(';')[0])
        .filter(Boolean)
        .join('; ')
}

const resolveSessionCookie = async (body, session) => {
    const accountField = session.ACCOUNT_FIELD || 'account'
    const response = await axios({
        method: 'post',
        url: session.RESOLVE_URL,
        data: qs.stringify({ [accountField]: body.account }),
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            ...normalizeHeaders(body.headers)
        },
        timeout: Number(session.TIMEOUT_MS) || 15000,
        maxRedirects: 0,
        proxy: false
    })
    if (response.data?.ok === false) {
        throw new Error(`Session 绑定失败: ${response.data?.msg || '账号不存在或未创建角色'}`)
    }
    const cookie = getCookieHeader(response.headers)
    if (!cookie) {
        throw new Error('Session 绑定失败: 未返回 Cookie')
    }
    sessionCookieStore.set(getSessionKey(session, body.account), {
        cookie,
        expiresAt: Date.now() + (Number(session.TTL_MS) || DEFAULT_SESSION_TTL_MS)
    })
    return cookie
}

const getSessionCookie = async (body, forceResolve = false) => {
    const key = getSessionKey(body.session, body.account)
    if (forceResolve) {
        sessionCookieStore.delete(key)
    }
    const cached = sessionCookieStore.get(key)
    if (cached && cached.expiresAt > Date.now()) {
        return cached.cookie
    }
    return resolveSessionCookie(body, body.session)
}

const sendRequest = async (body, option, forceResolve = false) => {
    const headers = { ...normalizeHeaders(body.headers) }
    if (body.session) {
        try {
            headers.Cookie = await getSessionCookie(body, forceResolve)
        } catch {
            throw Object.assign(new Error('Session binding failed'), { gameOperationNotSent: true })
        }
    }
    option.headers = headers
    return axios(option)
}

const isSessionExpired = (data) => {
    if (!data || typeof data !== 'object') {
        return false
    }
    return Number(data.code) === 401 || /未登录|请先绑定|登录已失效/.test(String(data.msg || data.message || ''))
}

const sendWithSession = async (body, option) => {
    try {
        const result = await sendRequest(body, option)
        if (body.session && isSessionExpired(result.data)) {
            return sendRequest(body, option, true)
        }
        return result
    } catch (error) {
        if (body.session && error.response?.status === 401) {
            return sendRequest(body, option, true)
        }
        throw error
    }
}

const sendGameOperation = (body) => sendWithSession(body, {
    method: body.realReqMethod,
    url: body.realReqUrl,
    maxRedirects: 0,
    proxy: false,
    timeout: 15000,
    maxContentLength: 1024 * 1024,
    params: body.params,
    data: body.formData ? qs.stringify(body.formData) : undefined
})

router
    .post('/api', async (ctx) => {
        const { reqData, repeatTime, intervalTime } = ctx.request.body || {}
        const repeatTotal = repeatTime === '' || repeatTime === undefined ? 1 : Number(repeatTime)
        const intervalMs = Number(intervalTime || 0) * 1000
        if (!Array.isArray(reqData) || !reqData.length || !Number.isSafeInteger(repeatTotal) || repeatTotal < 1 ||
            reqData.length * repeatTotal > 1000 || !Number.isFinite(intervalMs) || intervalMs < 0 || intervalMs > 60000)
            ctx.throw(400, '请求数据无效：任务最多 1000 次请求，间隔为 0–60 秒')
        const gameKey = String(reqData[0]?.game || '')
        const game = games.get(gameKey)
        const requests = reqData.map((body) => {
            const target = body?.realReqUrl
            const method = String(body?.realReqMethod || '').toUpperCase()
            const operations = game.config.operations || []
            const matches = (entry) => entry?.url === target && (entry?.method || 'POST') === method
            const operation = Number.isSafeInteger(body?.operationIndex) ? operations[body.operationIndex] : operations.find(matches)
            if (body?.game !== gameKey || !game.enabled || !matches(operation) || typeof body.account !== 'string' ||
                body.account.length > 128 || !body.formData || typeof body.formData !== 'object' || Array.isArray(body.formData))
                ctx.throw(400, '发送请求不符合已配置的游戏平台')
            const needsSession = !!operation?.session?.resolveUrl
            return {
                realReqUrl: target, realReqMethod: method, account: body.account, operation: operation.name,
                params: method === 'GET' ? body.formData : undefined,
                formData: method === 'POST' ? body.formData : undefined,
                headers: needsSession ? {
                    'X-Requested-With': 'XMLHttpRequest', Origin: new URL(target).origin, Referer: new URL('/gm.php', target).href
                } : undefined,
                session: needsSession ? { RESOLVE_URL: operation.session.resolveUrl, ACCOUNT_FIELD: 'account' } : undefined
            }
        })
        const jobId = gameSendHistory.create(gameKey, requests, repeatTotal)
        const notify = () => notifySendHistory(gameKey, jobId)
        ctx.status = 202
        ctx.body = { jobId }
        setImmediate(() => {
            gameSendHistory.execute(jobId, requests, repeatTotal, intervalMs, { send: sendGameOperation, notify, sleep, repeatGap: !!repeatTime })
                .catch(() => console.error('[GAME SEND] 无法收尾发送批次'))
        })
    })

function tlsOptions(directory) {
    const key = path.join(directory, 'privkey.pem')
    const cert = path.join(directory, 'fullchain.pem')
    if (fs.existsSync(key) || fs.existsSync(cert)) return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) }

    // Keep compatibility for existing deployments that explicitly mount the old layout.
    const legacyKey = path.join(directory, '111.119.248.34.key')
    const legacyCert = path.join(directory, '111.119.248.34_cer.crt')
    const legacyCa = path.join(directory, '111.119.248.34_ca.crt')
    return { key: fs.readFileSync(legacyKey), cert: fs.readFileSync(legacyCert), ca: fs.readFileSync(legacyCa) }
}

const useTls = !isDev && !!TLS_DIR
const mainServer = useTls ? https.createServer(tlsOptions(TLS_DIR), app.callback()) : http.createServer(app.callback())

const websocketServer = new WebSocketServer({ noServer: true, maxPayload: 1024 })
mainServer.on('upgrade', (request, socket, head) => {
    let sameOrigin = false
    try {
        sameOrigin = new URL(request.headers.origin).host === request.headers.host
    } catch {
        sameOrigin = false
    }
    if (request.url !== '/ws' || !sameOrigin || !auth.requestSession(request)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        return
    }
    websocketServer.handleUpgrade(request, socket, head, (ws) => {
        ws.request = request
        websocketServer.emit('connection', ws)
    })
})
websocketServer.on('connection', (ws) => {
    ws.on('message', (message) => {
        if (!auth.requestSession(ws.request)) ws.close(1008)
        else if (String(message) === 'ping') ws.send('pong')
    })
    ws.on('error', () => {
        console.log('[WEBSOCKET SERVER] disconnect error')
    })
})

/* 开始监听/启动服务（指定3000端口与成功回调） */
mainServer.listen(Number(process.env.GAME_REQ_PORT || 3000), process.env.GAME_REQ_HOST, () => {
    setInterval(() => {
        try { gameSendHistory.prune() } catch { console.error('[GAME SEND] 无法清理过期历史') }
    }, 86400000).unref()
    for (const channel of notifications) channel.start()
    checkinService.start()
    for (const service of otherCheckinServices) service.start()
    console.log(`应用实例，访问地址为 ${useTls ? 'https' : 'http'}://localhost:${mainServer.address().port}`)
})
