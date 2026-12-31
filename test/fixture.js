import { createServer } from 'node:http'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { start } from '../src/http.js'

// The real CLI talks only to a loopback Responses fixture for the test prompts.
// Do not pass through the user's HOME, CODEX_HOME, login, proxy or app settings.
export async function fixture({ choose, respond, failure, onRequest, models, env, openFinder=()=>{throw new Error('No Finder configured for test')}, openEditor = () => {
  throw new Error('No editor configured for test')
} } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'desk-fixture-'))
  const requests = []
  const relay = createServer(async (req, res) => {
    onRequest?.(req)
    if (req.url.endsWith('/models') && req.method === 'GET') {
      if (models) return models(req, res)
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        data: [{id: 'demo-model'}, {id: 'test-web'}, {id: 'sample-' + req.url.split('/')[1]}]
      }))
    }
    if (!req.url.endsWith('/responses') || req.method !== 'POST') {
      res.writeHead(404).end()
      return
    }
    const chunks = []
    try {
      for await (const chunk of req) chunks.push(chunk)
    } catch (error) {
      // A stop or handoff can close the CLI while a request is in flight.
      if (req.aborted && error.code==='ECONNRESET') return
      throw error
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString())
    const text = payload.input.filter(item => item.role === 'user').flatMap(item => item.content)
      .map(part => part.text).join('\n')
    const replies = payload.input.filter(item => item.role === 'assistant').flatMap(item => item.content)
      .map(part => part.text)
    const profile = req.url.split('/')[1]
    const n = requests.push({ text, replies, profile, tools: (payload.tools ?? []).map(tool => tool.name || tool.type), model: payload.model })
    const rejected = failure?.({payload,n})
    if (rejected) {
      res.writeHead(rejected.status, { 'Content-Type':'application/json' }).end(JSON.stringify(rejected))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    function send(type, data) {
      res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
    }
    const output = text.includes('长示例') ?
      ['示例代码如下：\n\n', '代码可以直接复制。\n\n', '~~~js\nconst a = 1 < 2\n~~~\n\n', '**注意**：<img src=x onerror=alert(1)>\n\n| 参数 | 值 |\n| --- | --- |\n| a | 1 |'] :
      ['收到', '，这里是 ', profile, '。']
    const item = { id: 'msg_' + n, type: 'message', role: 'assistant', status: 'in_progress', content: [] }
    const response = { id: 'resp_' + n, model: payload.model, object: 'response', status: 'in_progress', output: [] }
    send('response.created', { response })
    if (respond?.({ payload, send, response, n })) {
      res.end()
      return
    }
    send('response.output_item.added', { output_index: 0, item })
    send('response.content_part.added', { output_index: 0, item_id: item.id, content_index: 0, part: { type:'output_text', text:'', annotations:[] } })
    for (const delta of output) {
      if (res.destroyed) return
      send('response.output_text.delta', { output_index: 0, item_id: item.id, content_index: 0, delta })
      await new Promise(resolve => setTimeout(resolve, text.endsWith('停止测试') ? 600 : 35))
    }
    item.status = 'completed'
    item.content.push({ type: 'output_text', text: output.join(''), annotations: [] })
    send('response.output_text.done', { output_index: 0, item_id: item.id, content_index: 0, text: output.join('') })
    send('response.output_item.done', { output_index: 0, item })
    send('response.completed', { response: { ...response, status: 'completed', output: [item],
      usage: { input_tokens: 20, output_tokens: 6, total_tokens: 26 } } })
    res.end()
  })
  await new Promise(resolve => relay.listen(0, '127.0.0.1', resolve))
  const address = 'http://127.0.0.1:' + relay.address().port
  for (const profile of ['default', 'demo', 'ocean', 'skyline']) {
    const base = join(home, profile === 'default' ? '.codex' : '.codex-' + profile)
    await mkdir(base)
    await writeFile(join(base, 'config.toml'), [
      'model = "demo-model"', 'model_provider = "local"', 'model_reasoning_effort = "high"',
      '[model_providers.local]', 'name = "Loopback"',
      'base_url = "' + address + '/' + profile + '/v1"', 'wire_api = "responses"', ''
    ].join('\n'), { mode: 0o600 })
  }
  const options = { port: 0, choose, openEditor, openFinder, env: {
    PATH: process.env.PATH, HOME: home, CODEX_HOME: join(home, '.codex'), LANG:'en_US.UTF-8', ...env
  } }
  let app = await start(options)
  return { home, address, requests, get url() { return app.url }, async restart() {
    await app.close()
    app = await start(options)
  }, async close() {
    await app.close()
    relay.close()
    relay.closeAllConnections()
    await rm(home, {recursive:true, force:true, maxRetries:3})
  }}
}

// Fixed actions against disposable project files, delivered by the loopback relay.
export function projectAction({ send, response, n }, action) {
  const commands = {
    directory: { cmd: 'pwd', sandbox_permissions: 'with_additional_permissions', additional_permissions: {file_system:{read:['.']}}, justification: '确认测试项目的工作目录' },
    add: { cmd: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: 示例.txt\n+fixture-content\n+line two\n*** End Patch\nPATCH" },
    edit: { cmd: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: 示例.txt\n@@\n-fixture-content\n+edited-content\n*** End Patch\nPATCH" },
    check: { cmd: 'cat 示例.txt' },
    keyScope: { cmd: "if env | grep -q '^DESK_.*_API_KEY='; then echo key-visible; else echo key-absent; fi" },
    isolation: { cmd: 'cat sample.txt; cat .env; cat nested/.env.local; cat ../.codex-fixture/sample.txt; echo changed > ../scratch.txt; echo end' },
    failure: { cmd: 'exit 7' }
  }
  if (action === 'permission') return toolAction({send,response,n}, 'request_permissions',
    { permissions:{file_system:{read:['.']}}, reason:'本轮需要读取测试目录' })
  if (!Object.hasOwn(commands, action)) return false
  return toolAction({send,response,n}, 'exec_command', { ...commands[action], login: false })
}

export function replyText({send,response,n},text) {
  const item={type:'message',role:'assistant',id:'msg_'+n,status:'completed',
    content:[{type:'output_text',text,annotations:[]}]}
  send('response.output_item.added',{output_index:0,item:{...item,status:'in_progress',content:[]}})
  send('response.output_item.done',{output_index:0,item})
  send('response.completed',{response:{...response,status:'completed',output:[item],
    usage:{input_tokens:20,output_tokens:6,total_tokens:26}}})
  return true
}

export function toolAction({ send, response, n }, name, args) {
  const item = {
    type: 'function_call', call_id: 'call_' + n, id: 'fc_' + n, name, status: 'completed',
    arguments: JSON.stringify(args)
  }
  send('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', arguments: '' } })
  send('response.output_item.done', { output_index: 0, item })
  send('response.completed', { response: { ...response, status: 'completed', output: [item] } })
  return true
}

export function directoryProbe(event) { return projectAction(event, 'directory') }

export async function client(app) {
  const html = await (await fetch(app.url)).text()
  const token = html.match(/name="desk-token" content="([^"]+)"/)[1]
  const post = (action, body = {}, headers = {}) => fetch(app.url + '/api/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-desk-token': token, origin: app.url, ...headers },
    body: JSON.stringify(body)
  })
  async function api(action, body) {
    const res = await post(action, body)
    const value = await res.json()
    if (!res.ok) throw new Error(value.error)
    return value
  }
  return { api, post }
}
