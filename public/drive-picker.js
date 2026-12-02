// Pick videos that staff uploaded with the Google Drive app (it keeps uploading with the phone locked).
// Shared by Đóng hàng and Media. The server lists only videos that are not attached anywhere yet.
const CSS=`
.qdp{border:0;border-radius:14px;padding:0;width:min(720px,calc(100vw - 24px));max-height:min(86dvh,760px);color:#17223b;box-shadow:0 20px 60px #0f172a40}
.qdp::backdrop{background:#0f172a73}
.qdp-wrap{display:flex;flex-direction:column;max-height:min(86dvh,760px)}
.qdp-head{display:flex;align-items:center;gap:12px;padding:14px 16px;border-bottom:1px solid #dce4f0}
.qdp-head h2{margin:0;font-size:17px;flex:1}
.qdp-x{border:0;background:none;font-size:22px;line-height:1;cursor:pointer;color:#5b6b84;min-width:40px;min-height:40px;border-radius:8px}
.qdp-x:hover{background:#eef4ff}
.qdp-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;padding:10px 16px;font-size:13px;color:#5b6b84}
.qdp-bar label{display:flex;align-items:center;gap:8px;font-weight:600;color:#17223b;cursor:pointer;margin:0}
.qdp-bar input{width:18px;height:18px;margin:0}
.qdp-bar a,.qdp-bar button{font:inherit;color:#1d4ed8;background:none;border:0;padding:0;cursor:pointer;text-decoration:underline}
.qdp-list{overflow:auto;padding:4px 16px 12px;flex:1;min-height:120px}
.qdp-row{display:grid;grid-template-columns:24px 96px minmax(0,1fr);gap:12px;align-items:center;padding:10px;border:1px solid #dce4f0;border-radius:12px;margin:8px 0;cursor:pointer;background:#fff}
.qdp-row:hover{border-color:#93b4ef}
.qdp-row:has(input:checked){border-color:#2563eb;background:#f3f7ff;box-shadow:inset 0 0 0 1px #2563eb}
.qdp-row input{width:20px;height:20px;margin:0}
.qdp-thumb{width:96px;height:64px;border-radius:8px;background:#e8eef7 center/cover no-repeat;display:grid;place-items:center;color:#7a8aa3;font-size:20px;position:relative;overflow:hidden}
.qdp-thumb img{width:100%;height:100%;object-fit:cover;display:block}
.qdp-dur{position:absolute;right:4px;bottom:4px;background:#0f172acc;color:#fff;font-size:11px;font-weight:600;border-radius:4px;padding:1px 5px;font-variant-numeric:tabular-nums}
.qdp-name{font-weight:600;font-size:14px;overflow-wrap:anywhere}
.qdp-meta{font-size:12.5px;color:#5b6b84;margin-top:3px}
.qdp-empty,.qdp-error{padding:28px 12px;text-align:center;color:#5b6b84;font-size:14px;line-height:1.5}
.qdp-error{color:#b42318}
.qdp-empty p{margin:0 0 8px}
.qdp-empty .qdp-error{padding:4px 0 0}
.qdp-empty .qdp-ok{font:inherit;font-weight:600;min-height:44px;border-radius:8px;padding:10px 18px;cursor:pointer;margin-top:6px}
.qdp-foot{display:flex;align-items:center;gap:10px;justify-content:flex-end;padding:12px 16px;border-top:1px solid #dce4f0}
.qdp-foot .qdp-count{margin-right:auto;font-size:13px;color:#5b6b84}
.qdp-foot button{font:inherit;font-size:14px;font-weight:600;min-height:42px;border-radius:8px;padding:9px 16px;cursor:pointer}
.qdp-cancel{background:#fff;border:1px solid #bcd0f2;color:#1d4ed8}
.qdp-ok{background:#2563eb;border:1px solid #2563eb;color:#fff}
.qdp-ok:disabled{opacity:.45;cursor:not-allowed}
@media(max-width:640px){
 .qdp{width:100vw;max-width:100vw;max-height:100dvh;height:100dvh;border-radius:0;margin:0}
 .qdp-wrap{max-height:100dvh;height:100dvh}
 .qdp-row{grid-template-columns:22px 80px minmax(0,1fr);gap:10px;padding:8px}
 .qdp-thumb{width:80px;height:56px}
 .qdp-foot{padding-bottom:max(12px,env(safe-area-inset-bottom))}
 .qdp-foot button{flex:1}
 .qdp-foot .qdp-count{display:none}
}`;

