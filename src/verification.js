import { createHash } from 'node:crypto'
import { projectPath } from './projects.js'

// Keep the observed outcome separate from the assistant's account of it.
// Never persist shell input, output, directory names or CLI process handles here.
const labels={test:'测试',build:'构建',types:'类型检查',lint:'静态检查',budget:'体积预算',browser:'浏览器验证'}
const outcomes={ok:'成功',failed:'失败',pending:'未取得最终结果',interrupted:'中断',uncertain:'验证结果待核实'}
const hash=value=>createHash('sha256').update(value).digest('hex')

function commandCheck(item) {
  const raw=item.command || item.commandActions?.[0]?.command
  if (typeof raw!=='string') return
  // A compound shell's successful exit is not necessarily the test's exit.
  const script=raw.slice(0,64000).replace(/^\S*\b(?:ba|z)?sh -\w*c '(.*)'$/s,'$1').trim()
  const command=script.replace(/^(?:(?:export )?\w+=[^;\n]+[;\n]\s*|cd [^;\n&]+&&\s*)+/,'')
    .replace(/^(?:\w+=\S+\s+)*/,'')
  const run=command.replace(/^(?:(?:npm|pnpm|yarn|bun) (?:exec |run )?|npx )/,'')
  let kind
  if (/^(?:test(?::[\w-]+)?|vitest|jest|pytest|playwright test|node --test|go test|cargo test|(?:\S*\/)?python[\d.]* (?:-\w+ )*-m (?:unittest|pytest))(?=\s|$)/.test(run)
    && !(run===command && /^test\b/.test(run))) kind='test'
  else if (/^build:(?:budget|routes)\b/.test(run)) kind='budget'
  else if (/^(?:build(?:-only|:[\w-]+)?|vite build|cargo build|go build|next build)(?=\s|$)/.test(run)) kind='build'
  else if (/^(?:type-?check|(?:vue-)?tsc)(?=\s|$)/.test(run)) kind='types'
  else if (/^(?:lint|eslint|ruff check)(?=\s|$)/.test(run)) kind='lint'
  if (!kind) return
  return {kind,key:hash(JSON.stringify([item.cwd,script])),compound:/[;|\n`&]/.test(command),
    unscoped:/(?:^|[;\n])\s*cd\s/.test(script)}
}

// A page-heavy turn can contain dozens of probes. Don't let them evict
// all of the test and build outcomes in the same handoff.
function recent(rows) {
  const latest=new Map()
  let previews=0
  for (let i=rows.length-1;i>=0 && latest.size<16;i--) {
    const row=rows[i]
    if (!row || latest.has(row.key)) continue
    if (row.kind==='browser' && ++previews>4) continue
    latest.set(row.key,row)
  }
  return [...latest.values()].reverse()
}

function counts(output) {
  if (typeof output!=='string') return
  const tail=output.slice(-6000).replace(/\x1b\[[\d;]*m/g,'')
  const match=tail.match(/^\s*Tests\s+(?:(\d{1,7}) failed \| )?(\d{1,7}) passed\b/m)
  if (match) return {passed:Number(match[2]),failed:Number(match[1] || 0)}
  const python=tail.match(/^Ran (\d{1,7}) tests? in [\d.]+s\s+OK\s*$/m)
  if (python) return {passed:Number(python[1]),failed:0}
}

export class Verification {
  #pending=new Map()
  #results=[]
  constructor(project) {
    this.project=project
  }
  observe(method,item) {
    if (!item?.id || !['item/started','item/completed'].includes(method)) return
    const browser=item.type==='dynamicToolCall' && !item.namespace && item.tool==='browser_check'
    if (!browser && item.type!=='commandExecution') return
    let row=this.#pending.get(item.id)
    if (!row) {
      const info=browser ? {kind:'browser',key:hash(JSON.stringify(item.arguments ?? {}))} : commandCheck(item)
      if (!info) return
      const now=Date.now()
      const at=Number.isSafeInteger(item.startedAtMs) ? Math.min(now,item.startedAtMs) : now
      row={...info,at,state:'pending'}
      if (browser || this.project && !projectPath(this.project.paths,item.cwd)) row.unscoped=true
    }
    if (method==='item/started') {
      this.#pending.set(item.id,row)
      return
    }
    this.#pending.delete(item.id)
    const code=item.exitCode
    if (Number.isSafeInteger(code)) row.exit=code
    if (code<0 || item.status==='interrupted') row.state='interrupted'
    else if (item.status==='failed' || item.status==='declined' || item.success===false || code>0) row.state='failed'
    else if (item.status==='completed' && (browser || code===0)) row.state=row.compound?'uncertain':'ok'
    if (row.kind==='test' && !row.compound) {
      Object.assign(row,counts(item.aggregatedOutput))
      if (row.failed) row.state='failed'
    }
    this.#results.push(row)
    if (this.#results.length>16) this.#results=recent(this.#results)
  }

  finish(record,version,changed,lastWrite) {
    const rows=recent([...this.#results,...this.#pending.values()])
    if (!rows.length) return {}
    const prior=Array.isArray(record.verification) ? record.verification : []
    for (const row of rows) {
      row.revision=record.revision+1
      if (!row.unscoped && version && (!changed || row.at>lastWrite)) row.version=version
    }
    record.verification=recent([...prior,...rows])
    const comparable=version && !changed && rows.every(r=>!r.compound && !r.unscoped && ['ok','failed'].includes(r.state))
    return {
      note:verificationNote(rows,version),
      signature:comparable ? hash(JSON.stringify([version,rows.map(r=>[r.key,r.state,r.exit,r.passed,r.failed])])) : undefined
    }
  }
}

export function verificationNote(rows,version) {
  if (!Array.isArray(rows) || !rows.length) return ''
  const lines=[]
  for (const row of rows.slice(-16)) {
    if (!row || !Object.hasOwn(labels,row.kind) || !Object.hasOwn(outcomes,row.state) ||
      !Number.isSafeInteger(row.at) || row.at<0 || row.at>8640000000000000 || !Number.isSafeInteger(row.revision)) continue
    const stamp=!version || !row.version ? '版本未核实' : version===row.version ? '目录元数据相同' : '目录已变更，旧结果'
    const counts=Number.isSafeInteger(row.passed) && Number.isSafeInteger(row.failed) ? '，通过 '+row.passed+' 项、失败 '+row.failed+' 项' : ''
    const exit=Number.isSafeInteger(row.exit) ? '，退出码 '+row.exit : ''
    lines.push(new Date(row.at).toISOString()+' 第'+row.revision+'轮 '+labels[row.kind]+(row.compound?'（组合命令）':'')+' '+outcomes[row.state]+exit+counts+' · '+stamp)
  }
  if (!lines.length) return ''
  return ['【网页记录的最近验证】仅涵盖可识别的操作。目录元数据不包含构建产物、外部文件或依赖。核实范围和版本，不能以旧日志、命令启动或局部通过代替本版验收。旧进程编号不可跨线程使用，缺结果时检查产物后按需补验。',...lines].join('\n')
}
