import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { check, WebError } from './validation.js'

export function chromePath() {
  const paths = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome','/usr/bin/chromium','/usr/bin/chromium-browser'
  ]
  return paths.find(path=>path && isAbsolute(path) && existsSync(path))
}

// Communicate with just this child over two inherited pipes. There is no
// debugging port, HTTP endpoint, existing browser profile or CDP relay.
function connection(child,signal) {
  const pending=new Map()
  const disconnected=new WebError('浏览器连接已关闭。')
  const fragments=[]
  let length=0,counter=0,closed=false
  const events=new Map()
  function close(reason) {
    closed=true
    for (const request of pending.values()) request.reject(reason)
    pending.clear()
  }
  function abort() { close(signal.reason) }
  signal.addEventListener('abort',abort,{once:true})
  for (const stream of child.stdio.slice(3)) stream.on('error',()=>close(disconnected))
  child.stdio[4].setEncoding('utf8')
  child.stdio[4].on('data',chunk=>{
    if (closed) return
    // A 4K screenshot arrives in many pipe reads. Scan each fragment once
    // and join only when the CDP frame is complete.
    const parts=chunk.split('\0')
    for (const [index,part] of parts.entries()) {
      length+=part.length
      if (length>16*1024*1024) return close(new WebError('浏览器返回的数据过大。'))
      if (part) fragments.push(part)
      if (index===parts.length-1 || !length) continue
      const raw=fragments.join('')
      fragments.length=length=0
      try {
        const message=JSON.parse(raw)
        const request=pending.get(message.id)
        if (request) {
          pending.delete(message.id)
          if (message.error) request.reject(new WebError('浏览器未能完成 '+request.method+'。'))
          else request.resolve(message.result)
        } else if (message.sessionId===client.sessionId) {
          events.get(message.method)?.(message.params)
        }
      } catch { return close(disconnected) }
    }
  })
  child.once('exit',()=>close(disconnected))
  child.once('error',()=>close(new WebError('无法启动 Chrome，请检查安装路径和权限。')))
  const client={
    on(method,callback) { events.set(method,callback) },
    send(method,params={},sessionId=client.sessionId) {
      return new Promise((resolve,reject)=>{
        if (closed) return reject(signal.reason || disconnected)
        const id=++counter
        pending.set(id,{method,resolve,reject})
        child.stdio[3].write(JSON.stringify({id,sessionId,method,params})+'\0')
      })
    },
    dispose() {
      signal.removeEventListener('abort',abort)
      close(disconnected)
    }
  }
  if (signal.aborted) abort()
  return client
}

async function stop(child,exited) {
  if (!child.pid || child.exitCode!==null || child.signalCode) return
  child.kill('SIGTERM')
  await Promise.race([exited,wait(1200,null,{ref:false})])
  if (child.exitCode===null && !child.signalCode) {
    try {
      if (process.platform==='win32') child.kill('SIGKILL')
      else process.kill(-child.pid,'SIGKILL')
    } catch { /* already exited */ }
    await exited
  }
}

export async function withChrome(signal,run,disableAudioOutput=true) {
  signal.throwIfAborted()
  const bin=chromePath()
  check(bin,'未找到 Chrome 或 Chromium，请安装浏览器或在启动时指定 CHROME_PATH。')
  let dir,child,exited,client
  try {
    dir=await mkdtemp(join(tmpdir(),'codex-web-preview-'))
    signal.throwIfAborted()
    // Pages receive only the responses fulfilled by our request handler.
    // Disable implicit loopback proxy bypass and non-proxied peer connections.
    child=spawn(bin,[
      '--headless=new','--no-first-run','--no-default-browser-check','--disable-sync',
      // Request a fake output stream. Muting alone can still open the sound device.
      ...(disableAudioOutput ? ['--disable-audio-output','--mute-audio'] : []),
      '--disable-background-networking','--disable-component-update','--disable-default-apps',
      '--disable-extensions','--disable-breakpad','--disable-quic','--disable-dev-shm-usage',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp','--proxy-bypass-list=<-loopback>',
      '--proxy-server=http://blocked.invalid:80','--host-resolver-rules=MAP * ~NOTFOUND',
      '--use-mock-keychain','--password-store=basic','--remote-debugging-pipe',
      '--user-data-dir='+join(dir,'profile'),'about:blank'
    ],{cwd:dir,stdio:['ignore','ignore','ignore','pipe','pipe'],detached:process.platform!=='win32',
      env:{HOME:dir,TMPDIR:dir,XDG_CACHE_HOME:join(dir,'cache'),XDG_CONFIG_HOME:join(dir,'config'),
        PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8'}})
    exited=new Promise(resolve=>child.once('close',resolve))
    client=connection(child,signal)
    const {send}=client
    await send('Browser.setDownloadBehavior',{behavior:'deny'})
    let page
    while (!page) {
      const {targetInfos}=await send('Target.getTargets')
      page=targetInfos.find(t=>t.type==='page' && t.url==='about:blank')
      if (!page) await wait(40,null,{signal})
    }
    const {sessionId}=await send('Target.attachToTarget',{targetId:page.targetId,flatten:true})
    client.sessionId=sessionId
    return await run(client)
  } finally {
    client?.dispose()
    if (child) await stop(child,exited)
    if (dir) await rm(dir,{recursive:true,force:true,maxRetries:4,retryDelay:100})
  }
}
