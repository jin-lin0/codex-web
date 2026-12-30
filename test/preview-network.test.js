import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { gzipSync } from 'node:zlib'
import { PreviewQueue, withDeadline } from '../src/preview-queue.js'
import { proxySelector, validateProxy } from '../src/preview-proxy.js'
import { resolvePublic } from '../src/preview-access.js'
import { navigate } from '../src/preview.js'

test('浏览器按顺序获取空位，取消、排队超时和运行失败均会释放名额',async()=>{
  const queue=new PreviewQueue(1,80)
  const parent=new AbortController(), cancelled=new AbortController()
  const first=Promise.withResolvers()
  const start=(fn,signal=parent.signal)=>queue.run(signal,fn)
  const order=[]
  const running=start(()=>first.promise)
  const dropped=start(()=>assert.fail(),cancelled.signal)
  const second=start(()=>{order.push(2);throw new Error('fixture')})
  const third=start(()=>order.push(3))
  cancelled.abort()
  await assert.rejects(dropped,{name:'AbortError'})
  assert.deepEqual(order,[])
  first.resolve()
  await assert.rejects(second,/fixture/)
  await Promise.all([running,third])
  assert.deepEqual(order,[2,3])
  const release=Promise.withResolvers()
  const held=start(()=>release.promise)
  await assert.rejects(start(()=>assert.fail()),/排队超时/)
  release.resolve()
  await held
  assert.equal(await start(()=>42),42)
})

test('执行超时独立于等待，DNS 返回过晚时可中断，外部停止保留原始原因',async()=>{
  const parent=new AbortController()
  const lookup=()=>new Promise(()=>{})
  const run=()=>withDeadline(parent.signal,40,()=>new Error('总超时'),
    signal=>resolvePublic('example.test',signal,lookup))
  await assert.rejects(run(),/总超时/)
  let calls=0
  const addresses=await resolvePublic('example.test',parent.signal,async()=>{
    if (!calls++) throw Object.assign(new Error(),{code:'EAI_AGAIN'})
    return [{address:'1.1.1.1'}]
  })
  assert.deepEqual(addresses,['1.1.1.1'])
  assert.equal(calls,2)
  await assert.rejects(resolvePublic('example.test',parent.signal,async()=>{
    throw Object.assign(new Error('private'),{code:'ENOTFOUND'})
  }),{message:'DNS 解析失败（ENOTFOUND） · example.test。'})
  const pending=run()
  parent.abort(new Error('停止任务'))
  await assert.rejects(pending,/停止任务/)
})

test('代理配置由服务端选择，支持大小写、端口和域名排除，本地预览不走代理',()=>{
  const env={HTTP_PROXY:'http://proxy.test',https_proxy:'https://secure.test',
    NO_PROXY:'.skip.test,port.test:8080,[2606:4700:4700::1111]'}
  const proxy=proxySelector({browserProxy:'env'},env)
  assert.equal(proxy(new URL('https://example.test')).hostname,'secure.test')
  assert.equal(proxy(new URL('http://example.test')).hostname,'proxy.test')
  for (const host of ['localhost:5173','127.0.0.1:1234','[::1]:3000','sub.skip.test','skip.test','port.test:8080','[2606:4700:4700::1111]']) {
    assert.equal(proxy(new URL('http://'+host)),undefined)
  }
  assert.ok(proxy(new URL('https://noskip.test')))
  assert.ok(proxy(new URL('http://port.test:8081')))
  const url=new URL('https://example.test')
  assert.equal(proxySelector({browserProxy:'direct'},env)(url),undefined)
  assert.throws(()=>proxySelector({browserProxy:'env'},{ALL_PROXY:'socks5://invalid.test'})(url),/代理配置无效/)
  for (const browserProxyUrl of ['','http://127.0.0.1:80','http://external.test:8080',
    'http://user:password@localhost:8080','http://localhost:8080/?key=x','file:///tmp/test']) {
    assert.throws(()=>validateProxy({browserProxy:'local',browserProxyUrl}),/本机/)
  }
})

async function listen(t,server) {
  const sockets=new Set()
  server.on('connection',socket=>{
    sockets.add(socket)
    socket.on('close',()=>sockets.delete(socket))
    socket.on('error',()=>{})
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve=>server.close(resolve))
  })
  return 'http://127.0.0.1:'+server.address().port
}

// Drive the production interception handler with one synthetic CDP GET.
async function documentGET(url,access,signal) {
  let handler,response
  const diagnostics=[]
  const client={
    on(_,fn) { handler=fn },
    async send(method,params) {
      if (method==='Page.navigate') {
        const headers={Cookie:'private',Authorization:'private','Proxy-Authorization':'private'}
        await handler({requestId:'1',resourceType:'Document',request:{url:url.href,method:'GET',headers}})
      }
      if (method==='Fetch.fulfillRequest') response=params
      return {}
    }
  }
  const stop=new AbortController()
  try {
    await navigate(client,{url,access},signal || stop.signal,(_,message)=>diagnostics.push(message))
    signal?.throwIfAborted()
    return {body:Buffer.from(response.body,'base64').toString(),diagnostics}
  } finally { stop.abort() }
}

