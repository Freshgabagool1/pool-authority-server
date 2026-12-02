const assert = require('node:assert/strict');
const { randomUUID, generateKeyPairSync } = require('node:crypto');
const express = require('express');
const { createLeadRoutes } = require('../lib/leadRoutes');
const { createWebsiteAnalytics } = require('../lib/websiteAnalytics');

async function main() {
  const org='2067852e-f0d9-40a8-9553-7043ed13999d', lead=randomUUID();
  const outbox=new Map(); const deliveries=new Map();let providerCalls=0,acceptFailures=1;
  const profiles={ admin:{org_id:org,role:'admin'},tech:{org_id:org,role:'tech'},foreign:{org_id:randomUUID(),role:'admin'} };
  const client={
    from(table){ const filters={};const query={
      select(){return query;},eq(k,v){filters[k]=v;return query;},order(){return query;},
      async maybeSingle(){return {data:profiles[filters.id]||null};},
      async limit(){return {data:[...outbox.values()].filter(r=>r.org_id===filters.org_id&&r.lead_id===filters.lead_id&&r.status===filters.status).slice(0,1)};},
    };return query;},
    async rpc(name,p){
      if(name==='crm_prepare_lead_email'){
        if(p.p_actor!=='admin'||p.p_lead!==lead)return {error:{message:'Denied'}};
        if(outbox.has(p.p_id)){const r=outbox.get(p.p_id);return r.payload_hash===p.p_hash?{data:r}:{error:{message:'Conflict'}};}
        const r={id:p.p_id,lead_id:lead,org_id:org,to_address:'fixture@example.invalid',subject:p.p_subject,body:p.p_body,payload_hash:p.p_hash,status:'pending',created_at:new Date().toISOString()};outbox.set(p.p_id,r);return {data:r};
      }
      if(name==='crm_accept_lead_email'){
        if(acceptFailures-- >0)return {error:{message:'Temporary database failure'}};
        outbox.get(p.p_id).status='accepted';return {data:null};
      }
      throw Error('Unexpected RPC');
    },
  };
  const fetcher=async(url,init)=>{
    assert.equal(url,'https://api.resend.com/emails');providerCalls++;
    const sent=JSON.parse(init.body);assert.deepEqual(sent.to,['fixture@example.invalid']);assert.equal(sent.reply_to,'office@poolauthoritycny.com');
    const id=init.headers['Idempotency-Key'];
    if(deliveries.has(id))assert.deepEqual(sent,deliveries.get(id));else deliveries.set(id,sent);
    return {ok:true,json:async()=>({id:'mock-email'})};
  };
  const app=express();app.use(express.json());app.use('/api/leads',createLeadRoutes({supabase:client,
    authenticateUser:(req,res,next)=>{const id=req.headers.authorization;if(!id)return res.sendStatus(401);req.user={id};next();},
    rateLimit:()=>((req,res,next)=>next()),env:{RESEND_API_KEY:'mock'},fetcher}));
  const server=app.listen(0);await new Promise(resolve=>server.once('listening',resolve));
  const base=`http://127.0.0.1:${server.address().port}/api/leads`;
  try {
    const request=(route,user='admin',body)=>fetch(base+route,{method:body?'POST':'GET',headers:{...(user?{Authorization:user}:{}),'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
    assert.equal((await request('/analytics',null)).status,401);
    assert.equal((await request('/analytics','tech')).status,403);
    assert.equal((await request('/analytics','foreign')).status,403);
    assert.equal((await request('/analytics?days=999')).status,400);
    assert.equal((await (await request('/analytics')).json()).connected,false);
    const body={requestId:randomUUID(),subject:'Follow-up fixture',body:'Synthetic message only',to:'attacker@example.invalid'};
    assert.equal((await request(`/${lead}/email`,'tech',body)).status,403);
    assert.equal((await request(`/${lead}/email`,'foreign',body)).status,409);
    assert.equal((await request(`/${lead}/email`,'admin',body)).status,503); // provider accepted, database temporarily unavailable
    const recovered=await (await request(`/${lead}/email/pending`)).json();assert.equal(recovered.pending.id,body.requestId);
    assert.equal((await (await request(`/${lead}/email/pending`,'foreign')).json()).pending,null);
    assert.equal((await request(`/${lead}/email`,'admin',{...body,body:'Changed'})).status,409);
    assert.equal((await request(`/${lead}/email`,'admin',body)).status,200);
    assert.equal((await request(`/${lead}/email`,'admin',body)).status,200);
    assert.equal(deliveries.size,1);assert.equal(providerCalls,2);
    const old={...body,requestId:randomUUID()};await client.rpc('crm_prepare_lead_email',{p_id:old.requestId,p_actor:'admin',p_lead:lead,p_subject:old.subject,p_body:old.body,p_hash:require('node:crypto').createHash('sha256').update(JSON.stringify({leadId:lead,subject:old.subject,body:old.body})).digest('hex')});
    outbox.get(old.requestId).created_at=new Date(Date.now()-25*3600000).toISOString();
    assert.equal((await request(`/${lead}/email`,'admin',old)).status,409);assert.equal(providerCalls,2);
  } finally { server.closeAllConnections();await new Promise(resolve=>server.close(resolve)); }
  const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});let calls=0;let timestamp=Date.now();
  const report=createWebsiteAnalytics({now:()=>timestamp,env:{GA4_SERVICE_ACCOUNT_JSON:JSON.stringify({client_email:'fixture@example.invalid',private_key:privateKey.export({format:'pem',type:'pkcs8'})})},fetcher:async(url,init)=>{
    calls++;
    if(url.endsWith('/token')){assert.ok(String(init.body).includes('assertion='));return {ok:true,json:async()=>({access_token:'mock-token'})};}
    if(url.endsWith(':runReport'))return {ok:true,json:async()=>({rows:[]})};
    assert.equal(url,'https://analyticsdata.googleapis.com/v1beta/properties/566296739:batchRunReports');
    const payload=JSON.parse(init.body);assert.equal(payload.requests.length,4);
    assert.deepEqual(payload.requests[0].dimensionFilter.filter.inListFilter.values,['www.poolauthoritycny.com','poolauthoritycny.com']);
    assert.ok(!JSON.stringify(payload).includes('userId'));return {ok:true,json:async()=>({reports:Array.from({length:4},()=>({rows:[]}))})};
  }});
  assert.equal((await report(30)).connected,true);await report(30);assert.equal(calls,4);
  timestamp+=6*60000;await report(30);assert.equal(calls,7);
  console.log('PASS HTTP: authentication, role/tenant access, recipient binding, durable retries, expired-send protection, read-only GA reports and caching. No external mail or Google calls.');
}
main().catch(e=>{console.error(e);process.exit(1);});
