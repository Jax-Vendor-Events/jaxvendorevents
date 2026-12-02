/* Jax Vendor Events · in-app inbox (Nov 23 2026).
   The automation (triggers + scripts/apps_tick.py) writes market_outbox rows: a decision on an
   application, a booth fee due, an application waiting on an organizer. This draws the newest few on
   the workspace pages and lets the member mark them read. Rows are the member's own (RLS); nothing
   here can read anyone else's. Email is optional: if a Knock workflow is configured the same rows go
   out by email and sent_at is stamped. */
(function(){
  'use strict';
  var A=window.JVE_AUTH,WS=window.WS||{};
  var box=document.getElementById('wsInbox');
  if(!box)return;
  function esc(s){return WS.esc?WS.esc(s):String(s==null?'':s);}
  function ago(t){
    var m=Math.round((Date.now()-Date.parse(t))/6e4);
    if(!isFinite(m))return '';
    return m<1?'just now':m<60?m+' min ago':m<1440?Math.round(m/60)+' h ago':Math.round(m/1440)+' d ago';
  }
  function kindIcon(k){return /approved|attended/.test(k)?'check':/wait/.test(k)?'clock':/fee|paid/.test(k)?'tag':'mail';}
  var S='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';
  var IC={check:S+'<path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',clock:S+'<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
    tag:S+'<path d="M3.5 12.3V4.5a1 1 0 0 1 1-1h7.8l8.2 8.2a1.5 1.5 0 0 1 0 2.1l-6.1 6.1a1.5 1.5 0 0 1-2.1 0z"/><circle cx="8" cy="8" r="1.4"/></svg>',
    mail:S+'<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M3.5 7l8.5 6 8.5-6"/></svg>'};

  /* an outbox row is written by our own jobs, but a bad import must never become a javascript: link */
  function safeHref(u){u=String(u||'').trim();return u!==''&&(!/^[a-z][a-z0-9+.-]*:/i.test(u)||/^https?:/i.test(u));}
  function draw(rows){
    if(!rows.length){box.classList.add('ws-hide');box.innerHTML='';return;}
    var unread=rows.filter(function(x){return !x.read_at;}).length;
    box.classList.remove('ws-hide');
    box.innerHTML='<div class="ws-card"><div class="ws-row between"><h2>Notifications'+
      (unread?' <span class="ws-badge">'+unread+'</span>':'')+'</h2>'+
      (unread?'<button class="ws-btn sm ghost" type="button" data-readall>Mark all read</button>':'')+'</div>'+
      '<ul class="ws-list">'+rows.map(function(x){
        return '<li class="ws-item"><div class="t"><b>'+esc(x.subject)+'</b>'+
          (x.read_at?'<span class="ws-chip mut">Read</span>':'<span class="ws-chip wait">New</span>')+
          '<span class="ws-small">'+esc(ago(x.created_at))+'</span></div>'+
          '<div class="m"><span>'+esc(x.body)+'</span></div>'+
          '<div class="acts">'+(safeHref(x.href)?'<a class="ws-btn sm ghost" href="'+esc(x.href)+'" data-open="'+x.id+'">Open</a>':
            '<button class="ws-btn sm ghost" type="button" data-open="'+x.id+'">Mark read</button>')+'</div></li>';
      }).join('')+'</ul></div>';
    if(!box._wired){box.addEventListener('click',onClick);box._wired=true;}
  }
  async function markRead(ids){
    if(!ids.length)return;
    try{await A.sb.from('market_outbox').update({read_at:new Date().toISOString()}).in('id',ids);}catch(_){}
    load();
  }
  function onClick(e){
    var all=e.target.closest&&e.target.closest('[data-readall]');
    if(all){
      var ids=Array.prototype.map.call(box.querySelectorAll('[data-open]'),function(b){return b.getAttribute('data-open');});
      return markRead(ids);
    }
    var b=e.target.closest&&e.target.closest('[data-open]');
    if(b)markRead([b.getAttribute('data-open')]);
  }
  async function load(){
    if(!A||!A.user){box.classList.add('ws-hide');return;}
    try{
      var r=await A.sb.from('market_outbox')
        .select('id,kind,subject,body,href,read_at,created_at')
        .order('created_at',{ascending:false}).limit(5);
      if(r.error)throw r.error;
      draw(r.data||[]);
    }catch(_){box.classList.add('ws-hide');}
  }
  if(A&&A.ready)A.ready.then(load).catch(function(){box.classList.add('ws-hide');});
})();
