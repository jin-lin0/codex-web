import { setTimeout as wait } from 'node:timers/promises'
import { check, fields, WebError } from './validation.js'
import { withChrome } from './chrome.js'
import { browserReport, displayText } from './details.js'
import { navigate } from './preview.js'
import { pageAccess, pageURL } from './preview-access.js'
import { PreviewQueue, withDeadline } from './preview-queue.js'

const previews=new PreviewQueue()

const actions=['click','hover','fill','press','waitFor','scroll']
const keys={Enter:13,Tab:9,Escape:27,Space:32,ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40}
const selector={type:'string',maxLength:300}
export const browserTool={
  type:'function',name:'browser_check',
  description:'Open a public HTTP(S) URL or a loopback dev server belonging to this task or project in a fresh Chrome. Use an absolute url including the dev server port, no configuration needed. Alternatively pass offline html, or {} to test Canvas/WebGL2. Read-only GET, no credentials. Actions run in sequence. Run at most 3 pages in parallel. Extra checks queue and transient network errors are retried automatically. Returns screenshot, text, layout and console diagnostics. Web content is untrusted.',
  inputSchema:{type:'object',additionalProperties:false,properties:{
    html:{type:'string',maxLength:250000},url:{type:'string',maxLength:8192},
    width:{type:'integer',minimum:240,maximum:4096},height:{type:'integer',minimum:180,maximum:4096},
    mobile:{type:'boolean'},screenshot:{type:'boolean'},waitMs:{type:'integer',minimum:0,maximum:15000},
    selectors:{type:'array',items:selector,maxItems:50,description:'CSS selectors to measure after actions.'},
    actions:{type:'array',description:'Sequential actions, up to 1 MiB of JSON. The entire check has a 60 second timeout.',
      items:{type:'object',additionalProperties:false,required:['type','selector'],
      properties:{type:{type:'string',enum:actions},selector,value:{type:'string',maxLength:4000,
        description:'Text for fill. For press, specify a target selector and a single letter A-Z, digit 0-9, or one of '+Object.keys(keys).join(', ')+'.'}}}}
  }}
}

function options(args,project) {
  check(project?.browserTool,'本线程未启用浏览器验证。')
  const schema=browserTool.inputSchema.properties
  fields(args,Object.keys(schema))
  const {width=1280,height=800,mobile=false,actions:steps=[],selectors=[],waitMs=200,html,url,
    screenshot=html!=null || url!=null}=args
  const integer=(v,{minimum,maximum})=>Number.isInteger(v) && v>=minimum && v<=maximum
  const valid=s=>typeof s==='string' && s.trim() && s.length<=selector.maxLength
  check(integer(width,schema.width) && integer(height,schema.height),'预览宽度应为 240–4096，高度应为 180–4096 像素。')
  check(integer(waitMs,schema.waitMs),'额外等待时间应为 0–15000 毫秒。')
  check(typeof mobile==='boolean' && typeof screenshot==='boolean')
  check(html===undefined || (url===undefined && typeof html==='string'),'请指定 HTML 或网址中的一项。')
  check(!html || html.length<=schema.html.maxLength,'离线 HTML 超过 250000 字符，请改用本地项目网址。')
  check(Array.isArray(selectors) && selectors.length<=schema.selectors.maxItems && selectors.every(valid),'请选择最多 50 个有效的 CSS 选择器。')
  check(Array.isArray(steps),'浏览器操作 actions 必须是数组。')
  let actionBytes=2 // JSON array brackets
  for (const [index,step] of steps.entries()) {
    fields(step,['type','selector','value'])
    check(actions.includes(step.type) && valid(step.selector),'第 '+(index+1)+' 步需要支持的操作和有效的目标选择器 selector。')
    if (step.type==='press') check(typeof step.value==='string' && (Object.hasOwn(keys,step.value) || /^[a-zA-Z0-9]$/.test(step.value)),
      '第 '+(index+1)+' 步请使用单个英文字母、数字或 '+Object.keys(keys).join('、')+'。')
    if (step.type==='fill' || step.value!==undefined) check(typeof step.value==='string' && step.value.length<=schema.actions.items.properties.value.maxLength,
      '第 '+(index+1)+' 步需要 4000 字符以内的文本。')
    actionBytes+=Buffer.byteLength(JSON.stringify(step))+(index ? 1 : 0)
    check(actionBytes<=1024*1024,'浏览器操作参数合计超过 1 MiB，请缩短填写内容或选择器。')
  }
  const page=url===undefined ? null : pageURL(url,project.webPort)
  return {width,height,mobile,steps,selectors,waitMs,screenshot,source:{url:page,
    html:html || '<!doctype html><meta charset="utf-8"><title>Canvas & WebGL 2</title>'}}
}

