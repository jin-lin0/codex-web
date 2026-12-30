import { get as httpGet } from 'node:http'
import { get as httpsGet } from 'node:https'
import { isIP } from 'node:net'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as wait } from 'node:timers/promises'
import { brotliDecompress, gunzip, inflate } from 'node:zlib'
import { check, WebError } from './validation.js'
import { previewAgents } from './preview-proxy.js'
import { withDeadline } from './preview-queue.js'

const formats=new Map([['gzip',promisify(gunzip)],['br',promisify(brotliDecompress)],['deflate',promisify(inflate)]])
const MiB=1024*1024
// Only an ownership-checked loopback page receives the larger build budget.
// Browser network permissions, outgoing headers and model payloads are separate.
const projectBudget={resource:64,page:256,requests:2400}
const publicBudget={resource:8,page:48,requests:400}
const redirects=new Set([301,302,303,307,308])

function withinLimit(ok,message) {
  if (!ok) throw new WebError(message,413,'previewLimit')
}

function charge(quota,kind,bytes) {
  quota[kind]+=bytes
  withinLimit(quota[kind]<=quota.budget.page*MiB,'整页资源超过 '+quota.budget.page+' MiB（'+
    (kind==='wire'?'传输':'解压后')+'）。')
}

async function readResponse(res,quota) {
  const limit=quota.budget.resource*MiB
  const oversized='单个资源超过 '+quota.budget.resource+' MiB。'
  const chunks=[]
  let size=0
  for await (const chunk of res) {
    charge(quota,'wire',chunk.length)
    size+=chunk.length
    withinLimit(size<=limit,oversized)
    chunks.push(chunk)
  }
  let body=Buffer.concat(chunks)
  const encoding=res.headers['content-encoding']
  if (encoding && encoding!=='identity') {
    const decode=formats.get(encoding)
    check(decode,'不支持的响应压缩格式。')
    try { body=await decode(body,{maxOutputLength:limit}) }
    catch (error) {
      if (error.code==='ERR_BUFFER_TOO_LARGE') throw new WebError('解压后'+oversized,413,'previewLimit')
      throw error
    }
  }
  // Compressed bytes and decoded bytes each have their own page ceiling.
  charge(quota,'decoded',body.length)
  const headers=[]
  for (const name of ['content-security-policy','access-control-allow-origin','cross-origin-resource-policy','x-content-type-options']) {
    if (res.headers[name]) headers.push({name,value:res.headers[name]})
  }
  return {code:res.statusCode,body,headers,mime:res.headers['content-type'] || 'application/octet-stream'}
}

const transientStatus=new Set([408,429,500,502,503,504])
const transient=new Map([
  ['ECONNRESET','连接被重置'],['ETIMEDOUT','请求超时'],['ECONNREFUSED','连接被拒绝'],
  ['EHOSTUNREACH','无法到达主机'],['ENETUNREACH','网络不可达'],['EPIPE','连接中断'],
  ['ERR_STREAM_PREMATURE_CLOSE','响应提前中断'],['EAI_AGAIN','DNS 暂时不可用']
])

// Map only known codes. Native error messages can contain credentials, IPs,
// query strings or private paths and must not be sent to the model.
function networkMessage(error) {
  if (error instanceof WebError) return error.message
  const code=error.code || ''
  const prefix=error.proxy?'代理连接失败 · ':''
  if (transient.has(code)) return prefix+transient.get(code)+'（'+code+'）。'
  if (code==='ENOTFOUND') return prefix+'DNS 解析失败（ENOTFOUND）。'
  if (/^(?:ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_)[A-Z0-9_]+$/.test(code))
    return prefix+'TLS 握手或证书校验失败（'+code+'）。'
  if (/^Z_/.test(code)) return '无法解压网页响应。'
  return prefix+'网络请求失败，请检查网络和代理设置。'
}

function retryDelay(value) {
  if (value==null) return 0
  const ms=/^\d+$/.test(value) ? Number(value)*1000 : Date.parse(value)-Date.now()
  return Number.isFinite(ms) ? Math.max(ms,0) : Infinity
}

// Each attempt has a wall-clock deadline including TCP establishment, proxy
// handshake, TLS and body transfer. Socket idle timers miss stalled connects.
async function fetchResource(request,{url,verify},address,signal,quota,proxy) {
  const secure=url.protocol==='https:'
  const host=url.hostname.replace(/^\[|\]$/g,'')
  const headers={host:url.host,accept:request.headers.Accept || '*/*','accept-encoding':'identity'}
  if (request.headers['User-Agent']) headers['user-agent']=request.headers['User-Agent']
  if (request.headers.Origin) headers.origin=request.headers.Origin
  const response=await new Promise((resolve,reject)=>{
    const req=(secure ? httpsGet : httpGet)({
      hostname:address,port:url.port || (secure?443:80),path:url.pathname+url.search,
      servername:secure && !isIP(host) ? host : undefined,headers,signal,
      previewSignal:signal,agent:quota.agent(secure,proxy)
    },resolve)
    req.on('error',reject)
  })
  const code=response.statusCode
  if (redirects.has(code)) {
    response.destroy()
    return {code,location:response.headers.location}
  }
  if ((code>=400 && request.resourceType==='Document') || transientStatus.has(code)) {
    response.destroy()
    const hint={401:'需要登录。',403:'网站拒绝访问。',404:'找不到页面。'}[code] || ''
    throw Object.assign(new WebError('页面返回 HTTP '+code+'。'+hint),{
      httpStatus:code,retryAfter:response.headers['retry-after']
    })
  }
  const result=await readResponse(response,quota)
  if (verify) {
    await verify()
    result.asset=basename(decodeURIComponent(url.pathname)).slice(0,100)
  }
  return result
}

