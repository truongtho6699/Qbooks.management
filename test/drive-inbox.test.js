import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {d1} from './helpers/d1.js';
import worker from '../src/worker.js';
import {folderIdFrom,driveFileIdFromUrl,listInbox,inboxFile,shapeFile} from '../src/drive-inbox.js';
import {formatDuration,visibleFiles} from '../public/drive-picker.js';

const FOLDER='1InboxFolderAbcdefGHIJ';
const MEDIA_FOLDER='1MediaInboxAbcdefGHIJ';

function video(id,extra={}){
 return {id,name:id+'.MOV',mimeType:'video/quicktime',size:'15728640',createdTime:'2026-12-02T01:15:00Z',parents:[FOLDER],trashed:false,
  thumbnailLink:'https://lh3.googleusercontent.com/x',videoMediaMetadata:{durationMillis:'83000'},
  lastModifyingUser:{displayName:'Kho 1',emailAddress:'Kho1@Example.com'},...extra};
}
function fakeDrive(files,{serverAuth=true}={}){
 const calls=[],auths=[];
 const impl=async(url,opts={})=>{
  const u=new URL(String(url));calls.push(u);
  if(u.hostname==='oauth2.googleapis.com')return serverAuth?Response.json({access_token:'ya29.test'}):Response.json({error:'invalid_client'},{status:401});
  auths.push(opts.headers?.Authorization);
  if(!['Bearer ya29.test','Bearer ya29.user-token-abcdefghij'].includes(opts.headers?.Authorization))return new Response('{}',{status:401});
  if(u.pathname==='/drive/v3/files')return Response.json({files});
  const id=decodeURIComponent(u.pathname.split('/').pop());
  const f=files.find(x=>x.id===id);
  return f?Response.json(f):new Response('{}',{status:404});
 };
 return {impl,calls,auths};
}

test('folder and file ids are read from Drive links',()=>{
 assert.equal(folderIdFrom('https://drive.google.com/drive/folders/'+FOLDER+'?usp=sharing'),FOLDER);
 assert.equal(folderIdFrom(FOLDER),FOLDER);
 assert.equal(folderIdFrom('https://evil.example/drive/folders/'+FOLDER),'');
 assert.equal(driveFileIdFromUrl('https://drive.google.com/file/d/1abcDEFghiJKL/view'),'1abcDEFghiJKL');
 assert.equal(driveFileIdFromUrl('https://drive.google.com/open?id=1abcDEFghiJKL'),'1abcDEFghiJKL');
 assert.equal(driveFileIdFromUrl('https://youtube.com/watch?v=1abcDEFghiJKL'),'');
});

test('inbox lists only videos that are not attached yet, with uploader and duration',async()=>{
 const DB=d1();
 DB.raw.exec("INSERT INTO drive_links(file_id,module,ref_id) VALUES('vidTaken0001','media','x')");
 const {impl,calls}=fakeDrive([video('vidFree00001'),video('vidTaken0001')]);
 const env={DB,DRIVE_PICK_PACK_FOLDER:'https://drive.google.com/drive/folders/'+FOLDER,GOOGLE_CLIENT_ID:'c',GOOGLE_OAUTH_CLIENT_SECRET:'s',GOOGLE_REFRESH_TOKEN:'r'};
 const out=await listInbox(env,'pack',{token:'ya29.test',fetchImpl:impl});
 assert.deepEqual(out.files.map(f=>f.id),['vidFree00001']);
 const f=out.files[0];
 assert.equal(f.uploaderEmail,'kho1@example.com');
 assert.equal(f.durationMs,83000);
 assert.equal(f.size,15728640);
 const q=calls.find(u=>u.pathname==='/drive/v3/files').searchParams;
 assert.match(q.get('q'),new RegExp("'"+FOLDER+"' in parents and trashed=false and mimeType contains 'video/'"));
 assert.equal(q.get('supportsAllDrives'),'true');
 assert.equal(q.get('includeItemsFromAllDrives'),'true');
});

