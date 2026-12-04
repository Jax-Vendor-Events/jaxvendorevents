/* Jax Vendor Events · workspace shell (Nov 23 2026).
   The new pages (apply, desk, itinerary, plans) share one header, one footer and a few small helpers.
   theme.js still owns the menu: it finds [data-open-more] and builds the More sheet itself, so the
   sprite below has to carry #logo. Load this before theme.js. */
(function(){
  'use strict';
  var SPRITE='<svg class="sprite" width="0" height="0" style="position:absolute" aria-hidden="true" focusable="false"><defs>'+
    '<symbol id="logo" viewBox="0 0 64 64"><defs><linearGradient id="lg1" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f0663a"/><stop offset=".55" stop-color="#f2813a"/><stop offset="1" stop-color="#f6ad3e"/></linearGradient><linearGradient id="lg2" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0d6e6e"/><stop offset="1" stop-color="#0f3550"/></linearGradient><clipPath id="lc"><rect width="64" height="64" rx="16"/></clipPath></defs><g clip-path="url(#lc)"><rect width="64" height="64" fill="url(#lg1)"/><circle cx="32" cy="42" r="12" fill="#fff3dc"/><rect y="42" width="64" height="22" fill="url(#lg2)"/><path d="M0 47c5.3 0 5.3-3 10.7-3s5.3 3 10.6 3 5.4-3 10.7-3 5.3 3 10.7 3 5.3-3 10.6-3S58.7 47 64 47" stroke="#fff3dc" stroke-width="2.4" fill="none" opacity=".9"/><rect x="8" y="11" width="8" height="9" fill="#0f1e2e"/><rect x="16" y="11" width="8" height="9" fill="#fff6e3"/><rect x="24" y="11" width="8" height="9" fill="#0f1e2e"/><rect x="32" y="11" width="8" height="9" fill="#fff6e3"/><rect x="40" y="11" width="8" height="9" fill="#0f1e2e"/><rect x="48" y="11" width="8" height="9" fill="#fff6e3"/><path d="M8 20a4 4 0 0 0 8 0z" fill="#0f1e2e"/><path d="M16 20a4 4 0 0 0 8 0z" fill="#fff6e3"/><path d="M24 20a4 4 0 0 0 8 0z" fill="#0f1e2e"/><path d="M32 20a4 4 0 0 0 8 0z" fill="#fff6e3"/><path d="M40 20a4 4 0 0 0 8 0z" fill="#0f1e2e"/><path d="M48 20a4 4 0 0 0 8 0z" fill="#fff6e3"/></g></symbol>'+
    '</defs></svg>';
  var TOP='<header class="top"><div class="wrap"><a class="brand" href="index.html" aria-label="Jax Vendor Events home">'+
    '<svg class="mark" viewBox="0 0 64 64" aria-hidden="true"><use href="#logo"/></svg>'+
    '<span class="wm"><b>Jax Vendor Events</b><small>Florida vendor events</small></span></a>'+
    '<nav class="nav" aria-label="Main">'+
    '<a href="index.html#events" data-nav="events"><svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="15.5" rx="3"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg><span>Find Events</span></a>'+
    '<a href="itinerary.html" data-nav="itinerary"><svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="15.5" rx="3"/><path d="M3.5 10h17M8 3v4M16 3v4M8.5 14h7M8.5 17h4"/></svg><span>My Itinerary</span></a>'+
    '<a href="plans.html" data-nav="plans"><svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.8l2.5 5.2 5.6.8-4.1 4 1 5.6-5-2.7-5 2.7 1-5.6-4.1-4 5.6-.8z"/></svg><span>Plans</span></a>'+
    '<a href="desk.html" data-nav="desk"><svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5l8.5 4.5-8.5 4.5L3.5 8z"/><path d="M3.5 12.5L12 17l8.5-4.5"/></svg><span>Organizer Desk</span></a>'+
    '</nav><button type="button" class="jv-burger" data-open-more aria-haspopup="dialog" aria-expanded="false" aria-controls="moreSheet" aria-label="Open menu"><svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg></button></div></header>';
  var FOOT='<footer class="jv-foot"><div class="wrap"><div class="jv-fhead"><a class="fb" href="index.html">'+
    '<svg class="mark" viewBox="0 0 64 64" aria-hidden="true"><use href="#logo"/></svg><b>Jax Vendor Events</b></a>'+
    '<p>Vendor markets, craft fairs, pop-ups and festivals across Florida. Always confirm details with the organizer.</p></div>'+
    '<nav class="jv-fmap" aria-label="Site map"><div><h2>Vendors</h2><ul><li><a href="index.html#events">Find events</a></li><li><a href="itinerary.html">My itinerary</a></li><li><a href="apps.html">My applications</a></li><li><a href="apply.html">Apply to a market</a></li><li><a href="pro.html">Go Pro</a></li><li><a href="plans.html">Plans &amp; features</a></li></ul></div>'+
    '<div><h2>Organizers</h2><ul><li><a href="desk.html">Organizer desk</a></li><li><a href="list.html">List your event</a></li><li><a href="pricing.html#organizers">Get featured</a></li><li><a href="sponsor.html">Media kit</a></li></ul></div>'+
    '<div><h2>Company</h2><ul><li><a href="about.html">About us</a></li><li><a href="terms.html">Terms</a></li><li><a href="privacy.html">Privacy</a></li><li><a href="llms.txt">For AI agents</a></li></ul></div></nav>'+
    '<p class="ws-copy">© '+new Date().getFullYear()+' Jax Vendor Events · Jacksonville, Florida</p></div></footer>';

  function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c];});}
  function pd(s){if(!s)return null;var p=String(s).slice(0,10).split('-');return new Date(+p[0],+p[1]-1,+p[2]);}
  function iso(d){return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');}
  function today(){return iso(new Date());}
  var MO=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  var WD=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
  function nice(s,long){var d=pd(s);if(!d||isNaN(d))return '';return (long?WD[d.getDay()]+', ':'')+MO[d.getMonth()]+' '+d.getDate()+(long?', '+d.getFullYear():'');}
  function money(cents){var v=(Number(cents)||0)/100;return '$'+(v%1?v.toFixed(2):String(v));}
  function days(a,b){var x=pd(a),y=pd(b);if(!x||!y)return 0;return Math.round((y-x)/864e5);}
  function toast(m,kind){
    var t=document.getElementById('wsToast');
    if(!t){t=document.createElement('div');t.id='wsToast';t.className='ws-toast';t.setAttribute('role','status');document.body.appendChild(t);}
    t.textContent=m;t.className='ws-toast show'+(kind?' '+kind:'');clearTimeout(t._t);
    t._t=setTimeout(function(){t.classList.remove('show');},3200);
  }
  function mount(){
    var top=document.getElementById('wsTop'),foot=document.getElementById('wsFoot');
    if(!document.querySelector('.sprite'))document.body.insertAdjacentHTML('afterbegin',SPRITE);
    /* fb.js builds the scripted site bar (#fbTop) and fb.css hides header.top, so once it is
       there mounting this header would leave a second, permanently hidden one in the DOM.
       Drop the static header instead: the fb bar is the scripted header. */
    if(top){
      if(document.getElementById('fbTop'))top.remove();
      else top.outerHTML=TOP;
    }
    if(foot)foot.outerHTML=FOOT;
  }
  window.WS={esc:esc,pd:pd,iso:iso,today:today,nice:nice,money:money,days:days,toast:toast,mount:mount,
    MO:MO,WD:WD,
    /* the plan helper is loaded separately (plan-gate.js) */
    plan:function(){return (window.JVE_PLAN&&window.JVE_PLAN.current)?window.JVE_PLAN.current():'free';},
    can:function(f){return window.JVE_PLAN&&window.JVE_PLAN.can?window.JVE_PLAN.can(f):true;}};
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',mount);else mount();
})();
