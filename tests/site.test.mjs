import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {MESSAGES} from '../dist/messages.js';

const read=path=>readFileSync(new URL(`../dist/${path}`,import.meta.url),'utf8');
const pages={fr:{url:'https://floutons.com/',html:read('index.html')},en:{url:'https://floutons.com/en/',html:read('en/index.html')}};
const all=(text,pattern)=>[...text.matchAll(pattern)].map(match=>match[1]);

test('both languages have the same messages',()=>{
 assert.deepEqual(Object.keys(MESSAGES.en),Object.keys(MESSAGES.fr));
 for(const key of Object.keys(MESSAGES.fr)){
  assert.equal(typeof MESSAGES.en[key],typeof MESSAGES.fr[key],key);
  if(typeof MESSAGES.fr[key]==='function')assert.equal(MESSAGES.en[key].length,MESSAGES.fr[key].length,key);
 }
 for(const file of ['app.js','detector.js','export-activity.js'])for(const key of all(read(file),/\bT\.(\w+)/g))assert.ok(key in MESSAGES.fr,`${file}: ${key}`);
});
test('both pages hold every control used by the script',()=>{
 const controls=new Set(all(read('app.js'),/\$\('([\w-]+)'\)/g));assert.ok(controls.size>20);
 const inputs=html=>all(html,/<((?:input|option|select|button|a id)[^>]*)>/g).map(tag=>tag.replace(/ aria-label="[^"]*"/,''));
 for(const {html} of Object.values(pages))for(const id of controls)assert.ok(html.includes(`id="${id}"`),id);
 // Same defaults in both languages: mode, sensitivity, resolution, sound.
 assert.deepEqual(inputs(pages.en.html),inputs(pages.fr.html));
 assert.deepEqual(all(pages.en.html,/(?:src|stylesheet" href)="(\/[^"]+)"/g),all(pages.fr.html,/(?:src|stylesheet" href)="(\/[^"]+)"/g));
});
test('search engines can link the two languages',()=>{
 const sitemap=read('sitemap.xml'),alternates=html=>all(html,/<(?:xhtml:)?link rel="alternate" (hreflang="[^"]+" href="[^"]+")/g);
 const expected=['hreflang="fr" href="https://floutons.com/"','hreflang="en" href="https://floutons.com/en/"','hreflang="x-default" href="https://floutons.com/en/"'];
 for(const [lang,{url,html}] of Object.entries(pages)){
  assert.ok(html.includes(`<html lang="${lang}">`));assert.ok(html.includes(`<link rel="canonical" href="${url}">`));
  assert.deepEqual(alternates(html),expected);assert.ok(!/noindex/.test(html));
  const data=JSON.parse(all(html,/<script type="application\/ld\+json">(.*?)<\/script>/g)[0]);assert.equal(data.url,url);assert.equal(data.inLanguage,lang);
  assert.ok(sitemap.includes(`<loc>${url}</loc>`));
 }
 assert.deepEqual(alternates(sitemap),[...expected,...expected]);
 assert.ok(read('404.html').includes('content="noindex"'));
});
