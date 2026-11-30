import {test,expect} from '@playwright/test';

test('CSV search reveals the matching row and column and retains the mark across page changes',async({page})=>{
  await page.addInitScript(()=>localStorage.setItem('mdsplit.settings',JSON.stringify({language:'ja',welcomeShown:true})));
  await page.goto('/');
  await page.waitForFunction(()=>window.__mdSplit?.openDocument);
  const rows=Array.from({length:160},(_,row)=>Array.from({length:120},(_,column)=>
    row===142&&column===101?'"quoted ""needle"""':'r'+row+'c'+column).join(','));
  const text=rows.join('\r\n');
  await page.evaluate(text=>window.__mdSplit.openDocument({name:'paged-search.csv',text,savedText:text,encoding:'utf8',hasBom:false}),text);
  await page.getByRole('button',{name:'表示する',exact:true}).click();
  await page.getByRole('button',{name:'検索・置換 · Ctrl+F',exact:true}).click();
  await page.locator('#find-text').fill('""needle""');
  await page.locator('[data-search="next"]').click();
  const cell=page.locator('#text-preview [data-cell-row="142"][data-cell-column="101"]');
  await expect(cell).toBeVisible();
  await expect(cell).toHaveClass(/csv-search-match-cell/);
  await expect(page.locator('#source .cm-search-match')).toHaveText('""needle""');
  const selected=()=>page.evaluate(()=>Array.from(CSS.highlights.get('mdsplit-csv-search-match')||[],range=>range.toString()));
  await expect.poll(selected).toEqual(['"needle"']);
  await page.getByRole('button',{name:'前の行',exact:true}).click();
  await expect(cell).toHaveCount(0);
  await expect.poll(selected).toEqual([]);
  await page.getByRole('button',{name:'次の行',exact:true}).click();
  await expect(cell).toHaveClass(/csv-search-match-cell/);
  await expect.poll(selected).toEqual(['"needle"']);
  expect(await page.evaluate(()=>window.__mdSplit.getText())).toBe(text);
});