test('inbox needs a configured folder and only accepts finished videos from it',async()=>{
 const DB=d1();
 await assert.rejects(listInbox({DB,DRIVE_PICK_DEFAULTS:'off'},'media',{token:'t'}),/DRIVE_PICK_MEDIA_FOLDER/);
 const {inboxFolder,DEFAULT_INBOX}=await import('../src/drive-inbox.js');
 assert.equal(inboxFolder({},'media'),DEFAULT_INBOX.media);
 assert.equal(inboxFolder({DRIVE_PICK_PACK_FOLDER:FOLDER},'pack'),FOLDER);
 const env={DB,DRIVE_PICK_PACK_FOLDER:FOLDER};
 const {impl}=fakeDrive([video('vidElsewhere1',{parents:['1OtherFolder000']}),video('vidPhoto00001',{mimeType:'image/jpeg'}),video('vidEmpty00001',{size:'0'})]);
 await assert.rejects(inboxFile(env,'pack','vidElsewhere1',{token:'ya29.test',fetchImpl:impl}),/không còn trong thư mục/);
 await assert.rejects(inboxFile(env,'pack','vidPhoto00001',{token:'ya29.test',fetchImpl:impl}),/không phải video/);
 await assert.rejects(inboxFile(env,'pack','vidEmpty00001',{token:'ya29.test',fetchImpl:impl}),/chưa tải xong/);
 await assert.rejects(inboxFile(env,'pack','../etc',{token:'ya29.test',fetchImpl:impl}),/không hợp lệ/);
});