// Retry only the intercepted GET, never the browser actions. Recheck access
// on every attempt (especially ownership of loopback servers and Vite files).
async function readPage(request,resourceType,signal,quota,access,report) {
  const limit=resourceType==='Document'?3:2
  for (let attempt=1;;attempt++) {
    const resource=await access.resource(request.url,resourceType)
    const {url,addresses}=resource
    const proxy=access.proxyFor?.(url)
    const address=addresses[(attempt-1)%addresses.length]
    const label=url.hostname+' · '+(proxy?'代理':'直连')
    const timeout=()=>Object.assign(new Error(),{code:'ETIMEDOUT'})
    let result
    try {
      const input={headers:request.headers,resourceType}
      result=await withDeadline(signal,15000,timeout,child=>fetchResource(input,resource,address,child,quota,proxy))
    } catch (error) {
      signal.throwIfAborted()
      if (error.code==='previewLimit') throw error
      const reason=networkMessage(error)
      const retry=transient.has(error.code) || transientStatus.has(error.httpStatus)
      const delay=Math.max(200*2**(attempt-1),retryDelay(error.retryAfter))
      if (!retry || attempt>=limit || delay>2000 || quota.retries>=12 || quota.requests>=quota.budget.requests) {
        throw new WebError(label+' · 已尝试 '+attempt+' 次 · '+reason)
      }
      quota.retries++
      quota.requests++
      report('warning',resourceType+' · '+label+' · '+reason+' 将进行第 '+(attempt+1)+' 次尝试。')
      await wait(delay,null,{signal})
      continue
    }
    if (redirects.has(result.code)) {
      check(++quota.redirects<=16 && result.location,'重定向过多或缺少地址。')
      const target=URL.parse(result.location,url)
      check(target,'重定向地址无效。')
      const {url:next}=await access.resource(target.href,resourceType)
      return {code:result.code,body:Buffer.alloc(0),mime:'text/plain',headers:[{name:'Location',value:next.href}]}
    }
    return result
  }
}

function csp(access) {
  const site=!access?'':access.local?" 'self'":" 'self' https: http:"
  return [
    "default-src 'none'", "sandbox allow-scripts allow-same-origin",
    "base-uri 'self'", "form-action 'none'", "object-src 'none'",
    "script-src 'unsafe-inline' 'unsafe-eval' blob:"+site,
    "style-src 'unsafe-inline'"+site, "img-src data: blob:"+site,
    "font-src data:"+site, "media-src data: blob:"+site,
    access?'connect-src'+site:"connect-src 'none'"
  ].join('; ')
}

// Chrome has no direct network route. Check the main document, redirects,
// subresources and subsequent navigations against the same per-call scope.
export async function navigate(client,source,signal,report) {
  const {send,on}=client
  const {html,url,access}=source
  const budget=access?.local ? projectBudget : publicBudget
  const quota={budget,wire:0,decoded:0,requests:0,redirects:0,retries:0,agent:previewAgents(signal)}
  const entry=url?.href || 'https://preview.invalid/'
  const policy=csp(access)
  let failure,incomplete
  async function respond({requestId,request,resourceType}) {
    let response
    try {
      withinLimit(++quota.requests<=budget.requests,'页面请求超过 '+budget.requests+' 次。')
      check(request.method==='GET','浏览器验证仅允许 GET 请求。')
      if (url) response=await readPage(request,resourceType,signal,quota,access,report)
      else {
        check(request.url===entry && resourceType==='Document')
        response={code:200,body:Buffer.from(html),mime:'text/html; charset=utf-8'}
      }
      if (response.code>=400) {
        report('error','HTTP '+response.code+' · '+(response.asset || resourceType))
      } else if (response.asset && resourceType==='Script' && /^text\/html\b/i.test(response.mime)) {
        report('error','Vite 脚本返回了 HTML · '+response.asset)
      }
    } catch (error) {
      if (signal.aborted) return
      if (resourceType==='Document') failure=networkMessage(error)
      else report('warning',resourceType+' · '+networkMessage(error))
      const limited=error.code==='previewLimit'
      if (limited) incomplete ??= resourceType+' · '+error.message
      response={code:limited?413:403,body:Buffer.alloc(0),mime:'text/plain'}
    }
    await send('Fetch.fulfillRequest',{requestId,responseCode:response.code,
      responseHeaders:[...(response.headers||[]),{name:'Content-Type',value:response.mime},{name:'Content-Security-Policy',value:policy},
        {name:'Cache-Control',value:'no-store'},{name:'Referrer-Policy',value:'no-referrer'}],
      body:response.body.toString('base64')})
  }
  on('Fetch.requestPaused',event=>respond(event).catch(()=>{}))
  await send('Fetch.enable',{patterns:[{urlPattern:'*'}]})
  const result=await send('Page.navigate',{url:entry})
  check(!result.errorText && !failure,failure || '浏览器未能打开页面。')
  return ()=>{
    check(!failure,failure)
    return incomplete
  }
}
