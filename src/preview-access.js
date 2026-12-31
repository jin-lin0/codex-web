import { execFile } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { existsSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { check, WebError } from './validation.js'
import { isCurrentProject, projectPath } from './projects.js'

const execute=promisify(execFile)
const lsof=['/usr/sbin/lsof','/usr/bin/lsof'].find(path=>existsSync(path))
const loopback=new Set(['localhost','127.0.0.1','[::1]'])
const vitePrefix='/@fs/'
const assets=new Set(['Script','Stylesheet','Image','Font','Media','Fetch','XHR','Manifest','Other'])
const privateAsset=/(?:^|\/)(?:\.config|\.azure|\.password-store|\.pypirc|\.yarnrc\.yml|id_dsa|id_ecdsa|[^/]+\.keystore)(?:\/|$)/i
const restricted=/(?:^|\/)(?:@fs|\.env[^/]*|\.git|\.ssh|\.codex[^/]*|\.aws|\.gnupg|\.npmrc|\.kube|\.docker|\.netrc|\.git-credentials|auth\.json|credentials(?:\.json)?|tokens?\.(?:txt|json)|secrets\.json|id_rsa|id_ed25519|[^/]+\.(?:pem|key|p12|pfx|p8|jks|kdbx))(?:\/|$)/i

const special=new BlockList()
for (const cidr of ['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16',
  '172.16.0.0/12','192.0.0.0/24','192.0.2.0/24','192.31.196.0/24','192.52.193.0/24',
  '192.88.99.0/24','192.168.0.0/16','192.175.48.0/24','198.18.0.0/15','198.51.100.0/24',
  '203.0.113.0/24','224.0.0.0/3','2001::/23','2001:db8::/32','2002::/16','3fff::/20']) {
  const [address,bits]=cidr.split('/')
  special.addSubnet(address,Number(bits),isIP(address)===4?'ipv4':'ipv6')
}
const global6=new BlockList()
global6.addSubnet('2000::',3,'ipv6')

export function publicAddress(address) {
  if (isIP(address)===4) return !special.check(address,'ipv4')
  return isIP(address)===6 && global6.check(address,'ipv6') && !special.check(address,'ipv6')
}

function parseURL(value,webPort,allowAsset) {
  check(typeof value==='string' && value.length<=8192 && !/[\s\\\x00-\x1f]/.test(value),'网页地址无效。')
  const url=URL.parse(value)
  check(url && ['http:','https:'].includes(url.protocol) && !url.username && !url.password,
    '请提供不含凭证的完整 HTTP 或 HTTPS 网址。')
  if (loopback.has(url.hostname)) {
    check(Number(url.port)>=1024 && Number(url.port)!==webPort,'不能访问此本机端口。')
    let path
    try { path=decodeURIComponent(url.pathname) } catch {}
    check(path && !/[\x00-\x1f\x7f%\\]/.test(path),'不允许预览此资源。')
    if (allowAsset && url.pathname.startsWith(vitePrefix)) {
      check(!/%2f/i.test(url.pathname) && !/[?#]/.test(path) && !restricted.test(path.slice(vitePrefix.length-1)),
        'Vite 资源路径受保护或编码无效。')
    } else check(!restricted.test(path),'不允许预览此资源。')
  } else {
    const host=url.hostname.replace(/^\[|\]$/g,'')
    const valid=isIP(host) ? publicAddress(host) :
      host.includes('.') && !/(?:^|\.)(?:local|internal|localhost|home\.arpa|lan|invalid|onion)\.?$/i.test(host)
    check(valid,'仅支持公开网站或当前项目的本地页面。')
  }
  return url
}

// Never turn a top-level URL into a file reader. Only subresources of a
// verified local page can enter the Vite branch below.
export function pageURL(value,webPort) {
  return parseURL(value,webPort,false)
}

async function viteIdentity(url,project) {
  // Vite emits both /@fs/Users/... and /@fs//Users/... on macOS.
  const raw=decodeURIComponent(url.pathname.slice(vitePrefix.length))
  const path=raw.startsWith('/') ? raw : '/'+raw
  const denied='Vite 资源不在已授权项目内或属于受保护路径。'
  check(path===resolve(path),denied)
  function rootIndex(file) {
    check(!restricted.test(file) && !privateAsset.test(file),denied)
    const index=project.paths?.findIndex(root=>projectPath(root,file)!==null) ?? -1
    check(index>=0 && project.ids?.[index],denied)
    return index
  }
  // Bound both the requested path and the resolved pnpm/symlink destination.
  const source=rootIndex(path)
  const confirm=async index=>check(await isCurrentProject(project.paths[index],project.ids[index]),'项目目录已变化，请重新确认。')
  await confirm(source)
  const target=await realpath(path).catch(()=>null)
  check(target,'Vite 资源不存在或无法访问。')
  const destination=rootIndex(target)
  if (destination!==source) await confirm(destination)
  const info=await lstat(target,{bigint:true}).catch(()=>null)
  check(info?.isFile() && info.nlink===1n,'Vite 资源必须是未共享的普通文件。')
  return [target,info.dev,info.ino,info.ctimeNs].join(':')
}

// Resolve once per browser run. Only the verified numeric addresses are used
// for connections, while Host and TLS verification retain the original name.
export async function publicHosts(host,resolve=lookup) {
  const name=host.replace(/^\[|\]$/g,'')
  const records=isIP(name) ? [{address:name}] : await resolve(name,{all:true})
  const own=new Set(Object.values(networkInterfaces()).flat().map(i=>i.address))
  check(records.length && records.every(({address})=>publicAddress(address) && !own.has(address)),
    '网页地址解析到了非公网地址。')
  return [...new Set(records.map(r=>r.address))].sort((a,b)=>isIP(a)-isIP(b)).slice(0,4)
}

// dns.lookup has no AbortSignal option. Stop waiting on cancellation and never
// use a late answer to open a connection.
export function resolvePublic(host,signal,resolve=lookup) {
  signal.throwIfAborted()
  return new Promise((accept,reject)=>{
    let retry,settled=false
    const cancel=()=>finish(signal.reason)
    const timer=setTimeout(()=>finish(new WebError('DNS 解析超时（5 秒）· '+host+'。')),5000)
    function finish(error,addresses) {
      if (settled) return
      settled=true
      clearTimeout(timer)
      clearTimeout(retry)
      signal.removeEventListener('abort',cancel)
      if (error) reject(error)
      else accept(addresses)
    }
    signal.addEventListener('abort',cancel,{once:true})
    function attempt() {
      publicHosts(host,resolve).then(addresses=>finish(null,addresses),error=>{
        if (settled) return
        if (!retry && error.code==='EAI_AGAIN') {
          retry=setTimeout(attempt,200)
          return
        }
        const code=['ENOTFOUND','EAI_AGAIN','EAI_FAIL'].includes(error.code)?'（'+error.code+'）':''
        finish(error instanceof WebError ? error : new WebError('DNS 解析失败'+code+' · '+host+'。'))
      })
    }
    attempt()
  })
}

async function query(file,args,signal) {
  const {stdout}=await execute(file,args,{signal,timeout:2500,maxBuffer:65536,env:{PATH:'/usr/bin:/bin:/usr/sbin',LC_ALL:'C'}})
  return stdout.trimEnd()
}

async function owned(pid,project,signal) {
  if (project.paths?.length) {
    const cwd=await query(lsof,['-nP','-a','-p',String(pid),'-d','cwd','-Fn'],signal)
    const path=cwd.split('\n').find(s=>s.startsWith('n/'))?.slice(1)
    if (path && project.paths.some(root=>{
      const part=relative(root,path)
      return !isAbsolute(part) && part!=='..' && !part.startsWith('..'+sep)
    })) return true
  }
  // A task may launch a server from a temporary directory outside its roots.
  for (let i=0;project.cliPid && pid>1 && i<16;i++) {
    if (pid===project.cliPid) return true
    pid=Number(await query('/bin/ps',['-p',String(pid),'-o','ppid='],signal))
  }
  return false
}

// Only examine the exact port passed by the model. A URL alone never grants
// access to an unrelated local service.
async function localHost(url,project,signal,expected) {
  const denied='未能确认该端口属于本次任务或当前项目。请检查开发服务是否正在运行。'
  check(lsof,'无法核对本地站点，请检查 lsof。')
  try {
    const lines=await query(lsof,['-nP','-a','-iTCP:'+url.port,'-sTCP:LISTEN','-Fptn'],signal)
    let pid,family
    const owners=new Map()
    for (const line of lines.split('\n')) {
      if (line.startsWith('p')) pid=Number(line.slice(1))
      if (line.startsWith('t')) family=line.slice(1)
      if (!line.startsWith('n') || !pid) continue
      const host=line.slice(1,-url.port.length-1)
      const address=host==='*' ? (family==='IPv6'?'::1':'127.0.0.1') : host.replace(/^\[|\]$/g,'')
      if (address!=='::1' && address!=='127.0.0.1') continue
      if (url.hostname!=='localhost' && address!==url.hostname.replace(/^\[|\]$/g,'')) continue
      if (!owners.has(address)) owners.set(address,new Set())
      owners.get(address).add(pid)
    }
    for (const [address,pids] of owners) {
      if (pids.size!==1) continue
      const [owner]=pids
      if (expected) {
        if (owner===expected.owner && address===expected.address) return expected
      } else if (await owned(owner,project,signal)) return {address,owner}
    }
  } catch { /* Never pass process information to the model. */ }
  check(false,denied)
}

export async function pageAccess(entry,project,signal) {
  const local=loopback.has(entry.hostname)
  const listener=local ? await localHost(entry,project,signal) : null
  if (listener && project.cliPid && project.onPreviewScript) {
    // Browser access may also be allowed by cwd. For handoff, require the
    // exact listener to be a descendant of this CLI, not another workspace
    // process. Never return process metadata to the browser or the model.
    try {
      if (await owned(listener.owner,{cliPid:project.cliPid},signal)) {
        const command=await query('/bin/ps',['-ww','-p',String(listener.owner),'-o','command='],signal)
        const script=command.match(/^(?:\/[^\n]*\/)?python(?:3(?:\.\d+)?)?\s+(?:-u\s+)?([\w./-]+\.py)$/i)?.[1]
        if (script) project.onPreviewScript(script)
      }
    } catch { signal.throwIfAborted() }
  }
  const cache=new Map()
  let checking
  async function hosts(url) {
    signal.throwIfAborted()
    if (local) {
      check(url.origin===entry.origin,'本地页面只允许访问同一站点。')
      // Coalesce parallel asset requests but don't trust a port handed off
      // to another process after the original page opened.
      checking ??= localHost(entry,project,signal,listener).finally(()=>{checking=null})
      await checking
      return [listener.address]
    }
    check(!loopback.has(url.hostname),'公开网页不能访问本地服务。')
    if (!cache.has(url.hostname)) {
      check(cache.size<48,'页面涉及太多站点。')
      cache.set(url.hostname,resolvePublic(url.hostname,signal))
    }
    return cache.get(url.hostname)
  }
  async function resource(value,type) {
    const url=parseURL(value,project.webPort,local && assets.has(type))
    const addresses=await hosts(url)
    if (!local || !url.pathname.startsWith(vitePrefix)) return {url,addresses}
    const identity=await viteIdentity(url,project)
    return {url,addresses,verify:async()=>{
      check(await viteIdentity(url,project)===identity,'Vite 资源加载期间文件已变化。')
    }}
  }
  if (!local) await hosts(entry)
  return {local,hosts,resource,proxyFor:local ? undefined : project.proxyFor}
}