export function formatDuration(ms){
 const s=Math.round(Number(ms||0)/1000);if(!s)return '';
 const h=Math.floor(s/3600),m=Math.floor(s%3600/60),r=s%60;
 return (h?h+':'+String(m).padStart(2,'0'):m)+':'+String(r).padStart(2,'0');
}
export function formatUploaded(iso){
 const d=new Date(iso||'');if(Number.isNaN(d.getTime()))return '';
 return d.toLocaleString('vi-VN',{hour:'2-digit',minute:'2-digit',day:'2-digit',month:'2-digit',timeZone:'Asia/Ho_Chi_Minh'});
}
// "Video của tôi" = uploaded by the same Google account the staff member signed in with.
export function visibleFiles(files,{mineOnly,email,exclude=[]}){
 const me=String(email||'').toLowerCase(),skip=new Set(exclude);
 return files.filter(f=>!skip.has(f.id)&&(!mineOnly||!me||f.uploaderEmail===me));
}

// The signed-in person's own Google access (read-only Drive), used when the server has no working
// Google credential. Google only opens its window from a click, so this is called from a button.
let cachedToken={token:'',until:0};
export function cachedGoogleToken(){return Date.now()<cachedToken.until?cachedToken.token:'';}
export function requestGoogleToken(clientId,email=''){
 return new Promise((resolve,reject)=>{
  const oauth=window.google?.accounts?.oauth2;
  if(!oauth||!clientId)return reject(Error('Google chưa sẵn sàng. Tải lại trang bằng Chrome hoặc Safari.'));
  const client=oauth.initTokenClient({
   client_id:clientId,scope:'https://www.googleapis.com/auth/drive.readonly',login_hint:email||undefined,
   callback:r=>{
    if(r.error||!r.access_token)return reject(Error('Google chưa cấp quyền xem Drive.'));
    cachedToken={token:r.access_token,until:Date.now()+(Math.max(120,Number(r.expires_in)||3600)-60)*1000};
    resolve(r.access_token);
   },
   error_callback:e=>reject(Error('Không mở được cửa sổ Google ('+(e?.type||'đã đóng')+').'))
  });
  client.requestAccessToken({prompt:''});
 });
}

function node(tag,cls,text){const n=document.createElement(tag);if(cls)n.className=cls;if(text!=null)n.textContent=text;return n;}

/**
 * Opens the picker and resolves with the chosen files ([] when closed without choosing).
 * endpoint: '/api/drive-inbox' (Đóng hàng) or '/api/video/drive-inbox' (Media).
 */
