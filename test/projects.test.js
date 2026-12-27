import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { client, directoryProbe, fixture, projectAction } from './fixture.js'
import { Approvals } from '../src/approvals.js'
import { readEvents } from '../public/api.js'

function question(projectId) {
  return { id: randomUUID(), profile: 'ocean', projectId, prompt: '测试目录', model: '', effort: '',
    history: [], route: '', revision: 0 }
}

test('选择项目支持取消、中文路径、空格和 ~/，问答只接受已登记且未替换的目录', async t => {
  let selected = ''
  const app = await fixture({ choose: async () => selected })
  t.after(() => app.close())
  const { api, post } = await client(app)
  assert.deepEqual(await api('project'), { project: null })
  selected = join(app.home, '测试 project')
  await mkdir(selected)
  await writeFile(join(app.home, 'file.txt'), 'sample')
  await symlink(join(app.home, '.codex-demo'), join(app.home, 'link'))
  for (const path of ['.', '..', '/', '/tmp', app.home, '~/link', '~/file.txt', '~/.codex-demo', '~/missing', 1, null]) {
    assert.equal((await post('project', { path })).status, 400)
  }
  const { project } = await api('project')
  assert.equal(project.name, '测试 project')
  assert.deepEqual((await api('project', { path: '~/测试 project' })).project, project)
  assert.deepEqual((await api('projects')).projects, [project])
  assert.equal((await post('ask', { ...question(), cwd: selected })).status, 400)
  assert.equal((await post('ask', question(selected))).status, 400)
  assert.equal((await post('ask', question('0'.repeat(64)))).status, 409)
  await rename(selected, selected + ' old')
  await mkdir(selected)
  assert.equal((await post('ask', question(project.id))).status, 409)
  assert.equal(app.requests.length, 0)
})

test('临时项目的命令、补丁与失败均生成有限摘要，不把正文、输出或绝对路径发给网页', { timeout: 45000 }, async t => {
  const steps = ['add', 'edit', 'check', 'failure']
  const app = await fixture({ respond: event => projectAction(event, steps.shift()) })
  t.after(() => app.close())
  const { api, post } = await client(app)
  const path = join(app.home, '测试目录')
  await mkdir(path)
  const { project } = await api('project', {path})
  const body = question(project.id)
  const stream = await (await post('ask', body)).text()
  const events = stream.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(events.at(-1).type, 'done')
  assert.equal(await readFile(join(path, '示例.txt'), 'utf8'), 'edited-content\nline two\n')
  assert.doesNotMatch(stream, /edited-content|fixture-content|line two|desk-fixture-|aggregatedOutput|PATCH/)
  const log = events.filter(e => e.type === 'step')
  assert.deepEqual(log.filter(e => e.step.status === 'inProgress').map(e => e.index), [0,1,2,3])
  const finished = log.map(e => e.step).filter(step => step.status !== 'inProgress')
  assert.deepEqual(finished.map(step => step.status), ['completed','completed','completed','failed'])
  assert.deepEqual(finished[0].files, [{kind:'add',path:'示例.txt',to:'',added:2,removed:0}])
  assert.deepEqual(finished[1].files, [{kind:'update',path:'示例.txt',to:'',added:1,removed:1}])
  assert.equal(finished[2].exitCode, 0)
  assert.equal(finished[3].exitCode, 7)
  assert.ok(finished[3].duration >= 0)
})

