// Drive "video inbox": staff upload videos with the Google Drive app (which keeps uploading with
// the phone locked), then pick them in QBooks and attach them to an order (packing) or a lesson (Media).
// Videos stay on the company's Shared Drive. drive_links makes sure one Drive file is attached once.
import {googleAccessToken} from './drive-auto-worker.js';

const DRIVE='https://www.googleapis.com/drive/v3';
const FILE_ID=/^[A-Za-z0-9_-]{10,200}$/;
const FIELDS='id,name,mimeType,size,createdTime,parents,trashed,thumbnailLink,webViewLink,videoMediaMetadata(durationMillis),lastModifyingUser(displayName,emailAddress),owners(displayName,emailAddress)';
const LOOKBACK_DAYS=120;
const err=(message,status=400)=>Object.assign(new Error(message),{status});
export const INBOX_KINDS=['pack','media'];

export function isDriveFileId(value){return FILE_ID.test(String(value||''));}

// Accepts a bare folder ID or any drive.google.com/.../folders/<id> link.
export function folderIdFrom(value){
 const raw=String(value||'').trim();
 if(FILE_ID.test(raw))return raw;
 try{
  const u=new URL(raw),m=u.pathname.match(/\/folders\/([A-Za-z0-9_-]{10,200})/);
  if(u.protocol==='https:'&&u.hostname==='drive.google.com'&&m)return m[1];
 }catch{}
 return '';
}

// File ID inside a Drive/Docs share link (…/file/d/<id>/view or …?id=<id>); '' for anything else.
export function driveFileIdFromUrl(value){
 try{
  const u=new URL(String(value||'').trim());
  if(u.protocol!=='https:'||!['drive.google.com','docs.google.com'].includes(u.hostname))return '';
  const m=u.pathname.match(/\/file\/d\/([A-Za-z0-9_-]{10,200})/);
  const id=m?m[1]:u.searchParams.get('id')||'';
  return FILE_ID.test(id)?id:'';
 }catch{return '';}
}

// Default inbox folders (inside "Lưu trữ video", where the system account already uploads).
// DRIVE_PICK_PACK_FOLDER / DRIVE_PICK_MEDIA_FOLDER override them, e.g. for another customer.
export const DEFAULT_INBOX={pack:'1UOJoZ9kRts1u3gM3bT3b6X4vYlLNYa60',media:'1tSt7MBXoHE1Oomhn2KqA4gXzhw8of144'};
export function inboxFolder(env,kind){
 const configured=kind==='media'?env.DRIVE_PICK_MEDIA_FOLDER:env.DRIVE_PICK_PACK_FOLDER;
 if(configured!==undefined&&String(configured).trim()!=='')return folderIdFrom(configured);
 return env.DRIVE_PICK_DEFAULTS==='off'?'':DEFAULT_INBOX[kind==='media'?'media':'pack'];
}
function needFolder(env,kind){
 const id=inboxFolder(env,kind);
 if(!id)throw err(kind==='media'
  ?'Chưa cấu hình thư mục Drive nhận video Media (biến DRIVE_PICK_MEDIA_FOLDER). Báo quản trị viên.'
  :'Chưa cấu hình thư mục Drive nhận video đóng hàng (biến DRIVE_PICK_PACK_FOLDER). Báo quản trị viên.',503);
 return id;
}

export function shapeFile(f){
 const who=f.lastModifyingUser||f.owners?.[0]||{};
 return {
  id:f.id,name:String(f.name||''),size:Number(f.size||0),mimeType:String(f.mimeType||''),
  createdTime:f.createdTime||null,durationMs:Number(f.videoMediaMetadata?.durationMillis||0)||null,
  uploaderName:String(who.displayName||''),uploaderEmail:String(who.emailAddress||'').toLowerCase(),
  url:'https://drive.google.com/file/d/'+encodeURIComponent(f.id)+'/view',hasThumb:!!f.thumbnailLink
 };
}

// Status 424 tells the screen to ask the person for Drive access with their own Google account.
export const NEEDS_GOOGLE=424;
const USER_TOKEN=/^[A-Za-z0-9._~+/=-]{20,4096}$/;
export function userGoogleToken(value){const t=String(value||'').trim();return USER_TOKEN.test(t)?t:'';}

// Prefer the signed-in person's Google token (sent by the screen); otherwise the server's own credential.
export async function driveToken(env,userToken){
 if(userToken)return userToken;
 try{return await googleAccessToken(env);}
 catch{throw err('Cần cho phép QBooks xem Google Drive bằng tài khoản Google của bạn.',NEEDS_GOOGLE);}
}

async function driveGet(url,token,fetchImpl){
 const r=await fetchImpl(url,{headers:{Authorization:'Bearer '+token}});
 if(r.ok)return r.json();
 if(r.status===401)throw err('Phiên Google Drive đã hết hạn. Cho phép truy cập Google Drive lại.',NEEDS_GOOGLE);
 if(r.status===403||r.status===404)throw err('Tài khoản Google của hệ thống chưa xem được thư mục hoặc video này (HTTP '+r.status+'). Thêm tài khoản đó vào Shared Drive.',502);
 throw err('Google Drive đang lỗi (HTTP '+r.status+'). Thử lại sau ít phút.',502);
}

// IDs already attached anywhere: picked videos (drive_links) and videos uploaded through QBooks itself.
export async function attachedIds(db,ids){
 const used=new Set();
 for(let i=0;i<ids.length;i+=90){
  const part=ids.slice(i,i+90),ph=part.map(()=>'?').join(',');
  const a=await db.prepare('SELECT file_id FROM drive_links WHERE file_id IN ('+ph+')').bind(...part).all();
  const b=await db.prepare('SELECT drive_file_id AS file_id FROM uploads WHERE drive_file_id IN ('+ph+')').bind(...part).all();
  for(const row of [...(a.results||[]),...(b.results||[])])used.add(row.file_id);
 }
 return used;
}

