/* Jax Vendor Events · plan gate (Nov 23 2026).
   One place that says what the member's plan unlocks, so every workspace page agrees:
     Starter (free)  · apply to markets, one itinerary with 3 stops, tracked by hand
     Vendor Pro $6/mo · unlimited itineraries and stops, .ics + run sheet, shared itinerary link
     Organizer Plus $29/mo · the organizer desk: programs, applicant pipeline, booth automation
   The database enforces the same limits (see supabase/migrations/20261123_market_workspace.sql);
   this only decides what to draw and where the upgrade button goes. */
(function(){
  'use strict';
  var PLANS={
    free:{id:'free',name:'Starter',price:'$0',interval:'',tier:null,
      line:'Find markets, apply, and plan a small season.',
      limits:{itineraries:1,stops:3,share:false,export:false,reminders:false,desk:false,automation:false}},
    'vendor-pro':{id:'vendor-pro',name:'Vendor Pro',price:'$6',interval:'/mo',tier:'vendor-pro',
      line:'Your whole season in one itinerary, on every device.',
      limits:{itineraries:Infinity,stops:Infinity,share:true,export:true,reminders:true,desk:false,automation:false}},
    'organizer-plus':{id:'organizer-plus',name:'Organizer Plus',price:'$29',interval:'/mo',tier:'organizer-plus',
      line:'Take applications, fill booths, publish the schedule.',
      limits:{itineraries:Infinity,stops:Infinity,share:true,export:true,reminders:true,desk:true,automation:true}}
  };
  var FEATURES={
    'apply':['Apply to any market','free','vendor-pro','organizer-plus'],
    'itinerary.one':['One itinerary, 3 stops','free','vendor-pro','organizer-plus'],
    'itinerary.unlimited':['Unlimited itineraries and stops','vendor-pro','organizer-plus'],
    'itinerary.export':['Calendar (.ics) and printable run sheet','vendor-pro','organizer-plus'],
    'itinerary.share':['Share a live itinerary link','vendor-pro','organizer-plus'],
    'itinerary.reminders':['Automatic deadline and fee reminders','vendor-pro','organizer-plus'],
    'desk':['Organizer desk: programs and applicants','organizer-plus'],
    'desk.automation':['Booth capacity, waitlist and offer automation','organizer-plus']
  };
  var state={plan:'free',A:null,admin:false};
  var subs=[];
  function emit(){subs.forEach(function(f){try{f(state);}catch(e){console.warn('plan:',e);}});}
  function compute(){
    var A=window.JVE_AUTH;
    if(!A||!A.user){state.plan='free';state.admin=false;return;}
    if(A.admin){state.plan='organizer-plus';state.admin=true;return;}
    var t=A.tiers||[];
    state.admin=false;
    state.plan=t.indexOf('organizer-plus')>=0?'organizer-plus':t.indexOf('vendor-pro')>=0?'vendor-pro':'free';
  }
  var ready=new Promise(function(res){
    var A=window.JVE_AUTH;
    if(!A||!A.ready){compute();res(state);return;}
    A.ready.then(function(){compute();emit();res(state);}).catch(function(){compute();res(state);});
  });
  var api={
    plans:PLANS,features:FEATURES,state:state,ready:ready,
    current:function(){return state.plan;},
    plan:function(){return PLANS[state.plan]||PLANS.free;},
    limits:function(){return (PLANS[state.plan]||PLANS.free).limits;},
    has:function(t){if(state.admin)return true;var A=window.JVE_AUTH;return !!(A&&A.tiers&&A.tiers.indexOf(t)>=0);},
    can:function(f){
      var row=FEATURES[f];if(!row)return true;
      if(state.admin)return true;
      for(var i=1;i<row.length;i++)if(row[i]===state.plan)return true;
      /* organizer-plus is a superset for the vendor tools */
      if(state.plan==='organizer-plus')return true;
      return false;
    },
    /* a page calls this to redraw what the member may use */
    on:function(f){subs.push(f);if(state.A!==undefined&&window.JVE_AUTH&&window.JVE_AUTH.user!==undefined)f(state);},
    /* href for the button that sells the plan a feature lives in */
    upgradeHref:function(f){
      var row=FEATURES[f]||[];
      var need=row.indexOf('vendor-pro')>0&&state.plan==='free'?'vendor-pro':'organizer-plus';
      return 'plans.html#'+need;
    }
  };
  window.JVE_PLAN=api;
  ready.then(function(s){s.A=window.JVE_AUTH||null;
    var A=window.JVE_AUTH;
    if(A&&A.user&&A.sb&&A.sb.rpc){
      A.sb.rpc('my_plan').then(function(r){
        if(!r.error&&r.data&&typeof r.data==='object'){
          state.server=r.data;
          if(state.admin)state.plan='organizer-plus';
          emit();
        }
      }).catch(function(){});
    }
  });
})();