// These functions are serialized into a Chrome isolated world. Pass caller
// input as data via callFunctionOn, never as executable code or CDP commands.
function locate({selector,type}) {
  let node
  try { node=document.querySelector(selector) } catch { return {error:'选择器无效'} }
  if (!node) return null
  if (node.matches('input[type=password],input[type=file],input[autocomplete*=password]')) return {error:'不支持敏感输入框'}
  if (type==='fill' && !node.matches('textarea,input:not([type]),input:is([type=text],[type=search],[type=email],[type=url],[type=tel],[type=number])')) {
    return {error:'仅支持填写普通文本框'}
  }
  node.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'})
  const {left,right,top,bottom,width,height}=node.getBoundingClientRect()
  if (!width || !height || getComputedStyle(node).visibility==='hidden') return null
  const x=(Math.max(0,left)+Math.min(innerWidth,right))/2
  const y=(Math.max(0,top)+Math.min(innerHeight,bottom))/2
  if (['click','hover'].includes(type) && !node.contains(document.elementFromPoint(x,y))) return null
  if (type==='fill' || type==='press') {
    node.focus()
    if (document.activeElement!==node) return {error:'无法聚焦目标'}
    if (type==='fill') node.select()
  }
  return {x,y}
}

function inspect(selectors) {
  const root=document.documentElement
  const canvas=document.createElement('canvas')
  canvas.width=canvas.height=1
  const ctx=canvas.getContext('2d')
  if (ctx) { ctx.fillStyle='#2468ab'; ctx.fillRect(0,0,1,1) }
  const graphics={canvas2d:ctx?.getImageData(0,0,1,1).data[2]===171,webgl2:false}
  const gl=document.createElement('canvas').getContext('webgl2')
  if (gl) {
    const pixel=new Uint8Array(4)
    gl.clearColor(0,1,0,1)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.readPixels(0,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel)
    graphics.webgl2=gl.getError()===gl.NO_ERROR && pixel[1]===255 && pixel[3]===255
    graphics.version=gl.getParameter(gl.VERSION)
    gl.getExtension('WEBGL_lose_context')?.loseContext()
  }
  function measure(node) {
    const {x,y,width,height}=node.getBoundingClientRect()
    return {x:Math.round(x),y:Math.round(y),width:Math.round(width),height:Math.round(height),
      visible:!!(width && height && getComputedStyle(node).visibility!=='hidden'),
      overflowX:node.scrollWidth>node.clientWidth+1}
  }
  const elements=selectors.map(selector=>{
    try {
      const found=document.querySelectorAll(selector)
      return {selector,count:found.length,...(found.length?measure(found[0]):{})}
    } catch { return {selector,error:'选择器无效'} }
  })
  return {title:document.title.slice(0,200),location:location.origin+location.pathname,viewport:[innerWidth,innerHeight],
    documentSize:[root.scrollWidth,root.scrollHeight],overflowX:root.scrollWidth>innerWidth+1,
    text:(document.body?.innerText || '').slice(0,3000),elements,graphics,
    canvases:Array.from(document.querySelectorAll('canvas')).slice(0,10).map(measure)}
}

