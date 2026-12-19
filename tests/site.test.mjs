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
const site='https://floutons.com';
const file=path=>path.endsWith('/')?`${path.slice(1)}index.html`:path.slice(1);
test('search engines can link the two languages of every page',()=>{
 const sitemap=read('sitemap.xml'),alternates=text=>all(text,/<(?:xhtml:)?link rel="alternate" (hreflang="[^"]+" href="[^"]+")/g),listed=[];
 for(const paths of [{fr:'/',en:'/en/'},{fr:'/flouter-visages-manifestation/',en:'/en/blur-faces-protest-video/'}]){
  const expected=[`hreflang="fr" href="${site}${paths.fr}"`,`hreflang="en" href="${site}${paths.en}"`,`hreflang="x-default" href="${site}${paths.en}"`];
  for(const [lang,path] of Object.entries(paths)){
   const html=read(file(path)),url=site+path;
   assert.ok(html.includes(`<html lang="${lang}">`));assert.ok(html.includes(`<link rel="canonical" href="${url}">`));assert.ok(html.includes(`<meta property="og:url" content="${url}">`));
   assert.deepEqual(alternates(html),expected);assert.ok(!/noindex/.test(html));
   assert.equal(all(html,/<h1[ >]([^]*?)<\/h1>/g).length,1);
   const title=all(html,/<title>(.*?)<\/title>/g)[0],description=all(html,/<meta name="description" content="(.*?)">/g)[0];
   assert.ok(title.length<=62,`${path} title ${title.length}`);assert.ok(description.length<=160,`${path} description ${description.length}`);
   JSON.parse(all(html,/<script type="application\/ld\+json">(.*?)<\/script>/g)[0]);
   listed.push([url,expected]);
  }
 }
 assert.deepEqual(all(sitemap,/<loc>(.*?)<\/loc>/g),listed.map(([url])=>url));assert.deepEqual(alternates(sitemap),listed.flatMap(([,expected])=>expected));
 assert.ok(read('404.html').includes('content="noindex"'));
});
test('internal links and files exist',()=>{
 for(const page of ['index.html','en/index.html','flouter-visages-manifestation/index.html','en/blur-faces-protest-video/index.html','404.html']){
  const html=read(page);
  for(const link of all(html,/(?:href|src)="(\/[^"]*)"/g))assert.doesNotThrow(()=>read(file(link.split('?')[0])),`${page}: ${link}`);
  for(const anchor of all(html,/href="#([^"]+)"/g))assert.ok(html.includes(`id="${anchor}"`),`${page}: #${anchor}`);
 }
});
