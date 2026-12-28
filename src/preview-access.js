import { execFile } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { existsSync } from 'node:fs'
import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { isAbsolute, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { check } from './validation.js'

const execute=promisify(execFile)
const lsof=['/usr/sbin/lsof','/usr/bin/lsof'].find(path=>existsSync(path))
const loopback=new Set(['localhost','127.0.0.1','[::1]'])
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

export function pageURL(value,webPort) {
  check(typeof value==='string' && value.length<=8192 && !/[\s\\\x00-\x1f]/.test(value),'网页地址无效。')
  const url=URL.parse(value)
  check(url && ['http:','https:'].includes(url.protocol) && !url.username && !url.password,
    '请提供不含凭证的完整 HTTP 或 HTTPS 网址。')
  if (loopback.has(url.hostname)) {
    check(Number(url.port)>=1024 && Number(url.port)!==webPort,'不能访问此本机端口。')
    let path
    try { path=decodeURIComponent(url.pathname) } catch {}
    check(path && !/[\x00-\x1f%\\]/.test(path) && !restricted.test(path),'不允许预览此资源。')
  } else {
    const host=url.hostname.replace(/^\[|\]$/g,'')
    const valid=isIP(host) ? publicAddress(host) :
      host.includes('.') && !/(?:^|\.)(?:local|internal|localhost|home\.arpa|lan|invalid|onion)\.?$/i.test(host)
    check(valid,'仅支持公开网站或当前项目的本地页面。')
  }
  return url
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
      cache.set(url.hostname,publicHosts(url.hostname))
    }
    return cache.get(url.hostname)
  }
  if (!local) await hosts(entry)
  return {local,hosts}
}
