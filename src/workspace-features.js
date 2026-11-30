import {EditorView} from '@codemirror/view';
import {foldedRanges,foldEffect,unfoldEffect} from '@codemirror/language';
import {rawToLf,lfToRaw} from './document.js';
import {lineAt} from './editing.js';
import {linkedEditor,activeSourceLine,showSourceSearchMatch} from './linked-editor.js';
import {linkAt,outlineFromHeadings} from './navigation.js';
import {host,isDesktop} from './bridge.js';
import {searchText,regexSamples} from './search.js';
import {getRegexReference} from './regex-reference.js';
import {PreviewActiveLine} from './active-line.js';
import {htmlOutline,HTML_OUTLINE_MANUAL_THRESHOLD} from './html-outline.js';
import {currentUiLanguage} from './i18n.js';
const tr=(ja,en)=>currentUiLanguage()==='en'?en:ja;
const $=s=>document.querySelector(s);
const englishSamples={
  '連続する改行を1つに':['Collapse consecutive line breaks','Reduce two or more line breaks to one, preserving the first CRLF, LF, or CR.'],
  '数字':['Numbers','Consecutive ASCII digits'], '空行':['Blank lines','Remove blank lines'],
  '行末の空白':['Trailing whitespace','Spaces and tabs at the end of lines'],
  'Tabをスペースに':['Tabs to spaces','Replace each tab with four spaces'],
  '全角スペース':['Full-width spaces','Replace full-width spaces with spaces'],
  '行頭に追加':['Add to line beginnings','Add a quote marker to each line'],
  '見出し':['Headings','Capture heading text as group 1'],
  'グループの入れ替え':['Swap groups','Convert name=value to value:name'],
  '改行':['Line endings','Normalize CRLF, LF and CR to LF'],
  'URL':['URLs','HTTP and HTTPS URLs']
};
export class WorkspaceFeatures{
  constructor(api){
    this.api=api;this.headings=[];this.owner='source';this.suppressUntil=0;this.searchRun=0;
    // UI tests wait for the actual scroll-synchronization guard, not a guessed delay.
    // Vite removes this hook from production builds.
    if(import.meta.env.DEV)window.__mdSplitScrollReady=()=>performance.now()>=this.suppressUntil;
    this.previewActiveLine=new PreviewActiveLine($('#preview'),position=>{const d=api.current();if(!d)return null;position=Math.min(d.raw.length,Math.max(0,position??d.selection.from));return {line:lineAt(d.raw,position),position,leaves:api.rich.leaves};});
    for(const [selector,side] of [['#source','source'],['#preview','preview'],['#text-preview','preview']])for(const event of ['wheel','pointerdown','focusin'])$(selector).addEventListener(event,()=>{this.owner=side;});
    $('#preview').addEventListener('scroll',()=>this.onScroll('preview'));
    $('#text-preview').addEventListener('scroll',event=>{if(event.target===this.grid()?.scroller)this.onScroll('preview');},true);
    $('#text-preview').addEventListener('csv-viewport-change',()=>{this.owner='preview';this.suppressUntil=0;this.onScroll('preview');});
    $('#preview').addEventListener('click',e=>{if(e.ctrlKey&&!e.target.closest('a,button,input,select,textarea'))this.previewLink(e);});
    $('#preview').addEventListener('dblclick',e=>{if(!e.target.closest('a,button,input,select,textarea'))this.previewLink(e);});
    $('#search-panel').addEventListener('click',e=>{const action=e.target.closest('[data-search]')?.dataset.search;if(action==='close')this.closeSearch();else if(action==='samples')this.samples();else if(action==='reference')this.regexReference();else if(action)this.api.guard(()=>this.search(action))();});
    $('#find-text').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();this.api.guard(()=>this.search(e.shiftKey?'prev':'next'))();}if(e.key==='Escape'){this.closeSearch();api.editor()?.focus();}});
    $('#search-panel').addEventListener('input',e=>{if(e.target.matches('#find-text,#find-regex,#find-case'))this.clearSearchMatch();});
    $('#preview').addEventListener('beforeinput',()=>this.clearActiveSearchMatch());
    $('#preview').addEventListener('pointerdown',event=>{
      if(event.button===0&&event.target.closest('.md-leaf'))this.clearActiveSearchMatch();
    });
    document.addEventListener('selectionchange',()=>{
      const match=this.previewSearchMatch;
      if(!match)return;
      const selection=window.getSelection();
      const range=selection?.rangeCount?selection.getRangeAt(0):null;
      if(!range||range.collapsed||range.startContainer!==match.startContainer||range.startOffset!==match.startOffset||
         range.endContainer!==match.endContainer||range.endOffset!==match.endOffset)this.clearSearchMatch();
    });
    $('#outline-expand').onclick=()=>this.foldAll(false);$('#outline-collapse').onclick=()=>this.foldAll(true);
    document.addEventListener('keydown',e=>{if(e.key==='F3'&&!e.target.closest('dialog')){e.preventDefault();if($('#search-panel').hidden)this.openSearch();else this.api.guard(()=>this.search(e.shiftKey?'prev':'next'))();}});
  }
  extensions(){
    return [...linkedEditor(()=>this.headings,from=>this.toggleHeading(from)),EditorView.updateListener.of(update=>{
      this.sourceFoldChanged(update);
      if(this.searchMatch&&(update.docChanged||update.selectionSet))this.clearSearchMatch({clearSource:false});
    })];
  }
  sourceFoldChanged(update){
    if(this.syncingFolds||update.docChanged)return;
    const d=this.api.current();if(!d)return;
    const raw=d.raw,expanded=new Set();
    for(const transaction of update.transactions)for(const effect of transaction.effects){
      if(!effect.is(unfoldEffect))continue;
      for(const heading of this.headings)if(heading.closed&&rawToLf(raw,heading.to)===effect.value.from&&rawToLf(raw,heading.foldTo)===effect.value.to)expanded.add(heading.from);
    }
    if(!expanded.size)return;
    // CodeMirror is still dispatching; update shared state after it finishes.
    queueMicrotask(()=>{
      if(this.api.current()!==d||d.raw!==raw)return;
      const anchors=this.closedAnchors(),keep=[];
      for(const anchor of anchors){if(expanded.has(anchor.from))anchor.dispose();else keep.push(anchor);}
      if(keep.length===anchors.length)return;
      d.foldAnchors=keep;this.api.render();
    });
  }
  syncSourceFolds(cm,effects){
    if(!effects.length)return;
    this.syncingFolds=true;try{cm.dispatch({effects});}finally{this.syncingFolds=false;}
  }
  sourcePointer(e,view){if(!e.ctrlKey&&e.type!=='dblclick')return false;const at=view.posAtCoords({x:e.clientX,y:e.clientY});if(at===null)return false;const url=linkAt(this.api.current().raw,lfToRaw(this.api.current().raw,at),this.api.isMarkdown?.()!==false);if(!url)return false;e.preventDefault();this.api.guard(()=>this.api.openLink(url))();return true;}
  previewLink(e){const s=this.api.rich.selection();if(!s)return;const url=linkAt(this.api.current().raw,s.from);if(url){e.preventDefault();this.api.guard(()=>this.api.openLink(url))();}}
  closedAnchors(){const d=this.api.current();if(!d.foldAnchors)d.foldAnchors=[];d.foldAnchors=d.foldAnchors.filter(a=>a.valid);return d.foldAnchors;}
  render(){
    const {api}=this,d=api.current(),cm=api.editor();if(!d||!cm)return;
    if(this.searchMatch&&(this.searchMatch.document!==d||this.searchMatch.raw!==d.raw))this.clearSearchMatch();
    const html=api.isHtml?.()===true;
    if(api.isMarkdown?.()===false&&!html){this.headings=[];$('#outline-panel').hidden=true;$('#outline-tree').replaceChildren();$('#sync-toggle').classList.toggle('selected',!!api.settings().sync);$('#sync-toggle').setAttribute('aria-pressed',String(!!api.settings().sync));this.active(d.selection.from);this.refreshPreviewSearchMatch();return;}
    if(html&&d.raw.length>HTML_OUTLINE_MANUAL_THRESHOLD){
      if(this.htmlOutlineState?.doc!==d)this.htmlOutlineState={doc:d,raw:null,headings:null};
      const state=this.htmlOutlineState;
      if(state.raw!==d.raw){
        this.headings=[];const effects=[];foldedRanges(cm.state).between(0,cm.state.doc.length,(from,to)=>effects.push(unfoldEffect.of({from,to})));this.syncSourceFolds(cm,effects);
        $('#outline-panel').hidden=api.settings().outlineVisible===false;$('#outline-toggle').classList.toggle('selected',api.settings().outlineVisible!==false);$('#outline-toggle').setAttribute('aria-pressed',String(api.settings().outlineVisible!==false));
        const list=$('#outline-tree');list.replaceChildren();const message=document.createElement('p');message.className='muted';message.textContent=tr('大きなHTMLの見出し作成には時間やメモリが必要になる場合があります。','Creating an outline for large HTML may take time and memory.');const button=document.createElement('button');button.type='button';button.className='secondary';button.textContent=state.raw===null?tr('見出しを表示','Show headings'):tr('見出しを更新','Update headings');button.onclick=()=>{const raw=d.raw;button.disabled=true;message.textContent=tr('見出しを作成しています。','Creating outline.');setTimeout(()=>{if(api.current()!==d||d.raw!==raw)return;try{state.headings=htmlOutline(raw);state.raw=raw;this.render();}catch(error){message.textContent=tr('見出しを作成できませんでした。原文はそのまま編集できます。','Could not create the outline. You can still edit the source.');button.disabled=false;}},0);};list.append(message,button);this.active(d.selection.from);return;
      }
    }else if(html)this.htmlOutlineState=null;
    const anchors=this.closedAnchors();const outline=html?(this.htmlOutlineState?.doc===d&&this.htmlOutlineState.raw===d.raw?this.htmlOutlineState.headings:htmlOutline(d.raw)):outlineFromHeadings(api.rich.headings,d.raw);this.headings=outline.map(h=>({...h,lfFrom:cm.state.doc.lineAt(rawToLf(d.raw,h.from)).from,closed:anchors.some(a=>a.from===h.from)}));
    const effects=[];foldedRanges(cm.state).between(0,cm.state.doc.length,(from,to)=>effects.push(unfoldEffect.of({from,to})));
    for(const h of this.headings)if(h.closed&&h.foldTo>h.to)effects.push(foldEffect.of({from:rawToLf(d.raw,h.to),to:rawToLf(d.raw,h.foldTo)}));
    this.syncSourceFolds(cm,effects);
    for(const node of $('#preview').querySelectorAll('[data-block]')){const from=Number(node.dataset.from);node.hidden=this.headings.some(h=>h.closed&&from>h.from&&from<h.end);const heading=this.headings.find(h=>h.from===from),b=node.querySelector(':scope > .heading-fold');if(heading&&b){b.textContent=heading.closed?'▸':'▾';b.setAttribute('aria-expanded',String(!heading.closed));b.setAttribute('aria-label',heading.closed?tr('見出しを開く','Expand heading'):tr('見出しを折りたたむ','Collapse heading'));b.disabled=heading.foldTo<=heading.to;node.classList.toggle('section-collapsed',heading.closed);}}
    $('#outline-panel').hidden=api.settings().outlineVisible===false;$('#outline-toggle').classList.toggle('selected',api.settings().outlineVisible!==false);$('#outline-toggle').setAttribute('aria-pressed',String(api.settings().outlineVisible!==false));
    $('#sync-toggle').classList.toggle('selected',api.settings().sync);$('#sync-toggle').setAttribute('aria-pressed',String(api.settings().sync));
    const list=$('#outline-tree');list.replaceChildren();if(!this.headings.length){const n=document.createElement('p');n.className='muted';n.textContent=html?tr('HTMLに h1〜h6 を追加すると、ここに一覧が表示されます。','Add h1–h6 headings to the HTML to display them here.'):tr('見出し（#）を追加すると、ここに一覧が表示されます。','Add headings (#) to display them here.');list.append(n);}
    const closedEnds=[];for(const h of this.headings){while(closedEnds.length&&h.from>=closedEnds.at(-1))closedEnds.pop();const row=document.createElement('div');row.className='outline-row';row.style.paddingLeft=(h.level-1)*13+'px';row.dataset.from=h.from;row.hidden=closedEnds.length>0;if(h.closed)closedEnds.push(h.end);const fold=document.createElement('button');fold.className='outline-fold';fold.type='button';fold.textContent=h.closed?'▸':'▾';fold.disabled=h.foldTo<=h.to;fold.setAttribute('aria-label',(h.closed?tr('開く: ','Expand: '):tr('折りたたむ: ','Collapse: '))+h.text);fold.setAttribute('aria-expanded',String(!h.closed));fold.onclick=()=>this.toggleHeading(h.from);const jump=document.createElement('button');jump.className='outline-jump';jump.type='button';jump.textContent=h.text||tr('（空の見出し）','(Empty heading)');jump.title=tr('見出し','Heading ')+h.level+': '+h.text;jump.onclick=()=>this.jump(h.from);row.append(fold,jump);list.append(row);}
    this.active(d.selection.from);
    this.refreshPreviewSearchMatch();
  }
  toggleHeading(from){const h=this.headings.find(h=>h.from===from);if(!h||h.foldTo<=h.to)return;const anchors=this.closedAnchors(),old=anchors.find(a=>a.from===from);if(old){old.dispose();this.api.current().foldAnchors=anchors.filter(a=>a!==old);}else anchors.push(this.api.current().trackRange({from,to:from}));this.suppressUntil=performance.now()+150;this.api.render();}
  foldAll(closed){for(const a of this.closedAnchors())a.dispose();this.api.current().foldAnchors=closed?this.headings.filter(h=>h.foldTo>h.to).map(h=>this.api.current().trackRange({from:h.from,to:h.from})):[];this.suppressUntil=performance.now()+150;this.api.render();}
  reveal(from,to=from){const anchors=this.closedAnchors(),open=this.headings.filter(h=>h.closed&&to>=h.to&&from<h.end);for(const h of open)anchors.find(a=>a.from===h.from)?.dispose();this.api.current().foldAnchors=anchors.filter(a=>!open.some(h=>a.from===h.from));this.api.render();}
  jump(from){this.reveal(from);this.api.selectSource({from,to:from});this.scrollPreview(from);this.active(from);}
  active(position){
    const d=this.api.current(),cm=this.api.editor();if(!d||!cm)return;const line=lineAt(d.raw,position);cm.dispatch({effects:activeSourceLine.of(rawToLf(d.raw,line.start))});
    if(this.api.isMarkdown?.()!==false)this.previewActiveLine.set(position);
    this.grid()?.setActivePosition(position);
    const active=this.headings.findLast(h=>h.from<=position);$('#outline-tree').querySelectorAll('.outline-row').forEach(n=>n.classList.toggle('active',Number(n.dataset.from)===active?.from));
  }
  grid(){const grid=this.api.textPreview?.();return grid?.visible&&['csv','tsv'].includes(grid.kind)?grid:null;}
  visibleLeaf(raw){return this.api.rich.leaves.find(l=>l.to>=raw&&!l.node.parentElement?.closest('[hidden]'))||this.api.rich.leaves.findLast(l=>!l.node.parentElement?.closest('[hidden]'));}
  scrollPreview(raw){const grid=this.grid();if(grid){this.suppressUntil=performance.now()+120;grid.scrollToPosition(raw);return;}if(this.api.isHtml?.()){const heading=this.headings.findLast(h=>h.from<=raw),frame=this.api.textPreview?.()?.container?.querySelector('iframe.text-preview-html');if(heading&&frame?.contentWindow)frame.contentWindow.location='about:srcdoc#mdsplit-heading-'+heading.from;return;}const leaf=this.visibleLeaf(raw);if(!leaf)return;const p=$('#preview'),r=document.createRange();let at=leaf.map.findIndex(n=>n>=raw);if(at<0)at=0;r.setStart(leaf.node,Math.min(at,leaf.node.length));r.setEnd(leaf.node,Math.min(at+1,leaf.node.length));const box=r.getBoundingClientRect();this.suppressUntil=performance.now()+120;p.scrollTop+=box.top-p.getBoundingClientRect().top-16;}
  followScroll({position=0,bottom=false}={}){
    const cm=this.api.editor(),d=this.api.current(),p=$('#preview');if(!cm||!d||!this.api.settings().sync)return;
    const at=Math.min(d.raw.length,Math.max(0,Number.isFinite(position)?position:0));this.suppressUntil=performance.now()+150;
    if(cm.scrollDOM.clientHeight>0){if(bottom)cm.scrollDOM.scrollTop=cm.scrollDOM.scrollHeight;else cm.dispatch({effects:EditorView.scrollIntoView(rawToLf(d.raw,at),{y:'start',yMargin:0})});}
    const grid=this.grid();if(grid)grid.scrollToPosition(at,{bottom});else{this.api.onPendingPreviewScroll?.({position:at,bottom});if(p.clientHeight>0){if(bottom)p.scrollTop=p.scrollHeight;else this.scrollPreview(at);}}
    this.suppressUntil=performance.now()+150;
  }
  onScroll(owner){
    if(!this.api.settings().sync||this.owner!==owner||performance.now()<this.suppressUntil)return;
    const cm=this.api.editor(),d=this.api.current(),p=$('#preview');if(!cm||!d)return;const grid=this.grid();this.suppressUntil=performance.now()+90;
    if(owner==='source'){
      const bottom=cm.scrollDOM.scrollTop+cm.scrollDOM.clientHeight>=cm.scrollDOM.scrollHeight-3;
      const box=cm.scrollDOM.getBoundingClientRect(),visual=grid?cm.posAtCoords({x:Math.max(box.left+5,cm.contentDOM.getBoundingClientRect().left+5),y:box.top+3},false):null;
      const position=bottom?d.raw.length:lfToRaw(d.raw,visual??cm.lineBlockAtHeight(Math.max(0,cm.scrollDOM.scrollTop)).from);
      if(grid)grid.scrollToPosition(position,{bottom});else if(p.clientHeight>0){if(bottom)p.scrollTop=p.scrollHeight;else this.scrollPreview(position);}
      this.api.onScrollAnchor?.({position,bottom});
    }else{
      if(grid){const anchor=grid.scrollAnchor();if(!anchor)return;if(cm.scrollDOM.clientHeight>0){if(anchor.bottom)cm.scrollDOM.scrollTop=cm.scrollDOM.scrollHeight;else cm.dispatch({effects:EditorView.scrollIntoView(rawToLf(d.raw,anchor.position),{y:'start',yMargin:0})});}this.api.onScrollAnchor?.(anchor);return;}
      if(p.scrollTop+p.clientHeight>=p.scrollHeight-3){if(cm.scrollDOM.clientHeight>0)cm.scrollDOM.scrollTop=cm.scrollDOM.scrollHeight;this.api.onScrollAnchor?.({position:d.raw.length,bottom:true});return;}
      const top=p.getBoundingClientRect().top+16,leaf=this.api.rich.leaves.find(l=>!l.node.parentElement?.closest('[hidden]')&&l.node.parentElement.getBoundingClientRect().bottom>=top);if(!leaf)return;
      if(cm.scrollDOM.clientHeight>0)cm.dispatch({effects:EditorView.scrollIntoView(rawToLf(d.raw,leaf.from),{y:'start',yMargin:0})});
      this.api.onScrollAnchor?.({position:leaf.from,bottom:false});
    }
  }
  // Snapshot before the toolbar finalizes an active CSV cell editor. The native
  // search panel works on Markdown/CSV source, not the rendered document.
  captureSearchSelection(){
    const d=this.api.current(),cm=this.api.editor(),active=document.activeElement;
    let text='',richSelection=false;
    if(d&&cm?.hasFocus){const s=cm.state.selection.main;if(!s.empty)text=d.raw.slice(lfToRaw(d.raw,s.from),lfToRaw(d.raw,s.to));}
    else if(active?.matches?.('#text-preview textarea.text-preview-cell-input, #preview textarea.diagram-code')){
      const from=active.selectionStart,to=active.selectionEnd;if(Number.isInteger(from)&&to>from)text=active.value.slice(from,to);
    }else if(active?.closest?.('#text-preview .text-preview-scroll')){
      const selected=window.getSelection(),node=selected?.anchorNode,focus=selected?.focusNode;
      const cell=node?.parentElement?.closest?.('[data-cell-row][data-cell-column]');
      if(selected&&!selected.isCollapsed&&cell&&cell.contains(focus)){text=selected.toString();richSelection=!!text&&!d?.raw.includes(text);}
    }else if(active&&$('#preview').contains(active)){
      const selected=window.getSelection();
      if(selected&&!selected.isCollapsed&&$('#preview').contains(selected.anchorNode)&&$('#preview').contains(selected.focusNode)){
        text=selected.toString();const range=this.api.rich.selection();richSelection=!!range&&d?.raw.slice(range.from,range.to)!==text;
      }
    }
    return {document:d,text,richSelection};
  }
  rememberSearchSelection(){this.pendingSearchSelection=this.captureSearchSelection();}
  clearActiveSearchMatch(){
    if(this.searchMatch)this.clearSearchMatch();
  }
  clearSearchMatch({clearSource=true}={}){
    this.searchRun++;
    this.searchMatch=null;
    this.previewSearchMatch=null;
    $('#preview').classList.remove('search-match-active');
    globalThis.CSS?.highlights?.delete('mdsplit-markdown-search-match');
    this.searchMatchGrid?.setSearchMatch(null);
    this.searchMatchGrid=null;
    if(clearSource)this.api.editor()?.dispatch({effects:showSourceSearchMatch.of(null)});
  }
  closeSearch(){
    $('#search-panel').hidden=true;
    this.clearSearchMatch();
  }
  highlightSearchMatch(d,from,to){
    this.searchMatch={document:d,raw:d.raw,from,to};
    const editor=this.api.editor();
    editor?.dispatch({effects:showSourceSearchMatch.of({from:rawToLf(d.raw,from),to:rawToLf(d.raw,to)})});
    const preview=$('#preview'),selection=window.getSelection();
    if(!editor?.hasFocus&&selection?.rangeCount&&!selection.isCollapsed&&preview.contains(selection.anchorNode)&&preview.contains(selection.focusNode)){
      this.previewSearchMatch=selection.getRangeAt(0).cloneRange();
      preview.classList.add('search-match-active');
    }
    this.refreshPreviewSearchMatch();
  }
  refreshPreviewSearchMatch(){
    const match=this.searchMatch;
    if(!match)return;
    const grid=this.grid();
    if(grid&&grid!==this.searchMatchGrid){
      this.searchMatchGrid=grid;
      this.scrollPreview(match.from);
      grid.setSearchMatch(match);
    }
    const registry=globalThis.CSS?.highlights;
    if(!registry||this.api.isMarkdown?.()===false)return;
    const highlight=new Highlight();
    for(const {node,map,from,to} of this.api.rich.leaves){
      if(from>=match.to)break;
      if(to<=match.from||from===to||!node.isConnected)continue;
      // Each leaf maps rendered UTF-16 boundaries to source offsets.
      // Include the displayed character if the match touches its source span.
      const start=Math.max(0,map.findIndex(offset=>offset>match.from)-1);
      const end=map.findIndex(offset=>offset>=match.to);
      const stop=end<0?node.length:Math.min(end,node.length);
      if(start>=stop)continue;
      const range=document.createRange();
      range.setStart(node,start);
      range.setEnd(node,stop);
      highlight.add(range);
    }
    if(highlight.size)registry.set('mdsplit-markdown-search-match',highlight);
    else registry.delete('mdsplit-markdown-search-match');
  }
  openSearch(replace=false,forwarded=null){
    const snapshot=forwarded?{document:this.api.current(),text:String(forwarded.text||''),richSelection:!!forwarded.richSelection}:(this.pendingSearchSelection||this.captureSearchSelection());this.pendingSearchSelection=null;
    $('#search-panel').hidden=false;$('#replace-row').hidden=!replace;
    if(snapshot.document===this.api.current()&&snapshot.text){
      if(/[\r\n]/.test(snapshot.text))$('#search-message').textContent=tr('複数行の選択は検索欄に転記できません。1行を選択してください。','A multiline selection cannot be copied to the search field. Select a single line.');
      else{
        if($('#find-text').value!==snapshot.text||$('#find-regex').checked)this.clearSearchMatch();
        $('#find-text').value=snapshot.text;$('#find-regex').checked=false;
        $('#search-message').textContent=snapshot.richSelection?tr('選択した表示文字を転記しました。原文に書式記号が含まれる場合は一致しないことがあります。','The selected displayed text was copied. It may not match the source if formatting marks are present.'):tr('選択した文字を転記しました（正規表現オフ）。','Selected text copied (regular expressions off).');
      }
    }
    $('#find-text').focus();$('#find-text').select();
  }
  async search(action){
    this.clearSearchMatch();
    const run=this.searchRun;
    const d=this.api.current(),revision=d.revision,selection=d.selection,backward=action==='prev',find=action==='next'||backward;$('#search-message').textContent=tr('検索中…','Searching…');
    const request={text:d.raw,pattern:$('#find-text').value,replacement:$('#replace-text').value,regex:$('#find-regex').checked,ignoreCase:!$('#find-case').checked,action:find?'find':action,direction:backward?-1:1,from:backward?selection.from:action==='replace'?selection.from:selection.to,to:selection.to};
    try{const result=await searchText(request,d);if(result.text===undefined&&run!==this.searchRun)return;if(d!==this.api.current()||d.revision!==revision||d.raw!==request.text){$('#search-message').textContent=tr('文章が変わりました。もう一度検索してください。','The document changed. Search again.');return;}if(!result.count){$('#search-message').textContent=tr('見つかりませんでした','No matches found');return;}if(result.text!==undefined)this.api.apply(0,d.raw.length,result.text);
      this.reveal(result.from,result.to);d.selection={from:result.from,to:result.to};this.api.selectSource(d.selection);
      this.suppressUntil=performance.now()+150;
      if(run===this.searchRun&&result.text===undefined&&result.from<result.to)this.highlightSearchMatch(d,result.from,result.to);
      if(!this.searchMatchGrid)this.scrollPreview(result.from);
      this.active(result.from);$('#search-message').textContent=result.count.toLocaleString()+(find?tr('件一致',' matches'):tr('件置換',' replacements'));
    }catch(e){if(run===this.searchRun)$('#search-message').textContent=e.message;}
  }
  async regexInfoDialog(title,body,setup){
    const modal=$('#modal'),ok=modal.querySelector('.dialog-actions [value="ok"]'),cancel=modal.querySelector('.dialog-actions [value="cancel"]');
    const oldText=ok.textContent,wasHidden=cancel.hidden;modal.classList.add('regex-dialog');
    try{await this.api.dialog(title,body,container=>{ok.textContent=tr('閉じる','Close');cancel.hidden=true;setup(container);});}
    finally{modal.classList.remove('regex-dialog');ok.textContent=oldText;cancel.hidden=wasHidden;}
  }
  async regexReference(){
    await this.regexInfoDialog(tr('正規表現の表記一覧','Regular expression reference'),tr('<p class="regex-note">「正規表現」をオンにして、検索欄には式だけを入力します。検索は複数行モードです。Windows版は.NET、ブラウザー版はJavaScriptを使用するため、一部の動作が異なります。</p><nav id="regex-reference-nav" class="regex-reference-nav" aria-label="表記の分類"></nav><div id="regex-reference"></div><p class="regex-note">置換欄は上記の表記に対応しています。公式資料にある置換記号のすべてを使えるわけではありません。正規表現がオフのときは記号をそのまま置換します。</p><p class="regex-note">検索式の詳しい仕様：<a href="https://learn.microsoft.com/ja-jp/dotnet/standard/base-types/regular-expression-language-quick-reference" target="_blank" rel="noopener noreferrer">Windows版（Microsoft）</a> / <a href="https://developer.mozilla.org/ja/docs/Web/JavaScript/Reference/Regular_expressions" target="_blank" rel="noopener noreferrer">ブラウザー版（MDN）</a></p>','<p class="regex-note">Enable regular expressions and enter the expression in the search field. Multiline mode is enabled. Windows uses .NET and the browser uses JavaScript, so some behavior differs.</p><nav id="regex-reference-nav" class="regex-reference-nav" aria-label="Expression categories"></nav><div id="regex-reference"></div><p class="regex-note">The replacement field supports the notation above, not every replacement token in the official documentation. With regular expressions off, replacement text is used literally.</p><p class="regex-note">Full search syntax: <a href="https://learn.microsoft.com/en-us/dotnet/standard/base-types/regular-expression-language-quick-reference" target="_blank" rel="noopener noreferrer">Windows (Microsoft)</a> / <a href="https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Regular_expressions" target="_blank" rel="noopener noreferrer">Browser (MDN)</a></p>'),container=>{
      const list=container.querySelector('#regex-reference'),nav=container.querySelector('#regex-reference-nav');
      const labels=currentUiLanguage()==='en'?['Characters','Repetition','Positions','Groups','Windows','Replacement']:['文字と記号','繰り返し','位置と条件','グループ','Windows版','置換欄'];
      for(const [index,group] of getRegexReference().entries()){
        const section=document.createElement('section');section.className='regex-reference-group';
        const heading=document.createElement('h3');heading.textContent=group.title;
        const jump=document.createElement('button');jump.type='button';jump.className='secondary';jump.textContent=labels[index]||group.title;jump.onclick=()=>section.scrollIntoView({block:'start',behavior:'smooth'});nav.append(jump);
        const rows=document.createElement('dl');rows.className='regex-reference-list';
        for(const [syntax,meaning] of group.rows){const row=document.createElement('div');row.className='regex-reference-row';const term=document.createElement('dt'),code=document.createElement('code'),description=document.createElement('dd');code.textContent=syntax;term.append(code);description.textContent=meaning;row.append(term,description);rows.append(row);}
        section.append(heading,rows);list.append(section);
      }
    });
  }
  async samples(){
    await this.regexInfoDialog(tr('正規表現のサンプル','Regular expression examples'),tr('<p class="regex-note">選ぶと検索欄・置換欄に入力します。置換を実行するまでは文章を変更しません。</p><div id="regex-samples"></div>','<p class="regex-note">Choose an example to fill the find and replace fields. The document remains unchanged until you replace.</p><div id="regex-samples"></div>'),container=>{
      const list=container.querySelector('#regex-samples');
      for(const sample of regexSamples){
        const b=document.createElement('button');b.type='button';b.className='regex-sample secondary';
        const label=document.createElement('strong'),description=document.createElement('small');const translated=currentUiLanguage()==='en'?englishSamples[sample.label]:null;label.textContent=translated?.[0]||sample.label;description.textContent=translated?.[1]||sample.description;b.append(label,description);
        for(const [caption,value] of [['検索',sample.pattern],['置換',sample.replacement]]){const row=document.createElement('span');row.className='regex-sample-value';const title=document.createElement('span'),code=document.createElement('code');title.textContent=caption==='検索'?tr('検索','Find'):tr('置換','Replace');code.textContent=!value?tr('（空欄：削除）','(empty: delete)'):caption==='置換'&&/^ +$/.test(value)?(currentUiLanguage()==='en'?`(${value.length} spaces)`:`（半角スペース ${value.length} 個）`):value;row.append(title,code);b.append(row);}
        b.onclick=()=>{$('#find-text').value=sample.pattern;$('#replace-text').value=sample.replacement;$('#find-regex').checked=true;$('#replace-row').hidden=false;$('#modal').close('cancel');};list.append(b);
      }
    });
  }
  async recent(){if(!isDesktop){this.api.notify(tr('最近開いたファイルはWindows版で利用できます。','Recent files are available in the Windows app.'));return;}const entries=await host('recent.list');await this.api.dialog(tr('最近開いたファイル','Recent files'),tr('<div id="recent-files"></div><p class="muted">ファイル名を選ぶと開きます。見つからないファイルは移動・削除された可能性があります。</p><button type="button" id="clear-recent" class="secondary">履歴を消去</button>','<div id="recent-files"></div><p class="muted">Select a file to open it. Missing files may have been moved or deleted.</p><button type="button" id="clear-recent" class="secondary">Clear history</button>'),()=>{if(!entries.length){$('#recent-files').textContent=tr('まだ履歴はありません。','No recent files yet.');}for(const entry of entries){const b=document.createElement('button');b.type='button';b.className='recent-file secondary';b.disabled=!entry.exists;const name=document.createElement('strong');name.textContent=entry.name;const path=document.createElement('small');path.textContent=entry.path+(entry.exists?'':tr('（見つかりません）',' (not found)'));b.append(name,path);b.onclick=this.api.guard(async()=>{await host('recent.open',{id:entry.id});$('#modal').close('cancel');});$('#recent-files').append(b);}$('#clear-recent').onclick=this.api.guard(async()=>{await host('recent.clear');$('#recent-files').textContent=tr('履歴を消去しました。ファイルは削除していません。','History cleared. Files were not deleted.');});});}
}