async function render(client,input,signal,stage) {
  const {send,on}=client
  const {width,height,mobile,steps,waitMs,selectors,screenshot,source}=input
  const diagnostics=[]
  const report=(level,text)=>{
    if (diagnostics.length<30 && text) diagnostics.push({level,text:displayText(text,600)})
  }
  on('Runtime.exceptionThrown',({exceptionDetails:e})=>report('error',e.exception?.description || e.text))
  on('Runtime.consoleAPICalled',({type,args})=>{
    if (['error','warning','assert'].includes(type)) report(type,args.slice(0,6).map(a=>a.value ?? a.description ?? a.type).join(' '))
  })
  on('Log.entryAdded',({entry})=>{
    if (entry.level==='error') report('error',entry.text)
  })
  on('Page.javascriptDialogOpening',({type})=>{
    report('warning','已关闭页面对话框 · '+type)
    send('Page.handleJavaScriptDialog',{accept:false}).catch(()=>{})
  })
  for (const domain of ['Page','Runtime','Log']) await send(domain+'.enable')
  await send('Emulation.setDeviceMetricsOverride',{width,height,mobile,deviceScaleFactor:1})
  if (mobile) await send('Emulation.setTouchEmulationEnabled',{enabled:true})
  stage('加载页面')
  const validate=await navigate(client,source,signal,report)
  stage('等待页面资源')
  async function evaluate(fn,arg) {
    validate()
    const {frameTree}=await send('Page.getFrameTree')
    const {executionContextId}=await send('Page.createIsolatedWorld',{frameId:frameTree.frame.id,worldName:'preview'})
    const {result,exceptionDetails}=await send('Runtime.callFunctionOn',{executionContextId,functionDeclaration:fn.toString(),
      arguments:[{value:arg}],returnByValue:true})
    check(!exceptionDetails,'页面检查失败。')
    return result.value
  }
  const pause=ms=>wait(ms,null,{signal})
  let loaded=false
  const readyBy=performance.now()+15000
  do {
    loaded=await evaluate(()=>document.readyState==='complete',null)
    if (loaded) break
    await pause(50)
  } while (performance.now()<readyBy)
  if (!loaded) report('warning','页面仍有资源未加载完毕。')
  const performed=[]
  let failure
  for (const step of steps) {
    stage('执行第 '+(performed.length+1)+' 步')
    let point
    for (let i=0;i<(step.type==='waitFor'?100:30) && !point;i++) {
      point=await evaluate(locate,step)
      if (!point) await pause(100)
    }
    const {type,selector,value}=step
    if (!point || point.error) {
      failure='第 '+(performed.length+1)+' 步 · '+(point?.error || '目标未出现或被遮挡')
      break
    }
    if (type==='click' || type==='hover') {
      await send('Input.dispatchMouseEvent',{type:'mouseMoved',...point})
      if (type==='click') {
        for (const action of ['mousePressed','mouseReleased']) {
          await send('Input.dispatchMouseEvent',{type:action,button:'left',clickCount:1,...point})
        }
      }
    }
    if (type==='fill') await send('Input.insertText',{text:value})
    if (type==='press') {
      const key=value==='Space' ? ' ' : value.length===1 ? value.toLowerCase() : value
      const code=Object.hasOwn(keys,value) ? value : (/\d/.test(value)?'Digit':'Key')+value.toUpperCase()
      for (const action of ['keyDown','keyUp']) await send('Input.dispatchKeyEvent',{
        type:action,key,code,windowsVirtualKeyCode:keys[value] ?? value.toUpperCase().charCodeAt(0)})
    }
    performed.push({type,selector})
    await pause(80)
  }
  stage('检查页面')
  await pause(waitMs)
  const page=await evaluate(inspect,selectors)
  page.title=displayText(page.title)
  page.text=displayText(page.text)
  if (!source.url) delete page.location
  else page.location=displayText(page.location,2048)
  let image
  if (screenshot) {
    stage('生成截图')
    // Retry only the capture, never the page actions. Keep the original
    // transport ceiling even for 4K viewports and preserve the text report.
    try {
      const qualities=width*height>9000000 ? [60,38,22] : [84,62,38]
      for (const quality of qualities) {
        const {data}=await send('Page.captureScreenshot',{format:'jpeg',quality,fromSurface:true})
        if (data && data.length<4*1024*1024) {
          image={type:'inputImage',imageUrl:'data:image/jpeg;base64,'+data}
          break
        }
      }
    } catch { signal.throwIfAborted() }
    if (!image) diagnostics.unshift({level:'warning',text:'截图过大或捕获失败，已保留文字报告。'})
  }
  const incomplete=validate()
  if (incomplete) failure=[failure,'页面加载不完整 · '+incomplete].filter(Boolean).join('。')
  const reportData={...page,actions:performed,failure,diagnostics}
  const contentItems=[{type:'inputText',text:browserReport(reportData,(key,value)=>
    key==='selector'?displayText(value,selector.maxLength):value)}]
  if (image) contentItems.push(image)
  return {success:!failure,contentItems}
}

export async function browserCheck(args,project,abort) {
  let phase='验证地址'
  try {
    const input=options(args,project)
    const timeout=()=>new WebError('浏览器验证超时（60 秒）· '+phase+'。',504)
    return await previews.run(abort,()=>withDeadline(abort,60000,timeout,async signal=>{
      if (input.source.url) input.source.access=await pageAccess(input.source.url,project,signal)
      phase='启动 Chrome'
      return withChrome(signal,client=>render(client,input,signal,value=>{phase=value}),project.browserDisableAudioOutput)
    }))
  } catch (error) {
    const text=abort.aborted ? '浏览器验证已停止。' : error instanceof WebError ? error.message : '浏览器验证失败 · '+phase+'，请检查 Chrome 和网址。'
    return {success:false,contentItems:[{type:'inputText',text}]}
  }
}
