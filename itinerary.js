/* Jax Vendor Events · my itinerary (Nov 23 2026).
   A vendor's season, day by day: markets you applied to, booked or paid for, plus anything you sell at
   that isn't listed here. Free plan: one itinerary, three stops. Vendor Pro: unlimited, calendar
   export, printable run sheet and a public share link. The database enforces the same limits.
   itinerary.html#s=<slug> is the read-only public view (itinerary_public), no login needed. */
(function(){
  'use strict';
  var A=window.JVE_AUTH,WS=window.WS||{},P=window.JVE_PLAN;
  var root=document.getElementById('iRoot');
  if(!root||!A||!A.ready)return;
  var q=new URLSearchParams(location.search);
  var addApp=(q.get('add')||'').trim(),addEvent=(q.get('e')||'').trim();
  var share=(location.hash.match(/^#s=([A-Za-z0-9_-]{6,60})$/)||[])[1];
  var S={trips:[],stops:[],apps:[],cur:null,form:false,edit:null,busy:false};
  function esc(s){return WS.esc?WS.esc(s):String(s==null?'':s);}
  function nice(d,l){return WS.nice?WS.nice(d,l):d;}
  function money(c){return WS.money?WS.money(c):'$'+(c/100);}
  function today(){return WS.today?WS.today():new Date().toISOString().slice(0,10);}
  function toast(m,k){WS.toast?WS.toast(m,k):alert(m);}
  function head(kick,title,sub,back){return '<div class="ws-head">'+(back?'<a class="ws-back" href="'+esc(back[0])+'"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>'+esc(back[1])+'</a>':'')+
    '<span class="ws-kick">'+kick+'</span><h1>'+title+'</h1><p>'+sub+'</p></div>';}
  function missing(err){return /does not exist|schema cache|relation .* not found|Could not find the table/i.test(String(err&&(err.message||err.error_description)||''));}
  function upsell(){return /free plan|Vendor Pro|row-level security|permission denied/i.test(String(S.lasterr||''));}
  function kpi(v,l,cls){return '<div class="ws-kpi'+(cls?' '+cls:'')+'"><b>'+v+'</b><small>'+esc(l)+'</small></div>';}

  /* ---------------- public share view ---------------- */
  async function publicView(slug){
    document.title='Shared itinerary — Jax Vendor Events';
    try{
      var r=await A.sb.from('itinerary_public')
        .select('share_slug,name,season,notes,title,city,on_date,end_date,start_time,end_time,booth,status')
        .eq('share_slug',slug).order('on_date',{ascending:true});
      if(r.error)throw r.error;
      var rows=r.data||[];
      if(!rows.length){
        root.innerHTML=head('Shared itinerary','This link isn’t live','The vendor turned sharing off or the season was deleted.','index.html#events')+
          '<div class="ws-card"><a class="ws-btn" href="itinerary.html">Plan your own season</a></div>';
        return;
      }
      var first=rows[0];
      var h=head('Shared itinerary',esc(first.name||'Vendor season'),
        (first.season?esc(first.season)+' · ':'')+rows.length+' stop'+(rows.length===1?'':'s')+' · shared by a Jax Vendor Events member');
      h+=listHTML(rows.map(function(x){return {title:x.title,city:x.city,on_date:x.on_date,end_date:x.end_date,start_time:x.start_time,end_time:x.end_time,booth:x.booth,status:x.status};}),false);
      if(first.notes)h+='<p class="ws-note">'+esc(first.notes)+'</p>';
      h+='<div class="ws-card"><h2>Working a season like this?</h2><p class="sub">Build your own in minutes: add markets from your applications, spot double-bookings, export the calendar.</p>'+
        '<div class="ws-row"><a class="ws-btn" href="itinerary.html">Start my itinerary</a><a class="ws-btn ghost" href="plans.html">See plans</a></div></div>';
      root.innerHTML=h;
    }catch(err){
      root.innerHTML=head('Shared itinerary','We couldn’t load this link','It may have been turned off. Ask the vendor for a fresh link.','index.html#events');
    }
  }

  /* ---------------- loading ---------------- */
  async function load(){
    try{
      var t=await A.sb.from('itineraries').select('*').eq('owner_id',A.user.id).order('created_at',{ascending:true});
      if(t.error)throw t.error;
      S.trips=t.data||[];
    }catch(err){
      if(missing(err)){root.innerHTML=head('My itinerary','The itinerary needs its tables',
        'An admin adds them once by running supabase/migrations/20261123_market_workspace.sql in Supabase.')+
        '<div class="ws-card"><a class="ws-btn" href="index.html#events">Browse markets</a></div>';return false;}
      throw err;
    }
    if(!S.trips.length&&(addApp||addEvent))await newTrip(true);
    if(!S.trips.length){S.cur=null;S.stops=[];return true;}
    if(!S.cur||!S.trips.some(function(t){return t.id===S.cur;}))S.cur=S.trips[0].id;
    try{
      var s=await A.sb.from('itinerary_stops').select('*').eq('itinerary_id',S.cur).order('on_date',{ascending:true});
      S.stops=(s&&s.data)||[];
    }catch(_){S.stops=[];}
    try{
      var ap=await A.sb.from('market_applications')
        .select('id,event_id,event_name,event_date,status,fee_cents,booth_type,business_name')
        .eq('vendor_id',A.user.id).order('created_at',{ascending:false}).limit(200);
      S.apps=((ap&&ap.data)||[]).filter(function(a){return a.status==='approved'||a.status==='attended';});
    }catch(_){S.apps=[];}
    return true;
  }
  function trip(){return S.trips.filter(function(t){return t.id===S.cur;})[0]||null;}

  async function newTrip(quiet){
    if(!A.user)return null;
    var name='My season';
    if(!quiet){name=prompt('Name this itinerary','My '+new Date().getFullYear()+' season')||'';if(!name)return null;}
    try{
      var r=await A.sb.from('itineraries').insert({name:name.slice(0,80),owner_id:A.user.id}).select().single();
      if(r.error)throw r.error;
      S.trips.push(r.data);S.cur=r.data.id;S.stops=[];
      return r.data;
    }catch(err){
      S.lasterr=String(err&&err.message||'');
      toast(/free plan/i.test(S.lasterr)?'Starter keeps one itinerary — Vendor Pro adds unlimited seasons.':'Could not create the itinerary.','err');
      return null;
    }
  }

  /* ---------------- render ---------------- */
  function render(){
    if(!A.user){root.innerHTML=guest();return;}
    if(!S.trips.length){
      root.innerHTML=head('My itinerary','Your season, <em>one page</em>',
        'Every market you apply to, every booth you book, in date order — with fees, booth notes and a run sheet you can print or put in your calendar.')+
        '<div class="ws-empty"><b>Nothing planned yet</b><p>Start an itinerary, then add the markets you’re working. Approved applications drop in with one tap.</p>'+
        '<button class="ws-btn" type="button" data-newtrip>Start my season</button></div>'+benefits();
      wire();
      return;
    }
    var t=trip()||S.trips[0];
    var h=head('My itinerary',esc(t.name||'My season'),
      (t.season?esc(t.season)+' · ':'')+'Built from your applications. Private until you share it.','index.html#saved');
    h+='<div class="ws-kpis">'+kpi(S.stops.length,'Stops')+
      kpi(S.stops.filter(function(s){return s.status==='confirmed'||s.status==='paid'||s.status==='done';}).length,'Confirmed','ok')+
      kpi(money(S.stops.reduce(function(n,s){return n+(s.fee_cents||0);},0)),'Booth fees planned','gold')+
      kpi(money(S.stops.filter(function(s){return s.status==='paid'||s.status==='done';}).reduce(function(n,s){return n+(s.fee_cents||0);},0)),'Paid','ok')+'</div>';
    h+='<div class="ws-progs">'+S.trips.map(function(x){
      return '<button type="button" data-trip="'+x.id+'" aria-pressed="'+(x.id===S.cur)+'">'+esc(x.name||'Itinerary')+'</button>';
    }).join('')+'<button type="button" data-newtrip>+ New</button></div>';
    h+='<div class="ws-row between ws-noprint" style="margin-bottom:12px">'+
      '<div class="ws-row"><button class="ws-btn" type="button" data-addstop><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg> Add a stop</button>'+
      '<button class="ws-btn ghost" type="button" data-print>Print run sheet</button>'+
      '<button class="ws-btn ghost" type="button" data-ics>Calendar (.ics)</button></div>'+
      '<button class="ws-btn ghost" type="button" data-share>'+(t.is_public?'Sharing on · copy link':'Share itinerary')+'</button></div>';
    if(S.form)h+=stopForm();
    if(!S.stops.length){
      h+='<div class="ws-empty"><b>No stops yet</b><p>'+((S.apps.length)?'You have '+S.apps.length+' approved market'+(S.apps.length===1?'':'s')+' — add them in one tap.':'Add the markets you are working, or apply to one and it appears here.')+'</p>'+
        '<div class="ws-row" style="justify-content:center"><button class="ws-btn" type="button" data-addstop>Add a stop</button><a class="ws-btn ghost" href="apply.html">Find markets taking applications</a></div></div>';
    }else{
      h+=listHTML(S.stops,true);
      h+='<p class="ws-small">Two markets on the same day are marked so you never double-book yourself. Fees are what you owe the organizer — paid straight to them, never through us.</p>';
    }
    if(!P||!P.can||!P.can('itinerary.unlimited')){
      h+='<div class="ws-note gold ws-noprint">Starter plan: one itinerary, three stops, no calendar export or share link. <a href="plans.html#vendor-pro">Vendor Pro ($6/mo)</a> lifts all three.</div>';
    }
    root.innerHTML=h;wire();
  }

  function guest(){
    return head('My itinerary','Plan the season, <em>not the spreadsheet</em>',
      'Everything you applied to, everything you booked, in one schedule with fees and reminders.')+
      '<div class="ws-card hi"><h2>Free to start</h2><p class="sub">Create a free account and keep one itinerary with three stops. Vendor Pro makes it unlimited and adds a calendar file, a printable run sheet and a share link.</p>'+
      '<div class="ws-row"><a class="ws-btn" href="login.html?mode=signup&next=itinerary.html">Create a free account</a><a class="ws-btn ghost" href="login.html?next=itinerary.html">Log in</a><a class="ws-btn ghost" href="plans.html">Plans</a></div></div>'+benefits();
  }
  function benefits(){
    return '<div class="ws-grid two"><div class="ws-card"><h2>Built from your applications</h2><p class="sub">Approve a market and it lands here with the fee, booth type and date already filled in.</p></div>'+
      '<div class="ws-card"><h2>Never double-book</h2><p class="sub">Markets on the same day are flagged, so you never promise two organizers the same Saturday.</p></div>'+
      '<div class="ws-card"><h2>Ready for the road</h2><p class="sub">A printable run sheet per market, and a calendar file that works in Google, Apple and Outlook.</p></div>'+
      '<div class="ws-card"><h2>Yours alone</h2><p class="sub">Private by default. Share a live link only when you want to.</p></div></div>';
  }

  function groupByMonth(list){
    var out=[],key=null;
    list.slice().sort(function(a,b){return String(a.on_date).localeCompare(String(b.on_date));}).forEach(function(s){
      var k=String(s.on_date||'').slice(0,7);
      if(k!==key){key=k;out.push({month:k,items:[]});}
      out[out.length-1].items.push(s);
    });
    return out;
  }
  function listHTML(list,editable){
    var counts={};
    list.forEach(function(s){counts[s.on_date]=(counts[s.on_date]||0)+1;});
    var h='';
    groupByMonth(list).forEach(function(g){
      var d=WS.pd?WS.pd(g.month+'-01'):new Date(g.month+'-01');
      h+='<p class="ws-month">'+(d?d.toLocaleDateString('en-US',{month:'long',year:'numeric'}):g.month)+'</p><ul class="ws-stops">';
      g.items.forEach(function(s){
        var isPast=(s.on_date||'')<today();
        var clash=counts[s.on_date]>1;
        var d2=WS.pd?WS.pd(s.on_date):new Date(s.on_date);
        h+='<li class="ws-stop'+(clash?' conflict':'')+(isPast?' past':'')+'">'+
          '<div class="when"><small>'+(d2?d2.toLocaleDateString('en-US',{weekday:'short'}):'')+'</small><b>'+(d2?d2.getDate():'')+'</b><small>'+(d2?d2.toLocaleDateString('en-US',{month:'short'}):'')+'</small></div>'+
          '<div class="body"><b>'+esc(s.title)+'</b><div class="m">'+
          (s.city?'<span>'+esc(s.city)+'</span>':'')+
          (s.start_time?'<span>'+esc(String(s.start_time).slice(0,5))+(s.end_time?'–'+esc(String(s.end_time).slice(0,5)):'')+'</span>':'')+
          (s.end_date&&s.end_date!==s.on_date?'<span>to '+nice(s.end_date)+'</span>':'')+
          (s.booth?'<span>Booth '+esc(s.booth)+'</span>':'')+
          (s.fee_cents?'<span>'+money(s.fee_cents)+'</span>':'')+
          (clash?'<span class="ws-chip hot">Two markets this day</span>':'')+
          '</div>'+(s.notes?'<div class="m"><span>'+esc(s.notes)+'</span></div>':'')+
          '<div class="row">'+statusChip(s.status)+
          (editable?'<select class="ws-stopsel" data-st="'+s.id+'" aria-label="Status for '+esc(s.title)+'">'+
            [['planned','Planned'],['applied','Applied'],['confirmed','Confirmed'],['paid','Paid'],['done','Done']].map(function(o){
              return '<option value="'+o[0]+'"'+(s.status===o[0]?' selected':'')+'>'+o[1]+'</option>';}).join('')+'</select>'+
            '<button class="ws-btn sm ghost" type="button" data-estop="'+s.id+'">Edit</button>'+
            '<button class="ws-btn sm danger" type="button" data-dstop="'+s.id+'">Remove</button>':'')+
          '</div></div></li>';
      });
      h+='</ul>';
    });
    return h;
  }
  function statusChip(st){
    var map={planned:['mut','Planned'],applied:['wait','Applied'],confirmed:['ok','Confirmed'],paid:['gold','Paid'],done:['mut','Done']};
    var x=map[st]||['mut',st];return '<span class="ws-chip '+x[0]+'">'+esc(x[1])+'</span>';
  }

  function stopForm(){
    var s=S.edit?S.stops.filter(function(x){return x.id===S.edit;})[0]:null;
    var opts=S.apps.map(function(a){
      return '<option value="'+a.id+'"'+(s&&s.application_id===a.id?' selected':'')+'>'+esc(a.event_name||a.event_id)+' · '+nice(a.event_date||'')+'</option>';
    }).join('');
    return '<div class="ws-card hi" id="stopCard"><h2>'+(s?'Edit stop':'Add a stop')+'</h2>'+
      '<p class="sub">A market you applied to, or anything else you are selling at.</p>'+
      '<form id="stopForm">'+
      (S.apps.length?'<label class="ws-field">From an approved application <small>fills the market, date and fee</small><select id="sApp"><option value="">— none —</option>'+opts+'</select></label>':'')+
      '<label class="ws-field">Market / what you are doing<input id="sTitle" type="text" maxlength="120" required value="'+esc(s?s.title:'')+'" placeholder="Saturday farmers market"></label>'+
      '<div class="ws-three">'+
        '<label class="ws-field">Date<input id="sDate" type="date" required value="'+esc(s?s.on_date:'')+'"></label>'+
        '<label class="ws-field">End date <small>multi-day</small><input id="sEnd" type="date" value="'+esc(s&&s.end_date?s.end_date:'')+'"></label>'+
        '<label class="ws-field">Booth fee (USD)<input id="sFee" type="number" min="0" step="1" value="'+esc(s?((s.fee_cents||0)/100):'')+'"></label></div>'+
      '<div class="ws-three">'+
        '<label class="ws-field">Starts <small>optional</small><input id="sStart" type="time" value="'+esc(s&&s.start_time?String(s.start_time).slice(0,5):'')+'"></label>'+
        '<label class="ws-field">Ends <small>optional</small><input id="sEnd2" type="time" value="'+esc(s&&s.end_time?String(s.end_time).slice(0,5):'')+'"></label>'+
        '<label class="ws-field">Booth / spot<input id="sBooth" type="text" maxlength="40" value="'+esc(s&&s.booth?s.booth:'')+'" placeholder="A12, corner"></label></div>'+
      '<div class="ws-two">'+
        '<label class="ws-field">Town<input id="sCity" type="text" maxlength="60" value="'+esc(s&&s.city?s.city:'')+'" placeholder="Jacksonville"></label>'+
        '<label class="ws-field">Status<select id="sStatus">'+
          [['planned','Planned'],['applied','Applied'],['confirmed','Confirmed'],['paid','Paid'],['done','Done']].map(function(o){
            return '<option value="'+o[0]+'"'+(s&&s.status===o[0]?' selected':'')+'>'+o[1]+'</option>';}).join('')+'</select></label></div>'+
      '<label class="ws-field">Notes <small>load-in, contact, what to bring</small><textarea id="sNotes" maxlength="600">'+esc(s&&s.notes?s.notes:'')+'</textarea></label>'+
      '<div class="ws-row"><button class="ws-btn" type="submit" id="sSave">'+(s?'Save stop':'Add to itinerary')+'</button>'+
      '<button class="ws-btn ghost" type="button" data-cancel>Cancel</button><span class="ws-msg" id="sMsg" role="status" aria-live="polite"></span></div></form></div>';
  }

  /* ---------------- wiring ---------------- */
  function wire(){
    Array.prototype.forEach.call(root.querySelectorAll('[data-newtrip]'),function(b){
      b.addEventListener('click',async function(){var t=await newTrip(false);if(t){await load();render();}});
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-trip]'),function(b){
      b.addEventListener('click',async function(){S.cur=b.getAttribute('data-trip');S.form=false;S.edit=null;await load();render();});
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-addstop]'),function(b){
      b.addEventListener('click',function(){S.form=true;S.edit=null;render();var c=document.getElementById('stopCard');if(c)c.scrollIntoView({behavior:'smooth',block:'start'});});
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-estop]'),function(b){
      b.addEventListener('click',function(){S.form=true;S.edit=b.getAttribute('data-estop');render();var c=document.getElementById('stopCard');if(c)c.scrollIntoView({behavior:'smooth',block:'start'});});
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-dstop]'),function(b){
      b.addEventListener('click',async function(){
        if(!confirm('Remove this stop?'))return;
        var id=b.getAttribute('data-dstop');b.disabled=true;
        var r=await A.sb.from('itinerary_stops').delete().eq('id',id);
        if(r.error){b.disabled=false;return toast(r.error.message,'err');}
        S.stops=S.stops.filter(function(x){return x.id!==id;});render();toast('Removed','ok');
      });
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-st]'),function(sel){
      sel.addEventListener('change',async function(){
        var id=sel.getAttribute('data-st'),st=sel.value;
        var r=await A.sb.from('itinerary_stops').update({status:st}).eq('id',id).select().single();
        if(r.error){toast(r.error.message,'err');return;}
        var i=S.stops.findIndex(function(x){return x.id===id;});if(i>=0)S.stops[i]=r.data;
        render();
      });
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-print]'),function(b){b.addEventListener('click',function(){window.print();});});
    Array.prototype.forEach.call(root.querySelectorAll('[data-ics]'),function(b){
      b.addEventListener('click',function(){
        if(P&&P.can&&!P.can('itinerary.export'))return toast('Calendar export is part of Vendor Pro — see Plans.','err'),location.assign('plans.html#vendor-pro');
        downloadIcs();
      });
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-share]'),function(b){
      b.addEventListener('click',function(){shareTrip(b);});
    });
    var f=document.getElementById('stopForm');
    if(f)wireStop(f);
  }

  function wireStop(f){
    var appSel=document.getElementById('sApp');
    if(appSel)appSel.addEventListener('change',function(){
      var a=S.apps.filter(function(x){return x.id===appSel.value;})[0];if(!a)return;
      document.getElementById('sTitle').value=a.event_name||'';
      if(a.event_date)document.getElementById('sDate').value=String(a.event_date).slice(0,10);
      if(a.fee_cents!=null)document.getElementById('sFee').value=(a.fee_cents/100);
      if(a.booth_type)document.getElementById('sBooth').value=a.booth_type;
      document.getElementById('sStatus').value=a.status==='attended'?'paid':'confirmed';
    });
    var cancel=root.querySelector('[data-cancel]');
    if(cancel)cancel.addEventListener('click',function(){S.form=false;S.edit=null;render();});
    f.addEventListener('submit',async function(e){
      e.preventDefault();
      var msg=document.getElementById('sMsg');
      function say(t,k){if(msg){msg.className='ws-msg '+(k||'');msg.textContent=t;}}
      var title=document.getElementById('sTitle').value.trim();
      var date=document.getElementById('sDate').value;
      if(!title||!date)return say('A market name and a date are needed.','err');
      var fee=Math.max(0,Math.round((parseFloat(document.getElementById('sFee').value)||0)*100));
      var row={itinerary_id:S.cur,owner_id:A.user.id,title:title.slice(0,120),on_date:date,
        end_date:document.getElementById('sEnd').value||null,
        start_time:document.getElementById('sStart').value||null,
        end_time:document.getElementById('sEnd2').value||null,
        city:document.getElementById('sCity').value.trim()||null,
        booth:document.getElementById('sBooth').value.trim()||null,
        fee_cents:fee,status:document.getElementById('sStatus').value,
        notes:document.getElementById('sNotes').value.trim()||null,
        application_id:(appSel&&appSel.value)?appSel.value:null};
      var btn=document.getElementById('sSave');if(btn){btn.disabled=true;btn.textContent='Saving…';}
      try{
        var r=S.edit?await A.sb.from('itinerary_stops').update(row).eq('id',S.edit).select().single()
                    :await A.sb.from('itinerary_stops').insert(row).select().single();
        if(r.error)throw r.error;
        S.form=false;S.edit=null;
        await load();render();toast('Added to your itinerary','ok');
        if(addApp){addApp='';}
      }catch(err){
        if(btn){btn.disabled=false;btn.textContent=S.edit?'Save stop':'Add to itinerary';}
        var m=String(err&&err.message||'');
        if(/free plan/i.test(m)){say('Starter keeps three stops. Vendor Pro makes the itinerary unlimited.','err');return;}
        if(missing(err)){say('The itinerary tables are not installed yet.','err');return;}
        say(m||'Could not save.','err');
      }
    });
  }

  async function shareTrip(b){
    var t=trip();if(!t)return;
    if(P&&P.can&&!P.can('itinerary.share')&&!t.is_public){
      toast('A share link is part of Vendor Pro.','err');return location.assign('plans.html#vendor-pro');
    }
    b.disabled=true;
    try{
      var r=await A.sb.from('itineraries').update({is_public:!t.is_public}).eq('id',t.id).select().single();
      if(r.error)throw r.error;
      var i=S.trips.findIndex(function(x){return x.id===t.id;});if(i>=0)S.trips[i]=r.data;
      if(r.data.is_public&&r.data.share_slug){
        var url=location.origin+location.pathname+'#s='+r.data.share_slug;
        try{await navigator.clipboard.writeText(url);toast('Share link copied','ok');}catch(_){prompt('Copy the share link',url);}
      }else toast('Sharing off','ok');
      render();
    }catch(err){
      b.disabled=false;
      toast(/free plan|Vendor Pro/i.test(String(err&&err.message))?'A share link is part of Vendor Pro.':(err.message||'Could not change sharing.'),'err');
    }
  }

  function pad(n){return String(n).padStart(2,'0');}
  function icsDate(d){return String(d).replace(/-/g,'');}
  function downloadIcs(){
    var t=trip();if(!t||!S.stops.length)return toast('Add a stop first.','err');
    var lines=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Jax Vendor Events//Itinerary//EN','CALSCALE:GREGORIAN'];
    S.stops.forEach(function(s){
      var end=s.end_date||s.on_date;
      var d=WS.pd?WS.pd(end):new Date(end);if(d)d.setDate(d.getDate()+1);
      var dtend=d?WS.iso(d).replace(/-/g,''):icsDate(end);
      lines.push('BEGIN:VEVENT');
      lines.push('UID:'+s.id+'@jaxvendorevents.com');
      lines.push('DTSTAMP:'+new Date().toISOString().replace(/[-:]/g,'').split('.')[0]+'Z');
      lines.push('DTSTART;VALUE=DATE:'+icsDate(s.on_date));
      lines.push('DTEND;VALUE=DATE:'+dtend);
      lines.push('SUMMARY:'+icsEscape(s.title));
      if(s.city)lines.push('LOCATION:'+icsEscape(s.city));
      var desc=[s.booth?'Booth '+s.booth:'',s.fee_cents?'Fee '+money(s.fee_cents):'',s.notes||'',statusChipText(s.status)].filter(Boolean).join(' · ');
      if(desc)lines.push('DESCRIPTION:'+icsEscape(desc));
      lines.push('END:VEVENT');
    });
    lines.push('END:VCALENDAR');
    var blob=new Blob([lines.join('\r\n')],{type:'text/calendar;charset=utf-8'});
    var a=document.createElement('a');a.href=URL.createObjectURL(blob);
    a.download=(String(t.name||'itinerary').replace(/[^\w-]+/g,'-').toLowerCase())+'.ics';
    document.body.appendChild(a);a.click();setTimeout(function(){URL.revokeObjectURL(a.href);a.remove();},400);
    toast('Calendar file downloaded','ok');
  }
  function icsEscape(s){return String(s||'').replace(/\\/g,'\\\\').replace(/;/g,'\\;').replace(/,/g,'\\,').replace(/\n/g,'\\n');}
  function statusChipText(st){return ({planned:'Planned',applied:'Applied',confirmed:'Confirmed',paid:'Paid',done:'Done'})[st]||st;}

  /* ---------------- boot ---------------- */
  if(share){A.ready.then(function(){publicView(share);});return;}
  A.ready.then(async function(){
    if(!A.user){root.innerHTML=guest();return;}
    if(!(await load()))return;
    render();
    if(addApp||addEvent){
      var pre=addApp?S.apps.filter(function(a){return a.id===addApp;})[0]:null;
      S.form=true;S.edit=null;render();
      if(pre){
        var sel=document.getElementById('sApp');
        if(sel){sel.value=pre.id;sel.dispatchEvent(new Event('change'));}
      }else if(addEvent){
        var ttl=document.getElementById('sTitle');
        if(ttl&&!ttl.value)ttl.value=addEvent;
      }
      var c=document.getElementById('stopCard');if(c)c.scrollIntoView({behavior:'smooth',block:'start'});
    }
  }).catch(function(err){
    console.error('itinerary:',err);
    root.innerHTML=head('My itinerary','Something went wrong','Refresh the page. Your stops are safe in your account.');
  });
})();
