import { $, button, el, icon } from './render.js'
import { pref } from './storage.js'

const prompts = [
  ['code', '解释代码', '请解释下面这段代码，说明它的作用、主要步骤和边界情况。'],
  ['bug', '排查报错', '请帮我定位下面的报错，给出排查步骤和最小修复方案。'],
  ['compare', '比较方案', '请从实现成本、性能和可维护性三个方面比较以下方案。'],
  ['list', '整理要点', '请把以下内容整理成简明的要点，并列出下一步行动。']
]
const projectPrompts = [
  ['folder', '了解项目', '请梳理项目的目录结构、技术栈和主要入口，说明如何在本地启动。只读分析，不修改文件。'],
  ['compare', '审查改动', '请审查当前项目尚未提交的改动，按影响程度列出问题、文件位置和建议。先不要修改文件。'],
  ['terminal', '运行测试', '请根据项目文档和已有脚本运行相关测试，汇总结果并分析失败原因。不要安装依赖或修改代码。'],
  ['list', '补充测试', '请参考项目现有的测试风格，为下面的功能补充边界测试并运行验证。']
]
const filePrompts = [
  ['search', '查找文件', '请根据下面的线索查找文件，先列出匹配的路径和修改时间，不要改动文件。'],
  ['folder', '定位项目', '请帮我找到这个项目的根目录，并说明你是如何确认的。'],
  ['compare', '比较文件', '请比较以下文件，概括主要差异，不要修改原文件。'],
  ['list', '整理目录', '请查看下面的目录，给出整理建议，先不要移动或删除文件。']
]

const defaults = { chat:prompts, project:projectPrompts, files:filePrompts }
const groups = Object.keys(defaults)
const glyphs = {
  code:'代码', bug:'排错', compare:'比较', list:'清单', folder:'目录', terminal:'终端',
  search:'搜索', fileCode:'文件', chat:'对话', shield:'审查', edit:'编写', cube:'模型'
}
const key = group => 'templates-' + group
const maxEntries = 24
const valid = item => Array.isArray(item) && item.length === 3 && Object.hasOwn(glyphs,item[0])
  && typeof item[1]==='string' && item[1].trim() && item[1].length<=24
  && typeof item[2]==='string' && item[2].trim() && item[2].length<=8000

function read(group) {
  try {
    const items = JSON.parse(pref.get(key(group)))
    if (Array.isArray(items) && items.length<=maxEntries && items.every(valid)) return items
  } catch { /* Use built-ins when browser storage is unavailable. */ }
  return defaults[group]
}

export function templateGroup(chat) {
  if (chat.mode==='chat' || (!chat.mode && !chat.project)) return 'chat'
  return chat.project || chat.mode==='workspace' ? 'project' : 'files'
}

function glyph(name) {
  const mark=el('span','template-mark')
  mark.dataset.glyph=name
  mark.append(icon(name))
  return mark
}

function templateButton([name,title,prompt], insert) {
  const row=el('button','template-choice')
  row.type='button'
  row.title=prompt
  row.append(glyph(name),el('span','template-label',title),icon('arrow'))
  row.onclick=()=>insert(prompt)
  return row
}

