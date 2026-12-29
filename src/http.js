import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Jobs } from './jobs.js'
import { Desk } from './desk.js'
import { browserCheck } from './browser.js'
import { check, WebError, publicError, fields, chatId } from './validation.js'

// Deliberate allowlist. Never serve arbitrary paths from a selected project.
const assets = new Map([['/', ['index.html', 'text/html']]])
for (const [type, files] of [
  ['text/css', ['styles.css', 'detail.css']],
  ['text/javascript', ['app.js', 'api.js', 'chat.js', 'composer.js', 'sidebar.js', 'projects.js',
    'messages.js', 'activity.js', 'render.js', 'storage.js', 'settings.js', 'models.js', 'summary.js', 'templates.js', 'history.js', 'choices.js', 'rules.js', 'attachments.js']],
  ['image/svg+xml', ['icon.svg', 'desk.svg']]
]) {
  for (const file of files) assets.set('/' + file, [file, type])
}
const historyRoutes = new Set(['listChats','openChat','renameChat','archiveChat','restoreChat','deleteChat','previewChat','attachChat','batchChats'])
const routes = new Set(['profiles', 'createProfile', 'openConfig', 'settings', 'defaults', 'models', 'save', 'endpoint', 'ask', 'running', 'watch', 'control', 'policy', 'summary', 'detail', 'forget', 'projects', 'project', 'workspace', 'projectFiles', 'approval', 'testBrowser', ...historyRoutes])

function json(res, value, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

async function readJson(req, allowImages) {
  const chunks = []
  let length = 0
  const max = (allowImages ? 12 : 1) * 1024 * 1024
  check(Number(req.headers['content-length'] ?? 0) <= max, '请求过大，无法加载完整内容。', 413)
  for await (const chunk of req) {
    length += chunk.length
    check(length <= max, '请求过大，无法加载完整内容。', 413)
    chunks.push(chunk)
  }
  let result
  try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new WebError('无效的请求。') }
  check(length <= 1024*1024 || Array.isArray(result?.images), '请求过大，无法加载完整内容。', 413)
  return result
}

export async function start({ port = 48621, env, choose, openEditor } = {}) {
  const token = randomUUID()
  const cwd = await mkdtemp(join(tmpdir(), 'codex-web-'))
  const desk = new Desk({cwd, env, choose, openEditor,webPort:()=>server.address()?.port})
  const jobs = new Jobs(desk)
  const shutdown=new AbortController()
  const checks=new Set()
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    const control = new AbortController()
    res.on('close', () => { if (!res.writableEnded) control.abort() })
    res.on('error', () => control.abort())
    function emit(data) {
      if (res.destroyed || res.writableEnded) return
      if (!res.headersSent) {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' })
      }
      res.write(JSON.stringify(data) + '\n')
    }
    try {
      const host = '127.0.0.1:' + server.address().port
      check(req.headers.host === host, '仅支持本机地址 127.0.0.1。', 403)
      check(!req.headers['sec-fetch-site'] || ['same-origin', 'none'].includes(req.headers['sec-fetch-site']), '不允许跨站访问。', 403)
      if (req.method === 'GET') {
        const file = assets.get(req.url)
        check(file, '没有这个页面。', 404)
        let content = await readFile(new URL('../public/' + file[0], import.meta.url), 'utf8')
        if (req.url === '/') content = content.replace('__DESK_TOKEN__', token)
        res.writeHead(200, { 'Content-Type': file[1] + '; charset=utf-8' })
        res.end(content)
        return
      }
      check(req.method === 'POST' && req.url.startsWith('/api/'), '不支持此请求。', 405)
      check(req.headers.origin === 'http://' + host && req.headers['x-desk-token'] === token,
        '页面已过期，请刷新后重试。', 403)
      check(req.headers['content-type']?.split(';')[0] === 'application/json', '需要 JSON 请求。', 415)
      const action = req.url.slice(5)
      check(routes.has(action), '不支持此操作。', 404)
      const body = await readJson(req, action==='ask' || action==='control')
      check(body && typeof body === 'object' && !Array.isArray(body))
      if (historyRoutes.has(action)) {
        return json(res,await desk.history(action,body,control.signal,id=>jobs.active(id)))
      }
      switch (action) {
        case 'testBrowser': {
          // The settings diagnostic can only render the built-in offline probe.
          fields(body,[])
          const probe=browserCheck({},{browserTool:true},AbortSignal.any([control.signal,shutdown.signal]))
          checks.add(probe)
          try {
            const {success,contentItems:[result]}=await probe
            check(success,result.text,503)
            return json(res,JSON.parse(result.text).graphics)
          } finally { checks.delete(probe) }
        }
        case 'profiles':
          fields(body, [])
          return json(res, { profiles: await desk.profiles() })
        case 'createProfile':
          return json(res, await desk.createProfile(body))
        case 'openConfig':
          return json(res, await desk.openConfig(body))
        case 'projects':
          fields(body, [])
          return json(res, await desk.projects())
        case 'workspace': return json(res, await desk.workspace(body,control.signal))
        case 'projectFiles': return json(res, await desk.projectFiles(body,control.signal))
        case 'project':
          return json(res, await desk.selectProject(body, control.signal))
        case 'approval':
          return json(res, await desk.decide(body))
        case 'detail': return json(res,desk.details.read(body))
        case 'summary': return json(res,await desk.summary(body))
        case 'policy': return json(res,await desk.policy(body))
        case 'control': return json(res,await jobs.control(body))
        case 'running': return json(res,jobs.list(body))
        case 'watch':
          await jobs.watch(body,control.signal,emit)
          return res.end()
        case 'ask':
          await jobs.start(body, control.signal, emit)
          return res.end()
        case 'forget':
          fields(body, ['id','profile'])
          chatId(body.id)
          check(!jobs.active(body.id),'任务仍在进行，请先停止。',409)
          desk.forget(body.id)
          return json(res, { ok: true })
        default:
          return json(res, await desk.settings(action, body, control.signal))
      }
    } catch (error) {
      if (res.destroyed || res.writableEnded) return
      const message = publicError(error)
      const code = error instanceof WebError ? error.code : undefined
      if (!res.headersSent) return json(res, { error: message, code }, error instanceof WebError ? error.status : 500)
      emit({type: 'error', message, code})
      res.end()
    }
  })
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, '127.0.0.1', resolve)
    })
  } catch (error) {
    await rm(cwd, { recursive: true, force: true })
    throw error
  }
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    async close() {
      const closed = new Promise(resolve => server.close(resolve))
      shutdown.abort()
      const tasks = jobs.close()
      desk.close()
      await Promise.all([tasks,...checks])
      server.closeAllConnections()
      await closed
      await rm(cwd, {recursive: true, force: true})
    }
  }
}
