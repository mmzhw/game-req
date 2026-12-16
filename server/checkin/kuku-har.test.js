import assert from 'node:assert/strict'
import test from 'node:test'
import { parseKukuHar } from '../../src/utils/kuku-har.ts'

const url = 'https://kuku.baidu.com/act/v2/component/lottery/homeinfo'
const har = (...requests) => JSON.stringify({ log: { entries: requests.map(request => ({ request })) } })
const cookie = { name: 'BDUSS', value: 'test~value==' }

test('Kuku HAR extracts only BDUSS from cookie arrays or split HTTP/2 request headers', () => {
    const headers = [{ name: 'cookie', value: 'BDUSS_BFESS=other' }, { name: 'Cookie', value: 'x=1; BDUSS=test~value==; STOKEN=other' }]
    assert.equal(parseKukuHar(har({ url, headers })), 'BDUSS=test~value==')
    assert.equal(parseKukuHar(har({ url, cookies: [cookie] })), 'BDUSS=test~value==')
    assert.equal(parseKukuHar(har({ url, cookies: [cookie], headers }, { url, headers })), 'BDUSS=test~value==')
})

test('Kuku HAR ignores unrelated origins and rejects conflicting or malformed credentials', () => {
    for (const other of ['http://kuku.baidu.com', 'https://kuku.baidu.com.example.com', 'https://kuku.baidu.com:8443', 'blob:' + url]) {
        assert.throws(() => parseKukuHar(har({ url: other, cookies: [cookie] })), /找不到/)
    }
    assert.throws(() => parseKukuHar(har({ url, cookies: [cookie] }, { url, headers: [{ name: 'cookie', value: 'BDUSS=second' }] })), /多个不同/)
    assert.throws(() => parseKukuHar(har({ url, cookies: [{ name: 'BDUSS', value: 'a\r\nb' }] })), /格式不正确/)
    assert.throws(() => parseKukuHar(har({ url, headers: [{ name: 'cookie', value: 'BDUSS=test\r\n' }] })), /格式不正确/)
    assert.throws(() => parseKukuHar('test~value=='), { message: '无法解析 HAR 文件，请重新导出' })
})
