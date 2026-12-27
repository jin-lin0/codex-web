import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { WebError, check, fields } from './validation.js'

const execute = promisify(execFile)
const unavailable = '找不到该项目目录，或没有访问权限。请检查路径。'
const restricted = '请选择具体的项目文件夹，不能选择主目录、系统目录或隐藏目录。'
const unsafePath = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/
const privatePart = /^(?:\.env.*|\.codex.*|\.ssh|\.aws|\.gnupg|\.npmrc|\.git|auth\.json|credentials(?:\.json)?|.*\.(?:pem|key))$/i

export function grantablePath(path, {home, paths, mode}) {
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path || path.length > 4096
    || unsafePath.test(path) || path.split(sep).some(part => privatePart.test(part) || part.startsWith('.'))) return false
  if (projectPath(paths,path)) return true
  return ['ask','enhanced'].includes(mode) && allowedRoot(path,home)
    && (path.startsWith(home + sep) || path.startsWith('/Volumes/'))
    && !/^Library(\/|$)/i.test(relative(home,path))
}

// Work with event metadata only. Never open a path supplied by a tool event.
export function projectPath(root, path) {
  if (!root || typeof path !== 'string' || !path || unsafePath.test(path) || path.split(sep).includes('..')) return null
  if (Array.isArray(root)) {
    if (!root.length) return null
    const absolute = resolve(root[0], path)
    for (const [index, dir] of root.entries()) {
      const name = projectPath(dir, absolute)
      if (name) return name === '.' || root.length === 1 ? name : '[' + (index + 1) + '] ' + basename(dir) + '/' + name
    }
    return null
  }
  const name = relative(root, resolve(root, path))
  if (isAbsolute(name) || name === '..' || name.startsWith('..' + sep)
    || name.split(sep).some(part => privatePart.test(part))) return null
  return name || '.'
}
const picker = `try
  return POSIX path of (choose folder with prompt "选择 Codex Web 要查阅的项目目录")
on error number -128
  return ""
end try`

async function chooseDirectory(signal) {
  check(process.platform === 'darwin', '当前系统请直接填写项目的绝对路径。')
  try {
    const { stdout } = await execute('/usr/bin/osascript', ['-e', picker], { signal, timeout: 120000 })
    return stdout.replace(/\r?\n$/, '')
  } catch {
    throw new WebError('无法打开系统选择器，请直接填写项目路径。')
  }
}

function allowedRoot(path, home) {
  return !unsafePath.test(path) && path !== parse(path).root && path !== home && !home.startsWith(path + sep)
    && !/^\/(?:private|private\/tmp|private\/var|var|tmp|Users|home|Volumes|opt)\/?$/i.test(path)
    && !path.split(sep).some(part => part.startsWith('.'))
    && !/^\/(?:System|Library|Applications|dev|proc|sys|etc|bin|sbin|usr|private\/etc)(?:\/|$)/i.test(path)
    && !/^\/Users\/[^/]+(?:\/Library(?:\/|$)|$)/i.test(path)
}

async function identify(path) {
  try {
    const stat = await lstat(path, { bigint: true })
    check(stat.isDirectory() && await realpath(path) === path, unavailable)
    // Bind the conversation to this specific directory, even after a server restart.
    return createHash('sha256').update(JSON.stringify([path, String(stat.dev), String(stat.ino)])).digest('hex')
  } catch { throw new WebError(unavailable) }
}

export class Projects {
  #roots = new Map()
  #home
  #choose
  #choosing = false

  constructor({ env, choose = chooseDirectory }) {
    this.#home = env?.HOME || homedir()
    this.#choose = choose
  }

  list() {
    return { browse: process.platform === 'darwin', projects: [...this.#roots.values()].reverse() }
  }

  // Opening a transcript must not authorize the workspace recorded by the CLI.
  async describe(path) {
    if (!isAbsolute(path) || !allowedRoot(path,await realpath(this.#home))) return null
    const id = await identify(path).catch(() => null)
    return id ? {id,name:basename(path),extra:[]} : null
  }

  async select(body, signal) {
    fields(body, ['path'])
    let path = body.path
    if (path === undefined) {
      check(!this.#choosing, '已有目录选择窗口，请先完成选择。', 409)
      this.#choosing = true
      try { path = await this.#choose(signal) }
      finally { this.#choosing = false }
      if (!path) return { project: null }
    }
    check(typeof path === 'string' && path.length <= 4096 && !unsafePath.test(path)
      && (isAbsolute(path) || path.startsWith('~/')), '请输入绝对路径或以 ~/ 开头的项目路径。')
    if (path.startsWith('~/')) path = join(this.#home, path.slice(2))
    check(allowedRoot(path, this.#home), restricted)
    try { path = await realpath(path) }
    catch { throw new WebError(unavailable) }
    check(allowedRoot(path, await realpath(this.#home)), restricted)
    const id = await identify(path)
    const project = { id, name: basename(path), path }
    this.#roots.delete(id)
    this.#roots.set(id, project)
    return { project }
  }

  async resolve(id) {
    if (!id) return null
    const project = this.#roots.get(id)
    if (!project || await identify(project.path).catch(() => null) !== id) {
      this.#roots.delete(id)
      throw new WebError('项目目录已失效，请重新选择原目录后继续。', 409, 'projectExpired')
    }
    return project
  }
}
