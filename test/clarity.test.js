const assert = require('node:assert/strict');
const test = require('node:test');
const { once } = require('node:events');
const express = require('express');
const { createClarityReport, clarityMetrics } = require('../lib/clarity');
const { createLeadRoutes } = require('../lib/leadRoutes');
const { CRM_ORG } = require('../lib/quo');

const env = { CLARITY_API_TOKEN: 'fixture-only' };
const hours = n => n * 3600000;
const group = (metricName, fields) => ({ metricName, information: [fields] });
const fixture = [
  group('Traffic', {totalSessionCount:'12',totalBotSessionCount:'5',distinctUserCount:'8',pagesPerSessionPercentage:1.5}),
  group('ScrollDepth', {averageScrollDepth:51.67}),
  group('DeadClickCount', {sessionsCount:'12',sessionsWithMetricPercentage:25,subTotal:46}),
  group('QuickbackClick', {sessionsCount:'12',sessionsWithMetricPercentage:8.33}),
  group('RageClickCount', {sessionsCount:'12',sessionsWithMetricPercentage:0}),
  group('ScriptErrorCount', {sessionsCount:'12',sessionsWithMetricPercentage:'0'}),
  group('PopularPages', {Url:'https://example.invalid/private-query', recording:'private'}),
];
const ok = () => ({ok:true,status:200,json:async()=>fixture});
test('project totals and reported session percentages only', () => {
  assert.deepEqual(clarityMetrics(fixture), {sessions:12,users:8,pagesPerSession:1.5,scrollDepth:51.67,
    deadClicks:25,quickReturns:8.33,rageClicks:0,scriptErrors:0});
  const incomplete = clarityMetrics([fixture[0],group('ScrollDepth',{averageScrollDepth:' '}),
    group('DeadClickCount',{sessionsCount:'12',sessionsWithMetricPercentage:101}),
    group('QuickbackClick',{sessionsCount:0,sessionsWithMetricPercentage:0})]);
  for(const field of ['deadClicks','quickReturns','rageClicks','scriptErrors','scrollDepth']) assert.equal(incomplete[field],null);
  const legacy=clarityMetrics([group('Traffic',{totalSessionCount:'2',distantUserCount:'1',PagesPerSessionPercentage:1.25})]);
  assert.equal(legacy.users,1);assert.equal(legacy.pagesPerSession,1.25);
  assert.equal(clarityMetrics([group('Traffic',{totalSessionCount:0,distinctUserCount:0}),fixture[2]]).deadClicks,null);
  for(const malformed of [null,{},[],[group('Traffic',{})],[group('Traffic',{totalSessionCount:-1})],
      [fixture[0],fixture[0]],[{metricName:'Traffic',information:[{},{}]}]]) assert.equal(clarityMetrics(malformed),null);
});
test('single private GET, no dimensions, coalesced and cached through six hours', async () => {
  let time=1000, sends=0;
  const report=createClarityReport({env,now:()=>time,fetcher:async(url,init)=>{
    sends++;
    assert.equal(url,'https://www.clarity.ms/export-data/api/v1/project-live-insights?numOfDays=3');
    assert.equal(init.headers.Authorization,'Bearer fixture-only');
    assert.equal(init.redirect,'error');assert.equal(init.method,'GET');assert(!init.body);
    return ok();
  }});
  const [a,b] = await Promise.all([report(),report()]);
  assert(a.available);assert.equal(a,b);assert.equal(a.hours,72);
  assert.doesNotMatch(JSON.stringify(a),/private|fixture-only|recording|subTotal|PopularPages/);
  time+=hours(5.9);await report();assert.equal(sends,1);
  time+=hours(.1);await report();assert.equal(sends,2);
  const disabled=createClarityReport({env:{},fetcher:async()=>{sends++;}});
  assert.equal((await disabled()).reason,'disconnected');assert.equal(sends,2);
});
test('mark stale, honor quota cooldown and expire old values even while cooling down', async () => {
  let time=0,sends=0;
  const report=createClarityReport({env,now:()=>time,fetcher:async()=>++sends===2?{ok:false,status:429}:ok()});
  const fresh=await report();time=hours(6);
  const stale=await report();
  assert.equal(stale.stale,true);assert.equal(stale.reason,'quota');assert.equal(stale.fetchedAt,fresh.fetchedAt);
  time=hours(25);assert.equal((await report()).available,false);assert.equal(sends,2);
  time=hours(31);assert.equal((await report()).stale,false);assert.equal(sends,3);
});
test('never return private errors or malformed data, including on expired access', async () => {
  for(const [result,reason] of [
    [async()=>{throw Error(env.CLARITY_API_TOKEN);},'unavailable'],
    [async()=>({ok:true,json:async()=>({error:'private'})}),'incomplete'],
    [async()=>({ok:false,status:401}),'authorization'],
    [async()=>({ok:false,status:403}),'authorization'],
  ]) {
    const report=createClarityReport({env,fetcher:result});
    assert.deepEqual(await report(),{available:false,reason});
  }
});
test('office reports honor login, role, active status, tenant, and no-store', async () => {
  const profiles={owner:{org_id:CRM_ORG,role:'owner'},admin:{org_id:CRM_ORG,role:'admin'},
    tech:{org_id:CRM_ORG,role:'tech'},inactive:{org_id:CRM_ORG,role:'admin',is_active:false},
    other:{org_id:'elsewhere',role:'owner'}};
  let reads=0;
  const app=express();
  app.use('/api/leads',createLeadRoutes({
    supabase:{from:()=>({select:()=>({eq:(_,id)=>({maybeSingle:async()=>({data:profiles[id]})})})})},
    authenticateUser:(req,res,next)=>{if(!req.headers.authorization)return res.sendStatus(401);req.user={id:req.headers.authorization};next();},
    env,fetcher:async()=>{reads++;return ok();},rateLimit:()=>(req,res,next)=>next()
  }));
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    const request=(path,role)=>fetch('http://127.0.0.1:'+server.address().port+'/api/leads/'+path,{headers:role?{Authorization:role}:{}});
    for(const path of ['clarity','analytics?days=7&sources=bad']) {
      assert.equal((await request(path)).status,401);
      for(const role of ['tech','inactive','other'])assert.equal((await request(path,role)).status,403);
    }
    assert.equal(reads,0);
    assert.equal((await request('analytics?days=7&sources=bad','admin')).status,400);
    for(const role of ['owner','admin']){
      const r=await request('clarity',role);
      assert.equal(r.status,200);assert.equal(r.headers.get('cache-control'),'no-store');
      assert.equal((await r.json()).metrics.deadClicks,25);
    }
    assert.equal(reads,1);
  } finally {server.close();server.closeAllConnections?.();}
});
