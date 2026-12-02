/* Jax Vendor Events · organizer desk (Nov 23 2026).
   The paid side of the marketplace, part of Organizer Plus ($29/mo):
     Programs    · open an application window on any of your markets: fee, deadline, booth types,
                   your own questions, auto-approve, and a booth limit.
     Applicants  · approve, waitlist or decline. The database enforces the booth limit and promotes
                   the waitlist by itself, so a full market never promises two vendors one spot.
     Money       · committed booth revenue, paid total and booths still open.
   Everything is the organizer's own rows (Row Level Security); admins see every desk. */
(function(){
  'use strict';
  var A=window.JVE_AUTH,WS=window.WS||{},P=window.JVE_PLAN;
  var root=document.getElementById('dRoot');
  if(!root||!A||!A.ready)return;
  var S={programs:[],apps:[],own:[],pays:[],tab:'programs',pick:null,edit:null,busy:false};
  var LN='layers';
  function esc(s){return WS.esc?WS.esc(s):String(s==null?'':s);}
  function nice(d,l){return WS.nice?WS.nice(d,l):d;}
  function money(c){return WS.money?WS.money(c):'$'+(c/100);}
  function today(){return WS.today?WS.today():new Date().toISOString().slice(0,10);}
  function events(){var d=window.JVE_DATA;return (d&&Array.isArray(d.events))?d.events:[];}
  function evName(id){var l=events();for(var i=0;i<l.length;i++)if(l[i].id===id)return l[i].name&&!l[i].locked?l[i].name:(l[i].title||id);return id;}
  function evCity(id){var l=events();for(var i=0;i<l.length;i++)if(l[i].id===id)return l[i].city||'';return '';}
  function toast(m,k){WS.toast?WS.toast(m,k):alert(m);}
  function head(kick,title,sub){return '<div class="ws-head"><span class="ws-kick">'+kick+'</span><h1>'+title+'</h1><p>'+sub+'</p></div>';}
  function missing(err){return /does not exist|schema cache|relation .* not found|Could not find the table/i.test(String(err&&(err.message||err.error_description)||''));}
  function upgrade(err){return /row-level security|permission denied|Organizer Plus/i.test(String(err&&err.message||''));}

  /* ---------------- gates ---------------- */
  function gate(){
    if(!A.user){
      root.innerHTML=head('Organizer desk','Run your market from <em>one desk</em>',
        'Take applications in one form, fill booths without double-booking, and publish the vendor schedule. Organizer Plus, $29/month.')+
        paywall('Log in to open your desk','Create a free account first — your listings and applications stay with it.')+
        '<div class="ws-row" style="margin-top:14px"><a class="ws-btn" href="login.html?mode=signup&next=desk.html">Create a free account</a><a class="ws-btn ghost" href="login.html?next=desk.html">Log in</a></div>';
      return false;
    }
    if(!P||!P.can||!P.can('desk')){
      root.innerHTML=head('Organizer desk','Everything you need to fill <em>every booth</em>',
        'You’re signed in. Organizer Plus unlocks the desk: application forms, the applicant pipeline and the booth automation.')+
        paywall('Organizer Plus · $29/month','Cancel any time. Your listings stay free either way.')+
        '<div class="ws-row" style="margin-top:14px"><a class="ws-btn gold" href="#" data-unlock="organizer-plus">Unlock the desk · $29/mo</a><a class="ws-btn ghost" href="plans.html">Compare plans</a><a class="ws-btn ghost" href="list.html">List another event</a></div>';
      return false;
    }
    return true;
  }
  function paywall(title,sub){
    return '<div class="ws-lock"><h2>'+esc(title)+'</h2><p>'+esc(sub)+'</p><ul>'+
      ['<b>Programs</b>: one application form per market, with your fee, deadline and questions',
       '<b>Pipeline</b>: approve, waitlist or decline in one tap — capacity enforced automatically',
       '<b>Automation</b>: waitlist promotion, offer expiry and deadline reminders run themselves',
       '<b>Money</b>: committed booth revenue and booths still open, always current']
      .map(function(x){return '<li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg><span>'+x+'</span></li>';}).join('')+
      '</ul></div>';
  }

  /* ---------------- data ---------------- */
  async function load(){
    try{
      var pr=await A.sb.from('market_programs').select('*').eq('organizer_id',A.user.id).order('created_at',{ascending:false});
      if(pr.error)throw pr.error;
      S.programs=pr.data||[];
    }catch(err){
      if(missing(err)){root.innerHTML=head('Organizer desk','The desk needs its tables',
        'An admin adds them once by running supabase/migrations/20261123_market_workspace.sql in Supabase. After that this page is live.')+
        '<div class="ws-card"><a class="ws-btn" href="list.html">List an event</a></div>';return false;}
      toast(String(err.message||'Could not load your programs'),'err');S.programs=[];
    }
    try{
      var ap=await A.sb.from('market_applications').select('*').eq('organizer_id',A.user.id).order('created_at',{ascending:false});
      S.apps=(ap&&ap.data)||[];
    }catch(_){S.apps=[];}
    try{
      var ow=await A.sb.from('event_owners').select('event_id');
      S.own=((ow&&ow.data)||[]).map(function(r){return r.event_id;});
    }catch(_){S.own=[];}
    try{
      var bp=await A.sb.from('booth_payments').select('*').eq('organizer_id',A.user.id).order('claimed_at',{ascending:false});
      S.pays=(bp&&bp.data)||[];
    }catch(_){S.pays=[];}
    if(!S.pick&&S.programs.length)S.pick=S.programs[0].id;
    return true;
  }
  function appsFor(pid){return S.apps.filter(function(a){return a.program_id===pid;});}
  function appById(id){for(var i=0;i<S.apps.length;i++)if(S.apps[i].id===id)return S.apps[i];return null;}
  function countBy(pid,st){return appsFor(pid).filter(function(a){return a.status===st;}).length;}
  function programOf(id){for(var i=0;i<S.programs.length;i++)if(S.programs[i].id===id)return S.programs[i];return null;}

  /* ---------------- render ---------------- */
  function render(){
    var h=head('Organizer desk','Your market, <em>filled</em>',
      'Applications in, booths filled, nobody double-booked. Everything updates as vendors apply.');
    h+='<div class="ws-row between" style="margin-bottom:12px"><div class="ws-tabs" style="margin:0;flex:1 1 320px" role="tablist">'+
      [['programs','Programs'],['apps','Applicants'],['money','Money']].map(function(t){
        return '<button type="button" role="tab" aria-selected="'+(S.tab===t[0])+'" data-tab="'+t[0]+'">'+t[1]+
          (t[0]==='apps'&&pending()?' <span class="ws-badge">'+pending()+'</span>':'')+'</button>';}).join('')+
      '</div><button class="ws-btn" type="button" data-new>'+plus()+' New program</button></div>';
    h+='<div class="ws-kpis">'+
      kpi(S.programs.length,'Programs open')+
      kpi(S.apps.length,'Applications')+
      kpi(pending(),'Waiting on you',pending()?'hot':'')+
      kpi(money(committed()),'Booth revenue committed','gold')+'</div>';
    h+='<div id="dPane">'+pane()+'</div>';
    root.innerHTML=h;
    wire();
  }
  function pending(){return S.apps.filter(function(a){return a.status==='submitted'||a.status==='reviewing';}).length;}
  function committed(){
    return S.apps.reduce(function(n,a){return n+((a.status==='approved'||a.status==='attended')?(a.fee_cents||0):0);},0);
  }
  function kpi(v,l,cls){return '<div class="ws-kpi'+(cls?' '+cls:'')+'"><b>'+v+'</b><small>'+esc(l)+'</small></div>';}
  function plus(){return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';}

  function pane(){
    if(S.tab==='apps')return paneApps();
    if(S.tab==='money')return paneMoney();
    return panePrograms();
  }

  function panePrograms(){
    var h='';
    if(S.edit!==null||!S.programs.length)h+=formCard();
    if(!S.programs.length){
      h+='<div class="ws-empty"><b>No program yet</b><p>Open one on any market you run. Vendors then get a real application form instead of an email address.</p><p class="ws-small">Fill the card above and save — it takes about a minute.</p></div>';
      return h;
    }
    h+='<ul class="ws-list">'+S.programs.map(function(p){
      var all=appsFor(p.id),appr=countBy(p.id,'approved'),wait=countBy(p.id,'waitlisted');
      var closed=p.closes_on&&p.closes_on<today();
      var open=p.is_open&&!closed;
      return '<li class="ws-item"><div class="t"><b>'+esc(p.event_name||evName(p.event_id))+'</b>'+
        (open?'<span class="ws-chip ok">Taking applications</span>':'<span class="ws-chip mut">Closed</span>')+
        (p.auto_approve?'<span class="ws-chip wait">Auto-approve</span>':'')+'</div>'+
        '<div class="m"><span>'+esc(evCity(p.event_id)||'')+'</span>'+
        (p.event_date?'<span>Event '+nice(p.event_date)+'</span>':'')+
        (p.closes_on?'<span>Closes '+nice(p.closes_on)+'</span>':'<span>Open until full</span>')+
        '<span>'+money(p.fee_cents)+' booth</span></div>'+
        '<div class="m"><span><b style="color:var(--ink)">'+appr+'</b>'+(p.booth_capacity>0?' / '+p.booth_capacity:'')+' approved</span>'+
        '<span>'+wait+' waitlisted</span><span>'+all.length+' applications</span></div>'+
        '<div class="acts">'+
        '<button class="ws-btn sm ghost" type="button" data-copy="'+esc(p.event_id)+'">Copy apply link</button>'+
        '<button class="ws-btn sm ghost" type="button" data-toggle="'+p.id+'">'+(open?'Close applications':'Reopen')+'</button>'+
        '<button class="ws-btn sm ghost" type="button" data-edit="'+p.id+'">Edit</button>'+
        '<a class="ws-btn sm" href="apply.html?e='+encodeURIComponent(p.event_id)+'" target="_blank" rel="noopener">Preview form</a>'+
        '<button class="ws-btn sm danger" type="button" data-del="'+p.id+'">Delete</button></div></li>';
    }).join('')+'</ul>';
    h+='<p class="ws-small">Vendors open the form at <b>apply.html?e=&lt;market id&gt;</b>. Share that link anywhere; the market also appears on the open-applications page.</p>';
    return h;
  }

  function formCard(){
    var p=S.edit?programOf(S.edit):null;
    var opts=S.own.map(function(id){return [id,evName(id)];});
    events().slice(0,120).forEach(function(e){if(e.name&&!e.locked&&S.own.indexOf(e.id)<0)opts.push([e.id,e.name]);});
    var seen={},uniq=[];opts.forEach(function(o){if(!seen[o[0]]){seen[o[0]]=1;uniq.push(o);}});
    var qtxt=(p&&Array.isArray(p.questions)?p.questions:[]).map(function(q){
      if(typeof q==='string')return q;
      return (q.label||'')+(q.type==='textarea'?' | long':q.type==='select'?' | select'+(q.options&&q.options.length?' | '+q.options.join(';'):''):'')+(q.required?' *':'');
    }).join('\n');
    return '<div class="ws-card hi"><h2>'+(p?'Edit program':'New application program')+'</h2>'+
      '<p class="sub">One form for this market. Vendors see the fee, deadline and your questions before they apply.</p>'+
      '<form id="dForm">'+
      '<label class="ws-field">Market<select id="dEvent"'+(p?' disabled':'')+'>'+
        uniq.map(function(o){return '<option value="'+esc(o[0])+'"'+(p&&p.event_id===o[0]?' selected':'')+'>'+esc(o[1])+'</option>';}).join('')+
        '<option value="__other"'+(p?'':'')+'>A market not in this list…</option></select>'+
        '<small>Your own listings come first. A market that isn’t listed yet works too — add its id and name below.</small></label>'+
      '<div class="ws-two ws-hide" id="dOtherRow">'+
        '<label class="ws-field">Market id<input id="dOtherId" type="text" maxlength="120" placeholder="organizer-market-2027"></label>'+
        '<label class="ws-field">Market name<input id="dOtherName" type="text" maxlength="120" placeholder="Spring craft market"></label></div>'+
      '<div class="ws-three">'+
        '<label class="ws-field">Booth fee (USD)<input id="dFee" type="number" min="0" step="1" value="'+(p?((p.fee_cents||0)/100):'35')+'"></label>'+
        '<label class="ws-field">Event date<input id="dDate" type="date" value="'+(p&&p.event_date?p.event_date:'')+'"></label>'+
        '<label class="ws-field">Applications close<input id="dClose" type="date" value="'+(p&&p.closes_on?p.closes_on:'')+'"></label></div>'+
      '<div class="ws-two">'+
        '<label class="ws-field">Booths <small>0 = no limit</small><input id="dCap" type="number" min="0" step="1" value="'+(p?p.booth_capacity:20)+'"></label>'+
        '<label class="ws-field">Booth types <small>comma separated</small><input id="dTypes" type="text" value="'+esc(p?(p.booth_types||[]).join(', '):'10x10, 10x20, other')+'"></label></div>'+
      '<label class="ws-field">What vendors see first <small>optional</small><textarea id="dInstr" maxlength="600" placeholder="Corner spots go to vendors who arrive by 7am. Bring your own tent and weights.">'+esc(p&&p.instructions?p.instructions:'')+'</textarea></label>'+
      '<label class="ws-field">Questions <small>one per line. Add <b>| long</b> for a paragraph, <b>| select | A;B</b> for choices, <b>*</b> at the end to make it required.</small>'+
        '<textarea id="dQs" placeholder="What do you sell?&#10;Do you need electricity? *&#10;Setup preference | select | Morning;Afternoon">'+esc(qtxt)+'</textarea></label>'+
      '<div class="ws-row" style="gap:18px;margin-bottom:14px">'+
        toggle('dAutoApp','Approve automatically until booths run out',!!(p&&p.auto_approve))+
        toggle('dAutoWait','Waitlist instead of overbooking',p?p.auto_waitlist!==false:true)+
      '</div>'+
      '<div class="ws-row"><button class="ws-btn" type="submit" id="dSave">'+(p?'Save changes':'Open applications')+'</button>'+
      (p?'<button class="ws-btn ghost" type="button" id="dCancel">Cancel</button>':'')+
      '<span class="ws-msg" id="dMsg" role="status" aria-live="polite"></span></div></form></div>';
  }
  function toggle(id,label,on){
    return '<label class="ws-row" style="gap:9px;font:600 13.5px/1.3 var(--sans);color:var(--ink2)">'+
      '<input type="checkbox" id="'+id+'"'+(on?' checked':'')+' style="width:20px;height:20px;accent-color:var(--sun)">'+esc(label)+'</label>';
  }

  function paneApps(){
    if(!S.programs.length)return '<div class="ws-empty"><b>Open a program first</b><p>Applications need a form to land in. Go to Programs and open one.</p></div>';
    var p=programOf(S.pick)||S.programs[0];S.pick=p.id;
    var list=appsFor(p.id);
    var h='<div class="ws-progs">'+S.programs.map(function(x){
      var n=appsFor(x.id).length;
      return '<button type="button" data-pick="'+x.id+'" aria-pressed="'+(x.id===p.id)+'">'+esc(x.event_name||evName(x.event_id))+' · '+n+'</button>';
    }).join('')+'</div>';
    h+='<div class="ws-row between" style="margin-bottom:10px"><div class="ws-small"><b style="color:var(--ink)">'+
      countBy(p.id,'approved')+(p.booth_capacity>0?' / '+p.booth_capacity:'')+'</b> approved · '+
      countBy(p.id,'waitlisted')+' waitlisted · '+money((countBy(p.id,'approved')+countBy(p.id,'attended'))*(p.fee_cents||0))+' committed</div>'+
      '<a class="ws-btn sm ghost" href="apply.html?e='+encodeURIComponent(p.event_id)+'" target="_blank" rel="noopener">Preview the form</a></div>';
    if(!list.length){
      h+='<div class="ws-empty"><b>No applications yet</b><p>Share the apply link — every application lands here with the vendor’s kit attached.</p>'+
        '<button class="ws-btn" type="button" data-copy="'+esc(p.event_id)+'">Copy apply link</button></div>';
      return h;
    }
    h+='<ul class="ws-list">'+list.map(function(a){return appCard(a,p);}).join('')+'</ul>';
    return h;
  }
  function appCard(a,p){
    var kit=a.kit||{};
    var answers=a.answers||{};
    var keys=Object.keys(answers);
    var h='<li class="ws-item"><div class="t"><b>'+esc(a.business_name||a.contact_name||'Vendor')+'</b>'+statusChip(a.status)+
      '<span class="ws-chip mut">'+esc(a.booth_type||'booth')+'</span>'+
      (a.fee_cents?'<span class="ws-chip gold">'+money(a.fee_cents)+'</span>':'')+'</div>'+
      '<div class="m">'+
      (a.contact_name?'<span>'+esc(a.contact_name)+'</span>':'')+
      (a.email?'<span><a href="mailto:'+esc(a.email)+'">'+esc(a.email)+'</a></span>':'')+
      (a.phone?'<span><a href="tel:'+esc(String(a.phone).replace(/[^\d+]/g,''))+'">'+esc(a.phone)+'</a></span>':'')+
      '<span>applied '+nice(String(a.created_at||'').slice(0,10))+'</span>'+
      (a.offer_expires_at&&a.status==='approved'?'<span>offer ends '+nice(String(a.offer_expires_at).slice(0,10))+'</span>':'')+
      '</div>';
    var facts=[];
    if(kit.category)facts.push('Category: '+kit.category);
    if(kit.booth_size)facts.push('Kit booth: '+kit.booth_size);
    if(kit.electricity)facts.push('Needs power');
    if(kit.tent)facts.push('Brings tent');
    if(kit.price_range)facts.push('Price range: '+kit.price_range);
    if(kit.website)facts.push('<a href="'+esc(kit.website)+'" target="_blank" rel="noopener">Website</a>');
    if(facts.length)h+='<div class="m">'+facts.map(function(f){return '<span>'+f+'</span>';}).join('')+'</div>';
    if(keys.length)h+='<div class="m" style="display:grid;gap:4px">'+keys.slice(0,4).map(function(k){
      return '<span><b style="color:var(--ink2)">'+esc(k)+':</b> '+esc(answers[k])+'</span>';}).join('')+'</div>';
    if(a.decision_note)h+='<p class="ws-small">Note: '+esc(a.decision_note)+'</p>';
    h+='<div class="acts">';
    if(a.status!=='approved')h+='<button class="ws-btn sm" type="button" data-app="'+a.id+'" data-st="approved">Approve</button>';
    if(a.status!=='waitlisted')h+='<button class="ws-btn sm ghost" type="button" data-app="'+a.id+'" data-st="waitlisted">Waitlist</button>';
    if(a.status!=='declined')h+='<button class="ws-btn sm ghost" type="button" data-app="'+a.id+'" data-st="declined">Decline</button>';
    if(a.status==='approved'&&!a.paid_at)h+='<button class="ws-btn sm gold" type="button" data-app="'+a.id+'" data-st="attended">Mark paid</button>';
    h+='<button class="ws-btn sm ghost" type="button" data-kit="'+a.id+'">Full kit</button>';
    h+='</div></li>';
    return h;
  }
  function statusChip(st){
    var map={submitted:['wait','New'],reviewing:['wait','In review'],approved:['ok','Approved'],waitlisted:['gold','Waitlisted'],
      declined:['mut','Declined'],withdrawn:['mut','Withdrawn'],expired:['mut','Expired'],attended:['ok','Paid']};
    var x=map[st]||['mut',st];return '<span class="ws-chip '+x[0]+'">'+esc(x[1])+'</span>';
  }

  function paneMoney(){
    if(!S.programs.length)return '<div class="ws-empty"><b>Nothing to count yet</b><p>Open a program and the numbers start here.</p></div>';
    var pays=S.pays||[];
    var rows=S.programs.map(function(p){
      var appr=appsFor(p.id).filter(function(a){return a.status==='approved'||a.status==='attended';});
      /* paid = the vendor recorded it and you confirmed it (booth_payments), or you marked the booth paid */
      var conf=pays.filter(function(x){return x.program_id===p.id&&x.status==='confirmed';}).map(function(x){return x.application_id;});
      var waiting=pays.filter(function(x){return x.program_id===p.id&&x.status==='claimed';});
      var paid=appsFor(p.id).filter(function(a){return a.status==='attended'||conf.indexOf(a.id)>=0;});
      var open=p.booth_capacity>0?Math.max(0,p.booth_capacity-appr.length):null;
      return {p:p,appr:appr.length,paid:paid.length,wait:waiting.length,committed:appr.length*(p.fee_cents||0),collected:paid.length*(p.fee_cents||0),open:open};
    });
    var tot=rows.reduce(function(t,r){return {committed:t.committed+r.committed,collected:t.collected+r.collected,paid:t.paid+r.paid,appr:t.appr+r.appr,wait:t.wait+r.wait};},{committed:0,collected:0,paid:0,appr:0,wait:0});
    var h='<div class="ws-kpis">'+kpi(money(tot.committed),'Committed booth revenue','gold')+kpi(money(tot.collected),'Collected','ok')+
      kpi(tot.appr,'Vendors approved')+kpi(tot.paid,'Paid / attended')+
      kpi(tot.wait,'Payments to confirm',tot.wait?'hot':'')+'</div>';
    h+='<div class="ws-card"><h2>By market</h2><p class="sub">Booth fees go straight to you — Jax Vendor Events takes no cut and never holds the money. “Collected” is what vendors recorded on their application and you confirmed, plus booths you marked paid yourself.</p>'+
      '<div style="overflow-x:auto"><table class="ws-table"><thead><tr><th>Market</th><th>Approved</th><th>Booths open</th><th>Committed</th><th>Collected</th></tr></thead><tbody>'+
      rows.map(function(r){return '<tr><td><b>'+esc(r.p.event_name||evName(r.p.event_id))+'</b><br><span class="ws-small">'+money(r.p.fee_cents)+' per booth</span></td>'+
        '<td>'+r.appr+'</td><td>'+(r.open===null?'no limit':r.open)+'</td><td>'+money(r.committed)+'</td><td>'+money(r.collected)+(r.wait?'<br><span class="ws-small">'+r.wait+' to confirm</span>':'')+'</td></tr>';}).join('')+
      '</tbody></table></div></div>';
    var waits=pays.filter(function(x){return x.status==='claimed';});
    if(waits.length){
      h+='<div class="ws-card"><h2>Booth fees to confirm <small>'+waits.length+'</small></h2><p class="sub">Vendors recorded these payments on their application. Match each one against your Square, PayPal or bank, then confirm it — the vendor sees the booth as paid right away.</p><ul class="ws-list">'+
        waits.map(function(x){var a=appById(x.application_id);
          return '<li class="ws-item"><div class="t"><b>'+esc((a&&a.business_name)||(a&&a.contact_name)||'Vendor')+'</b><span class="ws-chip gold">'+money(x.amount_cents)+'</span></div>'+
            '<div class="m"><span>'+esc(x.event_name||evName(x.event_id))+'</span><span>'+esc(x.method||'other')+(x.reference?' · '+esc(x.reference):'')+'</span><span>'+nice(String(x.claimed_at).slice(0,10),true)+'</span></div>'+
            '<div class="acts"><button class="ws-btn sm" type="button" data-bp="'+x.id+'" data-ok="1">Confirm paid</button>'+
            '<button class="ws-btn ghost sm" type="button" data-bp="'+x.id+'" data-ok="0">Not received</button></div></li>';}).join('')+'</ul></div>';
    }
    h+='<div class="ws-card"><h2>What runs by itself</h2><ul class="ws-small" style="display:grid;gap:6px;padding-left:16px">'+
      '<li>An approval past your booth limit becomes a waitlist place instead of an overbooking.</li>'+
      '<li>When an approved vendor withdraws or an offer expires, the next waitlisted vendor is promoted automatically and told.</li>'+
      '<li>Forms close on their deadline even if you forget.</li>'+
      '<li>Approved vendors get a booth reminder before the event so they show up paid.</li></ul></div>';
    return h;
  }

  /* ---------------- wiring ---------------- */
  function wire(){
    Array.prototype.forEach.call(root.querySelectorAll('[data-tab]'),function(b){
      b.addEventListener('click',function(){S.tab=b.getAttribute('data-tab');render();});
    });
    var nb=root.querySelector('[data-new]');
    if(nb)nb.addEventListener('click',function(){S.tab='programs';S.edit='new';render();});
    Array.prototype.forEach.call(root.querySelectorAll('[data-pick]'),function(b){
      b.addEventListener('click',function(){S.pick=b.getAttribute('data-pick');render();});
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-edit]'),function(b){
      b.addEventListener('click',function(){S.tab='programs';S.edit=b.getAttribute('data-edit');render();window.scrollTo({top:0,behavior:'smooth'});});
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-del]'),function(b){
      b.addEventListener('click',async function(){
        if(!confirm('Delete this program? Applications already sent are deleted with it.'))return;
        b.disabled=true;
        var r=await A.sb.from('market_programs').delete().eq('id',b.getAttribute('data-del'));
        if(r.error){b.disabled=false;return toast(r.error.message,'err');}
        await load();render();toast('Program deleted','ok');
      });
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-toggle]'),function(b){
      b.addEventListener('click',async function(){
        var p=programOf(b.getAttribute('data-toggle'));if(!p)return;
        b.disabled=true;
        var closed=p.closes_on&&p.closes_on<today();
        var next=!(p.is_open&&!closed);
        var patch=next?{is_open:true,closes_on:(p.closes_on&&p.closes_on<today())?null:p.closes_on}:{is_open:false};
        var r=await A.sb.from('market_programs').update(patch).eq('id',p.id);
        if(r.error){b.disabled=false;return toast(upgrade(r.error)?'Organizer Plus is needed to change this.':r.error.message,'err');}
        await load();render();toast(next?'Applications open':'Applications closed','ok');
      });
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-copy]'),function(b){
      b.addEventListener('click',async function(){
        var url=location.origin+location.pathname.replace(/desk\.html$/,'apply.html')+'?e='+encodeURIComponent(b.getAttribute('data-copy'));
        try{await navigator.clipboard.writeText(url);toast('Apply link copied','ok');}
        catch(_){prompt('Copy this apply link',url);}
      });
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-app]'),function(b){
      b.addEventListener('click',function(){decide(b.getAttribute('data-app'),b.getAttribute('data-st'),b);});
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-bp]'),function(b){
      b.addEventListener('click',async function(){
        b.disabled=true;
        var ok=b.getAttribute('data-ok')==='1';
        var r=await A.sb.rpc('booth_fee_confirm',{p_id:b.getAttribute('data-bp'),p_ok:ok});
        if(r.error){b.disabled=false;return toast(r.error.message,'err');}
        await load();render();toast(ok?'Booth fee confirmed':'Marked as not received','ok');
      });
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-kit]'),function(b){
      b.addEventListener('click',function(){showKit(b.getAttribute('data-kit'));});
    });
    var f=document.getElementById('dForm');
    if(f)wireForm(f);
  }

  function wireForm(f){
    var sel=document.getElementById('dEvent'),other=document.getElementById('dOtherRow');
    if(sel&&other){
      function sync(){other.classList.toggle('ws-hide',sel.value!=='__other');}
      sel.addEventListener('change',sync);sync();
    }
    var cancel=document.getElementById('dCancel');
    if(cancel)cancel.addEventListener('click',function(){S.edit=null;render();});
    f.addEventListener('submit',async function(e){
      e.preventDefault();
      var msg=document.getElementById('dMsg');
      function say(t,k){if(msg){msg.className='ws-msg '+(k||'');msg.textContent=t;}}
      var p=S.edit&&S.edit!=='new'?programOf(S.edit):null;
      var eventId=(sel&&sel.value==='__other')?((document.getElementById('dOtherId')||{}).value||'').trim():(sel?sel.value:'');
      var name=(document.getElementById('dOtherName')||{}).value||'';
      if(!eventId)return say('Pick the market this program is for.','err');
      var fee=Math.max(0,Math.round((parseFloat(document.getElementById('dFee').value)||0)*100));
      var cap=Math.max(0,parseInt(document.getElementById('dCap').value,10)||0);
      var types=String(document.getElementById('dTypes').value||'').split(',').map(function(s){return s.trim();}).filter(Boolean);
      var qs=String(document.getElementById('dQs').value||'').split('\n').map(function(s){return s.trim();}).filter(Boolean).map(function(line){
        var req=/\*\s*$/.test(line);line=line.replace(/\*\s*$/,'').trim();
        var parts=line.split('|').map(function(s){return s.trim();});
        var type=(parts[1]||'text').toLowerCase();
        var q={label:parts[0],required:req};
        if(/long|para/.test(type)){q.type='textarea';}
        else if(/select|choice/.test(type)){q.type='select';q.options=parts[2]?parts[2].split(';').map(function(s){return s.trim();}).filter(Boolean):['Yes','No'];}
        else q.type='text';
        return q;
      }).filter(function(q){return q.label;});
      var row={event_id:eventId,event_name:name||evName(eventId),event_date:document.getElementById('dDate').value||null,
        closes_on:document.getElementById('dClose').value||null,booth_capacity:cap,fee_cents:fee,
        booth_types:types.length?types:['10x10','10x20','other'],questions:qs,
        instructions:(document.getElementById('dInstr').value||'').trim()||null,
        auto_approve:document.getElementById('dAutoApp').checked,
        auto_waitlist:document.getElementById('dAutoWait').checked,
        is_open:true,organizer_id:A.user.id};
      var btn=document.getElementById('dSave');if(btn){btn.disabled=true;btn.textContent='Saving…';}
      try{
        var res;
        if(p)res=await A.sb.from('market_programs').update(row).eq('id',p.id).select().single();
        else res=await A.sb.from('market_programs').upsert(row,{onConflict:'organizer_id,event_id'}).select().single();
        if(res.error)throw res.error;
        S.edit=null;S.pick=res.data.id;S.tab='programs';
        await load();render();
        toast(p?'Program saved':'Applications open','ok');
      }catch(err){
        if(btn){btn.disabled=false;btn.textContent=p?'Save changes':'Open applications';}
        if(missing(err))return say('The desk tables are not installed yet.','err');
        say(upgrade(err)?'Organizer Plus unlocks the desk — your plan needs to be active on this account.':(err.message||'Could not save.'),'err');
      }
    });
  }

  async function decide(id,st,btn){
    if(btn){btn.disabled=true;}
    try{
      var patch={status:st};
      if(st==='attended')patch.paid_at=new Date().toISOString();
      var r=await A.sb.from('market_applications').update(patch).eq('id',id).select().single();
      if(r.error)throw r.error;
      var i=S.apps.findIndex(function(a){return a.id===id;});
      if(i>=0)S.apps[i]=r.data;
      var promoted=r.data.status==='waitlisted'&&st==='approved';
      render();
      toast(st==='attended'?'Marked paid':promoted?'Booths were full — moved to the waitlist':('Marked '+st),promoted?'err':'ok');
    }catch(err){
      if(btn)btn.disabled=false;
      toast(upgrade(err)?'That action is for the organizer of this market.':(err.message||'Could not update.'),'err');
    }
  }

  function showKit(id){
    var a=S.apps.filter(function(x){return x.id===id;})[0];if(!a)return;
    var kit=a.kit||{},ans=a.answers||{};
    var rows=[];
    Object.keys(kit).forEach(function(k){if(kit[k]&&k!=='user_id'&&!Array.isArray(kit[k]))rows.push([k.replace(/_/g,' '),kit[k]]);});
    Object.keys(ans).forEach(function(k){rows.push([k,ans[k]]);});
    var body=rows.map(function(r){return r[0]+': '+r[1];}).join('\n\n')||'The vendor did not attach a kit.';
    alert((a.business_name||'Vendor')+'\n\n'+body);
  }

  /* ---------------- boot ---------------- */
  Promise.all([A.ready,(P&&P.ready)?P.ready:Promise.resolve()]).then(async function(){
    if(!gate())return;
    if(!(await load()))return;
    render();
  }).catch(function(err){
    console.error('desk:',err);
    root.innerHTML=head('Organizer desk','Something went wrong','Refresh the page. If it keeps happening, email admin@jaxvendorevents.com.');
  });
  if(P&&P.on)P.on(function(){if(A.user&&root.querySelector('.ws-lock'))A.ready.then(function(){if(gate()){load().then(function(){render();});}});});
})();