test('项目沙箱可读普通文件，拒绝模拟敏感内容与主目录下的越界写入', { timeout: 30000 }, async t => {
  let output
  const app = await fixture({ respond: event => {
    if (event.n === 1) return projectAction(event, 'isolation')
    output = event.payload.input.find(item => item.type === 'function_call_output')?.output
  } })
  t.after(() => app.close())
  const { api, post } = await client(app)
  const path = join(app.home, 'project')
  await mkdir(join(path, 'nested'), {recursive:true})
  await mkdir(join(app.home, '.codex-fixture'))
  await writeFile(join(path, 'sample.txt'), 'allowed-sample\n')
  await writeFile(join(path, '.env'), 'private-root\n')
  await writeFile(join(path, 'nested', '.env.local'), 'private-nested\n')
  await writeFile(join(app.home, '.codex-fixture', 'sample.txt'), 'private-home\n')
  await writeFile(join(app.home, 'scratch.txt'), 'original')
  const { project } = await api('project', {path})
  const stream = await (await post('ask', question(project.id))).text()
  assert.match(stream, /"type":"done"/)
  assert.doesNotMatch(stream, /private-|allowed-sample/)
  assert.match(output, /allowed-sample/)
  assert.doesNotMatch(output, /private-root|private-nested|private-home/)
  assert.equal(await readFile(join(app.home, 'scratch.txt'), 'utf8'), 'original')
})

test('codex-profile 在指定目录运行，审批只生效一次，历史不能跨项目恢复', { timeout: 45000 }, async t => {
  let result
  const app = await fixture({ respond: event => {
    if (event.n === 1) return directoryProbe(event)
    result = event.payload.input.find(item => item.type === 'function_call_output')?.output
  } })
  t.after(() => app.close())
  const { api, post } = await client(app)
  const path = join(app.home, '示例 my project')
  await mkdir(path)
  const { project } = await api('project', { path })
  const body = question(project.id)
  const response = await post('ask', body)
  const events = []
  let buffer = ''
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (buffer + chunk).split('\n')
    buffer = lines.pop()
    for (const line of lines) {
      const event = JSON.parse(line)
      events.push(event)
      if (event.type !== 'approval') continue
      assert.equal(event.cwd, await realpath(path))
      assert.match(event.detail, /\bpwd$/)
      const decision = { requestId: event.requestId, id: body.id, decision: 'accept' }
      assert.equal((await post('approval', { ...decision, id: randomUUID() })).status, 409)
      assert.equal((await post('approval', { ...decision, decision: 'acceptForSession' })).status, 400)
      assert.deepEqual(await api('approval', decision), { ok: true })
      assert.equal((await post('approval', decision)).status, 409)
    }
  }
  assert.ok(events.some(e => e.type === 'resolved'))
  assert.equal(events.at(-1).type, 'done')
  assert.ok(result.includes(project.path))
  assert.ok(app.requests.every(req => req.profile === 'ocean'))
  assert.ok(app.requests[0].tools.includes('exec_command'))
  assert.ok(!app.requests[0].tools.some(tool => /spawn_agent|multi_agent/.test(tool)))
  const other = join(app.home, 'other')
  await mkdir(other)
  const second = (await api('project', { path: other })).project
  const followup = { ...body, route: events.find(e => e.type === 'ready').route,
    history: [{ role: 'user', text: '第一次' }, { role: 'assistant', text: '回答' }],
    revision: 1, projectId: second.id }
  assert.equal((await post('ask', followup)).status, 409)
  await api('forget', { id: body.id })
  assert.match(await (await post('ask', followup)).text(), /保护历史消息/)
  assert.equal(app.requests.length, 2)
})

test('拒绝不完整的审批，忽略凭据请求，已过期审批不可重放', () => {
  const events = []
  const answers = []
  const manager = new Approvals(e => events.push(e), '/test/project')
  const reply = value => answers.push(value)
  const cmd = { id: 1, method: 'item/commandExecution/requestApproval', params: { itemId: 'foo' } }
  assert.equal(manager.request({ ...cmd, method: 'account/chatgptAuthTokens/refresh' }, reply), false)
  assert.ok(manager.request(cmd, reply))
  assert.deepEqual(answers, [{ decision: 'decline' }])
  const item = { type: 'fileChange', id: 'foo', changes: [{ kind: { type: 'add' }, path: 'test.js', diff: '+ example' }] }
  manager.observe('item/started', { item })
  manager.request({ ...cmd, method: 'item/fileChange/requestApproval' }, reply)
  const preview = events.at(-1)
  assert.match(preview.detail, /test.js/)
  manager.observe('serverRequest/resolved', { requestId: 1 })
  assert.throws(() => manager.decide(preview.requestId, 'accept'))
  assert.equal(answers.length, 1)
})

