import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { request } from 'node:https'
import { phoneNetwork, startPhone } from '../src/phone.js'
import { client, fixture } from './fixture.js'

test('手机访问只选择本机的私网地址，跳过隧道、回环和公网，多网卡须指定', () => {
  const ip = (address, prefix=24) => ({family:'IPv4', address, cidr:address+'/'+prefix})
  const interfaces = {en0:[ip('192.168.1.3')], en1:[ip('203.0.113.1')], lo0:[ip('127.0.0.1')], utun0:[ip('10.1.2.3')]}
  assert.deepEqual(phoneNetwork(undefined, interfaces), {address:'192.168.1.3',prefix:24})
  for (const host of ['0.0.0.0','127.0.0.1','203.0.113.1','192.168.1.4']) {
    assert.throws(()=>phoneNetwork(host, interfaces))
  }
  interfaces.en2 = [ip('172.16.2.3',16)]
  assert.throws(()=>phoneNetwork(undefined, interfaces),/多个/)
  assert.deepEqual(phoneNetwork('172.16.2.3',interfaces),{address:'172.16.2.3',prefix:16})
  assert.throws(()=>phoneNetwork(undefined,{en0:[ip('192.168.1.3',8)]}))
})

// Exercise both listeners without exposing the test fixture to the LAN.
async function setup(t) {
  const app = await fixture()
  t.after(()=>app.close())
  const phone = await startPhone({localPort:Number(new URL(app.url).port), port:0, network:{address:'127.0.0.1',prefix:8}})
  t.after(()=>phone.close())
  function send(path, headers={}, body) {
    return new Promise((resolve,reject)=>{
      const req = request(phone.url+path, {
        method:body===undefined?'GET':'POST', headers, ca:phone.certificate.toString(), agent:false
      }, res=>{
        let text = ''
        res.setEncoding('utf8')
        res.on('data',chunk=>{text+=chunk})
        res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text}))
        res.on('error',reject)
      })
      req.on('error',reject)
      req.end(body)
    })
  }
  const pair = (code, origin=phone.url)=>send('/pair', {origin,'Content-Type':'application/x-www-form-urlencoded'}, 'code='+code)
  return {app,phone,send,pair}
}

test('手机须完成一次性配对，页面令牌与电脑隔离，同一对话可在电脑打开',async t=>{
  const {app,phone,send,pair} = await setup(t)
  const local = await client(app)
  const login = await send('/')
  assert.match(login.text,/配对码/)
  assert.doesNotMatch(login.text,/desk-token/)
  assert.ok(!login.text.includes(phone.code))
  assert.equal((await send('/app.js')).status,401)
  assert.equal((await send('/',{host:new URL(app.url).host})).status,403)
  assert.equal((await send('/',{'sec-fetch-site':'cross-site'})).status,403)
  assert.equal((await pair(phone.code,app.url)).status,403)
  const result = await pair(phone.code)
  assert.equal(result.status,303)
  assert.equal(result.headers.location,'/')
  const raw = result.headers['set-cookie'][0]
  assert.match(raw,/; Path=\/; Secure; HttpOnly; SameSite=Strict;/)
  const cookie = raw.split(';')[0]
  assert.equal((await pair(phone.code)).status,403)
  assert.doesNotMatch((await send('/')).text,/desk-token/)
  const page = await send('/',{cookie})
  const token = page.text.match(/name="desk-token" content="([^"]+)"/)[1]
  assert.equal((await local.post('profiles',{}, {'x-desk-token':token})).status,403)
  assert.equal((await send('/app.js',{cookie})).status,200)
  assert.equal((await send('/server.js',{cookie})).status,404)
  const headers = {cookie,origin:phone.url,'x-desk-token':token,'Content-Type':'application/json'}
  const profiles = extra => send('/api/profiles',{...headers,...extra},'{}')
  assert.equal((await profiles({cookie:''})).status,401)
  assert.equal((await profiles({'x-desk-token':''})).status,401)
  assert.equal((await profiles({origin:app.url})).status,403)
  assert.equal((await profiles({'Content-Type':'text/plain'})).status,415)
  assert.deepEqual(JSON.parse((await profiles()).text),await local.api('profiles'))
  const id = randomUUID(), profile = 'demo'
  const response = await send('/api/ask', headers, JSON.stringify({
    id,profile,prompt:'手机发送',revision:0,route:'',model:'',effort:''
  }))
  assert.match(response.headers['content-type'],/ndjson/)
  const events = response.text.trim().split('\n').map(line=>JSON.parse(line))
  assert.ok(events.some(item=>item.type==='delta'))
  assert.equal(events.at(-1).type,'done')
  await phone.close()
  await assert.rejects(send('/'),{code:'ECONNREFUSED'})
  const {messages} = await local.api('openChat',{id,profile})
  assert.equal(messages[0].text,'手机发送')
  assert.equal(messages[1].text,'收到，这里是 demo。')
})

test('输错五次后即使配对码正确也拒绝访问', async t=>{
  const {phone,pair} = await setup(t)
  for (let i=0;i<5;i++) assert.equal((await pair('invalid')).status,403)
  assert.equal((await pair(phone.code)).status,403)
})
