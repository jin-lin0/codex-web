import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { link, mkdir, readdir, realpath, rename, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { gzipSync } from 'node:zlib'
import { join } from 'node:path'
import { readEvents } from '../public/api.js'
import { fixture, client, toolAction, replyText } from './fixture.js'
import { pageURL, pageAccess, publicAddress, publicHosts } from '../src/preview-access.js'
import { directoryStamp } from '../src/projects.js'
import { chromePath } from '../src/chrome.js'
import { browserCheck, browserTool } from '../src/browser.js'
import { browserReport } from '../src/details.js'

const chromium={skip:!chromePath() && '需要安装 Chrome 或设置 CHROME_PATH',timeout:45000}

test('浏览器操作不限制步数，仍逐步校验并限制参数总字节数',async()=>{
  assert.equal(Object.hasOwn(browserTool.inputSchema.properties.actions,'maxItems'),false)
  const reject=async(actions,reason)=>{
    const result=await browserCheck({actions},{browserTool:true},new AbortController().signal)
    assert.equal(result.success,false)
    assert.match(result.contentItems[0].text,reason)
  }
  await reject({},/数组/)
  const clicks=Array(1000).fill({type:'click',selector:'button'})
  await reject([...clicks,{type:'press',selector:'button',value:'Ctrl+R'}],/第 1001 步.*单个英文字母/)
  await reject(Array(90).fill({type:'fill',selector:'input',value:'字'.repeat(4000)}),/1 MiB/)
})

test('超过 48 步的操作在同一页面按顺序完成',chromium,async()=>{
  const actions=Array(50).fill({type:'click',selector:'button'})
  const html='<button onclick="this.textContent=Number(this.textContent)+1">0</button>'
  const result=await browserCheck({html,actions,screenshot:false},{browserTool:true},new AbortController().signal)
  assert.ok(result.success,result.contentItems[0].text)
  const report=JSON.parse(result.contentItems[0].text)
  assert.equal(report.text,'50')
  assert.deepEqual(report.actions,actions)
})

test('长验证报告保留最近操作、页面结果和失败位置，标记省略的记录',()=>{
  const actions=Array.from({length:400},(_,i)=>({type:'click',selector:'#'+'a'.repeat(280)+i}))
  const failure='第 401 步 · 目标未出现或被遮挡'
  const text=browserReport({actions,failure,text:'已完成 400 次点击',elements:[{selector:'button',count:1}]})
  assert.ok(text.length<=96000)
  const report=JSON.parse(text)
  assert.ok(report.omitted.actions>0)
  assert.deepEqual(report.actions,actions.slice(report.omitted.actions))
  assert.deepEqual(report.actions.at(-1),actions.at(-1))
  assert.equal(report.failure,failure)
  assert.equal(report.text,'已完成 400 次点击')
  assert.equal(report.elements[0].count,1)
})

test('浏览器游戏按键发送字母、数字和功能键，遗漏选择器或组合键会明确报错',chromium,async()=>{
  const run=actions=>browserCheck({actions,screenshot:false,
    html:'<canvas tabindex="0"></canvas><output></output><script>document.onkeydown=e=>document.querySelector("output").textContent+=e.key+"/"+e.code+" "</script>'},
    {browserTool:true},new AbortController().signal)
  assert.match((await run([{type:'press',value:'q'}])).contentItems[0].text,/第 1 步.*selector/)
  assert.match((await run([{type:'press',value:'Ctrl+R',selector:'canvas'}])).contentItems[0].text,/单个英文字母/)
  const result=await run(['q','J','r','2','Enter'].map(value=>({type:'press',value,selector:'canvas'})))
  assert.ok(result.success,result.contentItems[0].text)
  assert.match(JSON.parse(result.contentItems[0].text).text,/q\/KeyQ j\/KeyJ r\/KeyR 2\/Digit2 Enter\/Enter/)
})

test('Python 预览不输出网址时，真实 CLI 只在浏览器核实服务归属并完成验证后交接',chromium,async t=>{
  // Do not print a URL: the CLI may deliver the first output only to the
  // model. The verified listener is the sole readiness signal in this case.
  const cmd=`export P=python3
cat > serve.py <<'PY'
import os,signal
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
signal.alarm(30)
class Page(BaseHTTPRequestHandler):
 def do_GET(self):
  self.send_response(200)
  self.send_header("Content-Type","text/html")
  self.end_headers()
  self.wfile.write(b"<p>fixture</p>")
server=ThreadingHTTPServer(('127.0.0.1',0),Page)
print("READY",server.server_port,os.getpid(),flush=True)
server.serve_forever()
PY
"$P" -u serve.py`
  let port
  const app=await fixture({respond:e=>{
    if (e.n===1) return toolAction(e,'exec_command',{cmd,tty:true,login:false,yield_time_ms:3000})
    if (e.n===2) {
      const output=e.payload.input.findLast(i=>i.type==='function_call_output')?.output
      const match=String(output).match(/READY (\d+) (\d+)/)
      if (!match) return replyText(e,'脚本未就绪。\n【目标受阻】')
      port=match[1]
      t.diagnostic('临时预览 PID '+match[2]+' 端口 '+port)
      return toolAction(e,'browser_check',{url:'http://127.0.0.1:'+port+'/',screenshot:false})
    }
    return replyText(e,'已完成。\n【目标完成】')
  }})
  t.after(()=>app.close())
  const {api,post}=await client(app), profile='demo'
  const {version,policy}=await api('policy',{profile})
  await api('policy',{profile,version,policy:{...policy,auto:true,prepare:1,force:2}})
  const fullRoute=(await api('settings',{profile})).providers.find(p=>p.id==='local').route
  const stream=await post('ask',{id:randomUUID(),profile,mode:'full',fullRoute,model:'',effort:'',
    revision:0,route:'',prompt:'验证本地网页',goalLimit:1})
  const events=await Array.fromAsync(readEvents(stream.body))
  assert.ok(port)
  const checked=events.findIndex(e=>e.step?.kind==='browser' && e.step.status==='completed')
  const handoff=events.findIndex(e=>e.type==='activity' && e.status.includes('已达强制交接'))
  assert.ok(checked>=0 && handoff>checked)
  assert.equal(events.filter(e=>e.type==='next').length,1)
  assert.deepEqual(events.at(-1).stats.goal,{state:'complete',used:1,limit:1})
  assert.match(app.requests.at(-1).text,/网页强制交接/)
})

test('已核实的本地项目可加载解压后超过 8 MiB 的脚本，返回报告不含请求凭证',chromium,async t=>{
  const bundle=gzipSync(Buffer.from('document.body.innerText="loaded"'.padEnd(8*1024*1024+1)))
  const headers=[]
  const server=createServer((req,res)=>{
    headers.push(req.headers)
    if (req.url==='/bundle.js') {
      return res.writeHead(200,{'content-type':'text/javascript','content-encoding':'gzip'}).end(bundle)
    }
    res.writeHead(200,{'content-type':'text/html','set-cookie':'session=private-cookie'})
      .end('<!doctype html><link rel="icon" href="data:,"><body>pending<script src="/bundle.js"></script>')
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  const url='http://127.0.0.1:'+server.address().port+'/'
  const result=await browserCheck({url,screenshot:false},{browserTool:true,cliPid:process.pid},new AbortController().signal)
  assert.equal(result.success,true)
  assert.equal(JSON.parse(result.contentItems[0].text).text,'loaded')
  assert.ok(headers.every(h=>!h.cookie && !h.authorization))
  assert.doesNotMatch(JSON.stringify(result),/private-cookie/)
})

test('4K 高细节画面自动降低截图质量并保留布局，页面操作只执行一次',chromium,async()=>{
  const html=`<!doctype html><style>*{margin:0}</style><button onclick="this.innerText=+this.innerText+1">0</button>
    <canvas width="3840" height="2100"></canvas><script>
    const c=document.querySelector("canvas").getContext("2d"), data=c.createImageData(3840,2100)
    let x=123
    const a=new Uint32Array(data.data.buffer)
    for(let i=0;i<a.length;i++){x^=x<<13;x^=x>>>17;x^=x<<5; a[i]=x|0xff000000}
    c.putImageData(data,0,0)</script>`
  const result=await browserCheck({html,width:3840,height:2160,actions:[{type:'click',selector:'button'}],
    selectors:Array(21).fill('canvas')},{browserTool:true},new AbortController().signal)
  assert.ok(result.success,result.contentItems[0].text)
  const report=JSON.parse(result.contentItems[0].text)
  assert.deepEqual(report.viewport,[3840,2160])
  assert.equal(report.elements.length,21)
  assert.equal(report.text.trim(),'1')
  const image=result.contentItems[1].imageUrl
  assert.ok(image.startsWith('data:image/jpeg;base64,') && image.split(',')[1].length<4*1024*1024)
})

test('同一批六个真实浏览器验证在三个空位上排队完成',chromium,async()=>{
  const stop=new AbortController()
  const results=await Promise.all(Array.from({length:6},(_,i)=>browserCheck(
    {html:'<p>preview '+i+'</p>',screenshot:false},{browserTool:true},stop.signal)))
  for (const [i,result] of results.entries()) {
    assert.ok(result.success,result.contentItems[0].text)
    assert.equal(JSON.parse(result.contentItems[0].text).text,'preview '+i)
  }
})

async function viteFixture(t) {
  const app=await fixture()
  t.after(()=>app.close())
  const home=await realpath(app.home)
  const paths=[join(home,'my project'),join(home,'shared')]
  const [root,extra]=paths
  for (const path of paths) await mkdir(path)
  const stamps=await Promise.all(paths.map(directoryStamp))
  const store=join(root,'node_modules/.pnpm/example@1.0/node_modules/example')
  await mkdir(store,{recursive:true})
  await symlink(store,join(root,'node_modules/example'))
  const module=join(root,'node_modules/example/index.js')
  const style=join(extra,'样式.css')
  const component=join(root,'App.vue')
  const secret=join(root,'.env.production')
  const outside=join(home,'outside.js')
  for (const path of [module,style,component,secret,outside]) await writeFile(path,'fixture')
  const project={browserTool:true,paths,stamps,cliPid:process.pid,webPort:Number(new URL(app.url).port)}
  const asset=path=>'/@fs'+encodeURI(path)
  return {project,asset,root,extra,component,style,module,secret,outside,origin:app.address}
}

test('Vite 资源验证已挂载目录、真实路径和文件身份，不允许跨目录链接与路径重编码',async t=>{
  const {project,asset,root,component,module,style,secret,outside,origin}=await viteFixture(t)
  const signal=new AbortController().signal
  const access=await pageAccess(pageURL(origin),project,signal)
  const request=(path,type='Script')=>access.resource(origin+path,type)
  const vue=await request(asset(component)+'?vue&type=script&lang.ts')
  assert.equal(vue.url.search,'?vue&type=script&lang.ts')
  await vue.verify()
  await (await request('/@fs/'+encodeURI(style),'Stylesheet')).verify()
  await (await request(asset(module)+'?v=abc123')).verify()
  const alias=join(root,'linked.js')
  await symlink(outside,alias)
  await symlink(secret,join(root,'safe.js'))
  await link(secret,join(root,'other.js'))
  for(const path of [asset(secret),asset(alias),asset(outside),asset(root),asset(join(root,'safe.js')),
    asset(join(root,'other.js')),asset(join(root,'missing.js')),asset(root)+'/%2e%2e/outside.js',
    asset(root)+'/%252eenv',asset(root)+'/%2eenv.production',asset(root)+'%2fApp.vue',
    asset(root)+'/App.vue%3Ffake.js','/%40fs'+encodeURI(component),'/prefix'+asset(component)]) {
    await assert.rejects(request(path),path)
  }
  await assert.rejects(request(asset(component),'Document'))
  assert.throws(()=>pageURL(origin+asset(component)))
  await assert.rejects(access.resource('http://localhost:'+new URL(origin).port+asset(component),'Script'))
  const noProject=await pageAccess(pageURL(origin),{cliPid:process.pid},signal)
  await assert.rejects(noProject.resource(origin+asset(module),'Script'))
  await rename(component,component+'.old')
  await writeFile(component,'replacement')
  await assert.rejects(vue.verify(),/变化/)
  await rename(root,root+'-old')
  await mkdir(root)
  await writeFile(component,'new root')
  await assert.rejects(request(asset(component)),/目录已变化/)
})

test('浏览器加载 Vite 转换的 Vue 模块、依赖和附加目录 CSS，未授权请求不会发往开发服务',chromium,async t=>{
  const {project,asset,component,module,style,secret,outside}=await viteFixture(t)
  const seen=[]
  const server=createServer((req,res)=>{
    seen.push(req.url)
    const send=(type,body)=>res.writeHead(200,{'Content-Type':type+'; charset=utf-8'}).end(body)
    if (req.url==='/') return send('text/html',`
      <!doctype html><link rel="icon" href="data:,"><link rel="stylesheet" href="${asset(style)}">
      <script type="module" src="${asset(component)}?t=123"></script>
      <script src="${asset(secret)}"></script><script src="/redirect"></script>
      <button id="go">Waiting</button>`)
    if (req.url==='/redirect') return res.writeHead(302,{location:asset(outside)}).end()
    if (req.url===asset(style)) return send('text/css','button{width:133px}')
    if (req.url===asset(component)+'?t=123') return send('text/javascript',`
      import {label} from "${asset(module)}?v=1"
      const btn=document.querySelector('#go')
      btn.onclick=()=>{btn.textContent=label}`)
    if (req.url===asset(module)+'?v=1') return send('text/javascript','export const label="渲染通过"')
    res.writeHead(404).end()
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  const url='http://127.0.0.1:'+server.address().port+'/'
  const result=await browserCheck({url,actions:[{type:'click',selector:'#go'}],selectors:['#go']},project,new AbortController().signal)
  const page=JSON.parse(result.contentItems[0].text)
  assert.equal(result.success,true)
  assert.equal(page.text,'渲染通过')
  assert.equal(page.elements[0].width,133)
  assert.ok(seen.includes(asset(module)+'?v=1'))
  assert.ok(seen.includes('/redirect'))
  assert.ok(!seen.includes(asset(secret)) && !seen.includes(asset(outside)))
  assert.match(result.contentItems[0].text,/受保护/)
  assert.doesNotMatch(result.contentItems[0].text,/\.env\.production|outside\.js|desk-fixture-/)
})

test('允许公网 HTTP(S) 页面和资源，拒绝私网解析和公网到本地的跳转',async()=>{
  for (const value of ['https://example.org/demo','http://example.org','https://[2606:4700:4700::1111]/']) {
    assert.equal(pageURL(value).href,new URL(value).href)
  }
  for (const address of ['127.0.0.1','10.0.0.1','192.168.1.2','100.64.0.1','169.254.169.254','0.0.0.0',
    '172.16.1.1','198.18.1.1','255.255.255.255','::1','::ffff:127.0.0.1','fe80::1','fc00::1','2001:db8::5']) {
    assert.equal(publicAddress(address),false,address)
  }
  const good={address:'1.1.1.1'}
  const bad={address:'10.1.0.12'}
  assert.deepEqual(await publicHosts('example.org',async()=>[good]),[good.address])
  await assert.rejects(publicHosts('example.org',async()=>[good,bad]))
  const page=await pageAccess(pageURL('https://1.1.1.1'),{},new AbortController().signal)
  await assert.rejects(page.hosts(pageURL('http://127.0.0.1:8080/')))
})

test('移除手填站点后兼容旧策略，阻止不相关服务、敏感路径和任意调试指令',async t=>{
  const origin='http://localhost:5173'
  assert.equal(pageURL(origin+'/demo').href,origin+'/demo')
  for (const value of ['http://127.0.0.1','http://localhost:70000','http://localhost:80','file:///private',
    'http://test.local:8080','http://u@localhost:5173','http://192.168.1.1','http://[::ffff:127.0.0.1]:8080',
    'http://0xa000001','blob:http://localhost:5173/a','//localhost:8080','/demo']) {
    assert.throws(()=>pageURL(value))
  }
  for (const path of ['/.env.production',
    '/%2essh/key','/project/%252eenv','/@fs/home','/.codex-demo/auth.json','/a/private.pem']) {
    assert.throws(()=>pageURL(origin+path))
  }
  assert.throws(()=>pageURL(origin+'/demo',5173))
  const app=await fixture()
  t.after(()=>app.close())
  const {api,post}=await client(app)
  const profile='demo'
  await writeFile(join(app.home,'.codex-demo','web-policy.json'),JSON.stringify({browserOrigin:app.address,keepAlive:9}))
  const {policy,version}=await api('policy',{profile})
  assert.equal(policy.browserCheck,true)
  assert.equal(policy.browserDisableAudioOutput,true)
  assert.equal(policy.keepAlive,9)
  assert.equal(Object.hasOwn(policy,'browserOrigin'),false)
  assert.equal((await post('policy',{profile,version,policy:{...policy,browserOrigin:app.url}})).status,400)
  assert.equal((await post('testBrowser',{url:app.url})).status,400)
  assert.equal((await post('testBrowser',{browserDisableAudioOutput:'false'})).status,400)
  assert.equal((await post('policy',{profile,version,policy:{...policy,browserDisableAudioOutput:0}})).status,400)
  for (const args of [{browserDisableAudioOutput:false},{url:app.address},{width:4097},{height:4097},{waitMs:15001},{method:'Page.navigate'},{html:'x',url:origin},
    {html:'a'.repeat(250001)},{actions:[{type:'eval',selector:'body'}]},{actions:[{type:'fill',selector:'input',value:'a'.repeat(4001)}]}]) {
    assert.equal((await browserCheck(args,{browserTool:true},new AbortController().signal)).success,false)
  }
})

test('验证浏览器默认禁用音频输出，关闭后只影响当前配置的 Chrome',chromium,async t=>{
  const launches=[]
  const observe=({process:child})=>child.once('spawn',()=>{
    if (child.spawnfile===chromePath()) launches.push(child.spawnargs.filter(arg=>['--disable-audio-output','--mute-audio'].includes(arg)))
  })
  subscribe('child_process',observe)
  t.after(()=>unsubscribe('child_process',observe))
  const app=await fixture({respond:e=>e.n===1 && toolAction(e,'browser_check',{})})
  t.after(()=>app.close())
  const {api,post}=await client(app)
  const profile='demo'
  const {policy,version}=await api('policy',{profile})
  assert.equal(policy.browserDisableAudioOutput,true)
  await api('testBrowser')
  await api('policy',{profile,version,policy:{...policy,browserDisableAudioOutput:false}})
  assert.equal((await api('policy',{profile})).policy.browserDisableAudioOutput,false)
  assert.equal((await api('policy',{profile:'ocean'})).policy.browserDisableAudioOutput,true)
  const response=await post('ask',{profile,id:randomUUID(),mode:'ask',model:'',effort:'',prompt:'检测浏览器',revision:0,route:''})
  const events=await Array.fromAsync(readEvents(response.body))
  assert.equal(events.at(-1).type,'done')
  assert.deepEqual(launches,[['--disable-audio-output','--mute-audio'],[]])
})

test('自动核对本地服务归属，支持站内跳转，阻止跨端口、持久状态和表单写入',chromium,async t=>{
  const seen=[]
  const app=await fixture({onRequest:req=>seen.push([req.method,req.url,req.headers.cookie]),
    models(req,res) {
      if (req.url==='/redirect/models') return res.writeHead(302,{location:app.url}).end()
      if (req.url==='/entry/models') return res.writeHead(302,{location:'/page/models'}).end()
      if (req.url==='/script/models') {
        return res.writeHead(200,{'content-type':'text/javascript'}).end(`
          const target=document.querySelector('output')
          target.innerText=localStorage.getItem('prior') || 'fresh'
          localStorage.setItem('prior','old')
          document.querySelector('button').onclick=()=>target.innerText+=' '+document.querySelector('input').value
          fetch('/mutate',{method:'POST'}).catch(()=>{})
          fetch('/.env').catch(()=>{})
          console.warn('mock warning')
        `)
      }
      res.writeHead(200,{'content-type':'text/html; charset=utf-8','set-cookie':'private=test'})
      res.end('<!doctype html><meta name="viewport" content="width=device-width"><input><button>Go</button><output></output><script src="/script/models"></script>')
    }})
  t.after(()=>app.close())
  const project={browserTool:true,paths:[await realpath(process.cwd())]}
  const run=args=>browserCheck(args,project,new AbortController().signal)
  for (let i=0;i<2;i++) {
    const result=await run({url:app.address+(i?'/page/models':'/entry/models'),width:390,height:844,mobile:true,selectors:['button','.missing'],
      actions:[{type:'fill',selector:'input',value:'hello'},{type:'click',selector:'button'}]})
    assert.ok(result.success,result.contentItems[0].text)
    const page=JSON.parse(result.contentItems[0].text)
    assert.match(page.text,/fresh hello/)
    assert.equal(page.location,app.address+'/page/models')
    assert.deepEqual(page.viewport,[390,844])
    assert.equal(page.graphics.canvas2d,true)
    assert.equal(typeof page.graphics.webgl2,'boolean')
    assert.equal(page.elements[0].visible,true)
    assert.equal(page.elements[1].count,0)
    assert.ok(page.diagnostics.some(item=>item.text==='mock warning'))
    assert.match(result.contentItems[1].imageUrl,/^data:image\/jpeg;base64,/)
  }
  assert.equal((await run({url:app.address+'/redirect/models'})).success,false)
  const offline=await run({html:'<img src="'+app.address+'/forbidden"><div style="width:3000px">offline</div>',screenshot:false})
  assert.equal(JSON.parse(offline.contentItems[0].text).overflowX,true)
  assert.equal(offline.contentItems.length,1)
  assert.ok(seen.every(([method,path,cookie])=>method==='GET' && !cookie && ['/entry/models','/page/models','/script/models','/redirect/models','/favicon.ico'].includes(path)),JSON.stringify(seen))
})

test('真实 CLI 回传浏览器截图，历史按对话加载，停用后拒绝旧线程调用',chromium,async t=>{
  let result
  const app=await fixture({respond:event=>{
    if (event.n%2===1) return toolAction(event,'browser_check',{html:'<title>Preview</title><script>console.error("fixture error")</script>'})
    result=event.payload.input.filter(i=>i.type==='function_call_output').at(-1)?.output
  }})
  t.after(()=>app.close())
  const key={profile:'demo',id:randomUUID()}
  const request={...key,mode:'ask',model:'',effort:'',prompt:'verify page',revision:0,route:''}
  let {api,post}=await client(app)
  const run=async()=>Array.fromAsync(readEvents((await post('ask',request)).body))
  const events=await run()
  assert.equal(events.at(-1).type,'done')
  assert.ok(app.requests[0].tools.includes('browser_check'))
  assert.match(app.requests[0].text,/WKWebView|browser_check/)
  assert.ok(result.some(p=>p.type==='input_image'))
  assert.doesNotMatch(JSON.stringify(events),/base64|fixture error/)
  assert.equal(events.findLast(e=>e.type==='step').step.status,'completed')
  await app.restart()
  ;({api,post}=await client(app))
  const chat=await api('openChat',key)
  const step=chat.messages.at(-1).steps.at(-1)
  assert.equal(step.kind,'browser')
  const detail=await api('detail',{...key,detailId:step.detailId})
  assert.match(detail.output,/fixture error/)
  assert.match(detail.screenshot,/^data:image\/jpeg;base64,/)
  assert.equal((await post('detail',{...key,id:randomUUID(),detailId:step.detailId})).status,404)
  const {policy,version}=await api('policy',{profile:key.profile})
  await api('policy',{profile:key.profile,version,policy:{...policy,browserCheck:false}})
  Object.assign(request,{revision:chat.revision,route:chat.route})
  const disabled=await run()
  assert.equal(disabled.at(-1).type,'done')
  assert.match(JSON.stringify(result),/未启用/)
  assert.equal(disabled.findLast(e=>e.type==='step').step.status,'failed')
})

test('用户停止任务时关闭仍在加载的页面、释放请求和临时浏览器目录',chromium,async t=>{
  const incoming=Promise.withResolvers()
  const disconnected=Promise.withResolvers()
  const app=await fixture({
    models(req,res) {
      res.once('close',disconnected.resolve)
      incoming.resolve()
      // Hold the document open until the task is stopped.
    },
    respond:e=>toolAction(e,'browser_check',{url:app.address+'/slow/models'})
  })
  t.after(()=>app.close())
  const {api,post}=await client(app)
  const key={id:randomUUID(),profile:'demo',runId:randomUUID()}
  const {project}=await api('project',{path:process.cwd()})
  const dirs=async()=>(await readdir(tmpdir())).filter(n=>n.startsWith('codex-web-preview-'))
  const before=new Set(await dirs())
  const res=await post('ask',{...key,projectId:project.id,mode:'ask',model:'',effort:'',prompt:'open page',revision:0,route:''})
  const result=Array.fromAsync(readEvents(res.body))
  await Promise.race([incoming.promise,result.then(()=>assert.fail('页面未发起请求'))])
  const started=(await dirs()).filter(n=>!before.has(n))
  assert.ok(started.length>0)
  await api('control',{...key,action:'stop'})
  await disconnected.promise
  const end=(await result).at(-1)
  assert.ok(end.interrupted || end.code==='interrupted')
  assert.equal((await dirs()).some(n=>started.includes(n)),false)
  assert.deepEqual(await api('running',{profile:key.profile}),[])
})