// Unattached videos in the inbox folder, newest first. Attached videos stay in the folder,
// so a few Drive pages are scanned to fill one QBooks page.
export async function listInbox(env,kind,{pageToken='',token,userToken='',fetchImpl=fetch,want=60,maxPages=4}={}){
 const folder=needFolder(env,kind);
 token=token||await driveToken(env,userToken);
 const since=new Date(Date.now()-LOOKBACK_DAYS*864e5).toISOString();
 const out=[];let next=pageToken||'',pages=0;
 do{
  const params=new URLSearchParams({
   q:"'"+folder+"' in parents and trashed=false and mimeType contains 'video/' and createdTime > '"+since+"'",
   fields:'nextPageToken,files('+FIELDS+')',orderBy:'createdTime desc',pageSize:'100',
   supportsAllDrives:'true',includeItemsFromAllDrives:'true',corpora:'allDrives'
  });
  if(next)params.set('pageToken',next);
  const data=await driveGet(DRIVE+'/files?'+params,token,fetchImpl);
  const files=(data.files||[]).filter(f=>FILE_ID.test(f.id)&&Number(f.size||0)>0);
  const used=await attachedIds(env.DB,files.map(f=>f.id));
  for(const f of files)if(!used.has(f.id))out.push(shapeFile(f));
  next=data.nextPageToken||'';pages++;
 }while(next&&out.length<want&&pages<maxPages);
 return {folderUrl:'https://drive.google.com/drive/folders/'+folder,files:out,nextPageToken:next||null,lookbackDays:LOOKBACK_DAYS};
}

// Re-read one file from Drive before attaching it: it must be a finished video inside the inbox folder.
export async function inboxFile(env,kind,fileId,{token,userToken='',fetchImpl=fetch}={}){
 if(!FILE_ID.test(String(fileId||'')))throw err('Mã video Drive không hợp lệ.');
 const folder=needFolder(env,kind);
 token=token||await driveToken(env,userToken);
 const f=await driveGet(DRIVE+'/files/'+encodeURIComponent(fileId)+'?supportsAllDrives=true&fields='+encodeURIComponent(FIELDS),token,fetchImpl);
 if(f.trashed||!(f.parents||[]).includes(folder))throw err('Video "'+(f.name||fileId)+'" không còn trong thư mục Drive nhận video. Tải lại danh sách.',409);
 if(!String(f.mimeType||'').startsWith('video/'))throw err('Tệp "'+(f.name||fileId)+'" không phải video.');
 if(!(Number(f.size)>0))throw err('Video "'+(f.name||fileId)+'" chưa tải xong lên Drive.',409);
 return shapeFile(f);
}

// Thumbnail through the server: Drive thumbnails of Shared Drive files need the system credential.
export async function inboxThumb(env,kind,fileId,{userToken='',fetchImpl=fetch}={}){
 if(!FILE_ID.test(String(fileId||'')))throw err('Mã video Drive không hợp lệ.');
 const folder=needFolder(env,kind),token=await driveToken(env,userToken);
 const f=await driveGet(DRIVE+'/files/'+encodeURIComponent(fileId)+'?supportsAllDrives=true&fields=id,parents,trashed,thumbnailLink',token,fetchImpl);
 if(f.trashed||!(f.parents||[]).includes(folder)||!f.thumbnailLink)return new Response(null,{status:404});
 let link;try{link=new URL(f.thumbnailLink);}catch{return new Response(null,{status:404});}
 if(link.protocol!=='https:'||!/(^|\.)googleusercontent\.com$|(^|\.)google\.com$/.test(link.hostname))return new Response(null,{status:404});
 const r=await fetchImpl(link.href,{headers:{Authorization:'Bearer '+token}});
 if(!r.ok)return new Response(null,{status:404});
 return new Response(r.body,{headers:{'content-type':r.headers.get('content-type')||'image/jpeg','cache-control':'private, max-age=3600','x-content-type-options':'nosniff'}});
}

// ---- Media links: one Drive video belongs to one lesson field (raw_url or output_url) ----
export async function checkMediaLink(db,url,itemId,field){
 const fileId=driveFileIdFromUrl(url);
 if(!fileId)return '';
 const link=await db.prepare('SELECT module,ref_id,field FROM drive_links WHERE file_id=?').bind(fileId).first();
 if(link&&!(link.module==='media'&&link.ref_id===itemId&&link.field===field))
  throw err(link.module==='pack'?'Video này đã được gắn vào một đơn đóng hàng. Chọn video khác.':'Video này đã được gắn cho một bài/tiết khác. Chọn video khác.',409);
 const pack=await db.prepare('SELECT 1 FROM uploads WHERE drive_file_id=? LIMIT 1').bind(fileId).first();
 if(pack)throw err('Video này là video đóng hàng. Chọn video khác.',409);
 return fileId;
}
export async function recordMediaLink(db,url,itemId,field,actorId){
 const fileId=driveFileIdFromUrl(url);
 await db.prepare("DELETE FROM drive_links WHERE module='media' AND ref_id=? AND field=? AND file_id!=?").bind(itemId,field,fileId).run();
 if(fileId)await db.prepare("INSERT INTO drive_links(file_id,module,ref_id,field,actor_id) VALUES(?,'media',?,?,?) ON CONFLICT(file_id) DO NOTHING").bind(fileId,itemId,field,actorId).run();
}
