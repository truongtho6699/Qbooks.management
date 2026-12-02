
import {STATUS,CHUNK_BYTES,STAGES,MAX_VIDEO,MAX_IMAGE,canUploadStage,validateUpload,partBounds,partsCount,orderTitle} from './domain.js';
import {verifyGoogleCredential} from './google-auth.js';
import {normalizeV35Row,validateShippingForm,canGroup,parseVNDate} from './legacy-v35.js';
import {syncStatus,driveInit,driveChunk,sheetCommit,DIRECT_DRIVE_CHUNK,createDirectVideoSession,probeDriveSession} from './sync-google.js';
import {googleAccessToken} from './drive-auto-worker.js';
import {checkDriveCopy} from './r2-drive-move.js';
import {videoApi} from './video-manager.js';
import {listInbox,inboxFile,inboxThumb,inboxFolder,driveToken,userGoogleToken} from './drive-inbox.js';
import {MENU_KEYS,MENU_LABELS,resolveMenuPermissions,allowedMenu,menuDefaults,enabledModules,moduleOf,withModules} from './menu-permissions.js';

const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'}});
const fail=(message,status=400)=>json({error:message},status);
const now=()=>Math.floor(Date.now()/1000);
const uid=()=>crypto.randomUUID();
const hex=(bytes)=>[...bytes].map(v=>v.toString(16).padStart(2,'0')).join('');
const clean=(value)=>String(value??'').trim();
async function sha(value){return hex(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))));}
async function hashPin(pin,salt){
 const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(pin),'PBKDF2',false,['deriveBits']);
 return hex(new Uint8Array(await crypto.subtle.deriveBits({name:'PBKDF2',salt:new TextEncoder().encode(salt),iterations:100000,hash:'SHA-256'},key,256)));
}
const randomToken=()=>hex(crypto.getRandomValues(new Uint8Array(32)));
async function requestJSON(req){try{return await req.json();}catch{throw Error('Nội dung yêu cầu không phải JSON hợp lệ.');}}
const authError=(m='Vui lòng đăng nhập lại.')=>Object.assign(new Error(m),{status:401});
const hasRole=(user,...roles)=>user.role!=='VIEW'&&(user.can_admin===1||roles.some(r=>(r==='PACKER'&&user.can_pack===1)||(r==='SHIPPER'&&user.can_ship===1)||(r==='SALE'&&user.role==='SALE')||(r==='ADMIN'&&user.can_admin===1)));
function needRole(user,...roles){if(!hasRole(user,...roles))throw Object.assign(new Error('Tài khoản không có quyền thao tác.'),{status:403});}
async function actor(req,env){
 const token=(req.headers.get('authorization')||'').replace(/^Bearer\s+/i,'');
 if(!token)throw authError();
 const record=await env.DB.prepare("SELECT u.id,u.email,u.name,CASE WHEN vr.user_id IS NOT NULL THEN 'VIEW' ELSE u.role END AS role,u.active,CASE WHEN vr.user_id IS NOT NULL THEN 0 ELSE u.can_pack END AS can_pack,CASE WHEN vr.user_id IS NOT NULL THEN 0 ELSE u.can_ship END AS can_ship,CASE WHEN vr.user_id IS NOT NULL THEN 0 ELSE u.can_admin END AS can_admin,s.expires_at FROM sessions s JOIN users u ON u.id=s.user_id LEFT JOIN user_view_roles vr ON vr.user_id=u.id WHERE s.token_hash=?")
   .bind(await sha(token)).first();
 if(!record||!record.active||record.expires_at<now())throw authError();
 return record;
}
async function audit(env,user,action,orderId='',details=''){
 await env.DB.prepare('INSERT INTO audit_log(actor_id,action,order_id,details) VALUES(?,?,?,?)').bind(user?.id||null,action,orderId,details).run();
}
async function orderById(env,id){
 const o=await env.DB.prepare('SELECT * FROM orders WHERE id=?').bind(id).first();
 if(!o)throw Object.assign(new Error('Không tìm thấy đơn hàng.'),{status:404});
 return o;
}
async function pendingUpload(env,id){
 const u=await env.DB.prepare('SELECT * FROM uploads WHERE id=?').bind(id).first();
 if(!u)throw Object.assign(new Error('Không tìm thấy phiên tải.'),{status:404});
 return u;
}
async function assertOrderLock(env,user,orderId,stage){
 const lock=await env.DB.prepare('SELECT user_id,stage,expires_at FROM order_locks WHERE order_id=?').bind(orderId).first();
 if(!lock||lock.user_id!==user.id||lock.stage!==stage||lock.expires_at<now())
  throw Object.assign(new Error('Chưa khóa đơn hoặc đơn đã bị người khác nhận xử lý. Chọn đơn lại.'),{status:409});
}
async function checkUploads(env,orderId,stages){
 const rows=await env.DB.prepare('SELECT stage,status FROM uploads WHERE order_id=?').bind(orderId).all();
 const data=rows.results||[];
 // SUPERSEDED = replaced during a re-pack; kept for history, never blocks saving.
 if(data.some(x=>stages.includes(x.stage)&&x.status!=='COMPLETE'&&x.status!=='SUPERSEDED'))throw Error('Có ảnh/video chưa tải xong. Vui lòng tiếp tục tải trước khi lưu.');
 return data.filter(x=>stages.includes(x.stage)&&x.status==='COMPLETE');
}
function mustStageAccess(user,u,o){
 if(o.status!==(u.stage==='GIAO_HANG'?STATUS.SHIP:STATUS.PACK)||!hasRole(user,u.stage==='GIAO_HANG'?'SHIPPER':'PACKER'))throw Object.assign(new Error('Không được tải tệp vào đơn hoặc giai đoạn này.'),{status:403});
}
// Packing videos go browser → Google Drive directly when the server holds an offline
// Google credential and VIDEO_DIRECT_DRIVE=true. Otherwise they fall back to R2 multipart.
const directDriveEnabled=env=>env.VIDEO_DIRECT_DRIVE==='true'&&!!env.GOOGLE_CLIENT_ID&&!!env.GOOGLE_OAUTH_CLIENT_SECRET&&!!env.GOOGLE_REFRESH_TOKEN;
const isDirectDrive=u=>u.stage==='VIDEO_DONG_HANG'&&!u.upload_id&&String(u.object_key||'').startsWith('drive:');
function sessionOrigin(req,url){const o=req.headers.get('origin');return o===url.origin?o:url.origin;}
function filePath(orderId,stage,name){return 'orders/'+encodeURIComponent(orderId)+'/'+stage+'/'+uid()+'-'+name.replace(/[^\w.\-]/g,'_');}
async function handle(req,env){
 const url=new URL(req.url),path=url.pathname,method=req.method;
 if(method==='GET'&&path==='/api/health')return json({ok:true,service:'qbooks-management',storageConfigured:!!env.MEDIA,databaseConfigured:!!env.DB});
 if(method==='GET'&&path==='/api/google/config')return json({enabled:!!env.GOOGLE_CLIENT_ID,clientId:env.GOOGLE_CLIENT_ID||null});
 if(method==='POST'&&path==='/api/google/login'){
  const data=await requestJSON(req);
  const identity=await verifyGoogleCredential(data.credential,env.GOOGLE_CLIENT_ID);
  let found=await env.DB.prepare('SELECT id,email,name,role,active,google_sub FROM users WHERE google_sub=?').bind(identity.sub).first();
  if(!found){
   const matching=await env.DB.prepare('SELECT id,email,name,role,active,google_sub FROM users WHERE email=?').bind(identity.email).first();
   if(matching){
    if(!matching.active)throw Object.assign(new Error('Tài khoản đã bị vô hiệu hóa. Liên hệ quản trị.'),{status:403});
    if(matching.google_sub&&matching.google_sub!==identity.sub)throw Object.assign(new Error('Email này đã liên kết tài khoản Google khác.'),{status:403});
    if(!matching.google_sub&&identity.authoritativeEmail){
     const changed=await env.DB.prepare('UPDATE users SET google_sub=? WHERE id=? AND google_sub IS NULL')
      .bind(identity.sub,matching.id).run();
     if(!changed.meta.changes)throw Error('Tài khoản vừa được cập nhật. Vui lòng đăng nhập lại.');
     found=matching;
    }else if(matching.google_sub===identity.sub){
     found=matching;
    }
   }
  }
  if(!found){
   const existing=await env.DB.prepare('SELECT status FROM google_registrations WHERE google_sub=? OR email=?').bind(identity.sub,identity.email).first();
   if(existing?.status==='REJECTED')throw Object.assign(new Error('Yêu cầu đăng ký Google đã bị từ chối. Liên hệ quản trị.'),{status:403});
   // Email exists but Google is not authoritative? Do not link automatically or bypass approval.
   const matching=await env.DB.prepare('SELECT id FROM users WHERE email=?').bind(identity.email).first();
   if(matching){
    if(!existing){
     await env.DB.prepare("INSERT INTO google_registrations(google_sub,email,name,status) VALUES(?,?,?,'PENDING')")
      .bind(identity.sub,identity.email,identity.name).run();
    }
    return json({pending:true,message:'Email đã có trên QBOOK; cần quản trị xác minh trước khi liên kết Google.'},202);
   }
   // First Google sign-in: auto-provision effective VIEW with NO operational rights.
   // Legacy users.role CHECK accepts SALE/PACKER/SHIPPER/ADMIN; VIEW is held by user_view_roles.
   const id=uid(),salt=uid(),disabledPin=await hashPin(randomToken(),salt);
   await env.DB.batch([
    env.DB.prepare("INSERT INTO users(id,email,name,role,pin_salt,pin_hash,google_sub,can_pack,can_ship,can_admin) VALUES(?,?,?,?,?,?,?,?,?,?)")
     .bind(id,identity.email,identity.name,'SALE',salt,disabledPin,identity.sub,0,0,0),
    env.DB.prepare('INSERT INTO user_view_roles(user_id) VALUES(?)').bind(id)
   ]);
   await env.DB.prepare("DELETE FROM google_registrations WHERE google_sub=? OR (email=? AND status='PENDING')").bind(identity.sub,identity.email).run();
   await audit(env,{id},'NEW_GOOGLE_VIEW','',identity.email);
   found={id,email:identity.email,name:identity.name,role:'VIEW',active:1};
  }
  if(!found.active)throw Object.assign(new Error('Tài khoản đã bị vô hiệu hóa.'),{status:403});
  const token=randomToken(),expires=now()+12*3600;
  await env.DB.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').bind(await sha(token),found.id,expires).run();
  await audit(env,{id:found.id},'LOGIN_GOOGLE','','').catch(()=>{});
  const view=await env.DB.prepare('SELECT user_id FROM user_view_roles WHERE user_id=?').bind(found.id).first();
  return json({token,user:{id:found.id,email:found.email,name:found.name,role:view?'VIEW':found.role},expires});
 }
 if(method==='POST'&&path==='/api/setup'){
  if(!env.SETUP_KEY)throw Error('Chưa cấu hình mã thiết lập quản trị trong Worker secret.');
  const input=await requestJSON(req);
  if(input.setupKey!==env.SETUP_KEY)throw Object.assign(new Error('Mã thiết lập không hợp lệ.'),{status:403});
  const count=await env.DB.prepare('SELECT COUNT(*) n FROM users').first();
  if(count.n)throw Object.assign(new Error('Hệ thống đã có quản trị; không cho thiết lập lại.'),{status:409});
  if(!/^\d{6,12}$/.test(String(input.pin||'')))throw Error('PIN quản trị cần tối thiểu 6 và tối đa 12 chữ số.');
  const salt=uid(),id=uid();
  await env.DB.prepare('INSERT INTO users(id,email,name,role,pin_salt,pin_hash,can_pack,can_ship,can_admin) VALUES(?,?,?,?,?,?,?,?,?)')
   .bind(id,clean(input.email).toLowerCase(),clean(input.name)||'Admin','ADMIN',salt,await hashPin(input.pin,salt),1,1,1).run();
  return json({ok:true,message:'Đã tạo tài khoản quản trị.'},201);
 }
 if(method==='POST'&&path==='/api/login'){
  const data=await requestJSON(req),email=clean(data.email).toLowerCase(),pin=String(data.pin||'');
  const user=await env.DB.prepare('SELECT * FROM users WHERE email=? AND active=1').bind(email).first();
  if(!user||user.locked_until>now())throw authError('Đăng nhập không hợp lệ hoặc tài khoản tạm khóa.');
  const candidate=await hashPin(pin,user.pin_salt);
  if(candidate!==user.pin_hash){
   const failed=user.failed_attempts+1;
   await env.DB.prepare('UPDATE users SET failed_attempts=?,locked_until=? WHERE id=?')
     .bind(failed>=5?0:failed,failed>=5?now()+900:0,user.id).run();
   throw authError('Email hoặc PIN không đúng.');
  }
  await env.DB.prepare('UPDATE users SET failed_attempts=0,locked_until=0 WHERE id=?').bind(user.id).run();
  const token=randomToken(),expires=now()+12*3600;
  await env.DB.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').bind(await sha(token),user.id,expires).run();
  await audit(env,{id:user.id},'LOGIN_PIN','','').catch(()=>{});
  const view=await env.DB.prepare('SELECT user_id FROM user_view_roles WHERE user_id=?').bind(user.id).first();
  return json({token,user:{id:user.id,email:user.email,name:user.name,role:view?'VIEW':user.role},expires});
 }
 const user=await actor(req,env);
 const modules=enabledModules(env);
 const moduleOff=key=>{const m=moduleOf(key);return !!m&&!modules.includes(m);};
 const offError=()=>Object.assign(new Error('Chức năng này chưa được bật cho đơn vị của bạn.'),{status:403});
 if(!modules.includes('orders')&&/^\/api\/(orders|uploads|shipments|groups|shipping|drive-inbox|packing-people)(\/|$)/.test(path))throw offError();
 const permittedMenus=async()=>{if(!user.menuKeys)user.menuKeys=withModules((await resolveMenuPermissions(env.DB,user)).keys,modules);return user.menuKeys;};
 const requireMenu=async key=>{if(moduleOff(key))throw offError();if(user.can_admin===1||user.role==='ADMIN')return;const x=await permittedMenus();if(!x.includes(key))throw Object.assign(new Error('Chưa được cấp quyền menu '+(MENU_LABELS[key]||key)+'.'),{status:403});};
 const requireAnyMenu=async keys=>{if(keys.every(moduleOff))throw offError();if(user.can_admin===1||user.role==='ADMIN')return;const x=await permittedMenus();if(!keys.some(k=>x.includes(k)))throw Object.assign(new Error('Chưa được cấp quyền chức năng.'),{status:403});};
 if(user.role==='VIEW'&&!((method==='POST'&&['/api/logout','/api/account/change-pin'].includes(path))||(method==='GET'&&['/api/bootstrap','/api/menu-access'].includes(path)))){
  // VIEW never mutates. Only explicitly assigned screens can read protected data.
  if(method!=='GET')throw Object.assign(new Error('Tài khoản VIEW không có quyền ghi dữ liệu.'),{status:403});
  const access=await resolveMenuPermissions(env.DB,user);access.keys=withModules(access.keys,modules);user.menuKeys=access.keys;
  const canReadVideo=path.startsWith('/api/video/')&&access.keys.some(key=>key.startsWith('media.'));
  const canReadOrder=(path==='/api/shipping/overview'&&access.keys.includes('orders.overview'))||
     (path==='/api/orders'&&['orders.sale','orders.pack','orders.ship'].some(key=>access.keys.includes(key)));
  if(!canReadVideo&&!canReadOrder)throw Object.assign(new Error('Tài khoản VIEW chưa được cấp quyền menu này.'),{status:403});
 }
 if(method==='GET'&&path==='/api/menu-access'){
  const access=await resolveMenuPermissions(env.DB,user);
  return json({menus:withModules(access.keys,modules),video:access.video,labels:MENU_LABELS,readOnly:user.role==='VIEW',modules});
 }
 const grantMatch=path.match(/^\/api\/users\/([a-f0-9-]+)\/menus$/);
 if(grantMatch){
  needRole(user,'ADMIN');const targetId=grantMatch[1];
  const target=await env.DB.prepare("SELECT u.id,u.role,u.can_admin,u.can_pack,u.can_ship,CASE WHEN vr.user_id IS NOT NULL THEN 'VIEW' ELSE u.role END effective_role FROM users u LEFT JOIN user_view_roles vr ON vr.user_id=u.id WHERE u.id=?").bind(targetId).first();
  if(!target)throw Object.assign(new Error('Không tìm thấy nhân sự.'),{status:404});
  const profile={...target,role:target.effective_role};
  if(method==='GET'){
   const x=await resolveMenuPermissions(env.DB,profile);
   return json({userId:targetId,menus:x.keys,overrides:x.overrides,video:x.video,keys:MENU_KEYS,labels:MENU_LABELS});
  }
  if(method==='PUT'){
   const input=await requestJSON(req),perms=input.permissions||{};
   if(!perms||typeof perms!=='object'||Array.isArray(perms))throw Error('Danh sách quyền menu không hợp lệ.');
   if(Object.keys(perms).some(key=>!MENU_KEYS.includes(key)||typeof perms[key]!=='boolean'))throw Error('Menu hoặc giá trị phân quyền không hợp lệ.');
   if(!input.video||typeof input.video!=='object')throw Error('Thiếu quyền Media.');
   const v=input.video;for(const flag of ['can_film','can_edit','can_manage'])if(typeof v[flag]!=='boolean')throw Error('Quyền Media không hợp lệ: '+flag);
   const stmts=[env.DB.prepare('DELETE FROM user_menu_permissions WHERE user_id=?').bind(targetId)];
   // Store only deviations from the role defaults, so later role changes (e.g. ticking
   // "Đóng hàng") still switch the matching menus on instead of being masked by stale rows.
   const defaults=new Set(menuDefaults({...profile,can_pack:Number(target.can_pack),can_ship:Number(target.can_ship),can_admin:Number(target.can_admin)},{can_film:v.can_film?1:0,can_edit:v.can_edit?1:0,can_manage:v.can_manage?1:0}));
   const overrides=Object.entries(perms).filter(([key,enabled])=>enabled!==defaults.has(key));
   for(const [key,enabled] of overrides)stmts.push(env.DB.prepare('INSERT INTO user_menu_permissions(user_id,menu_key,allowed) VALUES(?,?,?)').bind(targetId,key,enabled?1:0));
   stmts.push(env.DB.prepare('INSERT INTO video_role_grants(user_id,can_film,can_edit,can_manage) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET can_film=excluded.can_film,can_edit=excluded.can_edit,can_manage=excluded.can_manage')
     .bind(targetId,v.can_film?1:0,v.can_edit?1:0,v.can_manage?1:0));
   await env.DB.batch(stmts);await audit(env,user,'UPDATE_MENU_PERMISSIONS','',JSON.stringify({targetId,overrides:Object.fromEntries(overrides),video:{film:!!v.can_film,edit:!!v.can_edit,manage:!!v.can_manage}}));
   return json({ok:true,userId:targetId});
  }
  throw Object.assign(new Error('Phương thức không hợp lệ.'),{status:405});
 }
 if(method==='POST'&&path==='/api/account/change-pin'){
  const b=await requestJSON(req),oldPin=String(b.oldPin||''),newPin=String(b.newPin||'');
  if(!/^\d{6,8}$/.test(newPin))throw Error('PIN mới phải có 6–8 chữ số.');
  if(oldPin===newPin)throw Error('PIN mới phải khác PIN hiện tại.');
  const owner=await env.DB.prepare('SELECT pin_salt,pin_hash,locked_until FROM users WHERE id=? AND active=1').bind(user.id).first();
  if(!owner)throw authError();
  if(owner.locked_until>now())throw Object.assign(new Error('Tài khoản tạm khóa thao tác PIN.'),{status:429});
  if((await hashPin(oldPin,owner.pin_salt))!==owner.pin_hash){
   // Self-service PIN changes use the same failed-attempt lockout as login.
   const attempts=await env.DB.prepare('SELECT failed_attempts,locked_until FROM users WHERE id=?').bind(user.id).first();
   if(attempts?.locked_until>now())throw Object.assign(new Error('Tài khoản tạm khóa thao tác PIN.'),{status:429});
   const n=(attempts?.failed_attempts||0)+1;
   await env.DB.prepare('UPDATE users SET failed_attempts=?,locked_until=? WHERE id=?')
    .bind(n>=5?0:n,n>=5?now()+900:0,user.id).run();
   throw Object.assign(new Error('PIN hiện tại không đúng.'),{status:403});
  }
  const salt=uid(),hashed=await hashPin(newPin,salt);
  const updated=await env.DB.prepare('UPDATE users SET pin_salt=?,pin_hash=?,failed_attempts=0,locked_until=0 WHERE id=? AND pin_hash=?')
   .bind(salt,hashed,user.id,owner.pin_hash).run();
  if(updated.meta.changes!==1)throw Object.assign(new Error('PIN đã thay đổi ở phiên khác. Vui lòng thử lại.'),{status:409});
  const sessionToken=(req.headers.get('authorization')||'').replace(/^Bearer\s+/i,'');
  await env.DB.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').bind(user.id,await sha(sessionToken)).run();
  await audit(env,user,'SELF_CHANGE_PIN');return json({ok:true});
 }
 if(method==='POST'&&path==='/api/logout'){
  const token=req.headers.get('authorization').replace(/^Bearer\s+/i,'');
  await env.DB.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await sha(token)).run();
  return json({ok:true});
 }
 if(path.startsWith('/api/video/')){if(!modules.includes('media'))throw offError();await permittedMenus();return videoApi(req,env,user);}
 if(method==='GET'&&path==='/api/bootstrap')return json({user:{id:user.id,name:user.name,email:user.email,role:user.role,rights:{dongHang:hasRole(user,'PACKER'),vanDon:hasRole(user,'SHIPPER'),admin:hasRole(user,'ADMIN')}},statuses:STATUS});
 if(method==='POST'&&path==='/api/legacy/import'){
  needRole(user,'ADMIN');
  const b=await requestJSON(req);
  if(b.confirmation!=='DONG_Y_NHAP_D1_CHI_MOT_CHIEU')
   throw Object.assign(new Error('Chưa xác nhận nhập dữ liệu vào D1.'),{status:403});
  const token=String(b.googleAccessToken||'').trim();
  if(token.length<30||token.length>4096||!/^[A-Za-z0-9._~+\/_-]+$/.test(token))
   throw Error('Phiên Google không hợp lệ hoặc đã hết hạn.');
  const offset=Math.max(0,Math.min(900,Math.floor(Number(b.offset)||0)));
  const limit=Math.max(1,Math.min(100,Math.floor(Number(b.limit)||50)));
  const rowStart=offset+2,rowEnd=rowStart+limit-1;
  const ranges=['DATA_TONG!A1:AP1','DATA_TONG!A'+rowStart+':AP'+rowEnd,'DM_NHAN_SU!A1:F301'];
  const query=ranges.map(r=>'ranges='+encodeURIComponent(r)).join('&');
  const google=await fetch('https://sheets.googleapis.com/v4/spreadsheets/1TSuK6EF2yK8Qb9ZAU1v98VhzekrjX2SKkIDmR7OXMiw/values:batchGet?'+query+'&valueRenderOption=FORMATTED_VALUE',
    {headers:{Authorization:'Bearer '+token},cache:'no-store'});
  if(!google.ok)throw Object.assign(new Error('Không đọc được Google Sheets để nhập. Kiểm tra quyền truy cập hoặc cấp lại quyền đọc.'),{status:502});
  const valueRanges=(await google.json()).valueRanges||[];
  const header=valueRanges[0]?.values?.[0]||[];
  if(header[0]!=='ID_DON'||header[3]!=='MA_HOA_DON'||header[23]!=='TRANG_THAI'||header[41]!=='NHA_XE_SALE')
   throw Error('Tiêu đề DATA_TONG không khớp cấu trúc 42 cột V35. Đã từ chối nhập.');
  const rawRows=valueRanges[1]?.values||[];
  const staffHeader=valueRanges[2]?.values?.[0]||[];
  const staffRows=staffHeader[0]==='EMAIL'&&staffHeader[1]==='HO_TEN'?
   (valueRanges[2]?.values||[]).slice(1):[];
  const yes=v=>['true','1','có','x','yes'].includes(String(v||'').trim().toLowerCase());
  let staffImported=0;
  for(const person of staffRows){
   const email=String(person[0]||'').trim().toLowerCase(),name=String(person[1]||'').trim();
   if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||!name)continue;
   const active=String(person[5]||'').trim().toUpperCase()==='HOẠT ĐỘNG'?1:0;
   await env.DB.prepare('INSERT INTO legacy_staff_catalog(email,name,can_pack,can_ship,can_admin,active) VALUES(?,?,?,?,?,?) ON CONFLICT(email) DO UPDATE SET name=excluded.name,can_pack=excluded.can_pack,can_ship=excluded.can_ship,can_admin=excluded.can_admin,active=excluded.active,imported_at=CURRENT_TIMESTAMP')
    .bind(email,name,yes(person[2])?1:0,yes(person[3])?1:0,yes(person[4])?1:0,active).run();
   staffImported++;
  }
  const report={new:0,updated:0,unchanged:0,conflicts:0,errors:0,details:[],readOnlyGoogle:true};
  const fields=[
   'id','invoice_codes','original_content','delivery_time','transport','customer','quantity','address',
   'sale_name','carrier','status','group_id','packing_note','boxes','packing_helpers','shipping_note',
   'shipping_person','shipping_phone','shipping_type','shipping_fee','heavy_fee','terminal_fee','extra_fee','total_fee',
   'packing_folder_url','shipping_folder_url','invoice_folder_url','video_folder_url','goods_folder_url',
   'source_system','source_updated_at','source_fingerprint','source_payload','source_creator','source_created_at',
   'source_packed_by','source_shipped_by','created_at'
  ];
  const updates=fields.filter(k=>!['id','source_system','created_at'].includes(k));
  const seen=new Set();
  for(let i=0;i<rawRows.length;i++){
   const row=rawRows[i];
   if(!row[0])continue;
   try{
    const parsed=normalizeV35Row(row);
    if(seen.has(parsed.id))throw Error('Trùng ID_DON trong lô dữ liệu.');
    seen.add(parsed.id);
    const hash=await sha(JSON.stringify(row));
    const current=await env.DB.prepare('SELECT id,source_system,local_dirty,source_fingerprint FROM orders WHERE id=?')
     .bind(parsed.id).first();
    if(current){
     if(current.source_system!=='GOOGLE_SHEETS'||current.local_dirty){
      report.conflicts++;report.details.push({id:parsed.id,result:'CONFLICT'});continue;
     }
     if(current.source_fingerprint===hash){
      report.unchanged++;continue;
     }
    }
    const valueByKey={...parsed,packing_helpers:JSON.stringify(parsed.packing_helpers),
     source_system:'GOOGLE_SHEETS',source_fingerprint:hash,source_payload:JSON.stringify(row),
     source_creator:parsed.legacy_created_by,source_created_at:parsed.legacy_created_at,
     source_packed_by:parsed.legacy_packed_by,source_shipped_by:parsed.legacy_shipped_by,
     created_at:parseVNDate(parsed.legacy_created_at)||new Date().toISOString().replace('T',' ').slice(0,19)};
    const binds=fields.map(k=>valueByKey[k]??null);
    if(!current){
     await env.DB.prepare('INSERT INTO orders ('+fields.join(',')+',synced_at) VALUES ('+fields.map(()=>'?').join(',')+',CURRENT_TIMESTAMP)').bind(...binds).run();
     report.new++;
    }else{
     await env.DB.prepare('UPDATE orders SET '+updates.map(k=>k+'=?').join(',')+',synced_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=? AND source_system=\'GOOGLE_SHEETS\' AND local_dirty=0')
      .bind(...updates.map(k=>valueByKey[k]??null),parsed.id).run();
     report.updated++;
    }
   }catch(err){report.errors++;report.details.push({row:rowStart+i,error:err.message.slice(0,160)});}
  }
  await audit(env,user,'IMPORT_GOOGLE_SHEETS','',JSON.stringify({offset,limit,new:report.new,updated:report.updated,conflicts:report.conflicts,errors:report.errors}));
  return json({...report,staffCatalog:staffImported});
 }
 if(method==='GET'&&path==='/api/sync/status'){
  needRole(user,'ADMIN');
  return json(await syncStatus(env));
 }
 if(method==='POST'&&path==='/api/sync/retry'){
  // Clear the back-off of files that failed to reach Drive so the next Worker run (≤1 min) retries them.
  needRole(user,'ADMIN');
  const b=await requestJSON(req).catch(()=>({})),one=clean(b.uploadId);
  const r=one
   ?await env.DB.prepare("UPDATE uploads SET auto_next_attempt=0,auto_lease_until=0 WHERE id=? AND status='COMPLETE' AND drive_file_id IS NULL").bind(one).run()
   :await env.DB.prepare("UPDATE uploads SET auto_next_attempt=0,auto_lease_until=0 WHERE status='COMPLETE' AND drive_file_id IS NULL AND auto_next_attempt>?").bind(now()).run();
  await audit(env,user,'SYNC_RETRY','',one||'ALL');
  return json({ok:true,files:Number(r.meta?.changes||0)});
 }
 async function checkDriveUploadPermission(uploadId){
  if(hasRole(user,'ADMIN'))return;
  const upload=await env.DB.prepare('SELECT id,order_id,stage,status FROM uploads WHERE id=?').bind(uploadId).first();
  if(!upload||upload.status!=='COMPLETE')throw Object.assign(new Error('Tệp chưa được tải đủ lên R2.'),{status:404});
  const stage=upload.stage==='GIAO_HANG'?'VAN_DON':'DONG_HANG';
  if(!hasRole(user,stage==='VAN_DON'?'SHIPPER':'PACKER'))
   throw Object.assign(new Error('Không có quyền chuyển hồ sơ này lên Drive.'),{status:403});
  const lock=await env.DB.prepare('SELECT user_id,stage,expires_at FROM order_locks WHERE order_id=?').bind(upload.order_id).first();
  if(!lock||lock.user_id!==user.id||lock.stage!==stage||lock.expires_at<now())
   throw Object.assign(new Error('Cần giữ khóa đơn của chính mình khi chuyển tệp lên Drive.'),{status:409});
 }
 if(method==='POST'&&path==='/api/sync/drive/init'){
  const b=await requestJSON(req);
  await checkDriveUploadPermission(clean(b.uploadId));
  return json(await driveInit(env,b));
 }
 if(method==='POST'&&path==='/api/sync/drive/chunk'){
  const b=await requestJSON(req);
  await checkDriveUploadPermission(clean(b.uploadId));
  return json(await driveChunk(env,b));
 }
 if(method==='POST'&&path==='/api/sync/sheets/commit'){
  needRole(user,'ADMIN');
  const b=await requestJSON(req);
  if(b.confirmation!=='XAC_NHAN_GHI_DATA_TONG')throw Object.assign(new Error('Cần xác nhận ghi về trang tính.'),{status:403});
  const result=await sheetCommit(env,b);
  await audit(env,user,'SYNC_SHEET_BACK','',JSON.stringify({orderId:b.orderId,cells:result.cells,skipped:result.skipped}));
  return json(result);
 }
 if(method==='GET'&&path==='/api/legacy/status'){
  needRole(user,'ADMIN');
  return json({sheetId:'1TSuK6EF2yK8Qb9ZAU1v98VhzekrjX2SKkIDmR7OXMiw',
   configured:!!(env.QBOOKS_BRIDGE_URL&&env.QBOOKS_SYNC_SECRET),
   mode:'READ_ONLY_PREVIEW',writeBackEnabled:false,driveMirrorEnabled:false});
 }
 if(method==='GET'&&path==='/api/legacy/preview'){
  needRole(user,'ADMIN');
  if(!env.QBOOKS_BRIDGE_URL||!env.QBOOKS_SYNC_SECRET)
   throw Object.assign(new Error('Chưa cấu hình cầu nối Google Sheets. Bản Cloudflare chưa được phép đọc dữ liệu thật.'),{status:503});
  const endpoint=String(env.QBOOKS_BRIDGE_URL);
  if(!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(endpoint))
   throw Object.assign(new Error('URL cầu nối không hợp lệ.'),{status:503});
  const offset=Math.max(0,Math.min(100000,Math.floor(Number(url.searchParams.get('offset'))||0)));
  const limit=Math.max(1,Math.min(100,Math.floor(Number(url.searchParams.get('limit'))||50)));
  const response=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},
   body:JSON.stringify({action:'snapshot',secret:env.QBOOKS_SYNC_SECRET,timestamp:Date.now(),nonce:uid(),offset,limit})});
  if(!response.ok)throw Object.assign(new Error('Không thể đọc Google Sheets qua cầu nối.'),{status:502});
  const data=await response.json();
  if(!data.success||data.readOnly!==true||!Array.isArray(data.rows))
   throw Object.assign(new Error('Cầu nối Google Sheets từ chối yêu cầu hoặc trả dữ liệu không hợp lệ.'),{status:502});
  const parsed=data.rows.map((row,i)=>{try{return{record:normalizeV35Row(row),error:null};}catch(e){return{record:null,error:'Dòng '+(offset+i+2)+': '+e.message};}});
  const valid=parsed.filter(x=>x.record).map(x=>x.record);
  const ids=valid.map(x=>x.id);
  let known=[];
  if(ids.length){
   const existing=await env.DB.prepare('SELECT id,status,source_system,source_updated_at FROM orders WHERE id IN ('+ids.map(()=>'?').join(',')+')').bind(...ids).all();
   known=existing.results||[];
  }
  const index=new Map(known.map(x=>[x.id,x]));
  const preview=parsed.map(x=>{
   if(!x.record)return{error:x.error,action:'ERROR'};
   const current=index.get(x.record.id);
   const action=!current?'NEW':current.source_system!=='GOOGLE_SHEETS'?'CONFLICT':current.source_updated_at===x.record.source_updated_at?'UNCHANGED':'CHANGED';
   return {id:x.record.id,invoice_codes:x.record.invoice_codes,customer:x.record.customer,
    status:x.record.status,group_id:x.record.group_id,source_updated_at:x.record.source_updated_at,
    action,existingStatus:current?.status||null};
  });
  return json({readOnly:true,total:Number(data.total)||0,offset,limit,preview,
   summary:{new:preview.filter(x=>x.action==='NEW').length,changed:preview.filter(x=>x.action==='CHANGED').length,
    unchanged:preview.filter(x=>x.action==='UNCHANGED').length,conflicts:preview.filter(x=>x.action==='CONFLICT').length,
    errors:preview.filter(x=>x.action==='ERROR').length}});
 }

 if(method==='GET'&&path==='/api/google/pending'){
  needRole(user,'ADMIN');
  const rows=await env.DB.prepare("SELECT r.google_sub,r.email,r.name,r.requested_at,CASE WHEN u.id IS NULL THEN 0 ELSE 1 END existing_user FROM google_registrations r LEFT JOIN users u ON u.email=r.email WHERE r.status='PENDING' ORDER BY r.requested_at DESC LIMIT 100").all();
  return json({registrations:rows.results||[]});
 }
 if(method==='POST'&&path==='/api/google/approve'){
  needRole(user,'ADMIN');
  const input=await requestJSON(req),sub=clean(input.sub),role=clean(input.role);
  if(!['VIEW','SALE','PACKER','SHIPPER'].includes(role))throw Error('Chỉ được phê duyệt nhân sự theo vai trò nghiệp vụ.');
  const requestRow=await env.DB.prepare("SELECT google_sub,email,name FROM google_registrations WHERE google_sub=? AND status='PENDING'").bind(sub).first();
  if(!requestRow)throw Object.assign(new Error('Đăng ký không còn chờ duyệt.'),{status:404});
  const existing=await env.DB.prepare('SELECT id,email,role,google_sub FROM users WHERE email=? OR google_sub=?').bind(requestRow.email,sub).first();
  if(existing){
   if(existing.email!==requestRow.email||(existing.google_sub&&existing.google_sub!==sub))
    throw Object.assign(new Error('Google đã liên kết tài khoản khác. Cần đối chiếu trước khi duyệt.'),{status:409});
   await env.DB.batch([
    env.DB.prepare('UPDATE users SET google_sub=? WHERE id=? AND (google_sub IS NULL OR google_sub=?)').bind(sub,existing.id,sub),
    env.DB.prepare("DELETE FROM google_registrations WHERE google_sub=? AND status='PENDING'").bind(sub)
   ]);
   await audit(env,user,'LINK_GOOGLE_USER','',existing.id);
   return json({ok:true,id:existing.id,role:existing.role,linked:true});
  }
  const salt=uid(),id=uid();
  const unusablePinHash=await hashPin(randomToken(),salt);
  const inserts=[
   env.DB.prepare('INSERT INTO users(id,email,name,role,pin_salt,pin_hash,google_sub,can_pack,can_ship,can_admin) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .bind(id,requestRow.email,requestRow.name,role==='VIEW'?'SALE':role,salt,unusablePinHash,sub,role==='PACKER'?1:0,role==='SHIPPER'?1:0,0)
  ];
  if(role==='VIEW')inserts.push(env.DB.prepare('INSERT INTO user_view_roles(user_id) VALUES(?)').bind(id));
  inserts.push(env.DB.prepare("DELETE FROM google_registrations WHERE google_sub=? AND status='PENDING'").bind(sub));
  await env.DB.batch(inserts);
  await audit(env,user,'APPROVE_GOOGLE_USER','',JSON.stringify({id,email:requestRow.email,role}));
  return json({ok:true,id,role});
 }
 if(method==='POST'&&path==='/api/google/reject'){
  needRole(user,'ADMIN');const input=await requestJSON(req),sub=clean(input.sub);
  const pending=await env.DB.prepare("SELECT email FROM google_registrations WHERE google_sub=? AND status='PENDING'").bind(sub).first();
  const result=await env.DB.prepare("UPDATE google_registrations SET status='REJECTED',updated_at=CURRENT_TIMESTAMP WHERE google_sub=? AND status='PENDING'").bind(sub).run();
  if(!result.meta.changes)throw Object.assign(new Error('Đăng ký không còn chờ duyệt.'),{status:404});
  await audit(env,user,'REJECT_GOOGLE_USER','',pending?.email||'');return json({ok:true});
 }
 if(method==='GET'&&path==='/api/packing-people'){
  needRole(user,'PACKER','SHIPPER');
  const r=await env.DB.prepare("SELECT email,name FROM users WHERE active=1 AND (can_pack=1 OR can_admin=1) UNION SELECT email,name FROM legacy_staff_catalog WHERE active=1 AND can_pack=1 ORDER BY name LIMIT 300").all();
  return json({people:r.results||[]});
 }
 if(method==='GET'&&path==='/api/admin/data'){
  needRole(user,'ADMIN');
  const kind=clean(url.searchParams.get('kind'));
  if(kind==='DATA'){
   const result=await env.DB.prepare('SELECT id,invoice_codes,customer,sale_name,quantity,status,group_id,shipping_type,total_fee,source_system,local_dirty,updated_at FROM orders ORDER BY created_at DESC LIMIT 300').all();
   return json({headers:['ID_DON','MA_HOA_DON','TEN_KHACH','TEN_SALE','SO_QUYEN','TRANG_THAI','NHOM_VAN_DON','LOAI_SHIP','TONG_TIEN','NGUON','CHO_DONG_BO','CAP_NHAT'],rows:(result.results||[]).map(x=>Object.values(x))});
  }
  if(kind==='LOG'){
   // Searchable, paged audit trail (newest first) with the actor's name.
   const q=clean(url.searchParams.get('q')).slice(0,80),page=Math.max(1,Math.min(10000,Number.parseInt(url.searchParams.get('page')||'1',10)||1)),size=100;
   const hideLogins=url.searchParams.get('logins')!=='1';
   const where=[],args=[];
   if(hideLogins)where.push("a.action NOT IN ('LOGIN_PIN','LOGIN_GOOGLE')");
   if(q){where.push('(a.action LIKE ? OR a.order_id LIKE ? OR a.details LIKE ? OR u.name LIKE ? OR u.email LIKE ?)');args.push(...Array(5).fill('%'+q+'%'));}
   const sqlWhere=where.length?' WHERE '+where.join(' AND '):'';
   const total=await env.DB.prepare('SELECT COUNT(*) AS n FROM audit_log a LEFT JOIN users u ON u.id=a.actor_id'+sqlWhere).bind(...args).first();
   const result=await env.DB.prepare('SELECT a.created_at,u.name AS actor_name,a.action,a.order_id,a.details FROM audit_log a LEFT JOIN users u ON u.id=a.actor_id'+sqlWhere+' ORDER BY a.id DESC LIMIT ? OFFSET ?').bind(...args,size,(page-1)*size).all();
   return json({headers:['THOI_GIAN','NHAN_SU','HANH_DONG','ID_DON','CHI_TIET'],rows:(result.results||[]).map(x=>[x.created_at,x.actor_name||'',x.action,x.order_id,x.details]),
    page,pages:Math.max(1,Math.ceil(Number(total?.n||0)/size)),total:Number(total?.n||0)});
  }
  if(kind==='VIDEO_LOG'){
   const result=await env.DB.prepare('SELECT a.created_at,u.name AS actor_name,a.action,a.video_id,a.details FROM video_audit a LEFT JOIN users u ON u.id=a.actor_id ORDER BY a.id DESC LIMIT 300').all();
   return json({headers:['THOI_GIAN','NHAN_SU','HANH_DONG','ID_VIDEO','CHI_TIET'],rows:(result.results||[]).map(x=>[x.created_at,x.actor_name||'',x.action,x.video_id||'',x.details||''])});
  }
  if(kind==='STAFF'){
   const result=await env.DB.prepare("SELECT u.email,u.name,CASE WHEN vr.user_id IS NOT NULL THEN 'VIEW' ELSE u.role END AS role,CASE WHEN vr.user_id IS NOT NULL THEN 0 ELSE u.can_pack END AS can_pack,CASE WHEN vr.user_id IS NOT NULL THEN 0 ELSE u.can_ship END AS can_ship,CASE WHEN vr.user_id IS NOT NULL THEN 0 ELSE u.can_admin END AS can_admin,u.active FROM users u LEFT JOIN user_view_roles vr ON vr.user_id=u.id ORDER BY u.name LIMIT 300").all();
   return json({headers:['EMAIL','HO_TEN','VAI_TRO','DONG_HANG','VAN_DON','ADMIN','TRANG_THAI'],rows:(result.results||[]).map(x=>[x.email,x.name,x.role,x.can_pack,x.can_ship,x.can_admin,x.active?'HOẠT ĐỘNG':'NGỪNG'])});
  }
  throw Error('Loại báo cáo không hợp lệ.');
 }
 if(method==='GET'&&path==='/api/users'){
  needRole(user,'ADMIN');
  const r=await env.DB.prepare("SELECT u.id,u.email,u.name,CASE WHEN vr.user_id IS NOT NULL THEN 'VIEW' ELSE u.role END AS role,CASE WHEN vr.user_id IS NOT NULL THEN 0 ELSE u.can_pack END AS can_pack,CASE WHEN vr.user_id IS NOT NULL THEN 0 ELSE u.can_ship END AS can_ship,CASE WHEN vr.user_id IS NOT NULL THEN 0 ELSE u.can_admin END AS can_admin,u.active,CASE WHEN u.google_sub IS NOT NULL AND u.google_sub<>'' THEN 1 ELSE 0 END AS google_linked,CASE WHEN u.locked_until>? THEN u.locked_until ELSE 0 END AS locked_until FROM users u LEFT JOIN user_view_roles vr ON vr.user_id=u.id ORDER BY u.active DESC,u.name LIMIT 500").bind(now()).all();
  // Last sign-in per person from the audit trail (one grouped scan, no per-user query).
  const seen=await env.DB.prepare("SELECT actor_id,MAX(created_at) AS last_login FROM audit_log WHERE action IN ('LOGIN_PIN','LOGIN_GOOGLE') GROUP BY actor_id").all().catch(()=>({results:[]}));
  const last=new Map((seen.results||[]).map(x=>[x.actor_id,x.last_login]));
  return json({users:(r.results||[]).map(u=>({...u,last_login:last.get(u.id)||null}))});
 }
 const staffMatch=path.match(/^\/api\/users\/([a-f0-9-]+)$/);
 if(method==='PATCH'&&staffMatch){
  needRole(user,'ADMIN');const id=staffMatch[1],b=await requestJSON(req);
  const target=await env.DB.prepare('SELECT id,email,role,name,can_pack,can_ship,can_admin,active FROM users WHERE id=?').bind(id).first();
  if(!target)throw Object.assign(new Error('Không tìm thấy nhân sự.'),{status:404});
  const role=clean(b.role);
  if(!['VIEW','ADMIN','SALE','PACKER','SHIPPER'].includes(role))throw Error('Vai trò không hợp lệ.');
  const active=b.active!==false;
  const isView=role==='VIEW',pack=!isView&&(!!b.dongHang||role==='PACKER'||role==='ADMIN'),
   ship=!isView&&(!!b.vanDon||role==='SHIPPER'||role==='ADMIN'),
   admin=!isView&&(!!b.admin||role==='ADMIN');
  if(user.id===id&&(!active||!admin||isView))throw Error('Không thể tự vô hiệu hóa hoặc bỏ quyền quản trị của chính mình.');
  // Never leave the system without an active administrator.
  if(target.can_admin&&target.active&&(!admin||!active)){
   const others=await env.DB.prepare("SELECT COUNT(*) AS n FROM users u LEFT JOIN user_view_roles vr ON vr.user_id=u.id WHERE u.active=1 AND u.can_admin=1 AND vr.user_id IS NULL AND u.id<>?").bind(id).first();
   if(!Number(others?.n))throw Object.assign(new Error('Đây là quản trị viên hoạt động cuối cùng. Hãy cấp quyền quản trị cho người khác trước.'),{status:409});
  }
  const name=clean(b.name),pin=String(b.pin||'').trim();
  if(!name)throw Error('Tên nhân sự không được trống.');
  if(pin&&!/^\d{6,8}$/.test(pin))throw Error('PIN mới phải có 6–8 chữ số.');
  const baseRole=isView?'SALE':role;
  const statements=[];
  if(pin){
   const salt=uid(),hashed=await hashPin(pin,salt);
   // A PIN reset also clears a lock-out from wrong PIN attempts.
   statements.push(env.DB.prepare('UPDATE users SET name=?,role=?,can_pack=?,can_ship=?,can_admin=?,active=?,pin_salt=?,pin_hash=?,failed_attempts=0,locked_until=0 WHERE id=?')
    .bind(name,baseRole,pack?1:0,ship?1:0,admin?1:0,active?1:0,salt,hashed,id));
  }else{
   statements.push(env.DB.prepare('UPDATE users SET name=?,role=?,can_pack=?,can_ship=?,can_admin=?,active=? WHERE id=?')
    .bind(name,baseRole,pack?1:0,ship?1:0,admin?1:0,active?1:0,id));
  }
  if(isView)statements.push(env.DB.prepare('INSERT OR IGNORE INTO user_view_roles(user_id) VALUES(?)').bind(id));
  else statements.push(env.DB.prepare('DELETE FROM user_view_roles WHERE user_id=?').bind(id));
  // Signing out everywhere: a new PIN or a deactivation must end sessions on other devices.
  const revoke=user.id!==id&&(!!pin||!active);
  if(revoke)statements.push(env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(id));
  if(!!b.unlock&&!pin)statements.push(env.DB.prepare('UPDATE users SET failed_attempts=0,locked_until=0 WHERE id=?').bind(id));
  await env.DB.batch(statements);
  const changes={};
  if(target.name!==name)changes.name=name;
  if(Number(target.can_pack)!==(pack?1:0))changes.pack=pack;
  if(Number(target.can_ship)!==(ship?1:0))changes.ship=ship;
  if(Number(target.can_admin)!==(admin?1:0))changes.admin=admin;
  if(Number(target.active)!==(active?1:0))changes.active=active;
  if(pin)changes.pinReset=true;
  if(b.unlock)changes.unlocked=true;
  await audit(env,user,'UPDATE_STAFF','',JSON.stringify({email:target.email,role,changes,sessionsRevoked:revoke}));
  return json({ok:true,id,role,sessionsRevoked:revoke});
 }
 if(method==='POST'&&path==='/api/users'){
  needRole(user,'ADMIN');const b=await requestJSON(req);
  const role=clean(b.role||'VIEW');
  if(!['VIEW','ADMIN','SALE','PACKER','SHIPPER'].includes(role))throw Error('Vai trò không hợp lệ.');
  if(!/^\d{6,8}$/.test(String(b.pin??'').trim()))throw Error('Nhân sự mới cần mã PIN gồm 6–8 chữ số (0–9).');
  const pin=String(b.pin??'').trim();const salt=uid(),id=uid(),isView=role==='VIEW';
  const newEmail=clean(b.email).toLowerCase(),newName=clean(b.name);
  if(!newName)throw Error('Tên nhân sự không được trống.');
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)||newEmail.length>160)throw Error('Email không hợp lệ.');
  if(await env.DB.prepare('SELECT id FROM users WHERE email=?').bind(newEmail).first())
   throw Object.assign(new Error('Email này đã có nhân sự. Hãy chọn nhân sự đó trong danh sách để sửa.'),{status:409});
  const queries=[env.DB.prepare('INSERT INTO users(id,email,name,role,pin_salt,pin_hash,can_pack,can_ship,can_admin) VALUES(?,?,?,?,?,?,?,?,?)')
   .bind(id,newEmail,newName,isView?'SALE':role,salt,await hashPin(pin,salt),
    isView?0:(b.dongHang||['PACKER','ADMIN'].includes(role)?1:0),
    isView?0:(b.vanDon||['SHIPPER','ADMIN'].includes(role)?1:0),
    isView?0:(b.admin||role==='ADMIN'?1:0))];
  if(isView)queries.push(env.DB.prepare('INSERT INTO user_view_roles(user_id) VALUES(?)').bind(id));
  await env.DB.batch(queries);
  await audit(env,user,'CREATE_USER','',JSON.stringify({id,email:newEmail,role}));return json({id,role},201);
 }
 if(method==='GET'&&path==='/api/shipping/overview'){
  await requireMenu('orders.overview');if(user.role!=='VIEW')needRole(user,'PACKER','SHIPPER');
  const isManager=hasRole(user,'ADMIN');
  // Filter by the order creation date in Asia/Ho_Chi_Minh (+07:00, no DST),
  // not by delivery time. Inclusive today, exclusive next-day boundary.
  const period=clean(url.searchParams.get('period')||'7days');
  if(!['today','7days','month','all'].includes(period))throw Error('Khoảng thời gian không hợp lệ.');
  const vietnamNow=new Date(Date.now()+7*3600000);
  const year=vietnamNow.getUTCFullYear(),month=vietnamNow.getUTCMonth(),day=vietnamNow.getUTCDate();
  const midnightUTC=(y,m,d)=>new Date(Date.UTC(y,m,d)-7*3600000).toISOString().slice(0,19).replace('T',' ');
  const from=period==='today'?midnightUTC(year,month,day):
   period==='7days'?midnightUTC(year,month,day-6):
   period==='month'?midnightUTC(year,month,1):null;
  const through=midnightUTC(year,month,day+1);
  const conditions=[],args=[];
  // Overview is scoped to accessible operational orders for non-admin workers.
  if(!(isManager||user.role==='VIEW')){
   if(hasRole(user,'PACKER')&&!hasRole(user,'SHIPPER'))conditions.push("status IN ('CHỜ ĐÓNG HÀNG','CHỜ VẬN ĐƠN')");
   else if(!hasRole(user,'PACKER'))conditions.push("status IN ('CHỜ VẬN ĐƠN','ĐANG GIAO','HOÀN THÀNH')");
  }
  if(from){conditions.push('created_at>=? AND created_at<?');args.push(from,through);}
  const where=conditions.length?' WHERE '+conditions.join(' AND '):'';
  const paginated=url.searchParams.has('page');
  // Legacy callers keep their original 300-row response. New clients explicitly request
  // server-side search, sorting, filtered counts, and pagination over the FULL D1 dataset.
  let page=1,pageSize=20,matchingTotal=null,orders;
  if(paginated){
   page=Math.max(1,Math.min(100000,Number.parseInt(url.searchParams.get('page')||'1',10)||1));
   pageSize=[20,50,100].includes(Number(url.searchParams.get('pageSize')))?Number(url.searchParams.get('pageSize')):20;
   const q=clean(url.searchParams.get('q')).slice(0,120),status=clean(url.searchParams.get('status')).slice(0,50);
   if(status&&!['CHỜ ĐÓNG HÀNG','CHỜ VẬN ĐƠN','ĐANG GIAO','HOÀN THÀNH'].includes(status))
    throw Error('Bộ lọc trạng thái không hợp lệ.');
   const filterConditions=[...conditions],filterArgs=[...args];
   if(status){filterConditions.push('status=?');filterArgs.push(status);}
   if(q){filterConditions.push('(invoice_codes LIKE ? OR customer LIKE ? OR sale_name LIKE ?)');filterArgs.push(...Array(3).fill('%'+q+'%'));}
   const filteredWhere=filterConditions.length?' WHERE '+filterConditions.join(' AND '):'';
   const sort=clean(url.searchParams.get('sort')||'newest');
   const sortSql={newest:'created_at DESC,id DESC',oldest:'created_at ASC,id ASC',urgent:'urgent DESC,created_at DESC,id DESC',invoice:'invoice_codes COLLATE NOCASE ASC,id ASC'}[sort];
   if(!sortSql)throw Error('Kiểu sắp xếp không hợp lệ.');
   const counter=await env.DB.prepare('SELECT COUNT(*) AS total FROM orders'+filteredWhere).bind(...filterArgs).first();
   matchingTotal=Number(counter?.total||0);
   const result=await env.DB.prepare('SELECT id,created_by,invoice_codes,customer,sale_name,quantity,address,urgent,delivery_time,shipping_person,shipping_phone,shipping_type,total_fee,status,created_at,updated_at,group_id,transport,carrier,packing_folder_url,shipping_folder_url,invoice_folder_url,video_folder_url,goods_folder_url,original_content,repack_reason,repack_stages,repack_count FROM orders'+filteredWhere+' ORDER BY '+sortSql+' LIMIT ? OFFSET ?').bind(...filterArgs,pageSize,(page-1)*pageSize).all();
   orders=result.results||[];
  }else{
   const result=await env.DB.prepare('SELECT id,created_by,invoice_codes,customer,sale_name,quantity,address,urgent,delivery_time,shipping_person,shipping_phone,shipping_type,total_fee,status,created_at,updated_at,group_id,transport,carrier,packing_folder_url,shipping_folder_url,invoice_folder_url,video_folder_url,goods_folder_url,original_content,repack_reason,repack_stages,repack_count FROM orders'+where+' ORDER BY created_at DESC LIMIT 300').bind(...args).all();
   orders=result.results||[];
  }
  const summary=paginated?await env.DB.prepare("SELECT COUNT(*) AS total,SUM(CASE WHEN status='CHỜ ĐÓNG HÀNG' THEN 1 ELSE 0 END) AS waitingPacking,SUM(CASE WHEN status='CHỜ VẬN ĐƠN' THEN 1 ELSE 0 END) AS waitingShipping,SUM(CASE WHEN status='ĐANG GIAO' THEN 1 ELSE 0 END) AS moving,SUM(CASE WHEN status='HOÀN THÀNH' THEN 1 ELSE 0 END) AS completed FROM orders"+where).bind(...args).first():null;
  const byId=new Map(orders.map(o=>[o.id,{...o,media:[]}]));
  if(orders.length){
   const ids=orders.map(o=>o.id);
   for(let i=0;i<ids.length;i+=70){
    const part=ids.slice(i,i+70);
    const files=await env.DB.prepare('SELECT id,order_id,stage,filename,bytes,drive_file_id,drive_folder_url,auto_attempts,CASE WHEN auto_error IS NOT NULL AND length(auto_error)>0 THEN 1 ELSE 0 END AS sync_error,drive_offset FROM uploads WHERE status=\'COMPLETE\' AND order_id IN ('+part.map(()=>'?').join(',')+') ORDER BY created_at DESC').bind(...part).all();
    for(const media of files.results||[])byId.get(media.order_id)?.media.push(media);
   }
  }
  return json({orders:[...byId.values()],manager:isManager,period,
   ...(paginated?{pagination:{page,pageSize,total:matchingTotal,pages:Math.max(1,Math.ceil(matchingTotal/pageSize))}}:{}),
   totals:{
    total:summary?Number(summary.total||0):orders.length,
    waitingPacking:summary?Number(summary.waitingPacking||0):orders.filter(o=>o.status==='CHỜ ĐÓNG HÀNG').length,
    waitingShipping:summary?Number(summary.waitingShipping||0):orders.filter(o=>o.status==='CHỜ VẬN ĐƠN').length,
    moving:summary?Number(summary.moving||0):orders.filter(o=>o.status==='ĐANG GIAO').length,
    completed:summary?Number(summary.completed||0):orders.filter(o=>o.status==='HOÀN THÀNH').length
  }});
 }
 if(method==='GET'&&path==='/api/orders'){
  await requireAnyMenu(['orders.sale','orders.pack','orders.ship']);if(user.role!=='VIEW')needRole(user,'SALE','PACKER','SHIPPER');
  const query=clean(url.searchParams.get('q')).slice(0,120);
  let status=clean(url.searchParams.get('status'));
  if(user.role==='PACKER'&&!user.can_ship&&!user.can_admin)status=STATUS.PACK;
  if(user.role==='SHIPPER'&&!user.can_pack&&!user.can_admin)status=STATUS.SHIP;
  if(user.role==='VIEW'&&!user.menuKeys?.some(k=>['orders.sale','orders.pack','orders.ship'].includes(k)))throw Object.assign(new Error('Không có quyền xem đơn.'),{status:403});
  const conditions=[],params=[];
  if(user.role==='SALE'&&!user.can_pack&&!user.can_ship&&!user.can_admin){conditions.push('(created_by=? OR sale_name=?)');params.push(user.id,user.name);}
  if(status){conditions.push('status=?');params.push(status);}
  if(query){conditions.push('(invoice_codes LIKE ? OR customer LIKE ? OR sale_name LIKE ?)');params.push(...Array(3).fill('%'+query+'%'));}
  const projection=user.role==='VIEW'?'id,invoice_codes,sale_name,customer,quantity,address,carrier,transport,urgent,status,group_id,created_at,updated_at,source_system':'*';
  const sql='SELECT '+projection+' FROM orders'+(conditions.length?' WHERE '+conditions.join(' AND '):'')+' ORDER BY created_at DESC LIMIT 300';
  const rows=await env.DB.prepare(sql).bind(...params).all();
  return json({orders:(rows.results||[]).map(o=>({...o,title:orderTitle(o)}))});
 }
 if(method==='POST'&&path==='/api/orders'){
  await requireMenu('orders.sale');needRole(user,'SALE');
  const b=await requestJSON(req);
  const invoice=clean(b.invoice_codes).replace(/\s*,\s*/g,', '),saleName=user.name,customer=clean(b.customer);
  const qty=Number(b.quantity);
  if(!invoice||!customer)throw Error('Cần mã hóa đơn và tên khách hàng.');
  if(invoice.length>300||customer.length>250)throw Error('Mã hóa đơn hoặc tên khách hàng quá dài.');
  if(!Number.isSafeInteger(qty)||qty<=0||qty>1000000)throw Error('Số lượng quyển phải là số nguyên dương.');
  const existing=await env.DB.prepare("SELECT id FROM orders WHERE REPLACE(REPLACE(UPPER(TRIM(invoice_codes)),' ',''),CHAR(9),'')=REPLACE(REPLACE(UPPER(TRIM(?)),' ',''),CHAR(9),'') LIMIT 1").bind(invoice).first();
  if(existing)throw Object.assign(new Error('Mã hóa đơn đã tồn tại trong D1/Google Sheets. Hãy kiểm tra để tránh tạo trùng.'),{status:409});
  const transport=clean(b.transport).toUpperCase();
  if(!['SHIP NGOÀI','SHIP KIOT','GỬI XE','GỬI TÀU','GIAO HÀNG','ĐÓNG ĐƠN'].includes(transport))throw Error('Cần chọn loại vận chuyển hợp lệ.');
  const mode=clean(b.delivery_mode),urgent=mode==='GAP';
  if(!['GAP','THOI_GIAN'].includes(mode))throw Error('Cần chọn GẤP hoặc thời gian giao.');
  const deliveryTime=mode==='THOI_GIAN'?clean(b.delivery_time):'';
  if(mode==='THOI_GIAN'&&!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(deliveryTime))throw Error('Thời gian giao phải có ngày và giờ hợp lệ.');
  if(deliveryTime&&!Number.isFinite(new Date(deliveryTime).getTime()))throw Error('Thời gian giao không hợp lệ.');
  const id=uid();
  try{
   await env.DB.prepare("INSERT INTO orders(id,invoice_codes,sale_name,customer,quantity,address,carrier,transport,urgent,delivery_time,created_by,source_system,local_dirty) VALUES(?,?,?,?,?,?,?,?,?,?,?,'D1',0)")
     .bind(id,invoice,saleName,customer,qty,clean(b.address),clean(b.carrier),transport,urgent?1:0,deliveryTime,user.id).run();
  }catch(e){if(/UNIQUE constraint failed/i.test(e.message))throw Object.assign(new Error('Mã hóa đơn đã tồn tại. Không tạo thêm đơn trùng.'),{status:409});throw e;}
  await audit(env,user,'CREATE_ORDER_D1',id,invoice);return json({id,source:'D1',googleSynced:false},201);
 }
 const editOrderMatch=path.match(/^\/api\/orders\/([a-f0-9-]{36})$/);
 if(editOrderMatch&&method==='PATCH'){
  await requireAnyMenu(['orders.sale','system.admin']);
  const id=editOrderMatch[1],before=await orderById(env,id);
  if(user.role==='VIEW')throw Object.assign(new Error('Tài khoản chỉ xem không thể sửa đơn.'),{status:403});
  const admin=hasRole(user,'ADMIN'),isOwner=before.created_by===user.id;
  if(!admin&&(!isOwner||!hasRole(user,'SALE')||before.status!==STATUS.PACK))
   throw Object.assign(new Error('Chỉ Sale tạo đơn được sửa đơn còn chờ đóng hàng; quản trị viên có thể sửa các trạng thái khác.'),{status:403});
  const b=await requestJSON(req);
  if(clean(b.expected_updated_at)!==clean(before.updated_at))
   throw Object.assign(new Error('Đơn vừa được người khác cập nhật. Tải lại trước khi sửa.'),{status:409});
  const invoice=clean(b.invoice_codes).replace(/\s*,\s*/g,', '),customer=clean(b.customer);
  const qty=Number(b.quantity),transport=clean(b.transport).toUpperCase();
  if(!invoice||!customer||invoice.length>300||customer.length>250)throw Error('Số hóa đơn hoặc khách hàng không hợp lệ.');
  if(!Number.isSafeInteger(qty)||qty<1||qty>1000000)throw Error('Số quyển không hợp lệ.');
  if(!['SHIP NGOÀI','SHIP KIOT','GỬI XE','GỬI TÀU','GIAO HÀNG','ĐÓNG ĐƠN'].includes(transport))
   throw Error('Loại vận chuyển không hợp lệ.');
  const mode=clean(b.delivery_mode),urgent=mode==='GAP';
  if(!['GAP','THOI_GIAN'].includes(mode))throw Error('Chọn GẤP hoặc thời gian giao.');
  const deliveryTime=mode==='THOI_GIAN'?clean(b.delivery_time):'';
  if(mode==='THOI_GIAN'&&(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(deliveryTime)||!Number.isFinite(new Date(deliveryTime).getTime())))
   throw Error('Ngày giờ giao không hợp lệ.');
  const duplicate=await env.DB.prepare("SELECT id FROM orders WHERE id<>? AND REPLACE(REPLACE(UPPER(TRIM(invoice_codes)),' ',''),CHAR(9),'')=REPLACE(REPLACE(UPPER(TRIM(?)),' ',''),CHAR(9),'') LIMIT 1").bind(id,invoice).first();
  if(duplicate)throw Object.assign(new Error('Số hóa đơn đã tồn tại ở đơn khác.'),{status:409});
  const changes={invoice_codes:invoice,customer,quantity:qty,address:clean(b.address).slice(0,1000),
   carrier:clean(b.carrier).slice(0,250),transport,urgent:urgent?1:0,delivery_time:deliveryTime};
  const current=Object.fromEntries(Object.keys(changes).map(k=>[k,before[k]]));
  // Respect order locks held by a different operator; never edit a live packing job.
  const lock=await env.DB.prepare('SELECT user_id,expires_at FROM order_locks WHERE order_id=?').bind(id).first();
  if(lock?.expires_at>now())
   throw Object.assign(new Error('Đơn đang được xử lý hoặc tải tệp. Chờ hoàn tất rồi sửa.'),{status:409});
  const update=await env.DB.prepare("UPDATE orders SET invoice_codes=?,customer=?,quantity=?,address=?,carrier=?,transport=?,urgent=?,delivery_time=?,updated_at=CURRENT_TIMESTAMP,local_dirty=CASE WHEN source_system='GOOGLE_SHEETS' THEN 1 ELSE local_dirty END WHERE id=? AND updated_at=? AND status=? AND invoice_codes IS ? AND customer IS ? AND quantity IS ? AND address IS ? AND carrier IS ? AND transport IS ? AND urgent IS ? AND delivery_time IS ?")
   .bind(changes.invoice_codes,changes.customer,changes.quantity,changes.address,changes.carrier,changes.transport,changes.urgent,changes.delivery_time,id,before.updated_at,before.status,before.invoice_codes,before.customer,before.quantity,before.address,before.carrier,before.transport,before.urgent,before.delivery_time).run();
  if(update.meta.changes!==1)throw Object.assign(new Error('Đơn đã thay đổi trong khi lưu, vui lòng tải lại.'),{status:409});
  await audit(env,user,'EDIT_ORDER',id,JSON.stringify({before:current,after:changes}));
  return json({ok:true,id,changed:true});
 }
 if(method==='POST'&&path==='/api/groups'){
  await requireAnyMenu(['orders.sale','orders.ship']);needRole(user,'SALE','SHIPPER');
  const b=await requestJSON(req),ids=[...new Set((b.orderIds||[]).map(String))];
  if(ids.length<2)throw Error('Cần ít nhất 2 đơn để gộp.');
  if(ids.length>100)throw Error('Tối đa 100 đơn/nhóm.');
  const rows=await env.DB.prepare('SELECT id,status,group_id,source_system FROM orders WHERE id IN ('+ids.map(()=>'?').join(',')+')').bind(...ids).all();
  if(rows.results.length!==ids.length||rows.results.some(o=>![STATUS.PACK,STATUS.SHIP].includes(o.status)))throw Error('Có đơn không hợp lệ hoặc đã hoàn thành.');
  if(rows.results.some(o=>o.source_system!=='D1'))throw Object.assign(new Error('Chỉ gộp đơn được tạo trên Qbook (nguồn D1). Đơn nhập từ Google Sheets phải gộp tại SALE_GOP_VAN_DON.'),{status:409});
  const existing=[...new Set(rows.results.map(o=>o.group_id).filter(Boolean))];
  if(existing.length>1)throw Error('Các đơn đã thuộc nhiều nhóm khác nhau.');
  const groupId=existing[0]||('VD'+Date.now());
  const stmts=[];
  if(!existing.length)stmts.push(env.DB.prepare('INSERT INTO shipping_groups(id,created_by) VALUES(?,?)').bind(groupId,user.id));
  for(const id of ids)stmts.push(env.DB.prepare('UPDATE orders SET group_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND (group_id IS NULL OR group_id=?)').bind(groupId,id,groupId));
  await env.DB.batch(stmts);await audit(env,user,'GROUP_ORDERS','',JSON.stringify({groupId,ids}));return json({groupId,orderIds:ids});
 }
 const lockMatch=path.match(/^\/api\/orders\/([A-Za-z0-9_-]+)\/lock$/);
 if(lockMatch){
  const id=lockMatch[1],o=await orderById(env,id);
  if(method==='POST'){
   const data=await requestJSON(req),stage=data.stage;
   if(!['DONG_HANG','VAN_DON'].includes(stage))throw Error('Loại khóa đơn không hợp lệ.');
   await requireMenu(stage==='DONG_HANG'?'orders.pack':'orders.ship');needRole(user,stage==='DONG_HANG'?'PACKER':'SHIPPER');
   if(stage==='DONG_HANG'&&o.status!==STATUS.PACK)throw Error('Đơn không chờ đóng hàng.');
   if(stage==='VAN_DON'&&![STATUS.SHIP,STATUS.MOVING].includes(o.status))throw Error('Đơn không chờ vận đơn.');
   const expires=now()+6*3600;
   const result=await env.DB.prepare('INSERT INTO order_locks(order_id,user_id,stage,expires_at) VALUES(?,?,?,?) ON CONFLICT(order_id) DO UPDATE SET user_id=excluded.user_id,stage=excluded.stage,expires_at=excluded.expires_at,locked_at=CURRENT_TIMESTAMP WHERE order_locks.expires_at<? OR order_locks.user_id=?')
    .bind(id,user.id,stage,expires,now(),user.id).run();
   if(result.meta.changes!==1)throw Object.assign(new Error('Đơn đang được người khác xử lý. Vui lòng thử lại sau.'),{status:409});
   return json({ok:true,expiresAt:expires});
  }
  if(method==='DELETE'){
   await env.DB.prepare('DELETE FROM order_locks WHERE order_id=? AND user_id=?').bind(id,user.id).run();
   return json({ok:true});
  }
 }
 // ---- Drive video inbox (packing): videos uploaded with the Google Drive app, not yet attached ----
 if(method==='GET'&&(path==='/api/drive-inbox'||path==='/api/drive-inbox/thumb')){
  await requireMenu('orders.pack');needRole(user,'PACKER');
  const userToken=userGoogleToken(req.headers.get('x-google-token'));
  if(path==='/api/drive-inbox/thumb')return inboxThumb(env,'pack',clean(url.searchParams.get('id')),{userToken});
  return json(await listInbox(env,'pack',{pageToken:clean(url.searchParams.get('pageToken')).slice(0,500),userToken}));
 }
 if(method==='POST'&&path==='/api/uploads'){
  const b=await requestJSON(req);await requireMenu(b.stage==='GIAO_HANG'?'orders.ship':'orders.pack');const order=await orderById(env,b.orderId);
  if(order.status!==(b.stage==='GIAO_HANG'?STATUS.SHIP:STATUS.PACK)||!hasRole(user,b.stage==='GIAO_HANG'?'SHIPPER':'PACKER'))throw Object.assign(new Error('Không có quyền tải lên đơn này.'),{status:403});
  await assertOrderLock(env,user,order.id,b.stage==='GIAO_HANG'?'VAN_DON':'DONG_HANG');
  const size=Number(b.size),name=clean(b.filename),type=clean(b.contentType);
  validateUpload({stage:b.stage,filename:name,contentType:type,size});
  const id=uid(),key=filePath(order.id,b.stage,name),multipart=b.stage==='VIDEO_DONG_HANG';
  let session=null;
  // The native app uploader sends R2 parts in the background (screen off), so it asks for R2 explicitly.
  if(multipart&&b.transport!=='r2'&&directDriveEnabled(env)){
   // Google problems (expired token, missing folder access, quota) must never block packing:
   // fall back to the R2 multipart path and leave a trace for the admin.
   try{
    const token=await googleAccessToken(env);
    session=await createDirectVideoSession(token,{uploadId:id,orderId:order.id,filename:name,contentType:type,bytes:size,origin:sessionOrigin(req,url)});
   }catch(e){
    console.error('VIDEO_DIRECT_DRIVE fallback to R2:',String(e?.message||e).slice(0,300));
    await audit(env,user,'VIDEO_DRIVE_FALLBACK',order.id,String(e?.message||e).replace(/ya29\.[\w.-]+/g,'[REDACTED]').slice(0,300)).catch(()=>{});
   }
  }
  if(session){
   await env.DB.prepare('INSERT INTO uploads(id,order_id,user_id,stage,object_key,filename,content_type,bytes,upload_id,chunk_size,drive_session_url,drive_folder_url) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(id,order.id,user.id,b.stage,'drive:'+key,name,type,size,null,DIRECT_DRIVE_CHUNK,session.sessionUrl,session.folderUrl).run();
   return json({id,transport:'drive',sessionUrl:session.sessionUrl,chunkSize:DIRECT_DRIVE_CHUNK},201);
  }
  const upload=multipart?await env.MEDIA.createMultipartUpload(key,{httpMetadata:{contentType:type}}):null;
  try{
   await env.DB.prepare('INSERT INTO uploads(id,order_id,user_id,stage,object_key,filename,content_type,bytes,upload_id,chunk_size) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .bind(id,order.id,user.id,b.stage,key,name,type,size,upload?.uploadId||null,multipart?CHUNK_BYTES:size).run();
  }catch(e){if(upload)await upload.abort();throw e;}
  return json({id,chunkSize:multipart?CHUNK_BYTES:size,multipart},201);
 }
 const uMatch=path.match(/^\/api\/uploads\/([a-f0-9-]+)(?:\/(parts\/(\d+)|complete|file|restart-drive))?$/);
 if(uMatch){
  const id=uMatch[1],action=uMatch[2]||'',u=await pendingUpload(env,id),o=await orderById(env,u.order_id);
  const isFile=action==='file';
  if(isFile){
   await requireAnyMenu(['orders.overview','orders.pack','orders.ship']);if(user.role!=='VIEW')needRole(user,'PACKER','SHIPPER');
   if(method!=='GET')return fail('Không hỗ trợ.',405);
   if(u.status!=='COMPLETE')return fail('Tệp chưa sẵn sàng.',404);
   const object=await env.MEDIA.get(u.object_key);
   if(!object){
    // After verified move the Drive copy is authoritative; never pretend an R2 download succeeded.
    if(u.drive_file_id&&u.r2_deleted_at)
     return json({error:'Tệp đã được chuyển sang Google Drive. Mở liên kết Drive để xem hoặc tải xuống.',driveUrl:'https://drive.google.com/file/d/'+encodeURIComponent(u.drive_file_id)+'/view'},409);
    return fail('Không tìm thấy tệp trên R2. Cần quản trị kiểm tra đồng bộ.',404);
   }
   return new Response(object.body,{headers:{'content-type':u.content_type,'content-disposition':'attachment; filename="download"','cache-control':'private, no-store'}});
  }
  await requireMenu(u.stage==='GIAO_HANG'?'orders.ship':'orders.pack');mustStageAccess(user,u,o);
  await assertOrderLock(env,user,o.id,u.stage==='GIAO_HANG'?'VAN_DON':'DONG_HANG');
  if(method==='GET'&&!action){
   const rows=await env.DB.prepare('SELECT part_number,etag,bytes FROM upload_parts WHERE upload_id=? ORDER BY part_number').bind(id).all();
   if(isDirectDrive(u))return json({id,status:u.status,bytes:u.bytes,chunkSize:u.chunk_size,transport:'drive',sessionUrl:u.status==='UPLOADING'?u.drive_session_url:null,parts:[]});
   return json({id,status:u.status,bytes:u.bytes,chunkSize:u.chunk_size,parts:rows.results||[]});
  }
  if(method==='DELETE'&&!action){
   // Packers may discard a video they picked (pre-upload) as long as the order is not saved yet.
   if(u.user_id!==user.id)return fail('Chỉ người tải lên mới được hủy tệp này.',403);
   if(u.upload_id&&u.status==='UPLOADING')await env.MEDIA.resumeMultipartUpload(u.object_key,u.upload_id).abort().catch(()=>{});
   if(!isDirectDrive(u))await env.MEDIA.delete(u.object_key).catch(()=>{});
   if(isDirectDrive(u)&&u.drive_file_id&&directDriveEnabled(env)){
    try{const token=await googleAccessToken(env);
     await fetch('https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(u.drive_file_id)+'?supportsAllDrives=true',{method:'PATCH',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({trashed:true})});
    }catch{}
   }
   await env.DB.batch([env.DB.prepare('DELETE FROM upload_parts WHERE upload_id=?').bind(id),env.DB.prepare("DELETE FROM drive_links WHERE module='pack' AND ref_id=?").bind(id),env.DB.prepare('DELETE FROM uploads WHERE id=? AND user_id=?').bind(id,user.id)]);
   await audit(env,user,'UPLOAD_CANCELLED',u.order_id,u.filename);
   return json({ok:true});
  }
  if(u.status!=='UPLOADING')throw Error('Phiên tải đã được hoàn tất hoặc hủy.');
  if(method==='POST'&&action==='restart-drive'){
   if(!isDirectDrive(u))return fail('Chỉ khởi tạo lại phiên tải Drive.',409);
   const previous=await probeDriveSession(u.drive_session_url,u.bytes);
   if(!previous.expired)return fail('Phiên Drive còn hiệu lực hoặc đã hoàn tất. Tiếp tục phiên hiện tại.',409);
   const token=await googleAccessToken(env);
   const session=await createDirectVideoSession(token,{uploadId:id,orderId:u.order_id,filename:u.filename,contentType:u.content_type,bytes:u.bytes,origin:sessionOrigin(req,url)});
   const changed=await env.DB.prepare("UPDATE uploads SET drive_session_url=?,drive_folder_url=?,drive_offset=0 WHERE id=? AND status='UPLOADING' AND drive_session_url=?")
    .bind(session.sessionUrl,session.folderUrl,id,u.drive_session_url).run();
   if(changed.meta?.changes!==1)return fail('Phiên tải vừa thay đổi. Vui lòng thử lại.',409);
   await audit(env,user,'UPLOAD_VIDEO_DRIVE_RESTART',u.order_id,id);
   return json({id,transport:'drive',sessionUrl:session.sessionUrl,chunkSize:DIRECT_DRIVE_CHUNK});
  }
  if(method==='PUT'&&!action){
   if(u.upload_id)throw Error('Video cần tải theo từng phần.');
   if(req.headers.has('content-length')&&Number(req.headers.get('content-length'))!==u.bytes)throw Error('Dung lượng ảnh không khớp.');
   const written=await env.MEDIA.put(u.object_key,req.body,{httpMetadata:{contentType:u.content_type}});
   if(!written||written.size!==u.bytes)throw Error('R2 chưa ghi đủ dữ liệu ảnh.');
   await env.DB.prepare("UPDATE uploads SET status='COMPLETE',completed_at=CURRENT_TIMESTAMP WHERE id=?").bind(id).run();
   await audit(env,user,'UPLOAD_IMAGE',u.order_id,u.object_key);return json({ok:true});
  }
  if(method==='PUT'&&action.startsWith('parts/')){
   if(!u.upload_id)throw Error('Ảnh không dùng multipart.');
   const number=Number(uMatch[3]),bounds=partBounds(u.bytes,number,u.chunk_size);
   if(req.headers.has('content-length')&&Number(req.headers.get('content-length'))!==bounds.size)throw Error('Dung lượng phần video không khớp.');
   const mp=env.MEDIA.resumeMultipartUpload(u.object_key,u.upload_id);
   const part=await mp.uploadPart(number,req.body);
   await env.DB.prepare('INSERT INTO upload_parts(upload_id,part_number,etag,bytes) VALUES(?,?,?,?) ON CONFLICT(upload_id,part_number) DO UPDATE SET etag=excluded.etag,bytes=excluded.bytes')
    .bind(id,number,part.etag,bounds.size).run();
   return json({partNumber:number,etag:part.etag});
  }
  if(method==='POST'&&action==='complete'&&isDirectDrive(u)){
   const b=await requestJSON(req).catch(()=>({}));
   const probe=await probeDriveSession(u.drive_session_url,u.bytes);
   if(probe.expired)throw Object.assign(new Error('Phiên tải Drive đã hết hạn. Vui lòng chọn lại video để tải lại.'),{status:410});
   if(!probe.done)throw Error('Google Drive mới nhận '+Math.floor(100*probe.offset/u.bytes)+'% video. Vui lòng tiếp tục tải.');
   const fileId=probe.fileId||clean(b.fileId);
   if(!/^[A-Za-z0-9_-]{10,}$/.test(fileId))throw Error('Google Drive chưa trả mã tệp.');
   // Independently re-read the Drive file: size, folder, mime type and QBOOK upload ID.
   const token=await googleAccessToken(env);
   await checkDriveCopy({...u,status:'COMPLETE',drive_file_id:fileId},token);
   // No R2 object exists for direct uploads: mark R2 as cleared so the cron sync skips it
   // and file downloads point to Drive.
   await env.DB.prepare("UPDATE uploads SET status='COMPLETE',completed_at=CURRENT_TIMESTAMP,drive_file_id=?,drive_offset=bytes,drive_session_url=NULL,drive_completed_at=CURRENT_TIMESTAMP,drive_verified_at=CURRENT_TIMESTAMP,r2_deleted_at=CURRENT_TIMESTAMP WHERE id=? AND status='UPLOADING'")
    .bind(fileId,id).run();
   if(u.drive_folder_url)await env.DB.prepare('UPDATE orders SET video_folder_url=? WHERE id=?').bind(u.drive_folder_url,u.order_id).run();
   await audit(env,user,'UPLOAD_VIDEO_DRIVE',u.order_id,fileId);return json({ok:true,fileId,size:u.bytes});
  }
  if(method==='POST'&&action==='complete'){
   if(!u.upload_id)throw Error('Ảnh đã được xác nhận ngay khi tải.');
   const r=await env.DB.prepare('SELECT part_number,etag,bytes FROM upload_parts WHERE upload_id=? ORDER BY part_number').bind(id).all();
   const parts=r.results||[],n=partsCount(u.bytes,u.chunk_size);
   if(parts.length!==n||parts.some((p,i)=>p.part_number!==i+1||p.bytes!==partBounds(u.bytes,i+1,u.chunk_size).size))throw Error('Video chưa tải đủ từng phần.');
   const mp=env.MEDIA.resumeMultipartUpload(u.object_key,u.upload_id);
   const object=await mp.complete(parts.map(p=>({partNumber:p.part_number,etag:p.etag})));
   if(object.size!==u.bytes)throw Error('R2 trả về video thiếu dung lượng.');
   await env.DB.prepare("UPDATE uploads SET status='COMPLETE',completed_at=CURRENT_TIMESTAMP WHERE id=?").bind(id).run();
   await audit(env,user,'UPLOAD_VIDEO',u.order_id,u.object_key);return json({ok:true,size:object.size});
  }
 }
 const pMatch=path.match(/^\/api\/orders\/([A-Za-z0-9_-]+)\/pack$/);
 if(method==='POST'&&pMatch){
   await requireMenu('orders.pack');needRole(user,'PACKER');const id=pMatch[1],o=await orderById(env,id),b=await requestJSON(req);
  if(o.status!==STATUS.PACK)throw Error('Đơn đã đóng hoặc không còn ở trạng thái chờ.');
  await assertOrderLock(env,user,id,'DONG_HANG');
  const helpers=Array.isArray(b.nguoiDongCung)?b.nguoiDongCung.map(clean).filter(Boolean):[];
  if(helpers.length>100)throw Error('Số lượng người đóng cùng vượt giới hạn.');
  const boxes=Number(b.boxes);
  if(!Number.isSafeInteger(boxes)||boxes<0)throw Error('Số thùng không hợp lệ.');
  // Videos picked from the Drive inbox are attached in the same request that closes the order.
  const picks=[...new Set((Array.isArray(b.driveVideoIds)?b.driveVideoIds:[]).map(clean).filter(Boolean))];
  if(picks.length>20)throw Error('Chọn tối đa 20 video Drive cho một đơn.');
  const pickedIds=[];
  if(picks.length){
   const token=await driveToken(env,userGoogleToken(b.googleAccessToken)),files=[];
   for(const fileId of picks)files.push(await inboxFile(env,'pack',fileId,{token}));
   const stmts=[];
   for(const f of files){
    const upId=uid();pickedIds.push(upId);
    stmts.push(env.DB.prepare("INSERT INTO drive_links(file_id,module,ref_id,field,actor_id) VALUES(?,'pack',?,'VIDEO_DONG_HANG',?)").bind(f.id,upId,user.id));
    stmts.push(env.DB.prepare("INSERT INTO uploads(id,order_id,user_id,stage,object_key,filename,content_type,bytes,upload_id,chunk_size,status,completed_at,drive_file_id,drive_folder_url,drive_completed_at,drive_verified_at,r2_deleted_at) VALUES(?,?,?,'VIDEO_DONG_HANG',?,?,?,?,NULL,?,'COMPLETE',CURRENT_TIMESTAMP,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)")
     .bind(upId,id,user.id,'drivepick:'+f.id,f.name.slice(0,250)||f.id,f.mimeType,f.size,f.size,f.id,'https://drive.google.com/drive/folders/'+inboxFolder(env,'pack')));
   }
   try{await env.DB.batch(stmts);}
   catch(e){
    if(/UNIQUE|PRIMARY KEY|constraint/i.test(String(e?.message||e)))throw Object.assign(new Error('Có video vừa được gắn vào đơn khác. Tải lại danh sách video Drive và chọn lại.'),{status:409});
    throw e;
   }
  }
  const undoPicks=async()=>{if(!pickedIds.length)return;const ph=pickedIds.map(()=>'?').join(',');
   await env.DB.batch([env.DB.prepare("DELETE FROM drive_links WHERE module='pack' AND ref_id IN ("+ph+")").bind(...pickedIds),env.DB.prepare('DELETE FROM uploads WHERE id IN ('+ph+')').bind(...pickedIds)]).catch(()=>{});};
  try{
  await checkUploads(env,id,['ANH_HOA_DON','VIDEO_DONG_HANG','HANG_HOA']);
  // Re-pack: every stage that was sent back needs at least one NEW file.
  let redo=[];try{redo=JSON.parse(o.repack_stages||'[]');}catch{}
  if(Array.isArray(redo)&&redo.length){
   const fresh=await env.DB.prepare("SELECT DISTINCT stage FROM uploads WHERE order_id=? AND status='COMPLETE' AND created_at>=?").bind(id,o.repack_requested_at||'').all();
   const have=new Set((fresh.results||[]).map(x=>x.stage)),labels={ANH_HOA_DON:'ảnh hóa đơn',VIDEO_DONG_HANG:'video đóng hàng',HANG_HOA:'ảnh hàng hóa'};
   const missing=redo.filter(x=>!have.has(x));
   if(missing.length)throw Error('Đơn đóng lại cần tải mới: '+missing.map(x=>labels[x]||x).join(', ')+'.');
  }
  const result=await env.DB.prepare("UPDATE orders SET status=?,boxes=?,packing_helpers=?,packing_note=?,packed_by=?,packed_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP,repack_stages='',local_dirty=CASE WHEN source_system='GOOGLE_SHEETS' THEN 1 ELSE local_dirty END WHERE id=? AND status=?")
   .bind(STATUS.SHIP,boxes,JSON.stringify(helpers),clean(b.note),user.id,id,STATUS.PACK).run();
  if(!result.meta.changes)throw Error('Đơn đã được người khác xử lý.');
  }catch(e){await undoPicks();throw e;}
  await env.DB.prepare('DELETE FROM order_locks WHERE order_id=? AND user_id=?').bind(id,user.id).run();
  if(picks.length)await audit(env,user,'PACK_DRIVE_VIDEO',id,JSON.stringify(picks)).catch(()=>{});
  await audit(env,user,'PACK',id);return json({ok:true,status:STATUS.SHIP,driveVideos:picks.length});
 }
 // ---- Re-pack: a packed order (wrong items, bad video/photos) goes back to the warehouse ----
 const repackMatch=path.match(/^\/api\/orders\/([A-Za-z0-9_-]+)\/repack$/);
 if(method==='POST'&&repackMatch){
  const id=repackMatch[1],o=await orderById(env,id),b=await requestJSON(req);
  const isOwnerSale=hasRole(user,'SALE')&&(o.created_by===user.id||(o.sale_name&&o.sale_name===user.name));
  if(!(hasRole(user,'ADMIN')||hasRole(user,'PACKER')||isOwnerSale))
   throw Object.assign(new Error('Chỉ Sale của đơn, kho đóng hàng hoặc quản trị được yêu cầu đóng lại.'),{status:403});
  if(o.status!==STATUS.SHIP)throw Object.assign(new Error('Chỉ yêu cầu đóng lại khi đơn đang Chờ vận đơn (chưa giao).'),{status:409});
  const stages=[...new Set((Array.isArray(b.stages)?b.stages:[]).map(clean))];
  if(!stages.length||stages.some(x=>!['ANH_HOA_DON','VIDEO_DONG_HANG','HANG_HOA'].includes(x)))throw Error('Chọn phần cần làm lại: video, ảnh hàng hóa hoặc ảnh hóa đơn.');
  const reason=clean(b.reason).slice(0,500);
  if(reason.length<3)throw Error('Nhập lý do đóng lại để kho biết cần sửa gì.');
  const lock=await env.DB.prepare('SELECT user_id,expires_at FROM order_locks WHERE order_id=?').bind(id).first();
  if(lock&&lock.expires_at>now()&&lock.user_id!==user.id)throw Object.assign(new Error('Đơn đang được người khác mở để vận đơn. Thử lại sau ít phút.'),{status:409});
  const ph=stages.map(()=>'?').join(',');
  const results=await env.DB.batch([
   env.DB.prepare("UPDATE orders SET status=?,repack_reason=?,repack_stages=?,repack_requested_at=CURRENT_TIMESTAMP,repack_requested_by=?,repack_count=repack_count+1,updated_at=CURRENT_TIMESTAMP,local_dirty=CASE WHEN source_system='GOOGLE_SHEETS' THEN 1 ELSE local_dirty END WHERE id=? AND status=?")
    .bind(STATUS.PACK,reason,JSON.stringify(stages),user.id,id,STATUS.SHIP),
   // Old files are kept (history, Drive copy) but no longer count as this order's evidence.
   env.DB.prepare("UPDATE uploads SET status='SUPERSEDED' WHERE order_id=? AND status='COMPLETE' AND stage IN ("+ph+")").bind(id,...stages),
   env.DB.prepare('DELETE FROM order_locks WHERE order_id=?').bind(id)
  ]);
  if(results[0].meta.changes!==1)throw Object.assign(new Error('Trạng thái đơn vừa thay đổi; tải lại danh sách.'),{status:409});
  await audit(env,user,'REPACK_REQUEST',id,JSON.stringify({stages,reason,replacedFiles:results[1].meta.changes}));
  return json({ok:true,status:STATUS.PACK,stages,replacedFiles:results[1].meta.changes});
 }
 if(method==='POST'&&path==='/api/shipments'){
   await requireMenu('orders.ship');needRole(user,'SHIPPER');const b=await requestJSON(req),ids=[...new Set((b.orderIds||[]).map(String))];
  if(!ids.length||ids.length>100)throw Error('Chọn từ 1 đến 100 đơn.');
  const orders=await env.DB.prepare('SELECT id,status,group_id FROM orders WHERE id IN ('+ids.map(()=>'?').join(',')+')').bind(...ids).all();
  if(orders.results.length!==ids.length||orders.results.some(x=>x.status!==STATUS.SHIP))throw Error('Chỉ được bàn giao các đơn Chờ vận đơn.');
  const groupIds=[...new Set(orders.results.map(o=>o.group_id).filter(Boolean))];
  if(groupIds.length>1)throw Error('Các đơn đang nằm ở nhiều nhóm khác nhau.');
  for(const id of ids){await assertOrderLock(env,user,id,'VAN_DON');await checkUploads(env,id,['GIAO_HANG']);}
  const form=validateShippingForm({loaiShip:b.loaiShip,sdtShip:b.sdtShip,tenShip:b.tenShip,
   tienShip:b.tienShip,hangNang:b.hangNang,phiBen:b.phiBen,phuPhi:b.phuPhi});
  const target=STATUS.DONE; // Saving the shipment completes the order.
  const groupId=groupIds[0]||('VD_'+new Date().toISOString().replace(/[-:TZ.]/g,'').slice(0,14)+'_'+uid().slice(0,4));
  const stmts=[];
  if(!groupIds.length)stmts.push(env.DB.prepare('INSERT INTO shipping_groups(id,created_by) VALUES(?,?)').bind(groupId,user.id));
  for(const id of ids)stmts.push(env.DB.prepare("UPDATE orders SET status=?,group_id=?,shipping_type=?,shipping_phone=?,shipping_person=?,shipping_fee=?,heavy_fee=?,terminal_fee=?,extra_fee=?,total_fee=?,shipping_note=?,shipped_by=?,shipped_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP,local_dirty=CASE WHEN source_system='GOOGLE_SHEETS' THEN 1 ELSE local_dirty END WHERE id=? AND status=?")
    .bind(target,groupId,form.loaiShip,form.sdtShip,form.tenShip,form.tienShip,form.hangNang,form.phiBen,form.phuPhi,form.tongTien,clean(b.note),user.id,id,STATUS.SHIP));
  const updates=await env.DB.batch(stmts);
  if(updates.slice(groupIds.length?0:1).some(result=>result.meta.changes!==1))throw Error('Trạng thái đơn thay đổi khi lưu; cần đối chiếu.');
  for(const id of ids)await env.DB.prepare('DELETE FROM order_locks WHERE order_id=? AND user_id=?').bind(id,user.id).run();
  await audit(env,user,'SHIP_GROUP','',JSON.stringify({groupId,ids,total:form.tongTien}));
  return json({ok:true,groupId,status:target,total:form.tongTien});
 }
 return fail('Không tìm thấy chức năng.',404);
}
export default {
 async fetch(request,env){
  const url=new URL(request.url);
  if(!url.pathname.startsWith('/api/'))return env.ASSETS.fetch(request);
  try{
   if(!env.DB||!env.MEDIA)return fail('Chưa gắn D1 và R2 cho Worker.',503);
   return await handle(request,env);
  }catch(e){return fail(e.message||'Lỗi hệ thống.',e.status||400);}
 }
};