export function openDrivePicker({endpoint,token,email='',googleClientId='',inApp=false,multiple=true,title='Chọn video từ Google Drive',confirmLabel='Gắn video',exclude=[]}){
 if(!document.getElementById('qdpStyle')){const st=node('style');st.id='qdpStyle';st.textContent=CSS;document.head.append(st);}
 return new Promise(resolve=>{
  const dialog=node('dialog','qdp');dialog.setAttribute('aria-label',title);
  const wrap=node('div','qdp-wrap'),head=node('div','qdp-head'),h=node('h2',null,title),x=node('button','qdp-x','×');
  x.type='button';x.setAttribute('aria-label','Đóng');head.append(h,x);
  const bar=node('div','qdp-bar'),mineLabel=node('label'),mine=node('input');mine.type='checkbox';mine.checked=!!email;
  mineLabel.append(mine,document.createTextNode('Chỉ video tôi tải lên'));
  const reload=node('button',null,'Tải lại danh sách');reload.type='button';
  const folder=node('a',null,'Mở thư mục Drive');folder.target='_blank';folder.rel='noopener';folder.hidden=true;
  bar.append(mineLabel,reload,folder);
  const list=node('div','qdp-list');list.setAttribute('aria-live','polite');
  const foot=node('div','qdp-foot'),countText=node('span','qdp-count'),more=node('button','qdp-cancel','Xem video cũ hơn'),cancel=node('button','qdp-cancel','Hủy'),ok=node('button','qdp-ok',confirmLabel);
  more.type=cancel.type=ok.type='button';more.hidden=true;ok.disabled=true;
  foot.append(countText,more,cancel,ok);wrap.append(head,bar,list,foot);dialog.append(wrap);document.body.append(dialog);

  let files=[],next=null,loading=false;const chosen=new Map(),urls=[],thumbQueue=[];let thumbRunning=0;
  const auth=()=>{const h={authorization:'Bearer '+(typeof token==='function'?token():token)},g=cachedGoogleToken();if(g)h['x-google-token']=g;return h;};
  const updateCount=()=>{
   ok.disabled=!chosen.size;
   ok.textContent=chosen.size>1?confirmLabel+' ('+chosen.size+')':confirmLabel;
   countText.textContent=chosen.size?'Đã chọn '+chosen.size+' video':'';
  };
  const pumpThumbs=()=>{
   while(thumbRunning<4&&thumbQueue.length){
    const [id,box]=thumbQueue.shift();thumbRunning++;
    fetch(endpoint+'/thumb?id='+encodeURIComponent(id),{headers:auth()})
     .then(r=>r.ok?r.blob():null).then(b=>{
      if(!b||!b.size||!dialog.isConnected)return;
      const u=URL.createObjectURL(b);urls.push(u);
      const img=node('img');img.alt='';img.src=u;box.querySelector('.qdp-icon')?.remove();box.prepend(img);
     }).catch(()=>{}).finally(()=>{thumbRunning--;pumpThumbs();});
   }
  };
  const render=()=>{
   list.replaceChildren();
   const shown=visibleFiles(files,{mineOnly:mine.checked,email,exclude});
   if(!shown.length&&!loading){
    const hidden=files.length&&mine.checked?' Có '+visibleFiles(files,{mineOnly:false,exclude}).length+' video của người khác: bỏ chọn “Chỉ video tôi tải lên” để xem.':'';
    list.append(node('div','qdp-empty','Chưa có video mới trong thư mục Drive. Tải video lên thư mục bằng app Google Drive, chờ tải xong rồi bấm “Tải lại danh sách”.'+hidden));
   }
   for(const f of shown){
    const row=node('label','qdp-row'),input=node('input');input.type=multiple?'checkbox':'radio';input.name='qdpPick';input.checked=chosen.has(f.id);
    input.addEventListener('change',()=>{
     if(!multiple)chosen.clear();
     if(input.checked)chosen.set(f.id,f);else chosen.delete(f.id);
     if(!multiple)render();updateCount();
    });
    const thumb=node('div','qdp-thumb');thumb.append(node('span','qdp-icon','▶'));
    const dur=formatDuration(f.durationMs);if(dur)thumb.append(node('span','qdp-dur',dur));
    if(f.hasThumb){thumbQueue.push([f.id,thumb]);}
    const info=node('div');info.append(node('div','qdp-name',f.name));
    const meta=['Tải lên '+formatUploaded(f.createdTime),(f.size/1048576).toFixed(1)+' MB',f.uploaderName||f.uploaderEmail].filter(Boolean).join(' · ');
    info.append(node('div','qdp-meta',meta));
    row.append(input,thumb,info);list.append(row);
   }
   if(loading)list.append(node('div','qdp-empty','Đang tải danh sách video…'));
   more.hidden=!next||loading;
   pumpThumbs();
  };
  const load=async(append)=>{
   if(loading)return;loading=true;render();
   try{
    const r=await fetch(endpoint+(append&&next?'?pageToken='+encodeURIComponent(next):''),{headers:auth()});
    let data={};try{data=await r.json();}catch{}
    if(r.status===424){loading=false;askGoogle(data.error);return;}
    if(!r.ok)throw Error(data.error||'Máy chủ lỗi '+r.status);
    files=append?[...files,...(data.files||[]).filter(f=>!files.some(o=>o.id===f.id))]:(data.files||[]);
    next=data.nextPageToken||null;
    if(data.folderUrl){folder.href=data.folderUrl;folder.hidden=false;}
    loading=false;render();
   }catch(e){
    loading=false;list.replaceChildren(node('div','qdp-error','Chưa tải được video từ Drive: '+e.message));more.hidden=true;
   }
  };
  // Server cannot read Drive by itself: let the person allow read-only access with their Google account.
  const askGoogle=message=>{
   list.replaceChildren();more.hidden=true;
   const box=node('div','qdp-empty');
   box.append(node('p',null,message||'Cần cho phép QBooks xem Google Drive bằng tài khoản Google của bạn.'));
   if(inApp){box.append(node('p',null,'Ứng dụng điện thoại không mở được cửa sổ Google. Mở QBooks bằng Chrome hoặc Safari để chọn video từ Drive.'));list.append(box);return;}
   box.append(node('p',null,'Chỉ cần làm một lần trong mỗi phiên. QBooks chỉ xem, không sửa hay xóa tệp.'));
   const allow=node('button','qdp-ok','Cho phép truy cập Google Drive');allow.type='button';
   allow.addEventListener('click',()=>{
    allow.disabled=true;
    requestGoogleToken(googleClientId,email).then(()=>load(false)).catch(e=>{allow.disabled=false;box.querySelector('.qdp-error')?.remove();box.append(node('p','qdp-error',e.message));});
   });
   box.append(allow);list.append(box);
  };
  const close=result=>{
   for(const u of urls)URL.revokeObjectURL(u);
   thumbQueue.length=0;
   if(dialog.open)dialog.close();dialog.remove();resolve(result);
  };
  mine.addEventListener('change',render);
  reload.addEventListener('click',()=>{chosen.clear();updateCount();load(false);});
  more.addEventListener('click',()=>load(true));
  x.addEventListener('click',()=>close([]));cancel.addEventListener('click',()=>close([]));
  ok.addEventListener('click',()=>close([...chosen.values()]));
  dialog.addEventListener('cancel',e=>{e.preventDefault();close([]);});
  if(typeof dialog.showModal==='function')dialog.showModal();else dialog.setAttribute('open','');
  load(false);
 });
}
