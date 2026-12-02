import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import worker from '../src/worker.js';
import {enabledModules,withModules} from '../src/menu-permissions.js';
import {d1} from './helpers/d1.js';

test('QBOOKS_MODULES switches modules on per customer; unset means both',()=>{
 assert.deepEqual(enabledModules({}),['orders','media']);
 assert.deepEqual(enabledModules({QBOOKS_MODULES:'orders'}),['orders']);
 assert.deepEqual(enabledModules({QBOOKS_MODULES:' Media '}),['media']);
 assert.deepEqual(enabledModules({QBOOKS_MODULES:'nonsense'}),['orders','media']);
 assert.deepEqual(withModules(['orders.pack','media.film','system.admin'],['orders']),['orders.pack','system.admin']);
});

function world(modules){
 const DB=d1(),token='tok-admin';
 DB.raw.exec("INSERT INTO users(id,email,name,role,pin_salt,pin_hash,can_pack,can_admin) VALUES('u1','a@example.com','Admin','ADMIN','s','h',1,1)");
 DB.raw.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').run(createHash('sha256').update(token).digest('hex'),'u1',Math.floor(Date.now()/1000)+3600);
 const env={DB,MEDIA:{},...(modules?{QBOOKS_MODULES:modules}:{})};
 return path=>worker.fetch(new Request('https://q.test'+path,{headers:{authorization:'Bearer '+token}}),env);
}

test('a switched-off module is hidden and refused, even for an administrator',async()=>{
 let call=world('orders');
 let r=await call('/api/menu-access');let body=await r.json();
 assert.deepEqual(body.modules,['orders']);
 assert.ok(body.menus.includes('orders.pack'));
 assert.ok(!body.menus.some(k=>k.startsWith('media.')));
 assert.equal((await call('/api/video/bootstrap')).status,403);

 call=world('media');
 r=await call('/api/menu-access');body=await r.json();
 assert.deepEqual(body.modules,['media']);
 assert.ok(!body.menus.some(k=>k.startsWith('orders.')));
 assert.equal((await call('/api/orders')).status,403);
 assert.equal((await call('/api/drive-inbox')).status,403);

 call=world('');
 body=await (await call('/api/menu-access')).json();
 assert.deepEqual(body.modules,['orders','media']);
});

test('/dong-hang and /media open the same app with their own name and icon',()=>{
 const redirects=fs.readFileSync('public/_redirects','utf8');
 assert.match(redirects,/^\/dong-hang\s+\/\s+200$/m);
 assert.match(redirects,/^\/media\s+\/\s+200$/m);
 // Pages turns a rewrite to /index.html into a redirect to /, which loses the entry path.
 assert.doesNotMatch(redirects.replace(/^#.*$/gm,''),/index\.html/);
 for(const [slug,icon] of [['dong-hang','pack'],['media','media']]){
  const m=JSON.parse(fs.readFileSync('public/manifest-'+slug+'.webmanifest','utf8'));
  assert.equal(m.id,'/'+slug);assert.equal(m.start_url,'/'+slug);
  for(const i of m.icons)assert.ok(fs.existsSync('public'+i.src),i.src);
  assert.ok(m.icons.some(i=>i.purpose==='maskable'));
  assert.ok(fs.existsSync('public/icons/'+icon+'-180.png'));
 }
 const html=fs.readFileSync('public/index.html','utf8');
 assert.ok(html.indexOf('/entry.js')>html.indexOf('rel="manifest"'),'entry.js must run after the manifest link exists');
 const entry=fs.readFileSync('public/entry.js','utf8');
 assert.match(entry,/manifest-'\+entry\.slug/);
 assert.match(fs.readFileSync('public/app.js','utf8'),/function visibleModules\(/);
});
