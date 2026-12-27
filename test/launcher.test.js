import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

test('macOS 启动文件从其他目录运行并仅列出隔离配置', {skip:process.platform!=='darwin',timeout:15000}, async t=>{
  const home = await mkdtemp(join(tmpdir(),'desk-launch-'))
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:3}))
  await mkdir(join(home,'.codex-sample'))
  const server = createServer()
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const port = server.address().port
  server.close()
  await once(server,'close')
  const url = 'http://127.0.0.1:' + port
  const launcher = spawn(fileURLToPath(new URL('../启动.command',import.meta.url)),['--no-open'],{
    cwd:home, env:{HOME:home,PORT:String(port),PATH:process.env.PATH,LANG:'en_US.UTF-8'},
    stdio:['ignore','pipe','pipe']
  })
  t.after(()=>launcher.kill())
  const finished = once(launcher,'exit')
  const result = await Promise.race([once(launcher.stdout,'data'),once(launcher.stderr,'data'),finished])
  assert.ok(String(result[0]).includes(url), '启动失败 '+String(result[0]))
  const html = await (await fetch(url)).text()
  const token = html.match(/name="desk-token" content="([^"]+)"/)[1]
  const response = await fetch(url+'/api/profiles',{method:'POST',body:'{}',
    headers:{origin:url,'Content-Type':'application/json','X-Desk-Token':token}})
  assert.deepEqual(await response.json(),{profiles:['sample']})
  launcher.kill('SIGINT')
  assert.equal((await finished)[0],0)
})
