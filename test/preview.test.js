import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { readdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readEvents } from '../public/api.js'
import { fixture, client, toolAction } from './fixture.js'
import { pageURL, pageAccess, publicAddress, publicHosts } from '../src/preview-access.js'
import { chromePath } from '../src/chrome.js'
import { browserCheck } from '../src/browser.js'

const chromium={skip:!chromePath() && '需要安装 Chrome 或设置 CHROME_PATH',timeout:45000}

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
  assert.equal(policy.keepAlive,9)
  assert.equal(Object.hasOwn(policy,'browserOrigin'),false)
  assert.equal((await post('policy',{profile,version,policy:{...policy,browserOrigin:app.url}})).status,400)
  assert.equal((await post('testBrowser',{url:app.url})).status,400)
  for (const args of [{url:app.address},{width:4000},{method:'Page.navigate'},{html:'x',url:origin},
    {actions:[{type:'eval',selector:'body'}]},{actions:[{type:'fill',selector:'input',value:'a'.repeat(1001)}]}]) {
    assert.equal((await browserCheck(args,{browserTool:true},new AbortController().signal)).success,false)
  }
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