test('公网传输和解压分别计量，资源或请求超限标记页面不完整',async t=>{
  const big=gzipSync(Buffer.alloc(8*1024*1024+1))
  const chunk=gzipSync(Buffer.alloc(8*1024*1024-1024))
  const url=new URL(await listen(t,createServer((req,res)=>{
    if (req.url==='/') return res.end('ok')
    res.writeHead(200,{'content-encoding':'gzip'}).end(req.url==='/big'?big:chunk)
  })))
  const stop=new AbortController()
  t.after(()=>stop.abort())
  const access={local:false,resource:async value=>({url:new URL(value),addresses:['127.0.0.1']})}
  let handler,code
  const get=path=>handler({requestId:'1',resourceType:path==='/'?'Document':'Script',
    request:{method:'GET',url:new URL(path,url).href,headers:{}}})
  const client={on(_,fn){handler=fn},async send(name,params){
    if (name==='Page.navigate') await get('/')
    if (name==='Fetch.fulfillRequest') code=params.responseCode
    return {}
  }}
  const start=()=>navigate(client,{url,access},stop.signal,()=>{})
  const checkPage=await start()
  for (let i=0;i<6;i++) {
    await get('/chunk')
    assert.equal(code,200)
  }
  assert.equal(checkPage(),undefined)
  await get('/chunk')
  assert.equal(code,413)
  assert.match(checkPage(),/整页资源超过 48 MiB/)
  const checkFile=await start()
  await get('/big')
  assert.equal(code,413)
  assert.match(checkFile(),/解压后单个资源超过 8 MiB/)
  const checkCount=await start()
  for (let i=0;i<400;i++) await get('/')
  assert.throws(checkCount,/页面请求超过 400 次/)
})

test('代理按核验过的 IP 建隧道，保留域名，只向代理发认证；拒绝认证不直连、不重试',async t=>{
  const proxy=createServer()
  const connections=[]
  let forwarded
  proxy.on('connect',(req,socket)=>{
    connections.push([req.url,req.headers['proxy-authorization']])
    if (connections.length>1) return socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    socket.once('data',chunk=>{
      forwarded=chunk.toString()
      socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK')
    })
  })
  const address=await listen(t,proxy)
  const url=new URL('http://example.test/path?value=private')
  const proxyFor=proxySelector({browserProxy:'env'},{HTTP_PROXY:address.replace('://','://user:pass@')})
  const access={proxyFor,resource:async()=>({url,addresses:['1.1.1.1']})}
  assert.equal((await documentGET(url,access)).body,'OK')
  assert.deepEqual(connections,[['1.1.1.1:80','Basic dXNlcjpwYXNz']])
  assert.match(forwarded,/host: example\.test/i)
  assert.doesNotMatch(forwarded,/cookie|authorization|user:pass/i)
  await assert.rejects(documentGET(url,access),error=>{
    assert.match(error.message,/代理认证失败.*407/)
    assert.doesNotMatch(error.message,/private|pass|127\.0\.0\.1/)
    return true
  })
  assert.equal(connections.length,2)
})

test('代理握手阻塞时取消连接并停止，不重试',{timeout:5000},async t=>{
  const proxy=createServer()
  const closed=Promise.withResolvers()
  let calls=0
  proxy.on('connect',(_,socket)=>{
    calls++
    socket.resume()
    socket.once('end',()=>{socket.destroy();closed.resolve()})
  })
  const browserProxyUrl=await listen(t,proxy)
  const url=new URL('https://example.test/')
  const access={proxyFor:proxySelector({browserProxy:'local',browserProxyUrl},{}),
    resource:async()=>({url,addresses:['1.1.1.1']})}
  const parent=new AbortController()
  const result=documentGET(url,access,parent.signal)
  await once(proxy,'connect')
  parent.abort()
  await assert.rejects(result,{name:'AbortError'})
  await closed.promise
  assert.equal(calls,1)
})

test('仅对临时故障重试，复查权限并记录原因，遵守 Retry-After 和总次数上限',async t=>{
  let calls=0,checks=0
  const last=Promise.withResolvers()
  const url=new URL(await listen(t,createServer((req,res)=>{
    calls++
    if (calls===9) last.resolve()
    if (calls===1) return req.socket.destroy()
    if (calls===2 || req.url.startsWith('/down')) return res.writeHead(503).end()
    if (req.url.startsWith('/limited')) return res.writeHead(429,{'retry-after':'30'}).end()
    if (req.url.startsWith('/denied')) return res.writeHead(403).end()
    res.end('ok')
  })))
  const access={resource:async()=>{checks++;return {url,addresses:['127.0.0.1']}}}
  const result=await documentGET(url,access)
  assert.equal(result.body,'ok')
  assert.equal(checks,3)
  assert.match(result.diagnostics[0],/ECONNRESET/)
  assert.match(result.diagnostics[1],/503/)
  url.pathname='/down'
  url.search='?token=private'
  await assert.rejects(documentGET(url,access),/已尝试 3 次 · 页面返回 HTTP 503。$/)
  url.pathname='/limited'
  await assert.rejects(documentGET(url,access),/已尝试 1 次 · 页面返回 HTTP 429。$/)
  url.pathname='/denied'
  await assert.rejects(documentGET(url,access),/已尝试 1 次 · 页面返回 HTTP 403。网站拒绝访问。$/)
  assert.equal(calls,8)
  const parent=new AbortController()
  url.pathname='/down'
  const next=documentGET(url,access,parent.signal)
  await last.promise
  parent.abort()
  await assert.rejects(next,{name:'AbortError'})
  assert.equal(calls,9)
})
