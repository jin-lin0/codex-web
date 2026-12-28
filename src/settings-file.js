import { lstat, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { check } from './validation.js'

// Local preferences are separate from every CLI account and project.
export async function settingsFile(home,filename,create=false) {
  let dir = home || homedir()
  for (const part of ['.config','codex-web']) {
    dir = join(dir,part)
    if (create) await mkdir(dir,{mode:0o700}).catch(e=>{ if (e.code!=='EEXIST') throw e })
    const entry = await lstat(dir).catch(e=>{ if (e.code!=='ENOENT') throw e })
    if (!entry && !create) return null
    check(entry?.isDirectory(),'设置目录不可用，请检查本机配置目录。',409)
  }
  return join(dir,filename)
}
