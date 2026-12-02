// Runs before the page renders: /dong-hang and /media are the same app opened at one module,
// each with its own name and icon when added to the home screen.
(function(){
 var p=location.pathname.replace(/\/+$/,'');
 var entry=p==='/dong-hang'?{module:'orders',slug:'dong-hang',name:'QBooks Đóng hàng',short:'Đóng hàng',icon:'pack',color:'#0f766e'}:
  p==='/media'?{module:'media',slug:'media',name:'QBooks Media',short:'QBooks Media',icon:'media',color:'#6d28d9'}:null;
 window.QBOOKS_ENTRY=entry;
 if(!entry)return;
 var set=function(sel,attr,value){var n=document.querySelector(sel);if(n)n.setAttribute(attr,value);};
 set('link[rel="manifest"]','href','/manifest-'+entry.slug+'.webmanifest');
 set('link[rel="apple-touch-icon"]','href','/icons/'+entry.icon+'-180.png');
 set('meta[name="apple-mobile-web-app-title"]','content',entry.short);
 set('meta[name="theme-color"]','content',entry.color);
 document.title=entry.name;
 document.documentElement.setAttribute('data-entry',entry.slug);
})();
