import {describe,it,expect} from 'vitest';
import {welcomeDocument} from '../src/welcome.js';
import {codeLanguage,markdownFenceLanguage} from '../src/code-languages.js';
import {DocumentModel} from '../src/document.js';
import {parseMarkdown} from '../src/render.js';
import {setUiLanguage} from '../src/i18n.js';

const guide=welcomeDocument();
const tree=parseMarkdown(guide.text);
const nodes=[];
const visit=node=>{nodes.push(node);for(const child of node.children||[])visit(child);};
visit(tree);

describe('editable welcome guide',()=>{
  it('keeps text samples plain in both panes without disabling the real syntax highlighters',()=>{
    for(const resolve of [codeLanguage,markdownFenceLanguage]){
      for(const plain of ['text','PlainText'])expect(resolve(plain)).toBeNull();
      for(const [tag,name] of [['tex','LaTeX'],['latex','LaTeX'],['html','HTML'],['javascript','JavaScript']])
        expect(resolve(tag)?.name).toBe(name);
    }
  });
  it('opens a fresh English guide when English is selected, without changing an existing guide',()=>{
    const original=welcomeDocument();
    try {
      setUiLanguage('en');
      const english=welcomeDocument();
      expect(english.name).toContain('Guide.md');
      expect(english.text).toContain('Getting started with MD-CSV Split Editor');
      expect(english.text).toContain('data:image/png;base64,');
      expect(english.savedText).toBe(english.text);
      expect(original).toEqual(guide);
    } finally { setUiLanguage('ja'); }
  });
  it('opens as an independent untitled document and preserves the original guide after edits',()=>{
    const edited=new DocumentModel(welcomeDocument());
    expect(edited.path).toBeNull();
    const at=edited.raw.indexOf('今日のメモ：');
    expect(at).toBeGreaterThan(0);
    edited.replace(at,at+'今日のメモ：'.length,'明日のメモ：');
    expect(edited.raw).toContain('明日のメモ：');
    expect(welcomeDocument()).toEqual(guide);
    expect(welcomeDocument()).not.toBe(guide);
  });

  it('explains Save As and fresh guide reopening before the examples in both languages',()=>{
    for(const language of ['ja','en']){
      try{
        setUiLanguage(language);
        const introduction=welcomeDocument().text.split('## 1.')[0];
        expect(introduction).toContain('Ctrl+Shift+S');
        expect(introduction).toContain(language==='ja'?'元の内容の新しいガイド':'a new guide opens with the original contents');
        expect(introduction).toContain(language==='ja'?'編集中のタブはそのまま残ります':'existing edited tabs are kept');
      }finally{setUiLanguage('ja');}
    }
  });

  it('contains usable Markdown examples rather than images of formatting',()=>{
    for(const type of ['heading','strong','emphasis','delete','inlineCode','blockquote','list','table','image']){
      expect(nodes.some(node=>node.type===type),type).toBe(true);
    }
    expect(nodes.some(node=>node.type==='listItem'&&node.checked===false)).toBe(true);
    expect(nodes.some(node=>node.type==='listItem'&&node.checked===true)).toBe(true);
    expect(nodes.some(node=>node.type==='listItem'&&node.children?.some(child=>child.type==='list'))).toBe(true);
    for(const lang of ['html','javascript','mermaid'])expect(nodes.some(node=>node.type==='code'&&node.lang===lang),lang).toBe(true);
    expect(nodes.some(node=>node.type==='html'&&node.value.startsWith('<details>'))).toBe(true);
    expect(guide.text).toContain('名前\t予定\t状態');
    expect(guide.text).toContain('ここに　全角スペース');
    expect(guide.text).toContain('`\\d+`');
    expect(guide.text).toContain('`[ \\t]+(?=\\r?$)`');
  });

  it('embeds a PNG so copies and Save As have no image path to lose',()=>{
    const images=nodes.filter(node=>node.type==='image');
    expect(images).toHaveLength(1);
    expect(images[0].url).toMatch(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/);
    const embedded=Buffer.from(images[0].url.split(',')[1],'base64');
    expect(embedded.subarray(0,8)).toEqual(Buffer.from([137,80,78,71,13,10,26,10]));
    expect(guide.text).not.toContain('mdsplit-asset://');
    expect(Buffer.byteLength(guide.text,'utf8')).toBeLessThan(260000);
    const saved=new DocumentModel({...guide,path:'C:\\notes\\guide.md'}).serialize();
    expect(parseMarkdown(saved.text).children.some(node=>JSON.stringify(node).includes(images[0].url))).toBe(true);
  });
});

