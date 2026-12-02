/* Jax Vendor Events · apply button automation (Nov 24 2026).
   The Apply button on a listing should land a vendor on our own one-form application whenever that
   market has an open program, and stay the organizer's own link when it doesn't. Nobody should have
   to edit a listing by hand for that: this reads the public program view once and keeps every
   [data-apply-event] button in step as the listings re-render (filters, saved, deadlines) and as the
   detail sheet opens. No program view, no database, no JavaScript: the existing links are untouched. */
(function(){
  'use strict';
  var MB=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  var ins=window.JVE_APPLY={ready:false,count:0,open:{}};
  var asked=false,pending=null,loadedAt=0,chan=null,reload=null;

  function today(){var d=new Date();return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');}
  function day(v){return v?String(v).slice(0,10):'';}
  function nice(v){var m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(day(v));return m?MB[+m[2]-1]+' '+(+m[3]):'';}
  function formHref(id){return location.pathname.replace(/[^/]*$/,'')+'apply.html?e='+encodeURIComponent(id);}
  function client(){
    var A=window.JVE_AUTH;
    if(A&&A.sb)return A.sb;
    var C=window.JVE_SB;
    if(window.supabase&&C&&C.url&&C.key){
      try{return window.supabase.createClient(C.url,C.key,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}});}catch(e){}
    }
    return null;
  }
  /* a program counts as open when the organizer left it open and its dates cover today */
  function openNow(row){
    var t=today();
    if(!row||row.is_open===false)return false;
    if(row.opens_on&&day(row.opens_on)>t)return false;
    if(row.closes_on&&day(row.closes_on)<t)return false;
    return true;
  }
  function refresh(){
    if(asked)return Promise.resolve(ins.open);
    asked=true;
    var sb=client();
    if(!sb||typeof sb.from!=='function')return Promise.resolve(null);
    var q;
    try{q=sb.from('market_programs_public').select('event_id,is_open,opens_on,closes_on').eq('is_open',true);}
    catch(e){asked=false;return Promise.resolve(null);}
    return Promise.resolve(q).then(function(res){
      if(!res||res.error||!Array.isArray(res.data)){asked=false;return null;}  /* no tables, offline: leave the buttons alone */
      ins.open={};                                   /* a program that closed since the last read must go */
      res.data.forEach(function(row){
        if(!openNow(row))return;
        var prev=ins.open[row.event_id];
        if(prev&&prev.closes_on&&row.closes_on&&day(prev.closes_on)>=day(row.closes_on))return;
        ins.open[row.event_id]={closes_on:row.closes_on?day(row.closes_on):null};
      });
      ins.count=Object.keys(ins.open).length;ins.ready=true;loadedAt=Date.now();live();decorate();announce();
      return ins.open;
    }).catch(function(){asked=false;return null;});
  }

  /* app.js draws the "Applications open" chip and filter from this same map, so announce every read:
     the listing and the buttons can never disagree, including after the tab-focus re-check */
  function announce(){
    try{document.dispatchEvent(new CustomEvent('jve:programs',{detail:{ready:ins.ready,count:ins.count,open:ins.open}}));}catch(e){}
  }
  /* live availability: an organizer opening or closing a program reaches tabs that are already open.
     Supabase Realtime is best effort — when the socket or table is unavailable (offline, tables not
     deployed, blocked websockets) the map, chips and buttons keep the last read and the checks below
     keep them honest. */
  /* re-read only once the last read is older than age ms (0 = now); the first read counts as stale */
  function reread(age){if(Date.now()-loadedAt<age)return;asked=false;refresh().then(schedule);}
  function stamp(){
    if(reload)return;
    reload=setTimeout(function(){reload=null;reread(0);},900);
  }
  function live(){
    if(chan||!ins.ready)return;
    /* when the program tables live on this very origin (the local harness), there is no websocket
       endpoint to open: the minute check below keeps that page current instead of logging socket errors */
    var C=window.JVE_SB||{};
    if(C.url&&location.origin&&String(C.url).replace(/\/+$/,'')===location.origin)return;
    var sb=client();
    if(!sb||typeof sb.channel!=='function')return;
    try{
      chan=sb.channel('jve-programs');
      if(typeof chan.on==='function')chan.on('postgres_changes',{event:'*',schema:'public',table:'market_programs'},stamp);
      if(typeof chan.subscribe==='function')chan.subscribe();
    }catch(e){chan=null;}
  }
  /* a tab left open all afternoon: check the map every minute while the tab is visible, the moment it
     comes back, and when the network returns */
  function watch(){
    setInterval(function(){if(document.visibilityState==='visible')reread(120000);},60000);
    document.addEventListener('visibilitychange',function(){if(document.visibilityState==='visible')reread(300000);});
    window.addEventListener('online',function(){reread(60000);});
  }
  /* county pages (fl/<county>-county.html) are public teasers with no Apply button, so the one thing
     they can take from the same read is the availability chip on each row. */
  function areaChips(){
    if(!ins.ready)return;
    var rows=document.querySelectorAll('a[href*="#e="]'),m,id,row,tags,chip,s;
    for(var i=0;i<rows.length;i++){
      m=/#e=([^&#]+)/.exec(rows[i].getAttribute('href')||'');
      if(!m)continue;
      id=decodeURIComponent(m[1]);
      row=rows[i].closest?rows[i].closest('.ar-row'):null;
      tags=row&&row.querySelector('.ar-t');
      if(!tags)continue;
      chip=tags.querySelector('.ar-open');
      /* these rows are static markup, so the same read has to take a chip back off as well as add it */
      if(!ins.open[id]){if(chip)chip.remove();continue;}
      if(chip)continue;
      s=document.createElement('span');
      s.className='ar-open';
      s.textContent='Applications open';
      tags.appendChild(s);
    }
  }
  function setIcon(a,arrow){
    if(!a)return;
    var u=a.querySelector('use');
    if(u&&u.getAttribute('href'))u.setAttribute('href',arrow?'#i-arrow':'#i-ext');
  }
  function label(a,row){
    var t=row.closes_on?'One form · applications close '+nice(row.closes_on):'One form · applications open';
    a.setAttribute('title',t);
    a.setAttribute('data-ap-on','1');
  }
  function internal(a,id,row){
    a.setAttribute('href',formHref(id));
    a.removeAttribute('target');
    a.removeAttribute('rel');
    a.removeAttribute('aria-disabled');
    a.removeAttribute('tabindex');
    a.classList.remove('off');
    setIcon(a,true);
    label(a,row);
    var lab=a.getAttribute('aria-label')||'';
    if(lab&&!/one form on this site/.test(lab)){
      a.setAttribute('aria-label',lab.replace(/\s*\(opens organizer page\)/,'')+' (one form on this site)');
    }
  }
  function makeApply(art,id,row){
    var a=document.createElement('a');
    a.className='xapply';
    a.setAttribute('href',formHref(id));
    var name=art.querySelector('h3');
    a.setAttribute('aria-label','Apply'+(name&&name.textContent?' to '+name.textContent.trim():'')+' in one form');
    a.innerHTML='Apply<svg class="ico sm" aria-hidden="true"><use href="#i-arrow"/></svg>';
    label(a,row);
    a.setAttribute('data-ap-on','1');
    return a;
  }

  /* one pass over everything the listings have put in the page */
  function decorate(){
    areaChips();
    var nodes=document.querySelectorAll('[data-apply-event]');
    for(var i=0;i<nodes.length;i++){
      var el=nodes[i],id=el.getAttribute('data-apply-event'),row=id?ins.open[id]:null;
      if(el.tagName==='ARTICLE'){
        if(!row)continue;                                  /* cards are rebuilt on every render */
        var a=el.querySelector('a.xapply');
        if(a){internal(a,id,row);continue;}
        var b=el.querySelector('button.xapply');
        if(b){var made=makeApply(el,id,row);b.parentNode.insertBefore(made,b);}
        continue;
      }
      /* the detail sheet's button: filled in per event by app.js, so it has to be able to go back */
      if(!row){
        /* back to the organizer's own page: app.js rewrote href and label, so only our own changes go back */
        el.removeAttribute('data-ap-on');
        setIcon(el,false);
        el.setAttribute('target','_blank');
        el.setAttribute('rel','noopener');
        continue;
      }
      internal(el,id,row);
    }
  }
  function schedule(){
    if(pending)return;
    pending=setTimeout(function(){pending=null;decorate();},16);
  }
  function observe(){
    if(!window.MutationObserver)return;
    try{new MutationObserver(schedule).observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['data-apply-event']});}catch(e){}
  }
  function boot(){
    observe();
    watch();
    refresh().then(schedule);
    /* a failed first read (offline, tables not deployed yet) gets one more try once auth settles */
    document.addEventListener('jve:auth',function(){if(!ins.ready)reread(0);live();});
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',boot);else boot();
})();
