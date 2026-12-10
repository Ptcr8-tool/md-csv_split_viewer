import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {settleScroll} from './scroll-test-helpers.js';
test.beforeEach(async({page})=>{
  const failures=[];
  page.on('pageerror',error=>failures.push(`page error: ${error.message}`));
  page.on('requestfailed',request=>failures.push(`request failed: ${request.method()} ${request.url()} ${request.failure()?.errorText||''}`));
  await page.goto('/');
  try { await page.waitForFunction(()=>window.__mdSplit,{},{timeout:25000}); }
  catch(error) {
    const state=await page.evaluate(()=>({readyState:document.readyState,toast:document.querySelector('#toast')?.textContent||'',title:document.title})).catch(()=>null);
    throw new Error(`Editor did not initialize. State: ${JSON.stringify(state)}; errors: ${JSON.stringify(failures)}`,{cause:error});
  }
});
const setText=(page,text)=>page.evaluate(text=>window.__mdSplit.setText(text),text);
const getText=page=>page.evaluate(()=>window.__mdSplit.getText());
test('list buttons toggle and convert both sides without stacking prefixes',async({page})=>{
  await setText(page,'- text\r\n\r\n__keep__');await page.evaluate(()=>window.__mdSplit.renderer.restoreSelection(2,6));await page.getByRole('button',{name:'番号付きリスト',exact:true}).click();expect(await getText(page)).toBe('1. text\r\n\r\n__keep__');await page.getByRole('button',{name:'箇条書き',exact:true}).click();expect(await getText(page)).toBe('- text\r\n\r\n__keep__');await page.getByRole('button',{name:'箇条書き',exact:true}).click();expect(await getText(page)).toBe('text\r\n\r\n__keep__');
  await page.evaluate(()=>{const cm=window.__mdSplit.editor();cm.dispatch({selection:{anchor:0}});cm.focus();});await page.getByRole('button',{name:'番号付きリスト',exact:true}).click();expect(await getText(page)).toBe('1. text\r\n\r\n__keep__');await page.getByRole('button',{name:'番号付きリスト',exact:true}).click();expect(await getText(page)).toBe('text\r\n\r\n__keep__');
});
test('outline sections fold in both panes and search opens a hidden result',async({page})=>{
  const raw='# Parent\r\n\r\nparent body\r\n\r\n## Child\r\n\r\nneedle content\r\n\r\n# Next\r\n\r\nnext body';await setText(page,raw);await expect(page.locator('.outline-jump')).toHaveText(['Parent','Child','Next']);await page.getByRole('button',{name:'折りたたむ: Parent',exact:true}).click();await expect(page.locator('#preview h2')).toBeHidden();await expect(page.locator('.cm-foldPlaceholder')).toHaveCount(1);expect(await getText(page)).toBe(raw);
  await page.keyboard.press('Control+h');await page.locator('#find-text').fill('needle');await page.getByRole('button',{name:'次へ',exact:true}).click();await expect(page.locator('#search-message')).toContainText('1件一致');await expect(page.locator('#preview h2')).toBeVisible();await expect(page.locator('.cm-foldPlaceholder')).toHaveCount(0);expect(await getText(page)).toBe(raw);
  await page.getByRole('button',{name:'見出しナビゲーター',exact:true}).click();await expect(page.locator('#outline-panel')).toBeHidden();
});
test('caret moves highlight the other pane without scrolling it; scrolling has its own toggle',async({page})=>{
  const errors=[];page.on('pageerror',e=>errors.push(e.message));const raw=Array.from({length:100},(_,i)=>`段落 ${i} の文章です。\n続きの行 ${i}。`).join('\n\n');await setText(page,raw);await page.evaluate(()=>{window.__mdSplit.editor().focus();document.querySelector('#preview').scrollTop=350;});await settleScroll(page);const before=await page.locator('#preview').evaluate(n=>n.scrollTop);
  await page.evaluate(()=>{const cm=window.__mdSplit.editor();cm.dispatch({selection:{anchor:cm.state.doc.line(4).from}});});await settleScroll(page);expect(await page.locator('#preview').evaluate(n=>n.scrollTop)).toBeCloseTo(before,0);await expect(page.locator('.cm-linked-activeLine')).toHaveCount(1);await expect(page.locator('.preview-active-line-layer')).toHaveCount(1);
  await page.locator('.cm-scroller').hover();await page.mouse.wheel(0,650);await expect.poll(()=>page.locator('#preview').evaluate(n=>n.scrollTop)).not.toBeCloseTo(before,0);
  await page.getByRole('button',{name:'スクロール連動を切り替え',exact:true}).click();await expect(page.locator('#sync-toggle')).toHaveAttribute('aria-pressed','false');const unlocked=await page.locator('#preview').evaluate(n=>n.scrollTop),sourceBefore=await page.locator('.cm-scroller').evaluate(n=>n.scrollTop);await page.locator('.cm-scroller').hover();await page.mouse.wheel(0,500);await expect.poll(()=>page.locator('.cm-scroller').evaluate(n=>n.scrollTop)).not.toBe(sourceBefore);await settleScroll(page);expect(await page.locator('#preview').evaluate(n=>n.scrollTop)).toBeCloseTo(unlocked,0);expect(errors).toEqual([]);
});
test('regex replace supports lookbehind, captures, empty replacement and samples',async({page})=>{
  await setText(page,'a=123\r\nb=45\n__keep__');await page.keyboard.press('Control+h');await page.locator('#find-text').fill('(?<==)(\\d+)');await page.locator('#replace-text').fill('[$1]');await page.locator('#find-regex').check();await page.getByRole('button',{name:'すべて置換',exact:true}).click();await expect.poll(()=>getText(page)).toBe('a=[123]\r\nb=[45]\n__keep__');
  await page.locator('#find-text').fill('\\[|\\]');await page.locator('#replace-text').fill('');await page.getByRole('button',{name:'すべて置換',exact:true}).click();await expect.poll(()=>getText(page)).toBe('a=123\r\nb=45\n__keep__');await page.getByRole('button',{name:'正規表現のサンプル',exact:true}).click();await page.locator('.regex-sample').filter({hasText:'行末の空白'}).click();await expect(page.locator('#find-text')).toHaveValue('[ \\t]+(?=\\r?$)');
});
test('scrolling the rendered pane follows in source without changing its caret',async({page})=>{
  await setText(page,Array.from({length:90},(_,i)=>`# Heading ${i}\n\nparagraph ${i} with content\n\n`).join(''));const before=await page.evaluate(()=>window.__mdSplit.editor().state.selection.main.from);await page.locator('#preview').hover();await page.mouse.wheel(0,700);await expect.poll(()=>page.locator('.cm-scroller').evaluate(n=>n.scrollTop)).toBeGreaterThan(200);expect(await page.evaluate(()=>window.__mdSplit.editor().state.selection.main.from)).toBe(before);
});
test('normal rich copying excludes heading controls while keeping the heading format',async({page})=>{
  await setText(page,'# Heading\n\nbody');const copied=await page.evaluate(()=>{const r=document.createRange();r.selectNodeContents(document.querySelector('#preview'));getSelection().removeAllRanges();getSelection().addRange(r);const data=new DataTransfer();document.querySelector('#preview').dispatchEvent(new ClipboardEvent('copy',{bubbles:true,cancelable:true,clipboardData:data}));return {text:data.getData('text/plain'),html:data.getData('text/html')};});expect(copied.text).toContain('Heading');expect(copied.text).not.toContain('▾');expect(copied.html).toContain('<h1');expect(copied.html).not.toContain('heading-fold');
});
test('external HTML drag cannot insert untracked active elements into the rendered editor',async({page})=>{
  await setText(page,'keep');await page.evaluate(()=>{const n=document.createElement('div');n.id='external-drag';n.textContent='drag';n.draggable=true;n.style.cssText='position:fixed;left:600px;top:8px;width:70px;height:25px;z-index:100;background:white;color:black';n.addEventListener('dragstart',e=>{e.dataTransfer.setData('text/html','<img src="x" onerror="window._unsafeDrop=true"><iframe src="https://example.com"></iframe>');e.dataTransfer.setData('text/plain','untracked');});document.body.append(n);});await page.locator('#external-drag').dragTo(page.locator('#preview'));await expect(page.locator('#preview img,#preview iframe')).toHaveCount(0);expect(await getText(page)).toBe('keep');expect(await page.evaluate(()=>window._unsafeDrop)).toBeUndefined();
});
test('custom update interval persists along with disabled and every-launch choices',async({page})=>{
  await page.getByRole('button',{name:'設定',exact:true}).click();await page.locator('#setting-updates').selectOption('custom');await page.locator('#setting-update-days').fill('13');await page.getByRole('button',{name:'適用',exact:true}).click();await expect.poll(()=>page.evaluate(()=>JSON.parse(localStorage.getItem('mdsplit.settings')||'{}').updateCheckDays)).toBe(13);await page.reload();await page.waitForFunction(()=>window.__mdSplit);await page.getByRole('button',{name:'設定',exact:true}).click();await expect(page.locator('#setting-updates')).toHaveValue('custom');await expect(page.locator('#setting-update-days')).toHaveValue('13');await page.locator('#setting-updates').selectOption('0');await page.getByRole('button',{name:'適用',exact:true}).click();await expect.poll(()=>page.evaluate(()=>JSON.parse(localStorage.getItem('mdsplit.settings')).updateCheckDays)).toBe(0);
});
test('an expensive browser regex is stopped while the editor remains usable',async({page})=>{
  await setText(page,'a'.repeat(10000)+'!');await page.keyboard.press('Control+h');await page.locator('#find-text').fill('(a+)+$');await page.locator('#find-regex').check();await page.getByRole('button',{name:'次へ',exact:true}).click();await expect(page.locator('#search-message')).toContainText('時間がかかりすぎました',{timeout:5000});await page.getByRole('button',{name:'検索を閉じる',exact:true}).click();await page.locator('.cm-content').click();await page.keyboard.press('Control+End');await page.keyboard.insertText('done');await expect.poll(()=>getText(page)).toContain('!done');
});
test('help explains Discord copying, unsupported features, diagrams and update options',async({page})=>{
  await page.getByRole('button',{name:'使い方とショートカット',exact:true}).click();await page.locator('#help-nav').getByRole('button',{name:'Discord',exact:true}).click();await expect(page.locator('#help-topic')).toContainText('1件ずつ');await expect(page.locator('#help-topic')).toContainText('原文のまま');await expect(page.locator('#help-topic')).toContainText('PNG');await page.locator('#help-nav').getByRole('button',{name:'導入・更新',exact:true}).click();await expect(page.locator('#help-topic')).toContainText('なし／毎回');
});
async function mockedDesktop(page,available=false,options={}){
  await page.addInitScript(({available,options})=>{const listeners=[];window._calls=[];window._emit=event=>listeners.forEach(fn=>fn({data:event}));window.chrome=window.chrome||{};window.chrome.webview={addEventListener(name,fn){if(name==='message')listeners.push(fn);},postMessage(message){window._calls.push(message);const reply=result=>setTimeout(()=>window._emit({replyTo:message.id,result}),0);const reject=error=>setTimeout(()=>window._emit({replyTo:message.id,error}),0);switch(message.method){case 'bootstrap':reply({settings:{updateCheckDays:options.startup?0:-1},documents:[{id:'11111111-1111-4111-8111-111111111111',path:'C:\\notes\\note.md',name:'note.md',text:'[name](https://example.com/path)\n\nhttps://example.com/plain',savedText:'[name](https://example.com/path)\n\nhttps://example.com/plain',encoding:'utf8'}]});break;case 'recent.list':reply([{id:'safe-id',name:'recent.md',path:'C:\\notes\\recent.md',exists:true},{id:'missing',name:'missing.md',path:'C:\\missing.md',exists:false}]);break;case 'recent.open':window._emit({type:'files-opened',documents:[{id:'22222222-2222-4222-8222-222222222222',path:'C:\\notes\\recent.md',name:'recent.md',text:'recent content',savedText:'recent content',encoding:'utf8'}]});reply(true);break;case 'file.save':if(window._holdSave){window._saveReply=reply;window._saveRequest=message.args;break;}reply(true);break;case 'update.check':if(options.holdCheck||window._holdCheck){window._checkReply=reply;window._checkReject=reject;break;}if(options.checkError){reject(options.checkError);break;}reply(Object.hasOwn(options,'checkResult')?options.checkResult:{available,status:options.status||'current',version:'1.1.0',bytes:12345678,notes:'<img src=x onerror=alert(1)> release notes'});break;case 'update.download':if(window._holdDownload){window._downloadReply=reply;window._downloadReject=reject;break;}window._emit({type:'update-progress',percent:80});reply(true);break;case 'update.prepare':window._emit({type:'update-close-request',session:'test-session'});if(options.prepareError)reject(options.prepareError);else reply(true);break;default:reply(true);}}};},{available,options});await page.reload();await page.waitForFunction(()=>window.__mdSplit);
}
test('help opens a public bug report draft with the app version and platform',async({page})=>{
  await mockedDesktop(page);
  await page.getByRole('button',{name:'使い方とショートカット',exact:true}).click();
  await page.getByRole('button',{name:'バグを報告',exact:true}).click();
  await expect(page.locator('#help-topic')).toContainText('GitHubで投稿した報告は公開されます。');
  await page.getByRole('button',{name:'GitHubで報告の下書きを開く',exact:true}).click();

  const opened=await page.evaluate(()=>window._calls.filter(call=>call.method==='shell.open').map(call=>call.args.url));
  expect(opened).toHaveLength(1);
  const draft=new URL(opened[0]);
  expect(draft.origin+draft.pathname).toBe('https://github.com/Ptcr8-tool/md-csv_split_viewer/issues/new');
  const {version}=JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8'));
  expect([...draft.searchParams.entries()]).toEqual([[
    'body',
    '## 起きたこと\n\n## 再現手順\n\n## 期待した動作\n\n## 利用環境\n\n- MD-CSV Split Editor '+version+'\n- Windows\n'
  ]]);
});
test('recent files use retained ids, disable missing paths and open normally',async({page})=>{
  await mockedDesktop(page);await page.getByRole('button',{name:'最近開いたファイル',exact:true}).click();await expect(page.locator('.recent-file')).toHaveCount(2);await expect(page.locator('.recent-file').last()).toBeDisabled();await page.locator('.recent-file').first().click();await expect.poll(()=>getText(page)).toBe('recent content');expect(await page.evaluate(()=>window._calls.find(c=>c.method==='recent.open').args)).toEqual({id:'safe-id'});
});
test('rendered and source links open only on Ctrl click or double click',async({page})=>{
  await mockedDesktop(page);await page.locator('#preview a').first().click();expect(await page.evaluate(()=>window._calls.filter(c=>c.method==='shell.open').length)).toBe(0);await page.locator('#preview a').first().dblclick();await page.locator('#preview a').first().click({modifiers:['Control']});
  const word=page.locator('.cm-line').first();await word.dblclick({position:{x:25,y:10}});await word.click({position:{x:25,y:10},modifiers:['Control']});expect(await page.evaluate(()=>window._calls.filter(c=>c.method==='shell.open').map(c=>c.args.url))).toEqual(Array(4).fill('https://example.com/path'));
});
test('update notes render Markdown safely while keeping links and update controls usable',async({page})=>{
  await page.route('https://example.com/image.png',route=>route.fulfill({status:200,contentType:'image/png',body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZ8AAAAASUVORK5CYII=','base64')}));
  const notes=[
    '## 主な変更',
    '- **CSV・TSV のセル編集**：選択したセルにそのまま入力できます。',
    '- *操作* と ~~取り消し~~、`Delete` キーに対応。',
    '',
    '[公式ページ](https://example.com/release) / [危険](javascript:alert(1)) / [ローカル](file:///C:/secret.txt)',
    '',
    '[参照リンク][details]',
    '',
    '[details]: https://example.com/details',
    '',
    '> 引用',
    '',
    '| 内容 | 状態 |',
    '| --- | --- |',
    '| CSV | 完了 |',
    '',
    '```text',
    '<script>window._unsafeUpdate=true</script>',
    '```',
    '',
    '<img src=x onerror="window._unsafeUpdate=true">',
    '',
    '![画像を開く](https://example.com/image.png)',
    '',
    ...Array.from({length:20},(_,i)=>`段落 ${i+1} の更新内容。\n`)
  ].join('\n');
  await mockedDesktop(page,true,{checkResult:{available:true,status:'available',version:'1.1.2',bytes:12345678,notes}});
  await page.getByRole('button',{name:'設定',exact:true}).click();
  await page.getByRole('button',{name:'今すぐ更新を確認',exact:true}).click();
  const body=page.locator('#update-notes');
  await expect(body.locator('h2')).toHaveText('主な変更');
  await expect(body.locator('li strong')).toHaveText('CSV・TSV のセル編集');
  await expect(body.locator('li em')).toHaveText('操作');
  await expect(body.locator('li del')).toHaveText('取り消し');
  await expect(body.locator('li code')).toHaveText('Delete');
  await expect(body.locator('blockquote')).toContainText('引用');
  await expect(body.locator('table th')).toHaveText(['内容','状態']);
  await expect(body.locator('table td')).toHaveText(['CSV','完了']);
  await expect(body.locator('pre code')).toContainText('<script>');
  await expect(body).toContainText('<img src=x');
  await expect(body.locator('script,iframe')).toHaveCount(0);
  await expect(body.locator('img')).toHaveCount(1);
  await expect(body.getByRole('img',{name:'画像を開く'})).toHaveAttribute('src','https://example.com/image.png');
  await expect(body.locator('img[onerror],img[src^="file:"],img[src^="javascript:"]')).toHaveCount(0);
  await expect(body.locator('a[href^="javascript:"],a[href^="file:"]')).toHaveCount(0);
  await expect(body.getByText('危険',{exact:true})).toHaveCount(1);
  await expect(body.getByText('ローカル',{exact:true})).toHaveCount(1);
  expect(await page.evaluate(()=>window._unsafeUpdate)).toBeUndefined();
  expect(await body.evaluate(el=>el.scrollHeight>el.clientHeight)).toBe(true);
  await body.getByRole('link',{name:'公式ページ'}).click();
  await expect.poll(()=>page.evaluate(()=>window._calls.filter(c=>c.method==='shell.open').map(c=>c.args.url))).toEqual(['https://example.com/release']);
  await body.getByRole('link',{name:'参照リンク'}).focus();
  await page.keyboard.press('Enter');
  await expect.poll(()=>page.evaluate(()=>window._calls.filter(c=>c.method==='shell.open').map(c=>c.args.url))).toEqual(['https://example.com/release','https://example.com/details']);
  await expect(page.getByRole('button',{name:'更新',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'キャンセル',exact:true}).click();
  expect(await page.evaluate(()=>window._calls.some(c=>c.method==='update.download'))).toBe(false);
});
test('disabled startup checks stay offline; update confirmation downloads and preserves tabs before ready',async({page})=>{
  await page.clock.install();await mockedDesktop(page,true);await page.clock.fastForward(1700);expect(await page.evaluate(()=>window._calls.some(c=>c.method==='update.check'))).toBe(false);await page.getByRole('button',{name:'設定',exact:true}).click();await expect(page.locator('#setting-updates')).toHaveValue('-1');await page.getByRole('button',{name:'今すぐ更新を確認',exact:true}).click();await expect(page.locator('#dialog-title')).toHaveText('新しいバージョンがあります');await expect(page.locator('#update-notes')).toContainText('<img');await expect(page.locator('#update-notes img')).toHaveCount(0);await page.getByRole('button',{name:'キャンセル',exact:true}).click();expect(await page.evaluate(()=>window._calls.some(c=>c.method==='update.download'))).toBe(false);
  await page.getByRole('button',{name:'設定',exact:true}).click();await page.getByRole('button',{name:'今すぐ更新を確認',exact:true}).click();await page.getByRole('button',{name:'更新',exact:true}).click();await page.waitForFunction(()=>window._calls.some(c=>c.method==='update.ready'));const calls=await page.evaluate(()=>window._calls);expect(calls.find(c=>c.method==='update.ready').args.ready).toBe(true);expect(calls.filter(c=>c.method==='recovery.write').at(-1).args.reason).toBe('update');expect(calls.findIndex(c=>c.method==='update.download')).toBeLessThan(calls.findIndex(c=>c.method==='update.prepare'));
});
test('cancelling an update with unsaved text keeps that text editable',async({page})=>{
  await mockedDesktop(page,true);await page.evaluate(()=>window.__mdSplit.renderer.restoreSelection(1));await page.keyboard.insertText('changed');const original=await getText(page);await page.getByRole('button',{name:'設定',exact:true}).click();await page.getByRole('button',{name:'今すぐ更新を確認',exact:true}).click();await page.getByRole('button',{name:'更新',exact:true}).click();await expect(page.locator('#dialog-title')).toHaveText('更新前に変更を保存しますか？');await page.getByRole('button',{name:'キャンセル',exact:true}).click();await page.waitForFunction(()=>window._calls.some(c=>c.method==='update.ready'&&c.args.ready===false));expect(await getText(page)).toBe(original);expect(await page.locator('#app').evaluate(n=>n.inert)).toBe(false);
});
test('a cancellation in another window unlocks a window already prepared for update',async({page})=>{
  await mockedDesktop(page);await page.evaluate(()=>window._emit({type:'update-close-request',session:'multi-window-test'}));await page.waitForFunction(()=>window._calls.some(c=>c.method==='update.ready'&&c.args.session==='multi-window-test'));expect(await page.locator('#app').evaluate(n=>n.inert)).toBe(true);await page.evaluate(()=>window._emit({type:'update-aborted',session:'multi-window-test',message:'更新の準備が完了しなかったため中止しました。編集を続けられます。'}));await expect(page.locator('#toast')).toHaveText('更新の準備が完了しなかったため中止しました。編集を続けられます。');await expect.poll(()=>page.locator('#app').evaluate(n=>n.inert)).toBe(false);await page.locator('.cm-content').click();await page.keyboard.press('Control+End');await page.keyboard.insertText('continue');await expect.poll(()=>getText(page)).toContain('continue');
});
test('cancelling just as download completes never starts installation',async({page})=>{
  await mockedDesktop(page,true);await page.evaluate(()=>window._holdDownload=true);await page.getByRole('button',{name:'設定',exact:true}).click();await page.getByRole('button',{name:'今すぐ更新を確認',exact:true}).click();await page.getByRole('button',{name:'更新',exact:true}).click();await page.waitForFunction(()=>window._downloadReply);await page.getByRole('button',{name:'中止',exact:true}).click();await page.evaluate(()=>window._downloadReply(true));await expect(page.locator('#update-progress')).toBeHidden();expect(await page.evaluate(()=>window._calls.some(c=>c.method==='update.prepare'))).toBe(false);
});
test('a pending startup check and unavailable public release keep both editors usable',async({page})=>{
  await mockedDesktop(page,false,{startup:true,holdCheck:true});await page.waitForFunction(()=>window._checkReply);
  await page.locator('.cm-content').click();await page.keyboard.press('Control+End');await page.keyboard.insertText(' source edit');await expect(page.locator('#preview')).toContainText('source edit');
  await page.evaluate(()=>window.__mdSplit.renderer.restoreSelection(window.__mdSplit.getText().length));await page.keyboard.insertText(' preview edit');
  await expect.poll(()=>getText(page)).toContain('source edit preview edit');expect(await page.locator('#app').evaluate(n=>n.inert)).toBe(false);expect(await page.locator('#modal').evaluate(n=>n.open)).toBe(false);
  await page.evaluate(()=>window._checkReply({available:false,status:'unpublished'}));await expect(page.locator('#toast')).toHaveText('更新を確認できませんでした。編集はそのまま続けられます。');await expect(page.locator('#toast')).toHaveClass('visible');
  await expect(page.locator('#toast')).toHaveClass('',{timeout:5000});await page.getByRole('button',{name:'設定',exact:true}).click();await page.getByRole('button',{name:'今すぐ更新を確認',exact:true}).click();await page.waitForFunction(()=>window._calls.filter(c=>c.method==='update.check').length===2);await page.evaluate(()=>window._checkReply({available:false,status:'current'}));await expect(page.locator('#toast')).toHaveText('最新バージョンです。');expect(await page.locator('#modal').evaluate(n=>n.open)).toBe(false);
});
for(const [label,options] of [
  ['offline',{status:'offline'}],['invalid signed metadata',{status:'invalid'}],['malformed response',{checkResult:null}],['bridge failure',{checkError:'<html>server details that should not reach the editor</html>'}]
])test('startup '+label+' reports a small failure toast without a dialog',async({page})=>{
  const errors=[];page.on('pageerror',e=>errors.push(e.message));await mockedDesktop(page,false,{startup:true,...options});await expect(page.locator('#toast')).toHaveText('更新を確認できませんでした。編集はそのまま続けられます。',{timeout:5000});await expect(page.locator('#toast')).toHaveClass('visible');expect(await page.locator('#modal').evaluate(n=>n.open)).toBe(false);expect(await page.locator('#app').evaluate(n=>n.inert)).toBe(false);await page.locator('.cm-content').click();await page.keyboard.press('Control+End');await page.keyboard.insertText(' still editing');await expect.poll(()=>getText(page)).toContain('still editing');expect(errors).toEqual([]);
});
test('successful automatic checks stay silent while manual checks show the current version status',async({page})=>{
  await mockedDesktop(page,false,{startup:true});await page.waitForFunction(()=>window._calls.some(c=>c.method==='update.check'));await expect(page.locator('#toast')).toHaveClass('');await page.getByRole('button',{name:'設定',exact:true}).click();await page.getByRole('button',{name:'今すぐ更新を確認',exact:true}).click();await expect(page.locator('#toast')).toHaveText('最新バージョンです。');expect(await page.locator('#modal').evaluate(n=>n.open)).toBe(false);
});
test('download failure preserves edits, removes progress and permits another update check',async({page})=>{
  await mockedDesktop(page,true);await page.evaluate(()=>window._holdDownload=true);await page.getByRole('button',{name:'設定',exact:true}).click();await page.getByRole('button',{name:'今すぐ更新を確認',exact:true}).click();await page.getByRole('button',{name:'更新',exact:true}).click();await page.waitForFunction(()=>window._downloadReject);
  await page.locator('.cm-content').click();await page.keyboard.press('Control+End');await page.keyboard.insertText(' preserved during download');await page.evaluate(()=>window._downloadReject('Connection and verification failure'));await expect(page.locator('#toast')).toHaveText('更新を取得・検証できませんでした。編集はそのまま続けられます。');await expect(page.locator('#toast')).toHaveClass('visible');await expect(page.locator('#update-progress')).toBeHidden();expect(await page.locator('#app').evaluate(n=>n.inert)).toBe(false);await expect.poll(()=>getText(page)).toContain('preserved during download');expect(await page.evaluate(()=>window._calls.some(c=>c.method==='update.prepare'))).toBe(false);
  await page.getByRole('button',{name:'設定',exact:true}).click();await page.getByRole('button',{name:'今すぐ更新を確認',exact:true}).click();await expect(page.locator('#dialog-title')).toHaveText('新しいバージョンがあります');await page.getByRole('button',{name:'キャンセル',exact:true}).click();
});
test('installation handoff failure unlocks a prepared window and rejects update readiness',async({page})=>{
  await mockedDesktop(page,true,{prepareError:'Could not launch installer'});await page.getByRole('button',{name:'設定',exact:true}).click();await page.getByRole('button',{name:'今すぐ更新を確認',exact:true}).click();await page.getByRole('button',{name:'更新',exact:true}).click();await expect(page.locator('#toast')).toHaveText('更新を取得・検証できませんでした。編集はそのまま続けられます。');await expect(page.locator('#update-progress')).toBeHidden();expect(await page.locator('#app').evaluate(n=>n.inert)).toBe(false);await page.waitForFunction(()=>window._calls.some(c=>c.method==='update.ready'&&c.args.session==='test-session'&&c.args.ready===false));await page.locator('.cm-content').click();await page.keyboard.press('Control+End');await page.keyboard.insertText(' editable again');await expect.poll(()=>getText(page)).toContain('editable again');
});
test('an abort during a held save never opens another document save prompt',async({page})=>{
  await mockedDesktop(page);await page.evaluate(()=>{
    window._holdSave=true;
    window._emit({type:'files-opened',documents:[{id:'33333333-3333-4333-8333-333333333333',name:'second.md',path:'C:\\notes\\second.md',text:'second document',savedText:'second document',encoding:'utf8'}]});
  });await page.waitForFunction(()=>window.__mdSplit.documents().length===2);await page.evaluate(()=>{
    for(const d of window.__mdSplit.documents())d.raw+=' unsaved';
    window._emit({type:'update-close-request',session:'held-save-session'});
  });
  await expect(page.locator('#update-document')).toHaveText('note.md');await page.getByRole('button',{name:'保存して更新',exact:true}).click();await page.waitForFunction(()=>window._saveReply);
  await page.evaluate(()=>window._emit({type:'update-aborted',session:'held-save-session',message:'更新を中止しました。編集を続けられます。'}));await expect(page.locator('#toast')).toHaveText('更新を中止しました。編集を続けられます。');expect(await page.locator('#modal').evaluate(n=>n.open)).toBe(false);
  await page.evaluate(()=>window._saveReply({...window._saveRequest.document,fingerprint:'saved-after-abort'}));await page.waitForFunction(()=>!window.__mdSplit.documents()[0].saving);
  expect(await page.locator('#modal').evaluate(n=>n.open)).toBe(false);expect(await page.locator('#app').evaluate(n=>n.inert)).toBe(false);expect(await page.evaluate(()=>window._calls.some(c=>c.method==='update.ready'&&c.args.session==='held-save-session'&&c.args.ready===true))).toBe(false);
  expect(await page.evaluate(()=>window.__mdSplit.documents()[1].raw)).toBe('second document unsaved');expect(await page.evaluate(()=>window.__mdSplit.documents()[1].dirty)).toBe(true);
  await page.locator('.cm-content').click();await page.keyboard.press('Control+End');await page.keyboard.insertText(' continue');await expect.poll(()=>getText(page)).toContain('unsaved continue');
});
