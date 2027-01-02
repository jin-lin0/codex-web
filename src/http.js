import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pageHeaders, servePage } from './web.js'
import { Jobs } from './jobs.js'
import { Teams } from './teams.js'
import { Desk } from './desk.js'
import { browserCheck } from './browser.js'
import { check, WebError, publicError, fields, chatId } from './validation.js'

const historyRoutes = new Set(['listChats','openChat','earlier','renameChat','archiveChat','restoreChat','deleteChat','previewChat','attachChat','batchChats'])
const routes = new Set(['profiles', 'createProfile', 'openConfig', 'settings', 'defaults', 'models', 'save', 'endpoint', 'ask', 'running', 'watch', 'control', 'policy', 'taskSettings', 'summary', 'iteration', 'detail', 'forget', 'projects', 'project', 'workspace', 'projectFiles', 'reveal', 'approval', 'testBrowser', 'team', 'teamRun','tasks','cancelQueued','notes','inspect', ...historyRoutes])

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

export async function start({ port = 48621, env, choose, openEditor, openFinder } = {}) {
  const token = randomUUID()
  // macOS sun_path holds 104 bytes including the terminator. Keep space
  // for tool sockets below the private per-CLI directory (e.g. tsx).
  let root=tmpdir()
  if (process.platform==='darwin' && Buffer.byteLength(join(await realpath(root),'codex-web-XXXXXX','tools-XXXXXX'))+32>=104) {
    root='/private/tmp'
  }
  const cwd = await mkdtemp(join(root, 'codex-web-'))
  const desk = new Desk({cwd, env, choose, openEditor, openFinder,webPort:()=>server.address()?.port})
  const jobs = new Jobs(desk)
  const teams = new Teams(desk,jobs)
  // Keep the default if preferences are inaccessible. The panel reports read errors.
  await desk.taskSettings({}).catch(()=>{})
  const shutdown=new AbortController()
  const checks=new Set()
  const server = createServer(async (req, res) => {
    pageHeaders(res)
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
      if (req.method === 'GET') return await servePage(req, res, token)
      check(req.method === 'POST' && req.url.startsWith('/api/'), '不支持此请求。', 405)
      check(req.headers.origin === 'http://' + host && req.headers['x-desk-token'] === token,
        '页面已过期，请刷新后重试。', 403)
      check(req.headers['content-type']?.split(';')[0] === 'application/json', '需要 JSON 请求。', 415)
      const action = req.url.slice(5)
      check(routes.has(action), '不支持此操作。', 404)
      const body = await readJson(req, action==='ask' || action==='control')
      check(body && typeof body === 'object' && !Array.isArray(body))
      if (historyRoutes.has(action)) {
        const result=await desk.history(action,body,control.signal,id=>jobs.active(id)||teams.reserved(id),jobs.waiting(body))
        if (action==='deleteChat' || action==='archiveChat') jobs.forgetResult(body.profile,body.id)
        if (action==='batchChats') for (const item of result.results || []) if (!item.error) jobs.forgetResult(body.profile,item.id)
        return json(res,result)
      }
      switch (action) {
        case 'reveal': return json(res,await desk.reveal(body))
        case 'testBrowser': {
          // The settings diagnostic can only render the built-in offline probe.
          fields(body,['browserDisableAudioOutput'])
          const {browserDisableAudioOutput=true}=body
          check(typeof browserDisableAudioOutput==='boolean')
          const probe=browserCheck({},{browserTool:true,browserDisableAudioOutput},AbortSignal.any([control.signal,shutdown.signal]))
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
        case 'iteration': return json(res,await desk.iteration(body))
        case 'summary': return json(res,await desk.summary(body))
        case 'policy': {
          const {countsOnly,...result}=await desk.policy(body)
          if (countsOnly) jobs.updateWaitingCounts(body.profile,result.policy)
          return json(res,result)
        }
        case 'taskSettings': {
          const result=await desk.taskSettings(body)
          jobs.wake()
          return json(res,result)
        }
        case 'tasks':
          fields(body,[])
          return json(res,{...jobs.dashboard(),...teams.dashboard()})
        case 'cancelQueued': return json(res,teams.cancelQueued(body))
        case 'notes': return json(res,await teams.notes(body))
        case 'inspect': return json(res,await desk.inspect(body,control.signal))
        case 'team': return json(res,await teams.manage(body,control.signal))
        case 'teamRun':
          await teams.run(body,control.signal,emit)
          return res.end()
        case 'control': return json(res,await jobs.control(body))
        case 'running': return json(res,jobs.list(body))
        case 'watch':
          await jobs.watch(body,control.signal,emit)
          return res.end()
        case 'ask':
          check(!teams.reserved(body.id),'此对话有待派发的团队任务。',409)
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
      teams.close()
      const tasks = jobs.close()
      desk.close()
      await Promise.all([tasks,...checks])
      server.closeAllConnections()
      await closed
      await desk.waitForCleanup()
      await rm(cwd, {recursive: true, force: true})
    }
  }
}
