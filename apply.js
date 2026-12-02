/* Jax Vendor Events · apply to a market (Nov 23 2026).
   apply.html?e=<event id> shows one organizer's application program: booth types, fee, deadline and
   their own questions. The application goes into market_applications; the database fills the event,
   organizer and fee from the program (a browser cannot change them) and applies the capacity rules.
   No program listed yet? The page says who to contact and points at the listing's own apply link.
   apply.html with no ?e lists every market that is taking applications, grouped by county, and lets a
   vendor tick several and send one pass from the same apply kit (apply_batch). */
(function(){
  'use strict';
  var A=window.JVE_AUTH;
  var q=new URLSearchParams(location.search);
  var eid=(q.get('e')||'').trim();
  var root=document.getElementById('apRoot');
  var WS=window.WS||{esc:function(s){return String(s==null?'':s);},nice:function(s){return s;},money:function(c){return '$'+(c/100);},today:function(){return new Date().toISOString().slice(0,10);},toast:function(){}};
  var S={program:null,event:null,app:null,kit:null,pay:null,busy:false};
  if(!root)return;
  if(!A||!A.ready){root.innerHTML='<div class="ws-card"><h2>The application system didn’t load</h2><p class="sub">Check your connection and refresh. You can always email admin@jaxvendorevents.com.</p></div>';return;}

  function esc(s){return WS.esc(s);}
  function head(kick,title,sub,back){
    return '<div class="ws-head">'+(back?'<a class="ws-back" href="'+esc(back[0])+'"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>'+esc(back[1])+'</a>':'')+
      '<span class="ws-kick">'+kick+'</span><h1>'+title+'</h1><p>'+sub+'</p></div>';
  }
  function events(){var d=window.JVE_DATA;return (d&&d.events&&Array.isArray(d.events))?d.events:[];}
  function findEvent(id){var l=events();for(var i=0;i<l.length;i++)if(l[i].id===id)return l[i];return null;}
  function eventLabel(e,fallback){
    if(e&&e.name&&!e.locked)return e.name;
    if(e&&e.title)return e.title;
    return fallback||'Vendor market';
  }
  function missingTable(err){
    var m=String((err&&(err.message||err.error_description))||'');
    return /does not exist|schema cache|relation .* not found|Could not find the table/i.test(m);
  }
  function setupCard(){
    root.innerHTML=head('Market workspace','Applications aren’t switched on yet',
      'The vendor application engine needs its database tables. An admin adds them once by running supabase/migrations/20261123_market_workspace.sql in Supabase.','index.html#events')+
      '<div class="ws-card"><h2>In the meantime</h2><p class="sub">Every listing still shows how to reach the organizer. Vendor Pro members see the apply link on each market.</p>'+
      '<div class="ws-row"><a class="ws-btn" href="index.html#events">Browse markets</a><a class="ws-btn ghost" href="mailto:admin@jaxvendorevents.com">Email us</a></div></div>';
  }
  function statusChip(st){
    var map={submitted:['wait','Sent'],reviewing:['wait','In review'],approved:['ok','Approved'],waitlisted:['gold','Waitlisted'],
      declined:['mut','Not this time'],withdrawn:['mut','Withdrawn'],expired:['mut','Offer expired'],attended:['ok','Attended']};
    var x=map[st]||['mut',st];
    return '<span class="ws-chip '+x[0]+'">'+esc(x[1]||st)+'</span>';
  }
  function feeText(c){return c>0?WS.money(c)+' booth fee':'No booth fee listed';}

  /* ---------- one market ---------- */
  async function loadProgram(){
    var ev=findEvent(eid);
    S.event=ev;
    var res;
    try{
      res=await A.sb.from('market_programs_public')
        .select('id,event_id,event_name,is_open,closes_on,event_date,booth_capacity,fee_cents,booth_types,questions,instructions,organizer_name')
        .eq('event_id',eid).limit(1);
    }catch(err){res={error:err};}
    if(res.error){if(missingTable(res.error))return setupCard();
      root.innerHTML=head('Vendor application','We couldn’t load this form','Something went wrong on the way to the database. Refresh, or email admin@jaxvendorevents.com.','index.html#events');return;}
    var p=(res.data||[])[0];
    if(!p)return noProgram(ev);
    S.program=p;
    if(!S.event&&p.event_name)S.event={id:p.event_id,name:p.event_name,city:''};
    if(A.user)await loadMine();
    render();
  }

  function noProgram(ev){
    var name=esc(eventLabel(ev,'This market'));
    var apply=(ev&&(ev.apply||ev.signup_url))||'';
    var full=document.documentElement.getAttribute('data-access')==='full'||(A&&A.admin);
    var link=(full&&/^https?:\/\//i.test(apply||''))?'<a class="ws-btn" href="'+esc(apply)+'" target="_blank" rel="noopener">Open the organizer’s application <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10"/></svg></a>':'';
    root.innerHTML=head('Vendor application',esc(eventLabel(ev,'This market')),'This organizer takes applications outside Jax Vendor Events, so there is no one-form application here yet.','index.html#events')+
      '<div class="ws-card hi"><h2>Apply directly with the organizer</h2>'+
      '<p class="sub">'+esc(eventLabel(ev,'This market'))+(ev&&ev.city?' · '+esc(ev.city):'')+' has not opened an application program on the site. '+
      (full?'Use the link below, or track it by hand on your applications page.':'Vendor Pro members see the organizer’s own apply link on every listing.')+'</p>'+
      '<div class="ws-row">'+link+'<a class="ws-btn ghost" href="apps.html">Track it on my applications</a><a class="ws-btn ghost" href="index.html#events">Back to markets</a></div>'+
      (full?'':'<p class="ws-msg">Not a member yet? <a href="plans.html">See the plans</a>.</p>')+
      '</div>';
  }

  async function loadKit(){
    try{
      var kit=await A.sb.from('apply_kits').select('business_name,category,description,website,instagram,booth_size,booth_other,electricity,tent,price_range,contact_email,contact_phone').maybeSingle();
      S.kit=kit.data||null;
    }catch(_){S.kit=null;}
    /* what this vendor already answered elsewhere: the county pass prefills from it */
    S.past={};
    if(!A.user)return;
    try{
      var past=await A.sb.from('market_applications').select('answers').order('created_at',{ascending:false}).limit(20);
      (past.data||[]).forEach(function(row){
        var a=(row&&row.answers)||{};
        Object.keys(a).forEach(function(k){if(k!=='Notes'&&!S.past[k]&&a[k])S.past[k]=String(a[k]);});
      });
    }catch(_){}
  }
  async function loadMine(){
    var p=S.program;
    await loadKit();
    try{
      var mine=await A.sb.from('market_applications').select('*').eq('program_id',p.id).limit(1);
      S.app=(mine.data||[])[0]||null;
    }catch(_){S.app=null;}
    /* the booth fee record both sides agree on (booth_payments, written only by the two RPCs) */
    S.pay=null;
    if(S.app){
      try{
        var pay=await A.sb.from('booth_payments').select('*').eq('application_id',S.app.id).maybeSingle();
        S.pay=(pay&&pay.data)||null;
      }catch(_){S.pay=null;}
    }
  }

  /* ---------- render ---------- */
  function render(){
    var p=S.program,ev=S.event;
    var kick='Vendor application';
    var title=esc(eventLabel(ev,p.event_name));
    var bits=[];
    if(ev&&ev.city)bits.push(esc(ev.city));
    if(ev&&ev.county)bits.push(esc(ev.county)+' County');
    if(p.event_date)bits.push('Event '+WS.nice(p.event_date));
    else if(ev&&ev.dates&&ev.dates[0])bits.push('Event '+WS.nice(ev.dates[0]));
    var sub=bits.join(' · ')||'Florida vendor market';
    var h=head(kick,title,sub,'index.html#events');

    h+='<div class="ws-kpis">'+
      kpi(feeText(p.fee_cents),'Booth fee')+
      kpi(p.closes_on?WS.nice(p.closes_on):'Open until full','Applications close')+
      kpi(p.booth_capacity>0?String(p.booth_capacity):'No limit','Booths at this market')+
      kpi(esc(p.organizer_name||'The organizer'),'Organizer')+
      '</div>';

    if(S.app){h+=statusCard(S.app);h+=feeCard(S.app);}
    else if(!p.is_open||(p.closes_on&&p.closes_on<WS.today())){
      h+='<div class="ws-card hi"><h2>Applications are closed</h2><p class="sub">This market closed its applications'+(p.closes_on?' on '+WS.nice(p.closes_on):'')+'. Follow the organizer for the next date, or find another market open now.</p>'+
        '<div class="ws-row"><a class="ws-btn" href="apply.html">Markets taking applications</a><a class="ws-btn ghost" href="index.html#events">Browse all markets</a></div></div>';
    }else{
      h+=formCard(p,ev);
    }
    h+=howCard();
    root.innerHTML=h;
    if(S.app)wireStatus(S.app);else if(p.is_open)wireForm(p);
    if(S.app)wireFee(S.app);
  }
  function kpi(v,l,cls){return '<div class="ws-kpi'+(cls?' '+cls:'')+'"><b>'+v+'</b><small>'+esc(l)+'</small></div>';}
  function formCard(p,ev){
    var me=A.user||{};
    var kit=S.kit||{};
    var types=(p.booth_types&&p.booth_types.length)?p.booth_types:['10x10','10x20','other'];
    var h='<div class="ws-grid side"><div class="ws-card hi"><h2>Apply in one form</h2>'+
      '<p class="sub">'+(p.instructions?esc(p.instructions):'Your answers go straight to the organizer. You can withdraw any time before a decision.')+'</p>'+
      '<form class="ws-form" id="apForm" novalidate>'+
      '<div class="ws-two">'+
      field('apBusiness','Business name','text',kit.business_name||'',true)+
      field('apName','Your name','text','',true)+
      '</div><div class="ws-two">'+
      field('apEmail','Email','email',kit.contact_email||me.email||'',true)+
      field('apPhone','Phone','tel',kit.contact_phone||'',false)+
      '</div>'+
      '<label class="ws-field">Booth type<select id="apBooth">'+
        types.map(function(t){var sel=(kit.booth_size===t)?' selected':'';return '<option value="'+esc(t)+'"'+sel+'>'+esc(t==='other'?(kit.booth_other||'Other / my own setup'):t.replace('x','×'))+'</option>';}).join('')+
      '</select></label>';
    var qs=Array.isArray(p.questions)?p.questions:[];
    qs.forEach(function(qn,i){
      var label=typeof qn==='string'?qn:(qn.label||qn.q||'Question '+(i+1));
      var type=(qn&&qn.type)||'text';
      var req=!!(qn&&qn.required);
      if(type==='textarea'||type==='long'){
        h+='<label class="ws-field">'+esc(label)+'<textarea id="apQ'+i+'"'+(req?' data-req="1"':'')+'></textarea></label>';
      }else if(type==='select'&&qn.options){
        h+='<label class="ws-field">'+esc(label)+'<select id="apQ'+i+'"'+(req?' data-req="1"':'')+'><option value="">Pick one…</option>'+
          (qn.options||[]).map(function(o){return '<option>'+esc(o)+'</option>';}).join('')+'</select></label>';
      }else{
        h+='<label class="ws-field">'+esc(label)+(req?'':' <small>optional</small>')+'<input type="text" id="apQ'+i+'"'+(req?' data-req="1"':'')+'></label>';
      }
    });
    h+='<label class="ws-field">Anything else the organizer should know? <small>optional</small><textarea id="apNote" maxlength="800"></textarea></label>'+
      '<div class="ws-row"><button class="ws-btn" type="submit" id="apSend">'+(A.user?'Send my application':'Log in and send')+'</button>'+
      '<span class="ws-msg" id="apMsg" role="status" aria-live="polite"></span></div>'+
      '<p class="ws-small">Sending shares your apply kit (photos, documents, booth needs) with this organizer only. '+
      (S.kit?'<a href="apps.html">Edit your kit</a>.':'<a href="apps.html">Build your apply kit</a> to answer faster next time.')+'</p>'+
      '</form></div>'+
      '<div class="ws-card"><h2>What happens next</h2><ol class="ws-small" style="padding-left:18px;display:grid;gap:8px">'+
      '<li>Your application lands in the organizer’s desk right away.</li>'+
      '<li>They approve, waitlist or decline. Capacity is enforced automatically, so nobody is promised a booth twice.</li>'+
      '<li>Approved? Your booth is held for 7 days. Add it to your itinerary and pay the organizer directly.</li>'+
      '<li>Deadline and fee reminders come to you on the site and by email.</li></ol>'+
      (p.closes_on?'<p class="ws-note gold">Apply by <b>'+WS.nice(p.closes_on,true)+'</b>'+(WS.days(WS.today(),p.closes_on)>=0?' · '+WS.days(WS.today(),p.closes_on)+' days left':'')+'.</p>':'')+
      '<p class="ws-small">Jax Vendor Events takes no cut of booth fees and never holds your money.</p></div></div>';
    return h;
  }
  function field(id,label,type,val,req){
    return '<label class="ws-field">'+esc(label)+(req?'':' <small>optional</small>')+
      '<input id="'+id+'" type="'+type+'" value="'+esc(val)+'"'+(req?' required':'')+' autocomplete="'+(type==='email'?'email':type==='tel'?'tel':'organization')+'"></label>';
  }

  function wireForm(p){
    var f=document.getElementById('apForm');
    if(!f)return;
    f.addEventListener('submit',async function(e){
      e.preventDefault();
      if(S.busy)return;
      var msg=document.getElementById('apMsg');
      function say(t,k){if(msg){msg.className='ws-msg'+(k?' '+k:'');msg.textContent=t;}}
      if(!A.user){
        var next='apply.html?e='+encodeURIComponent(p.event_id);
        location.href='login.html?mode=signup&next='+encodeURIComponent(next)+'&why=apply';
        return;
      }
      var business=document.getElementById('apBusiness').value.trim();
      var name=document.getElementById('apName').value.trim();
      var email=document.getElementById('apEmail').value.trim();
      var phone=document.getElementById('apPhone').value.trim();
      var booth=document.getElementById('apBooth').value;
      var note=(document.getElementById('apNote')||{}).value||'';
      if(!business||!name||!email)return say('Add your business name, your name and an email so the organizer can reply.','err');
      if(!/^[^@\s]+@[^@\s.]+\.[^@\s]+$/.test(email))return say('That email doesn’t look right.','err');
      var answers={},missing='';
      var qs=Array.isArray(p.questions)?p.questions:[];
      qs.forEach(function(qn,i){
        var el=document.getElementById('apQ'+i);if(!el)return;
        var label=typeof qn==='string'?qn:(qn.label||qn.q||'Question '+(i+1));
        var v=(el.value||'').trim();
        if(qn&&qn.required&&!v&&!missing)missing=label;
        if(v)answers[label]=v;
      });
      if(missing)return say('Please answer: '+missing,'err');
      if(note.trim())answers['Notes']=note.trim();
      S.busy=true;
      var btn=document.getElementById('apSend');if(btn){btn.disabled=true;btn.textContent='Sending…';}
      var kit=null;
      if(S.kit){kit=Object.assign({},S.kit);delete kit.user_id;}
      var row={program_id:p.id,booth_type:booth,answers:answers,contact_name:name,business_name:business,
        email:email,phone:phone||null,kit:kit,status:'submitted'};
      try{
        var res=await A.sb.from('market_applications').insert(row).select().single();
        if(res.error)throw res.error;
        S.app=res.data;
        WS.toast('Application sent','ok');
        render();
        window.scrollTo({top:0,behavior:'smooth'});
      }catch(err){
        S.busy=false;
        if(btn){btn.disabled=false;btn.textContent='Send my application';}
        var m=String(err&&err.message||'');
        if(/already applied/i.test(m)||err.code==='23505'){await loadMine();render();WS.toast('You already applied','ok');return;}
        if(/deadline has passed|closed/i.test(m)){say(m,'err');return;}
        if(missingTable(err))return setupCard();
        say(/row-level security/i.test(m)?'Please log in again and retry.':(m||'Could not send. Try again in a minute.'),'err');
      }
    });
  }

  function statusCard(app){
    var p=S.program;
    var steps=[
      {k:'submitted',t:'Application sent',s:'The organizer has it.'},
      {k:'reviewing',t:'In review',s:'They are deciding; capacity is checked automatically.'},
      {k:'decision',t:app.status==='declined'?'Not this time':app.status==='waitlisted'?'On the waitlist':app.status==='withdrawn'?'Withdrawn':app.status==='expired'?'Offer expired':app.status==='attended'?'Wrapped up':'Approved',s:
        app.status==='approved'?('Booth held until '+(app.offer_expires_at?WS.nice(String(app.offer_expires_at).slice(0,10),true):'7 days')+'. Pay the organizer directly.'):
        app.status==='waitlisted'?'You are promoted automatically the moment a booth opens.':
        app.status==='declined'?(app.decision_note||'The organizer passed. Other markets are open.'):
        'The organizer will approve, waitlist or decline.'},
      {k:'itinerary',t:'On your itinerary',s:'Add the date so it sits with the rest of your season.'}
    ];
    var rank={submitted:1,reviewing:2,approved:3,waitlisted:3,declined:3,expired:3,withdrawn:2,attended:4};
    var at=rank[app.status]||1;
    var h='<div class="ws-card hi"><div class="ws-row between"><h2>Your application</h2>'+statusChip(app.status)+'</div>'+
      '<p class="sub">Sent '+(app.created_at?WS.nice(String(app.created_at).slice(0,10),true):'today')+
      (app.decided_at?' · decided '+WS.nice(String(app.decided_at).slice(0,10)):'')+
      ' · '+feeText(app.fee_cents||p.fee_cents)+'</p>'+
      '<div class="ws-tl">';
    steps.forEach(function(st,i){
      var done=i+1<at, now=i+1===at;
      h+='<div class="st'+(done?' done':'')+(now?' now':'')+'"><span class="dot"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></span>'+
        '<div><b>'+esc(st.t)+'</b><small>'+esc(st.s)+'</small></div></div>';
    });
    h+='</div><div class="ws-row" style="margin-top:14px">';
    if(app.status==='approved'||app.status==='attended'){
      h+='<a class="ws-btn" href="itinerary.html?add='+encodeURIComponent(app.id)+'">Add to my itinerary</a>';
    }
    if(['submitted','reviewing','waitlisted'].indexOf(app.status)>=0){
      h+='<button class="ws-btn ghost" type="button" data-withdraw>Withdraw</button>';
    }
    h+='<a class="ws-btn ghost" href="apps.html">All my applications</a></div>';
    if(app.decision_note)h+='<p class="ws-note">'+esc(app.decision_note)+'</p>';
    h+='</div>';
    return h;
  }
  function wireStatus(app){
    var b=document.querySelector('[data-withdraw]');
    if(!b)return;
    b.addEventListener('click',async function(){
      if(!confirm('Withdraw this application?'))return;
      b.disabled=true;
      try{
        var r=await A.sb.from('market_applications').update({status:'withdrawn'}).eq('id',app.id).select().single();
        if(r.error)throw r.error;
        S.app=r.data;render();WS.toast('Withdrawn','ok');
      }catch(err){b.disabled=false;WS.toast(/row-level security/i.test(String(err&&err.message))?'That link is for the organizer.':'Could not withdraw. Try again.','err');}
    });
  }

  /* ---------- booth fee (booth_payments, written only by booth_fee_claim / booth_fee_confirm) ---------- */
  var METHODS=[['square','Square (card)'],['paypal','PayPal'],['venmo','Venmo'],['cashapp','Cash App'],['zelle','Zelle'],['link','Card link'],['card','Card in person'],['cash','Cash'],['other','Other']];
  function methodName(m){for(var i=0;i<METHODS.length;i++)if(METHODS[i][0]===m)return METHODS[i][1];return 'Other';}
  function feeCard(app){
    var p=S.program||{},fee=app.fee_cents||p.fee_cents||0;
    if(!fee||(app.status!=='approved'&&app.status!=='attended'))return '';
    var pay=S.pay,st=pay?pay.status:null,org=esc(p.organizer_name||'the organizer');
    var h='<div class="ws-card hi"><div class="ws-row between"><h2>Booth fee</h2>'+
      (st==='confirmed'?'<span class="ws-chip ok">Paid</span>':st==='claimed'?'<span class="ws-chip wait">Awaiting confirmation</span>':st==='disputed'?'<span class="ws-chip err">Check the details</span>':'<span class="ws-chip gold">Due</span>')+'</div>';
    if(st==='confirmed'){
      return h+'<p class="sub">'+WS.money(pay.amount_cents||fee)+' paid with '+esc(methodName(pay.method))+
        (pay.reference?' · ref '+esc(pay.reference):'')+' · confirmed by '+org+(pay.confirmed_at?' on '+WS.nice(String(pay.confirmed_at).slice(0,10),true):'')+'.</p></div>';
    }
    if(st==='claimed'){
      h+='<p class="sub">You recorded '+WS.money(pay.amount_cents||fee)+' with '+esc(methodName(pay.method))+
        (pay.reference?' · ref '+esc(pay.reference):'')+' on '+WS.nice(String(pay.claimed_at).slice(0,10),true)+'. '+org+' confirms it in their desk.</p>'+
        '<p class="ws-small">Paid a different way, or the reference is wrong? Update it below.</p>';
    }else if(st==='disputed'){
      h+='<p class="sub">'+org+' couldn’t match your payment. Check the confirmation number and update it here, or message them from the listing.</p>';
    }else{
      h+='<p class="sub">'+WS.money(fee)+' to '+org+'. Pay them the way they asked'+(p.instructions?' ('+esc(p.instructions)+')':'')+
        ', then record it here so your booth counts as paid.</p>'+
        (S.event&&S.event.id?'<p class="ws-small">Their payment buttons (card, PayPal, Venmo, Zelle) are on the <a href="index.html#e='+encodeURIComponent(S.event.id)+'">market page</a>.</p>':'');
    }
    h+='<form class="ws-form" id="feeForm" novalidate><div class="ws-two">'+
      '<label class="ws-field">How did you pay?<select id="feeMethod">'+METHODS.map(function(m){return '<option value="'+m[0]+'"'+(pay&&pay.method===m[0]?' selected':'')+'>'+esc(m[1])+'</option>';}).join('')+'</select></label>'+
      '<label class="ws-field">Confirmation or reference <small>optional</small><input id="feeRef" type="text" maxlength="120" placeholder="Square receipt #, Venmo note, last 4" value="'+esc((pay&&pay.reference)||'')+'" autocomplete="off"></label>'+
      '</div><div class="ws-row"><button class="ws-btn" type="submit" id="feeSend">'+(st?'Update my payment':'I paid · record it')+'</button>'+
      '<span class="ws-msg" id="feeMsg" role="status" aria-live="polite"></span></div></form></div>';
    return h;
  }
  function wireFee(app){
    var f=document.getElementById('feeForm');if(!f)return;
    f.addEventListener('submit',async function(e){
      e.preventDefault();if(S.busy)return;
      var msg=document.getElementById('feeMsg'),b=document.getElementById('feeSend');
      function say(t,k){if(msg){msg.className='ws-msg'+(k?' '+k:'');msg.textContent=t;}}
      var method=document.getElementById('feeMethod').value,ref=document.getElementById('feeRef').value.trim();
      S.busy=true;if(b){b.disabled=true;b.textContent='Saving…';}
      try{
        var r=await A.sb.rpc('booth_fee_claim',{p_app:app.id,p_method:method,p_reference:ref||null});
        if(r.error)throw r.error;
        S.pay=r.data||null;S.busy=false;render();WS.toast('Payment recorded','ok');
      }catch(err){
        S.busy=false;if(b){b.disabled=false;b.textContent='I paid · record it';}
        if(missingTable(err))return say('Booth fee collection needs its database tables (migration 20261123).','err');
        say(String(err&&err.message||'')||'Could not save. Try again in a minute.','err');
      }
    });
  }

  function howCard(){    return '<div class="ws-card"><h2>One account, every market</h2><p class="sub">Applications, decisions and booth fees live in one list. Your itinerary turns approvals into a season you can actually work.</p>'+
      '<div class="ws-row"><a class="ws-btn ghost" href="apps.html">My applications</a><a class="ws-btn ghost" href="itinerary.html">My itinerary</a><a class="ws-btn ghost" href="plans.html">Plans &amp; features</a></div></div>';
  }

  /* ---------- open markets: tick several, send one pass ---------- */
  var pick={},ans={},booths={},rowById={};
  function countyOf(r){var ev=findEvent(r.event_id);return (ev&&ev.county)?String(ev.county).replace(/\s*County$/i,''):'';}
  function cityOf(r){var ev=findEvent(r.event_id);return (ev&&ev.city)||'';}
  function asksQuestions(r){
    var qs=Array.isArray(r.questions)?r.questions:[];
    for(var i=0;i<qs.length;i++)if(qs[i]&&qs[i].required)return true;
    return false;
  }
  function ticked(){return Object.keys(pick).filter(function(k){return pick[k];});}

  async function loadOpen(){
    var res;
    try{
      res=await A.sb.from('market_programs_public')
        .select('id,event_id,event_name,is_open,closes_on,event_date,fee_cents,booth_capacity,booth_types,questions,organizer_name')
        .order('closes_on',{ascending:true,nullsFirst:false}).limit(60);
    }catch(err){res={error:err};}
    if(res.error){
      if(missingTable(res.error))return setupCard();
      root.innerHTML=head('Vendor applications','We couldn’t load the open forms','Refresh in a minute, or browse the markets directly.','index.html#events')+'<div class="ws-card"><a class="ws-btn" href="index.html#events">Browse markets</a></div>';
      return;
    }
    var rows=res.data||[];
    var today=WS.today();
    rows=rows.filter(function(r){return r.is_open!==false&&(!r.closes_on||r.closes_on>=today);});
    rowById={};rows.forEach(function(r){rowById[r.id]=r;});
    if(A.user)await loadKit();
    var h=head('Vendor applications','Markets taking applications <em>right now</em>',
      'One profile, every open market: tick the ones you want and send once. Your apply kit goes with each application.');
    if(!rows.length){
      h+='<div class="ws-empty"><b>No open application forms yet</b><p>Organizers open these from their desk. Meanwhile every listing shows how to reach the organizer.</p><a class="ws-btn" href="index.html#events">Browse all markets</a></div>';
    }else{
      h+=batchCard(rows);
      var by={},order=[];
      rows.forEach(function(r){var c=countyOf(r)||'Elsewhere';if(!by[c]){by[c]=[];order.push(c);}by[c].push(r);});
      order.sort();
      order.forEach(function(c){
        h+='<section class="ws-card"><div class="ws-row between"><h2>'+esc(c==='Elsewhere'?'Other markets':c+' County')+'</h2>'+
          '<button class="ws-btn ghost sm" type="button" data-all="'+esc(c)+'" data-on="1">Select all</button></div>'+
          '<ul class="ws-list">'+by[c].map(batchRow).join('')+'</ul></section>';
      });
    }
    h+=howCard();
    root.innerHTML=h;
    if(rows.length)wireBatch();
  }

  function boothOptions(r){
    var list=(r.booth_types&&r.booth_types.length)?r.booth_types:['10x10','10x20','other'];
    var want=(S.kit&&S.kit.booth_size)||'';
    var sel=(booths[r.id]&&list.indexOf(booths[r.id])>=0)?booths[r.id]:(list.indexOf(want)>=0?want:list[0]);
    booths[r.id]=sel;
    return list.map(function(t){
      return '<option value="'+esc(t)+'"'+(t===sel?' selected':'')+'>'+esc(t==='other'?'Other / my own setup':t.replace('x','×'))+'</option>';
    }).join('');
  }
  function batchRow(r){
    var name=eventLabel(findEvent(r.event_id),r.event_name);
    var own=asksQuestions(r),id=esc(r.id);
    return '<li class="ws-item"><div class="t">'+
      '<label class="ap-pick"><input type="checkbox" data-pick="'+id+'"'+(pick[r.id]?' checked':'')+'> <b>'+esc(name)+'</b></label>'+
      (own?'<span class="ws-chip mut">Extra questions</span>':(r.fee_cents>0?'<span class="ws-chip gold">'+WS.money(r.fee_cents)+'</span>':'<span class="ws-chip mut">No fee listed</span>'))+'</div>'+
      '<div class="m"><span>'+(r.event_date?'Event '+WS.nice(r.event_date):'Dates in the listing')+(cityOf(r)?' · '+esc(cityOf(r)):'')+'</span>'+
      (r.closes_on?'<span>Apply by '+WS.nice(r.closes_on)+'</span>':'<span>Open until full</span>')+
      (r.organizer_name?'<span>'+esc(r.organizer_name)+'</span>':'')+'</div>'+
      '<div class="acts"><label class="ap-booth">Booth <select data-booth="'+id+'">'+boothOptions(r)+'</select></label>'+
      '<a class="ws-btn ghost sm" href="apply.html?e='+encodeURIComponent(r.event_id)+'">Open its form</a></div></li>';
  }

  /* every required question the ticked markets share, asked once */
  function questionList(){
    var seen={},out=[];
    ticked().forEach(function(id){
      var r=rowById[id];
      if(!r)return;
      (Array.isArray(r.questions)?r.questions:[]).forEach(function(q){
        if(!q||!q.required)return;
        var label=typeof q==='string'?q:(q.label||q.q||'');
        if(!label||seen[label])return;
        seen[label]=1;
        out.push({label:label,type:(q.type||'text'),options:(q.options||null)});
      });
    });
    return out;
  }
  function prefillFor(label){
    if(ans[label])return ans[label];
    var past=S.past||{};
    if(past[label])return past[label];
    var kit=S.kit||{},low=label.toLowerCase();
    if(/sell|product|describe|make/.test(low))return kit.description||kit.category||'';
    if(/website|site|url|link|shop/.test(low))return kit.website||'';
    if(/instagram|social/.test(low))return kit.instagram||'';
    if(/power|electric/.test(low))return kit.electricity?'Yes, I need power':'No power needed';
    if(/tent|canopy|umbrella/.test(low))return kit.tent?'Yes, I bring my own':'No tent';
    if(/price/.test(low))return kit.price_range||'';
    return '';
  }
  function drawQuestions(){
    var box=document.getElementById('bQs');
    if(!box)return;
    var qs=questionList();
    if(!qs.length){box.innerHTML='';return;}
    box.innerHTML='<div class="ws-card ap-qs"><h3>This county asks</h3>'+
      '<p class="ws-small">Asked once here, then sent to every market that requires it. Prefilled from your kit where it can.</p>'+
      qs.map(function(q,i){
        var id='bq'+i,val=prefillFor(q.label),lab=esc(q.label);
        if(q.type==='textarea'||q.type==='long'){
          return '<label class="ws-field">'+lab+'<textarea id="'+id+'" data-q="'+lab+'">'+esc(val)+'</textarea></label>';
        }
        if(q.type==='select'&&q.options&&q.options.length){
          return '<label class="ws-field">'+lab+'<select id="'+id+'" data-q="'+lab+'">'+
            (q.options.indexOf(val)>=0?'':'<option value="">Pick one…</option>')+
            q.options.map(function(o){return '<option'+(o===val?' selected':'')+'>'+esc(o)+'</option>';}).join('')+'</select></label>';
        }
        return '<label class="ws-field">'+lab+'<input type="text" id="'+id+'" data-q="'+lab+'" value="'+esc(val)+'"></label>';
      }).join('')+'</div>';
    Array.prototype.forEach.call(box.querySelectorAll('[data-q]'),function(el){
      var key=el.getAttribute('data-q');
      if(el.value)ans[key]=el.value;
      el.addEventListener('input',function(){ans[key]=el.value;});
      el.addEventListener('change',function(){ans[key]=el.value;});
    });
  }

  function batchCard(){
    var kit=S.kit||{};
    return '<div class="ws-card hi" id="apBatchCard"><h2>One pass, every market you tick</h2>'+
      '<p class="sub">'+(A.user?(kit.business_name?'Sending as <b>'+esc(kit.business_name)+'</b> · <a href="apps.html">edit your kit</a>':'<a href="apps.html">Build your apply kit</a> first — it is what every organizer receives.'):
        'Log in once and your apply kit fills every form below.')+'</p>'+
      '<form class="ws-form" id="apBatch" novalidate>'+
      '<label class="ws-field">Note to every organizer <small>optional</small><input id="bNote" type="text" maxlength="200" placeholder="Power, placement, arrival time"></label>'+
      '<div id="bQs"></div>'+
      '<div class="ws-row"><button class="ws-btn" type="submit" id="bSend" disabled>Pick a market below</button>'+
      '<span class="ws-msg" id="bMsg" role="status" aria-live="polite"></span>'+
      (A.user?'':'<a class="ws-btn ghost" href="login.html?mode=signup&amp;next='+encodeURIComponent('apply.html')+'&amp;why=apply">Log in</a>')+'</div>'+
      '<p class="ws-small">Each market still checks its own deadline and booth limit, and auto-approve still decides. Booth type is chosen per market, and a question a market requires is asked once here and sent with every application that needs it.</p>'+
      '<ul class="ws-res" id="bRes"></ul></div>';
  }

  function drawBatch(out){
    var box=document.getElementById('bRes');
    if(!box)return;
    box.innerHTML=out.map(function(x){
      var name=eventLabel(findEvent(x.event_id),x.event_name);
      var st=x.ok?(x.status||'submitted'):'',bad=String(x.error||'');
      var label=!x.ok?(/already applied/i.test(bad)?'Already applied':/deadline|closed/i.test(bad)?'Closed':/needs an answer/i.test(bad)?'Answer needed':/does not offer/i.test(bad)?'Booth not offered':'Didn’t send'):
        (st==='approved'?'Approved':st==='waitlisted'?'Waitlisted':'Sent');
      var cls=!x.ok?(/already applied/i.test(bad)?'mut':'err'):(st==='approved'?'ok':st==='waitlisted'?'gold':'wait');
      var bits=[];
      if(x.booth_type)bits.push(esc(String(x.booth_type).replace('x','×'))+' booth');
      var qn=x.answers?Object.keys(x.answers).filter(function(k){return k!=='Notes';}).length:0;
      if(qn)bits.push(qn+(qn===1?' answer':' answers'));
      return '<li class="ws-row between"><span>'+esc(name)+(bits.length?' <small>· '+bits.join(' · ')+'</small>':'')+'</span><span class="ws-chip '+cls+'"'+(bad?' title="'+esc(bad)+'"':'')+'>'+esc(label)+'</span></li>';
    }).join('')+(out.length?'<li class="ws-small"><a href="apps.html">Track every application</a></li>':'');
  }

  function wireBatch(){
    var form=document.getElementById('apBatch');
    if(!form)return;
    var btn=document.getElementById('bSend'),msg=document.getElementById('bMsg');
    function say(t,k){if(msg){msg.className='ws-msg'+(k?' '+k:'');msg.textContent=t;}}
    function count(){
      var n=ticked().length;
      if(btn){btn.disabled=!n;btn.textContent=!n?'Pick a market below':(n===1?'Apply to 1 market':'Apply to '+n+' markets');}
      drawQuestions();
    }
    Array.prototype.forEach.call(document.querySelectorAll('[data-pick]'),function(box){
      box.addEventListener('change',function(){
        var id=box.getAttribute('data-pick');
        if(box.checked)pick[id]=true;else delete pick[id];
        count();
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-booth]'),function(sel){
      sel.addEventListener('change',function(){booths[sel.getAttribute('data-booth')]=sel.value;});
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-all]'),function(b){
      b.addEventListener('click',function(){
        var c=b.getAttribute('data-all'),on=b.getAttribute('data-on')!=='0';
        Array.prototype.forEach.call(document.querySelectorAll('[data-pick]'),function(box){
          var row=rowById[box.getAttribute('data-pick')];
          if(!row||(countyOf(row)||'Elsewhere')!==c)return;
          box.checked=on;
          if(on)pick[row.id]=true;else delete pick[row.id];
        });
        b.setAttribute('data-on',on?'0':'1');
        b.textContent=on?'Clear':'Select all';
        count();
      });
    });
    count();
    form.addEventListener('submit',async function(e){
      e.preventDefault();
      if(S.busy)return;
      var ids=ticked();
      if(!ids.length)return;
      if(!A.user){location.href='login.html?mode=signup&next='+encodeURIComponent('apply.html')+'&why=apply';return;}
      if(!(S.kit||{}).business_name)return say('Build your apply kit first: every organizer receives it.','err');
      var answers={};
      Object.keys(ans).forEach(function(k){
        var v=String(ans[k]==null?'':ans[k]).trim();
        if(v)answers[k]=v;
      });
      var chosen={};
      ids.forEach(function(id){chosen[id]=booths[id]||null;});
      var note=((document.getElementById('bNote')||{}).value||'').trim();
      S.busy=true;if(btn){btn.disabled=true;btn.textContent='Sending…';}
      say('');
      try{
        var r=await A.sb.rpc('apply_batch',{p_programs:ids,p_booths:chosen,p_answers:answers,p_note:note||null});
        if(r.error)throw r.error;
        var out=Array.isArray(r.data)?r.data:[];
        var sent=out.filter(function(x){return x&&x.ok;}).length;
        drawBatch(out);
        pick={};
        Array.prototype.forEach.call(document.querySelectorAll('[data-pick]'),function(box){box.checked=false;});
        S.busy=false;if(btn){btn.disabled=true;btn.textContent='Sent';}
        drawQuestions();
        say(sent?(sent===1?'Application sent':'Sent to '+sent+' markets'):'Nothing was sent — see each market below.',sent?'ok':'err');
      }catch(err){
        S.busy=false;count();
        if(missingTable(err))return say('Batch apply needs its database function (migration 20261125).','err');
        say(String(err&&err.message||'')||'Could not send. Try again in a minute.','err');
      }
    });
  }

  async function start(){
    if(eid)await loadProgram();else await loadOpen();
  }
  A.ready.then(start).catch(function(err){
    console.error('apply:',err);
    root.innerHTML=head('Vendor application','Something went wrong','Refresh the page. If it keeps happening, email admin@jaxvendorevents.com.','index.html#events');
  });
})();