test('同一对话增删工作目录，已授权的项目可以写入，移除后收回权限', async t => {
  const outputs = []
  let second
  const app = await fixture({ respond(event) {
    if (event.n % 2 === 0) {
      outputs.push(event.payload.input.filter(item => item.type === 'function_call_output').at(-1)?.output)
      return
    }
    const cmd = 'pwd; echo ' + event.n + ' > "' + second + '/touch.txt"; cat "' + second + '/.env"; '
      + 'echo changed > "' + peer + '"; cat "' + peer + '"; echo done'
    return projectAction({...event,send(type, params) {
      if (params.item?.arguments) params.item.arguments = JSON.stringify({cmd,login:false})
      event.send(type, params)
    }},'check')
  }})
  t.after(() => app.close())
  const { api, post } = await client(app)
  const first = join(await realpath(app.home),'frontend')
  second = join(await realpath(app.home),'backend')
  await Promise.all([mkdir(first), mkdir(second)])
  await writeFile(join(second,'touch.txt'),'unchanged')
  await writeFile(join(second,'.env'),'synthetic-private')
  const peer = join(await realpath(app.home),'.codex-demo','.env')
  await writeFile(peer,'DUMMY=synthetic-private\n')
  const a = (await api('project',{path:first})).project
  const b = (await api('project',{path:second})).project
  const body = question(a.id)
  for (const ids of [[a.id],[b.id,b.id],['../bad']]) {
    assert.equal((await post('ask',{...body,additionalProjectIds:ids})).status,400)
  }
  assert.equal((await post('ask',{...question(), additionalProjectIds:[b.id]})).status,400)
  for (const ids of [[],[b.id],[]]) {
    const events = (await (await post('ask',{...body,additionalProjectIds:ids})).text()).trim().split('\n').map(s=>JSON.parse(s))
    assert.equal(events.at(-1).type,'done',JSON.stringify(events))
    const ready = events.find(event => event.type === 'ready')
    if (body.route) assert.equal(ready.resumed,true)
    body.route = ready.route
    body.revision++
    body.history.push({role:'user',text:'之前的问题'}, {role:'assistant',text:'之前的回答'})
    assert.equal(await readFile(join(second,'touch.txt'),'utf8'),body.revision === 1 ? 'unchanged' : '3\n')
    assert.ok(outputs.at(-1)?.includes(first))
    assert.doesNotMatch(outputs.at(-1),/synthetic-private/)
    assert.equal(await readFile(peer,'utf8'),'DUMMY=synthetic-private\n')
  }
  await rename(second,second+'-moved')
  assert.equal((await post('ask',{...body,additionalProjectIds:[b.id]})).status,409)
  assert.equal(app.requests.length,6)
})

test('等待审批时目录已换成其他文件夹会中止本轮并撤销原登记', { timeout: 30000 }, async t => {
  const app = await fixture({ respond: event => event.n === 1 && directoryProbe(event) })
  t.after(() => app.close())
  const { api, post } = await client(app)
  const path = join(app.home, 'before')
  await mkdir(path)
  const { project } = await api('project', { path })
  const body = question(project.id)
  const response = await post('ask', body)
  let last, decision
  for await (const event of readEvents(response.body)) {
    last = event
    if (event.type !== 'approval') continue
    await rename(path, path + '-old')
    await mkdir(path)
    decision = { requestId: event.requestId, id: body.id, decision: 'accept' }
    const result = await post('approval', decision)
    assert.equal(result.status, 409)
    assert.equal((await result.json()).code, 'projectExpired')
  }
  assert.equal(last.type, 'error')
  assert.equal(last.code, 'projectExpired')
  assert.equal((await post('approval', decision)).status, 409)
  assert.deepEqual((await api('projects')).projects, [])
  assert.equal(app.requests.length, 1)
})