export function setupTemplates(onChange) {
  const editor=$('templateEditor')
  const groupInput=$('templateGroups').elements.templateGroup
  const label=$('templateName')
  const body=$('templateText')
  const list=$('templateList')
  const info=$('templateStatus')
  const error=$('templateError')
  const save=$('saveTemplate')
  const undo=$('undoTemplate')
  const items=Object.fromEntries(groups.map(group=>[group,read(group)]))
  let group='chat', previous, editing, selectedIcon='code', origin, conflict=false
  let currentGroup, expanded=false

  function refresh() {
    currentGroup=null
    onChange()
  }
  function saveGroup(next, notice, remember=true) {
    if (conflict) return false
    if (JSON.stringify(read(group))!==JSON.stringify(items[group])) {
      error.textContent='模板已在其他页面更新，请重新打开。'
      return false
    }
    const value=JSON.stringify(next)
    pref.set(key(group),value)
    if (pref.get(key(group))!==value) {
      error.textContent='无法保存模板，请检查浏览器存储空间。'
      return false
    }
    previous=remember ? items[group] : null
    items[group]=next
    closeEditor()
    render()
    info.textContent=notice
    undo.hidden=!previous
    refresh()
    return true
  }
  function move(index,delta) {
    const next=items[group].slice()
    const to=index+delta
    if (to<0 || to>=next.length) return
    next.splice(to,0,...next.splice(index,1))
    if (saveGroup(next,'已调整顺序')) list.children[to].querySelector('button').focus()
  }
  function render() {
    const rows=items[group].map(([name,title,text],index)=>{
      const row=el('li','template-row')
      const edit=el('button','template-edit')
      edit.type='button'
      edit.title='编辑 '+title
      const copy=el('span','template-copy')
      copy.append(el('b','',title),el('small','',text))
      edit.append(glyph(name),copy)
      edit.onclick=()=>openEditor(index)
      const up=button('up','上移 '+title,()=>move(index,-1))
      const down=button('down','下移 '+title,()=>move(index,1))
      up.disabled=index===0
      down.disabled=index===items[group].length-1
      const pencil=button('edit','编辑 '+title,edit.onclick)
      const remove=button('trash','删除 '+title,()=>saveGroup(items[group].filter((_,i)=>i!==index),'已删除模板'))
      for (const action of [up,down,pencil,remove]) action.className='icon-btn'
      row.append(edit,up,down,pencil,remove)
      return row
    })
    list.replaceChildren(...rows)
    $('emptyTemplates').hidden=rows.length>0
    $('addTemplate').disabled=rows.length>=maxEntries
    $('restoreTemplates').disabled=JSON.stringify(items[group])===JSON.stringify(defaults[group])
  }
  function showGroup(value) {
    group=value
    groupInput.value=value
    previous=null
    info.textContent=error.textContent=''
    undo.hidden=true
    render()
    $('templateScroll').scrollTop=0
  }
  function updateEditor() {
    const changed=origin && (label.value!==origin[1] || body.value!==origin[2] || selectedIcon!==origin[0])
    $('openTemplates').classList.toggle('dirty',!!changed)
    save.disabled=conflict || !changed || !label.value.trim() || !body.value.trim()
    if (conflict) return
    error.textContent=''
    $('templateLength').textContent=body.value.length.toLocaleString()+' / 8,000'
  }
  function openEditor(index) {
    editing=index
    origin=items[group][index] || ['code','','']
    selectedIcon=origin[0]
    label.value=origin[1]
    body.value=origin[2]
    $('templateBrowse').hidden=true
    $('templateTools').hidden=true
    editor.hidden=$('templateSaveRow').hidden=false
    $('editorHeading').textContent=origin[1]?'编辑模板':'新增模板'
    $('templateIcons').replaceChildren(...Object.entries(glyphs).map(([id,title])=>{
      const option=button(id,title,()=>{
        selectedIcon=id
        for (const child of $('templateIcons').children) child.setAttribute('aria-pressed',String(child===option))
        updateEditor()
      })
      option.setAttribute('aria-pressed',String(selectedIcon===id))
      return option
    }))
    info.textContent=''
    undo.hidden=true
    updateEditor()
    $('templateScroll').scrollTop=0
    label.focus()
    label.select()
  }
  function closeEditor() {
    conflict=false
    origin=null
    $('openTemplates').classList.remove('dirty')
    editor.hidden=$('templateSaveRow').hidden=true
    $('templateBrowse').hidden=$('templateTools').hidden=false
    error.textContent=''
    label.value=body.value=''
    undo.hidden=!previous
  }
  function cancel() {
    if (conflict) showGroup(group)
    closeEditor()
    const target=list.children[editing]?.querySelector('button') || $('addTemplate')
    target.focus()
  }
  editor.oninput=updateEditor
  editor.onsubmit=e=>{
    e.preventDefault()
    if (save.disabled) return
    const entry=[selectedIcon,label.value.trim(),body.value.trim()]
    if (!valid(entry)) return
    if (items[group].some((item,i)=>i!==editing && item[1]===entry[1])) {
      error.textContent='同组已有这个名称。'
      return label.focus()
    }
    const next=items[group].slice()
    const index=editing===next.length ? 0 : editing
    if (editing===next.length) next.unshift(entry)
    else next[index]=entry
    if (saveGroup(next,'已保存模板')) list.children[index].querySelector('button').focus()
  }
  $('cancelTemplate').onclick=cancel
  $('addTemplate').onclick=()=>openEditor(items[group].length)
  $('restoreTemplates').onclick=()=>saveGroup(defaults[group],'已恢复本组默认模板')
  undo.onclick=()=>{ if (previous) saveGroup(previous,'已撤销',false) }
  $('templateGroups').onchange=()=>showGroup(groupInput.value)
  window.addEventListener('storage',event=>{
    for (const id of groups) {
      if (event.key && event.key!==key(id)) continue
      items[id]=read(id)
      if (id===group) {
        if (origin) {
          conflict=true
          save.disabled=true
          error.textContent='其他页面已修改本组模板，请返回列表后重试。'
        } else showGroup(id)
      }
    }
    refresh()
  })

  return {
    reset(chat) {
      closeEditor()
      showGroup(templateGroup(chat))
    },
    fromDraft(text) {
      if (items[group].length>=maxEntries) {
        error.textContent='本组已有 '+maxEntries+' 个模板，请先移除不常用的模板。'
        return
      }
      if (text.length>body.maxLength) {
        error.textContent='草稿超过模板长度上限，请先精简到 8,000 个字符以内。'
        return
      }
      openEditor(items[group].length)
      body.value=text
      updateEditor()
    },
    cancelEdit() {
      if (editor.hidden || $('templatesPanel').hidden) return false
      cancel()
      return true
    },
    render(chat,insert) {
      const id=templateGroup(chat)
      if (currentGroup===id) return
      currentGroup=id
      expanded=false
      $('greeting').textContent=id==='chat'?'今天想做点什么？':id==='project'?'想改进什么？':'想处理什么文件？'
      const draw=()=>{
        const buttons=items[id].map(item=>templateButton(item,insert))
        $('suggestions').replaceChildren(...buttons.slice(0,expanded?buttons.length:4))
        $('suggestions').hidden=!buttons.length
        $('moreTemplates').hidden=buttons.length<=4
        $('moreTemplates').textContent=expanded?'收起':'全部 '+buttons.length
        $('moreTemplates').setAttribute('aria-expanded',String(expanded))
        $('editTemplates').textContent=buttons.length?'管理':'管理模板'
      }
      $('moreTemplates').onclick=()=>{ expanded=!expanded; draw() }
      draw()
    },
    commands(chat) {return items[templateGroup(chat)]},
    choices(chat,insert) {
      const results=items[templateGroup(chat)].map(item=>templateButton(item,insert))
      $('templateChoices').replaceChildren(...results)
      $('templateChoices').hidden=!results.length
      $('templateEmpty').hidden=!!results.length
    }
  }
}
