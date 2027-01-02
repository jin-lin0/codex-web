import { randomUUID } from 'node:crypto'
import { stripVTControlCharacters } from 'node:util'
import { clip, redact } from './policy.js'
import { chatId, check, fields, profileName } from './validation.js'
import { projectPath } from './projects.js'

export const previewFiles = 12

const privateCommand = /(?:^|[\s/\\'"])(?:\.env[\w.-]*|\.ssh|\.codex[\w.-]*|\.aws|\.gnupg|\.kube|\.npmrc|\.netrc|auth\.json|credentials\.json|id_ed25519|id_rsa|[^\s/]+\.(?:pem|p12|pfx|key))(?=$|[\s/\\'";|])/i
const environmentDump = /(?:^|[\s;|&])(?:printenv|env|set|export\s+-p)\s*(?:$|[;|&'"])|\bprocess\.env\b|\bos\.environ\b/i

export function displayText(value,limit=24000) {
  const text = stripVTControlCharacters(String(value || ''))
    .replace(/[\0-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,'')
  const safe = redact(text)
    .replace(/(\b(?:[\w-]*(?:token|password|secret|api[_-]?key|access[_-]?key|credential)|authorization|cookie|set-cookie)["']?\s*[:=]\s*).*/gim,'$1[已隐藏]')
    .replace(/(--(?:token|password|secret|api-key|access-key|auth|user)\s+)(?:"[^"]*"|'[^']*'|\S+)/gi,'$1[已隐藏]')
    .replace(/(https?:\/\/)[^/\s@]+@/gi,'$1[已隐藏]@')
    .replace(/\b(?:gh[pousr]_\w+|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g,'[已隐藏]')
  return safe.length>limit ? clip(safe,limit).replace('\n…\n','\n…（内容已截取）…\n') : safe
}

// Keep the same size bound for the tool response and the saved detail. A
// long action trace must not hide the page measurements or the failing step.
export function browserReport(report,redactField) {
  const limit=96000
  let text=JSON.stringify(report,redactField)
  if (text.length<=limit) return text
  const compact=JSON.parse(text)
  compact.omitted={}
  for (const key of ['actions','diagnostics','elements']) {
    const entries=compact[key]
    if (!Array.isArray(entries)) continue
    while (compact[key].length) {
      compact[key]=compact[key].slice(Math.ceil(compact[key].length/2))
      compact.omitted[key]=entries.length-compact[key].length
      text=JSON.stringify(compact)
      if (text.length<=limit) return text
    }
  }
  return '验证报告过大。'
}

export function failureReason(item) {
  if (item.status==='declined') return '审批未通过'
  if (item.status!=='failed') return ''
  const output = String(item.aggregatedOutput || '')
  if (/denied by sandbox|sandbox denied/i.test(output)) return '沙箱拒绝'
  // Distinguish an actual failure from an incidental warning about .npmrc.
  const diagnostics = output.split('\n').filter(line=>!/WARN.*\.npmrc/i.test(line)).join('\n')
  if (/EPERM|EACCES|operation not permitted|permission denied/i.test(diagnostics)) return '系统或沙箱权限不足'
  if (/xcode-select: error|command not found|No such file or directory|ENOENT/i.test(diagnostics)) return '工具或路径不可用'
  if (item.exitCode===1 && !output.trim() && /^(rg|grep)\s/.test(item.commandActions?.[0]?.command || '')) return '未匹配到结果'
  return '命令执行失败'
}

// Keep large tool output separate from list, stream and summary payloads.
// Issue opaque per-chat handles. No path or CLI item ID comes from the browser.
export class Details {
  #entries = new Map()
  #bytes = 0

  capture(profile,id) {
    return (item,root,files) => {
      let command='', output='', patch='', screenshot, paths
      if (item.type==='dynamicToolCall' && !item.namespace && item.tool==='browser_check') {
        for (const part of item.contentItems || []) {
          if (part.type==='inputText' && typeof part.text==='string') {
            // Redact strings independently so a diagnostic cannot truncate
            // the rest of the JSON and hide layout/graphics results.
            try {
              const parsed=JSON.parse(part.text)
              output=browserReport(parsed,(_,v)=>typeof v==='string'?displayText(v,3200):v)
            } catch { output=displayText(part.text) }
          }
          if (part.type==='inputImage' && typeof part.imageUrl==='string' && part.imageUrl.length<4*1024*1024+24
            && /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+=*$/.test(part.imageUrl)) screenshot=part.imageUrl
        }
      } else if (item.type==='commandExecution') {
        const raw = item.command || item.commandActions?.[0]?.command || ''
        command = displayText(raw,16000)
        if (privateCommand.test(raw) || environmentDump.test(raw)) output='涉及敏感路径或环境变量，输出已隐藏。'
        else output = displayText(item.aggregatedOutput)
      } else if (item.type==='fileChange') {
        if (files?.length>previewFiles) {
          paths=files.map(f=>!f.path?'已隐藏文件路径':f.to ? f.path+' → '+f.to : f.path).join('\n')
        }
        for (const [i,file] of (item.changes || []).entries()) {
          if (files && !files[i]?.path) continue
          const to = file?.kind?.move_path ?? file?.kind?.movePath
          // A visible name alone does not make a diff available.
          const path = projectPath(root,file?.path)
          if (!path || path==='.' || (to && !projectPath(root,to))) continue
          patch += path+'\n'+(file.diff || '')+'\n'
          if (patch.length>48000) break
        }
        patch = displayText(patch)
      }
      if (!command && !output && !patch && !screenshot && !paths) return
      const data = {command,output,patch,...(screenshot && {screenshot}),...(paths && {paths})}
      const size = 2*(command.length+output.length+patch.length+(screenshot?.length || 0)+(paths?.length || 0))
      const key = randomUUID()
      this.#entries.set(key,{id,profile,size,data})
      this.#bytes+=size
      while (this.#bytes > 32*1024*1024 || this.#entries.size>8000) {
        const oldest = this.#entries.keys().next().value
        this.#bytes-=this.#entries.get(oldest).size
        this.#entries.delete(oldest)
      }
      return key
    }
  }

  read(body) {
    fields(body,['id','profile','detailId'])
    chatId(body.id)
    chatId(body.detailId)
    const entry=this.#entries.get(body.detailId)
    check(profileName(body.profile) && entry && entry.id===body.id && entry.profile===body.profile,
      '详情已过期，请从侧栏重新打开对话。',404)
    return entry.data
  }

  forget(profile,id) {
    for (const [key,entry] of this.#entries) {
      if (entry.profile!==profile || entry.id!==id) continue
      this.#entries.delete(key)
      this.#bytes-=entry.size
    }
  }
}
