import {api} from './api.js'
import {el,markdown,copyButton} from './render.js'

function csv(text) {
  const table=el('table')
  let row=el('tr'),value='',quoted=false,cells=0
  for (let i=0;i<=text.length && cells<4000 && table.childElementCount<300;i++) {
    const c=text[i]
    if (c==='"') {
      if (quoted && text[i+1]==='"') {value+='"';i++}
      else quoted=!quoted
    } else if (i===text.length || !quoted && (c===',' || c==='\n')) {
      row.append(el(table.childElementCount?'td':'th','',value.trimEnd()))
      value=''
      cells++
      if (c!==',') {table.append(row);row=el('tr')}
    } else value+=c
  }
  return table
}

// Rebuild a small, inert subset. No attributes, style, links, requests or scripts.
function html(text) {
  const tpl=el('template'),out=el('div','body')
  tpl.innerHTML=text
  const safe=new Set('div p section article header footer main nav h1 h2 h3 h4 h5 h6 ul ol li span em i strong b br pre code table tr thead tbody td th hr blockquote'.split(' '))
  const skip=new Set('style script noscript iframe title object svg math'.split(' '))
  let count=0
  function add(source,target) {
    for (const child of source.childNodes) {
      if (++count>5000) return
      if (child.nodeType===3) target.append(child.data)
      else if (child.nodeType===1 && !skip.has(child.localName)) {
        const part=safe.has(child.localName)?el(child.localName):target
        if (part!==target) target.append(part)
        add(child,part)
      }
    }
  }
  add(tpl.content,out)
  return out
}

export function inspector({page,button,confirm}) {
  function browse(project,git=false,closed) {
    const container=page('项目文件与 Git','wide',closed)
    let root=project.id,seq=0,timer
    const tabs=el('div','desk-line'),files=button('文件',()=>switchView(false)),repo=button('Git',()=>switchView(true))
    tabs.append(files,repo)
    const dirs=[project,...(project.extra || [])]
    if (dirs.length>1) {
      const select=el('select')
      select.setAttribute('aria-label','工作目录')
      dirs.forEach(d=>select.add(new Option(d.name,d.id)))
      select.onchange=()=>{root=select.value;switchView(git)}
      tabs.append(select)
    } else tabs.append(el('span','muted',project.name))
    const find=el('input'),pane=el('div','browse'),list=el('div','file-list'),view=el('div','file-view')
    find.type='search'
    find.placeholder='按路径或文件名搜索'
    find.maxLength=256
    find.oninput=()=>{clearTimeout(timer);timer=setTimeout(search,220)}
    pane.append(list,view)
    container.append(tabs,find,pane)
    const inspect=(action,values={})=>api('inspect',{action,projectId:root,...values})
    function switchView(next) {
      clearTimeout(timer)
      git=find.hidden=next
      files.setAttribute('aria-pressed',!git)
      repo.setAttribute('aria-pressed',git)
      view.replaceChildren(el('p','muted','选择左侧文件查看内容'))
      list.replaceChildren('读取中…')
      if (git) status()
      else {find.focus();search()}
    }
    async function search() {
      const turn=++seq
      try {
        const data=await api('projectFiles',{projectId:root,query:find.value})
        if (seq!==turn) return
        list.replaceChildren(...data.items.map(({path})=>button(path,()=>preview(path),'file-item')))
        if (!data.items.length) list.append('未找到文件')
        if (data.partial || data.items.length===30) list.append(el('small','muted','仅显示部分结果，可缩小搜索范围'))
      } catch(e) {if (seq===turn) list.textContent=e.message}
    }
    async function preview(path,change) {
      const turn=++seq
      view.textContent='读取中…'
      try {
        const result=await inspect(change && change!=='??'?'diff':'file',{path})
        if (turn!==seq) return
        const bar=el('div','desk-line')
        bar.append(el('strong','',path))
        const {image,text,extension}=result
        const content=el('div','file-content body')
        view.replaceChildren(bar,content)
        if (image) {
          const img=el('img')
          img.src=image
          img.alt=path
          content.append(img)
        } else {
          const render={'.md':markdown,'.markdown':markdown,'.html':html,'.htm':html,'.csv':csv}[extension]
          const plain=()=>el('pre','',text || '无文本差异')
          if (render) {
            let raw=false
            const toggle=button('源码',()=>{
              raw=!raw
              toggle.textContent=raw?'预览':'源码'
              content.replaceChildren(raw?plain():render(text))
            })
            bar.append(toggle)
            if (render===html || render===csv) bar.append(el('small','muted',render===html?'静态结构':'最多 300 行、4000 格'))
          }
          bar.append(copyButton(text))
          content.append(render?render(text):plain())
        }
        view.scrollTop=0
      } catch(e) {if (turn===seq) view.textContent=e.message}
    }
    async function status() {
      const turn=++seq
      try {
        const info=await inspect('git')
        if (turn!==seq) return
        const {head,branch}=info,dir=root
        const perform=async(action,extra={})=>{
          try {
            await api('inspect',{action,projectId:dir,head,branch,...extra})
            if (root===dir && git) switchView(true)
          } catch(e) {view.textContent=e.message}
        }
        list.replaceChildren(el('strong','',(branch || '游离 HEAD')+' · '+head.slice(0,8)),button('刷新',status))
        list.append(el('small','muted',info.dirty?'本地改动':'工作区干净'))
        for (const f of info.files) list.append(button(f.change+'  '+f.path,()=>preview(f.path,f.change),'file-item'))
        const commits=()=>view.replaceChildren(el('strong','','最近提交'),el('pre','',info.log))
        list.append(button('最近提交',commits),el('small','muted','独立工作树'))
        for (const item of info.worktrees) {
          list.append(button('核对 desk-'+item.tree.slice(0,8),async()=>{
            const n=++seq
            try {
              const {target,text,reason}=await inspect('reviewTree',{tree:item.tree,head,branch})
              if (n!==seq) return
              view.replaceChildren(el('p','muted',item.path),el('strong','',head.slice(0,8)+' → '+target.slice(0,8)))
              if (reason) view.append(el('p','muted',reason))
              else view.append(button('快进合并',()=>confirm('合并已核对的提交','将 '+branch+' 从 '+head.slice(0,8)+' 快进至 '+target.slice(0,8)+'，更新当前目录。',()=>perform('mergeTree',{tree:item.tree,target}),undefined,'合并'),'outline'))
              view.append(el('pre','',text))
              view.scrollTop=0
            } catch(e) { if (n===seq) view.textContent=e.message }
          }))
        }
        list.append(button('新建工作树',()=>confirm('新建独立工作树','从 '+head.slice(0,8)+' 新建本地分支和同级目录，未提交的改动不会带入。可在新增成员时选择该目录。',()=>perform('createTree'),undefined,'创建'),'outline'))
        commits()
      } catch(e) {if (turn===seq) {list.textContent='';view.textContent=e.message}}
    }
    switchView(git)
  }
  return browse
}
