import { Agent as HttpAgent, request as httpRequest } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { connect as connectTLS } from 'node:tls'
import { check, WebError } from './validation.js'

const loopback=new Set(['localhost','127.0.0.1','[::1]'])

export function validateProxy(policy) {
  const {browserProxy:mode,browserProxyUrl:value}=policy
  check(['env','direct','local'].includes(mode),'请选择浏览器联网方式。')
  if (mode!=='local' && !value) return
  const url=URL.parse(value)
  check(/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}\/?$/i.test(value)
    && url && Number(url.port)>=1024,'请填写本机 HTTP 或 HTTPS 代理地址和端口（1024–65535），不含账号或路径。')
}

function bypass(url,list) {
  const host=url.hostname.replace(/\.$/,'')
  const port=url.port || (url.protocol==='https:'?'443':'80')
  return list.toLowerCase().split(/[,\s]+/).some(rule=>{
    if (rule==='*') return true
    const match=rule.match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/)
    if (!match || (match[2] && match[2]!==port)) return false
    const domain=match[1].replace(/^\*?\./,'').replace(/\.$/,'')
    return !!domain && (host===domain || host.endsWith('.'+domain))
  })
}

// Only the server's environment may supply remote or authenticated proxies.
// Never put credentials into a tool argument, result or saved policy.
export function proxySelector(policy,env) {
  validateProxy(policy)
  const http=env.http_proxy || env.HTTP_PROXY
  const https=env.https_proxy || env.HTTPS_PROXY
  const all=env.all_proxy || env.ALL_PROXY
  const exceptions=env.no_proxy || env.NO_PROXY || ''
  return url=>{
    if (loopback.has(url.hostname) || policy.browserProxy==='direct') return
    if (policy.browserProxy==='local') return new URL(policy.browserProxyUrl)
    if (bypass(url,exceptions)) return
    const value=(url.protocol==='https:' ? https || http : http) || all
    if (!value) return
    const proxy=URL.parse(value)
    check(proxy && ['http:','https:'].includes(proxy.protocol) && proxy.pathname==='/' && !proxy.search && !proxy.hash,
      '代理配置无效。浏览器验证需要支持 CONNECT 的 HTTP 或 HTTPS 代理。')
    return proxy
  }
}

// CONNECT a numeric address already approved by pageAccess. Letting a proxy
// resolve the destination again could turn a checked public name into a LAN IP.
function tunnel(proxy,secure,options,done) {
  const address=options.host
  if (!isIP(address)) return done(new WebError('代理目标地址未通过验证。'))
  const target=(isIP(address)===6?'['+address+']':address)+':'+options.port
  const headers={host:target}
  if (proxy.username || proxy.password) {
    try {
      const auth=decodeURIComponent(proxy.username)+':'+decodeURIComponent(proxy.password)
      headers['proxy-authorization']='Basic '+Buffer.from(auth).toString('base64')
    } catch { return done(new WebError('代理认证信息格式无效。')) }
  }
  const request=proxy.protocol==='https:'?httpsRequest:httpRequest
  const req=request({hostname:proxy.hostname.replace(/^\[|\]$/g,''),port:proxy.port || undefined,
    method:'CONNECT',path:target,headers,agent:false,signal:options.previewSignal})
  let connected=false
  req.once('error',error=>{
    if (!connected) done(Object.assign(error,{proxy:true}))
  })
  req.once('connect',(res,socket,head)=>{
    connected=true
    if (res.statusCode!==200 || head.length) {
      socket.destroy()
      const error=new WebError(res.statusCode===407 ? '代理认证失败（HTTP 407）。' : '代理隧道失败（HTTP '+res.statusCode+'）。')
      error.httpStatus=res.statusCode
      error.retryAfter=res.headers['retry-after']
      return done(error)
    }
    // Keep the original host for SNI and certificate verification. Never
    // send proxy authentication headers inside the tunnel.
    done(null,secure ? connectTLS({socket,host:address,servername:options.servername}) : socket)
  })
  req.end()
}

export function previewAgents(signal) {
  const pools=new Map()
  signal.addEventListener('abort',()=>{
    for (const agent of pools.values()) agent.destroy()
    pools.clear()
  },{once:true})
  return (secure,proxy)=>{
    signal.throwIfAborted()
    const key=secure+':'+(proxy?.href || '')
    if (!pools.has(key)) {
      const Agent=secure?HttpsAgent:HttpAgent
      const agent=new Agent({keepAlive:true,maxSockets:8,maxTotalSockets:32})
      if (proxy) agent.createConnection=(options,done)=>tunnel(proxy,secure,options,done)
      pools.set(key,agent)
    }
    return pools.get(key)
  }
}
