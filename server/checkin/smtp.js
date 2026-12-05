import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import nodemailer from 'nodemailer'

export const SMTP_PORTS = [25, 465, 587, 2525]
const blocked = new BlockList()
for (const [address, bits] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
    ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
    ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]
]) blocked.addSubnet(address, bits)
for (const [address, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
    blocked.addSubnet(address, bits, 'ipv6')
}
const publicIpv6 = new BlockList()
publicIpv6.addSubnet('2000::', 3, 'ipv6')

export function isPublicSmtpAddress(address) {
    const family = isIP(address)
    if (family === 4) return !blocked.check(address)
    return family === 6 && !address.includes('%') && publicIpv6.check(address, 'ipv6') && !blocked.check(address, 'ipv6')
}

export const isSmtpHostname = (host) => !isIP(host) && host.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(host) &&
    !/\.(localhost|local|internal|test|invalid|example|onion|home\.arpa)$/i.test(host)

const policyError = () => Object.assign(new Error('Blocked SMTP destination'), { code: 'SMTP_ADDRESS' })
export async function sendSmtp(config, message, { resolve = lookup, createTransport = nodemailer.createTransport } = {}) {
    if (!isSmtpHostname(config.host) || !SMTP_PORTS.includes(config.port)) throw policyError()
    // Resolve once and connect to a vetted IP. TLS still authenticates the original hostname.
    let timer
    const addresses = await Promise.race([
        resolve(config.host + '.', { all: true }),
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(Object.assign(new Error('SMTP lookup timed out'), { code: 'ETIMEDOUT' })), 5000)
        })
    ]).finally(() => clearTimeout(timer))
    if (!addresses.length || addresses.some(({ address }) => !isPublicSmtpAddress(address))) throw policyError()
    const target = addresses.find(({ family }) => family === 4) || addresses[0]
    const transport = createTransport({
        host: target.address,
        port: config.port,
        secure: config.mode === 'tls',
        requireTLS: config.mode !== 'tls',
        tls: { servername: config.host, rejectUnauthorized: true, minVersion: 'TLSv1.2' },
        auth: { user: config.username, pass: config.password },
        connectionTimeout: 10000,
        greetingTimeout: 10000,
        socketTimeout: 15000,
        logger: false,
        debug: false,
        disableFileAccess: true,
        disableUrlAccess: true
    })
    const result = await transport.sendMail({
        ...message,
        from: { address: config.fromAddress, name: '每日签到' },
        to: { address: config.toAddress, name: '' },
        signal: AbortSignal.timeout(30000)
    })
    if (!result.accepted?.length) throw Object.assign(new Error('SMTP recipient not accepted'), { code: 'EENVELOPE' })
}