async function packingWorld(files,driveOpts){
 const DB=d1(),token='tok-packer';
 DB.raw.exec("INSERT INTO users(id,email,name,role,pin_salt,pin_hash,can_pack,can_admin) VALUES('u1','kho1@example.com','Kho 1','PACKER','s','h',1,1)");
 DB.raw.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').run(createHash('sha256').update(token).digest('hex'),'u1',Math.floor(Date.now()/1000)+3600);
 for(const id of ['o1','o2']){
  DB.raw.prepare("INSERT INTO orders(id,invoice_codes,sale_name,customer) VALUES(?,?,'Sale','Khách')").run(id,'HD-'+id);
  DB.raw.prepare("INSERT INTO order_locks(order_id,user_id,stage,expires_at) VALUES(?,'u1','DONG_HANG',?)").run(id,Math.floor(Date.now()/1000)+3600);
 }
 const drive=fakeDrive(files,driveOpts);
 const env={DB,MEDIA:{delete:async()=>{}},DRIVE_PICK_PACK_FOLDER:FOLDER,GOOGLE_CLIENT_ID:'c',GOOGLE_OAUTH_CLIENT_SECRET:'s',GOOGLE_REFRESH_TOKEN:'r'};
 const call=(method,path,body,extra={})=>worker.fetch(new Request('https://q.test'+path,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json',...extra},body:body?JSON.stringify(body):undefined}),env);
 return {DB,env,call,drive};
}

test('packing attaches picked Drive videos when the order is saved, once only',async t=>{
 const world=await packingWorld([video('vidA00000001'),video('vidB00000001')]);
 t.mock.method(globalThis,'fetch',world.drive.impl);
 let r=await world.call('GET','/api/drive-inbox');
 assert.equal(r.status,200);
 assert.deepEqual((await r.json()).files.map(f=>f.id),['vidA00000001','vidB00000001']);

 r=await world.call('POST','/api/orders/o1/pack',{boxes:1,nguoiDongCung:[],note:'',driveVideoIds:['vidA00000001']});
 assert.equal(r.status,200,await r.clone().text());
 assert.equal((await r.json()).driveVideos,1);
 const up=world.DB.raw.prepare("SELECT * FROM uploads WHERE order_id='o1'").get();
 assert.equal(up.stage,'VIDEO_DONG_HANG');assert.equal(up.status,'COMPLETE');
 assert.equal(up.drive_file_id,'vidA00000001');assert.ok(up.r2_deleted_at,'download must point to Drive');
 assert.equal(world.DB.raw.prepare("SELECT status FROM orders WHERE id='o1'").get().status,'CHỜ VẬN ĐƠN');

 // The attached video leaves the list and cannot be attached to another order.
 r=await world.call('GET','/api/drive-inbox');
 assert.deepEqual((await r.json()).files.map(f=>f.id),['vidB00000001']);
 r=await world.call('POST','/api/orders/o2/pack',{boxes:1,nguoiDongCung:[],note:'',driveVideoIds:['vidA00000001']});
 assert.equal(r.status,409);
 assert.equal(world.DB.raw.prepare("SELECT status FROM orders WHERE id='o2'").get().status,'CHỜ ĐÓNG HÀNG');
 assert.equal(world.DB.raw.prepare("SELECT COUNT(*) n FROM uploads WHERE order_id='o2'").get().n,0);
});

test('a failed pack save releases the picked videos',async t=>{
 const world=await packingWorld([video('vidC00000001')]);
 t.mock.method(globalThis,'fetch',world.drive.impl);
 world.DB.raw.exec("UPDATE orders SET repack_stages='[\"HANG_HOA\"]',repack_requested_at='2000-01-01' WHERE id='o1'");
 const r=await world.call('POST','/api/orders/o1/pack',{boxes:1,nguoiDongCung:[],note:'',driveVideoIds:['vidC00000001']});
 assert.equal(r.status,400);
 assert.match((await r.json()).error,/ảnh hàng hóa/);
 assert.equal(world.DB.raw.prepare('SELECT COUNT(*) n FROM drive_links').get().n,0);
 assert.equal(world.DB.raw.prepare('SELECT COUNT(*) n FROM uploads').get().n,0);
});

test('Media refuses a Drive video that is already attached elsewhere',async()=>{
 const {checkMediaLink,recordMediaLink}=await import('../src/drive-inbox.js');
 const DB=d1();
 DB.raw.exec("INSERT INTO users(id,email,name,role,pin_salt,pin_hash) VALUES('u1','a@example.com','A','PACKER','s','h')");
 const url='https://drive.google.com/file/d/vidM00000001/view';
 await recordMediaLink(DB,url,'item1','raw_url','u1');
 assert.equal(await checkMediaLink(DB,url,'item1','raw_url'),'vidM00000001');
 await assert.rejects(checkMediaLink(DB,url,'item2','raw_url'),/bài\/tiết khác/);
 // Replacing the link frees the old video.
 await recordMediaLink(DB,'https://drive.google.com/file/d/vidM00000002/view','item1','raw_url','u1');
 assert.equal(await checkMediaLink(DB,url,'item2','raw_url'),'vidM00000001');
 DB.raw.exec("INSERT INTO drive_links(file_id,module,ref_id,field) VALUES('vidP00000001','pack','up1','VIDEO_DONG_HANG')");
 await assert.rejects(checkMediaLink(DB,'https://drive.google.com/file/d/vidP00000001/view','item3','output_url'),/đơn đóng hàng/);
 assert.equal(await checkMediaLink(DB,'https://youtube.com/watch?v=x','item3','output_url'),'');
});

test('picker helpers: duration, "my videos" filter, and shaped Drive files',()=>{
 assert.equal(formatDuration(83000),'1:23');
 assert.equal(formatDuration(3725000),'1:02:05');
 assert.equal(formatDuration(0),'');
 const files=[shapeFile(video('a1234567890')),shapeFile(video('b1234567890',{lastModifyingUser:{emailAddress:'other@example.com'}}))];
 assert.deepEqual(visibleFiles(files,{mineOnly:true,email:'KHO1@example.com'}).map(f=>f.id),['a1234567890']);
 assert.deepEqual(visibleFiles(files,{mineOnly:false,email:'kho1@example.com',exclude:['a1234567890']}).map(f=>f.id),['b1234567890']);
 assert.equal(files[0].url,'https://drive.google.com/file/d/a1234567890/view');
 void MEDIA_FOLDER;
});

test('screens offer the Drive picker in packing and Media',()=>{
 const html=fs.readFileSync('public/index.html','utf8'),app=fs.readFileSync('public/app.js','utf8'),media=fs.readFileSync('public/video.js','utf8');
 assert.match(html,/id="drivePickBtn"/);
 assert.match(app,/driveVideoIds/);
 assert.match(media,/data-drive-pick="raw_url"/);
 assert.match(media,/data-drive-pick="output_url"/);
 assert.match(media,/data-drive-pick="quick"/);
 assert.match(media,/\/api\/video\/drive-inbox/);
});

test('without a working server credential, the person\'s own Google token is used',async t=>{
 const world=await packingWorld([video('vidU00000001')],{serverAuth:false});
 t.mock.method(globalThis,'fetch',world.drive.impl);
 let r=await world.call('GET','/api/drive-inbox');
 assert.equal(r.status,424,'screen must offer "Cho phép truy cập Google Drive"');
 assert.match((await r.json()).error,/tài khoản Google của bạn/);
 const user={'x-google-token':'ya29.user-token-abcdefghij'};
 r=await world.call('GET','/api/drive-inbox',null,user);
 assert.equal(r.status,200);
 assert.deepEqual((await r.json()).files.map(f=>f.id),['vidU00000001']);
 assert.ok(world.drive.auths.every(a=>a==='Bearer ya29.user-token-abcdefghij'));
 // Saving needs the token too, to re-check the video on Drive.
 r=await world.call('POST','/api/orders/o1/pack',{boxes:1,nguoiDongCung:[],note:'',driveVideoIds:['vidU00000001']});
 assert.equal(r.status,424);
 r=await world.call('POST','/api/orders/o1/pack',{boxes:1,nguoiDongCung:[],note:'',driveVideoIds:['vidU00000001'],googleAccessToken:'ya29.user-token-abcdefghij'});
 assert.equal(r.status,200,await r.clone().text());
 // An expired personal token asks again instead of failing silently.
 r=await world.call('GET','/api/drive-inbox',null,{'x-google-token':'ya29.expired-token-abcdefgh'});
 assert.equal(r.status,424);
});
