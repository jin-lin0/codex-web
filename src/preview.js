import { get as httpGet, Agent as HttpAgent } from 'node:http'
import { get as httpsGet, Agent as HttpsAgent } from 'node:https'
import { isIP } from 'node:net'
import { promisify } from 'node:util'
import { brotliDecompress, gunzip, inflate } from 'node:zlib'
import { check, WebError } from './validation.js'
import { pageURL } from './preview-access.js'

const formats=new Map([['gzip',promisify(gunzip)],['br',promisify(brotliDecompress)],['deflate',promisify(inflate)]])
const limit=8*1024*1024
const redirects=new Set([301,302,303,307,308])

function charge(quota,bytes) {
  quota.bytes+=bytes
  check(quota.bytes<=48*1024*1024,'页面资源过大。')
}

async function readResponse(res,quota) {
  const chunks=[]
  let size=0
  for await (const chunk of res) {
    charge(quota,chunk.length)
    size+=chunk.length
    check(size<=limit,'资源过大。')
    chunks.push(chunk)
  }
  let body=Buffer.concat(chunks)
  const encoding=res.headers['content-encoding']
  if (encoding && encoding!=='identity') {
    const decode=formats.get(encoding)
    check(decode,'不支持的响应压缩格式。')
    body=await decode(body,{maxOutputLength:limit})
    charge(quota,body.length)
  }
  const headers=[]
  for (const name of ['content-security-policy','access-control-allow-origin','cross-origin-resource-policy','x-content-type-options']) {
    if (res.headers[name]) headers.push({name,value:res.headers[name]})
  }
  return {code:res.statusCode,body,headers,mime:res.headers['content-type'] || 'application/octet-stream'}
}

// Make the connection to the validated address. Do not forward cookies,
// authorization headers, form bodies or a browser-supplied proxy.
async function readPage(url,request,signal,quota,access) {
  const secure=url.protocol==='https:'
  const host=url.hostname.replace(/^\[|\]$/g,'')
  const headers={host:url.host,accept:request.headers.Accept || '*/*','accept-encoding':'identity'}
  if (request.headers['User-Agent']) headers['user-agent']=request.headers['User-Agent']
  if (request.headers.Origin) headers.origin=request.headers.Origin
  const addresses=await access.hosts(url)
  for (const address of addresses) {
    signal.throwIfAborted()
    let response
    try {
      response=await new Promise((resolve,reject)=>{
        const req=(secure ? httpsGet : httpGet)({
          hostname:address,port:url.port || (secure?443:80),path:url.pathname+url.search,
          servername:secure && !isIP(host) ? host : undefined,headers,signal,
          agent:secure ? quota.https : quota.http
        },resolve)
        req.on('error',reject)
        req.setTimeout(7000,()=>req.destroy(new Error('timeout')))
      })
    } catch (error) {
      if (address===addresses.at(-1) || !['ENETUNREACH','EHOSTUNREACH','ECONNREFUSED'].includes(error.code)) throw error
      continue
    }
    if (redirects.has(response.statusCode)) {
      response.destroy()
      check(++quota.redirects<=16 && response.headers.location,'重定向过多或缺少地址。')
      const next=pageURL(new URL(response.headers.location,url).href,quota.webPort)
      await access.hosts(next)
      return {code:response.statusCode,body:Buffer.alloc(0),mime:'text/plain',headers:[{name:'Location',value:next.href}]}
    }
    return readResponse(response,quota)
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
  const {html,url,access,webPort}=source
  const pool={keepAlive:true,maxSockets:8,maxTotalSockets:32}
  const quota={bytes:0,requests:0,redirects:0,webPort,http:new HttpAgent(pool),https:new HttpsAgent(pool)}
  signal.addEventListener('abort',()=>{quota.http.destroy();quota.https.destroy()},{once:true})
  const entry=url?.href || 'https://preview.invalid/'
  const policy=csp(access)
  let failure
  async function respond({requestId,request,resourceType}) {
    let response
    try {
      check(++quota.requests<=400 && request.method==='GET')
      if (url) response=await readPage(pageURL(request.url,webPort),request,signal,quota,access)
      else {
        check(request.url===entry && resourceType==='Document')
        response={code:200,body:Buffer.from(html),mime:'text/html; charset=utf-8'}
      }
      if (response.code>=400) {
        if (resourceType==='Document') failure='页面返回 HTTP '+response.code+'。'
        report('error','HTTP '+response.code+' · '+resourceType)
      }
    } catch (error) {
      if (resourceType==='Document') failure=error instanceof WebError ? error.message : '无法访问页面，请检查网址、网络或服务状态。'
      else report('warning','资源已拦截或无法加载 · '+resourceType)
      response={code:403,body:Buffer.alloc(0),mime:'text/plain'}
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
  return ()=>check(!failure,failure)
}
