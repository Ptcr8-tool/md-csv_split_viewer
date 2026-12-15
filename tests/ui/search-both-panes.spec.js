import {expect,test} from '@playwright/test';

const sourceMatch=page=>page.locator('#source .cm-search-match');
const nextMatch=page=>page.locator('[data-search="next"]').click();
const closeSearch=page=>page.getByRole('button',{name:'検索を閉じる',exact:true}).click();

async function openSearch(page,text){
  await page.locator('[data-cmd="view-split"]').click();
  await page.getByRole('button',{name:'検索・置換 · Ctrl+F',exact:true}).click();
  await page.locator('#find-text').fill(text);
}

function previewMatches(page,name,scope){
  return page.evaluate(({name,scope})=>Array.from(CSS.highlights.get(name)??[],range=>{
    const node=range.commonAncestorContainer;
    const element=node.nodeType===Node.ELEMENT_NODE?node:node.parentElement;
    return {text:range.toString(),inScope:!!element?.closest(scope)};
  }),{name,scope});
}

async function checkMatchColorsAcrossThemes(page,previewSelector,highlightName){
  const root=page.locator(':root');
  const source=sourceMatch(page);
  const yellow='rgb(255, 220, 50)',darkText='rgb(33, 24, 4)';
  await expect(root).toHaveAttribute('data-palette','black');
  for(const [control,theme] of [[null,'dark'],['light','light'],['dark','dark'],['system','light']]){
    if(control)await page.locator('[data-cmd="theme-'+control+'"]').click();
    await expect(root).toHaveAttribute('data-theme',theme);
    await source.evaluate(node=>node.closest('.cm-content').focus());
    await expect(source).toHaveCSS('background-color',yellow);
    expect(await source.evaluate(node=>getSelection().toString())).toBe(await source.textContent());
    const sourceColors=await source.evaluate(node=>[node,...node.querySelectorAll('*')].map(
      element=>getComputedStyle(element,'::selection').color
    ));
    for(const color of sourceColors)expect(color).toBe(darkText);
    await expect.poll(()=>previewMatches(page,highlightName,previewSelector)).toMatchObject([{inScope:true}]);
    const previewColors=await page.locator(previewSelector).evaluate((node,name)=>{
      const style=getComputedStyle(node,'::highlight('+name+')');
      return {background:style.backgroundColor,text:style.color};
    },highlightName);
    expect(previewColors).toEqual({background:yellow,text:darkText});
  }
}

test.beforeEach(async({page})=>{
  await page.emulateMedia({colorScheme:'light'});
  await page.addInitScript(()=>localStorage.setItem('mdsplit.settings',JSON.stringify({language:'ja',welcomeShown:true})));
  await page.goto('/');
  await page.waitForFunction(()=>window.__mdSplit?.editor());
});

test('Markdown search moves the readable yellow match in both split panes',async({page})=>{
  const raw='before **`needle`** and *needle* after';
  await page.evaluate(value=>window.__mdSplit.setText(value),raw);
  await openSearch(page,'needle');
  const matchIn=selector=>previewMatches(page,'mdsplit-markdown-search-match',selector);

  await nextMatch(page);
  await expect(sourceMatch(page)).toHaveText('needle');
  await expect(sourceMatch(page)).toHaveCSS('background-color','rgb(255, 220, 50)');
  await expect.poll(()=>matchIn('#preview strong')).toEqual([{text:'needle',inScope:true}]);
  await checkMatchColorsAcrossThemes(page,'#preview strong code','mdsplit-markdown-search-match');

  await nextMatch(page);
  await expect(sourceMatch(page)).toHaveText('needle');
  await expect.poll(()=>matchIn('#preview em')).toEqual([{text:'needle',inScope:true}]);
  expect(await page.evaluate(()=>window.__mdSplit.getText())).toBe(raw);

  await closeSearch(page);
  await expect(sourceMatch(page)).toHaveCount(0);
  await expect.poll(()=>matchIn('#preview')).toEqual([]);
});

for(const [extension,separator] of [['csv',','],['tsv','\t']]){
  test(extension.toUpperCase()+' search highlights decoded cell text and its original source',async({page})=>{
    const raw=['Name'+separator+'Note','Alice'+separator+'"He said 🧪\r\n""needle"""','Bob'+separator+'other'].join('\r\n');
    await page.evaluate(({extension,raw})=>window.__mdSplit.openDocument({
      name:'quoted.'+extension,text:raw,savedText:raw,encoding:'utf8',hasBom:false
    }),{extension,raw});
    await openSearch(page,'""needle""');
    const matchIn=selector=>previewMatches(page,'mdsplit-csv-search-match',selector);

    await nextMatch(page);
    await expect(sourceMatch(page)).toHaveText('""needle""');
    await expect(sourceMatch(page)).toHaveCSS('background-color','rgb(255, 220, 50)');
    const cell='#text-preview [data-grid-row="1"][data-grid-column="1"] .csv-cell-content';
    await expect.poll(()=>matchIn(cell)).toEqual([{text:'"needle"',inScope:true}]);
    await checkMatchColorsAcrossThemes(page,cell,'mdsplit-csv-search-match');
    expect(await page.evaluate(()=>window.__mdSplit.getText())).toBe(raw);

    await closeSearch(page);
    await expect(sourceMatch(page)).toHaveCount(0);
    await expect.poll(()=>matchIn('#text-preview')).toEqual([]);
  });
}
