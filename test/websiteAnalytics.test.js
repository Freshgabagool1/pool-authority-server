const assert=require('node:assert/strict');
const {generateKeyPairSync}=require('node:crypto');
const {createWebsiteAnalytics,reportDateRange,dailyTraffic}=require('../lib/websiteAnalytics');
const {resolveAnalyticsTown}=require('../lib/analyticsGeography');
const response=(dimensions,metrics,values=[],metadata={})=>({dimensionHeaders:dimensions.map(name=>({name})),metricHeaders:metrics.map(name=>({name})),rows:values.map(([d,m])=>({dimensionValues:d.map(value=>({value:String(value)})),metricValues:m.map(value=>({value:String(value)}))})),rowCount:values.length,metadata:{timeZone:'America/New_York',...metadata}});
const metricNames=['sessions','activeUsers','screenPageViews'];
const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const env={GA4_SERVICE_ACCOUNT_JSON:JSON.stringify({client_email:'fixture@example.invalid',private_key:privateKey.export({format:'pem',type:'pkcs8'})})};
async function main(){
 assert.deepEqual(reportDateRange(7,Date.parse('2026-12-02T03:00:00Z'),'America/New_York'),{startDate:'2026-11-25',endDate:'2026-12-01'});
 assert.deepEqual(reportDateRange(7,Date.parse('2026-11-02T06:00:00Z'),'America/New_York'),{startDate:'2026-10-27',endDate:'2026-11-02'});
 const range={startDate:'2026-11-01',endDate:'2026-11-03'};
 const dates=response(['date'],metricNames,[[['20261101'],[3,2,5]],[['20261103'],[4,2,8]]]);
 let dense=dailyTraffic(dates,range);assert.equal(dense.length,3);assert.equal(dense[1].sessions,0);assert.equal(dense[2].partial,true);
 dense=dailyTraffic({...dates,metadata:{subjectToThresholding:true}},range);assert.equal(dense[1].sessions,null);assert.equal(dense[1].missing,true);
 dense=dailyTraffic({...dates,metadata:{samplingMetadatas:[{samplesReadCount:'10',samplingSpaceSize:'100'}]}},range);assert.equal(dense[1].sessions,null);assert.equal(dense[1].missing,true);
 const fayNY=resolveAnalyticsTown({city:'Fayetteville',region:'New York',countryId:'US'}),fayNC=resolveAnalyticsTown({city:'Fayetteville',region:'North Carolina',countryId:'US'});
 assert(fayNY&&fayNC);assert(fayNY.latitude>42&&fayNY.latitude<44);assert(fayNC.latitude<36);
 for(const city of ['Syracuse','Manlius','Skaneateles','Cazenovia'])assert(resolveAnalyticsTown({city,region:'New York',countryId:'US'}),city);
 assert.equal(resolveAnalyticsTown({city:'Fayetteville',region:'Missing',countryId:'US'}),null);
 assert.equal(resolveAnalyticsTown({city:'(not set)',region:'New York',countryId:'US'}),null);
 let calls=[],time=Date.parse('2026-12-02T14:00:00Z'),failGeo=false,failDaily=false;
 const fetcher=async(url,init)=>{
  calls.push(url);if(url.endsWith('/token'))return {ok:true,json:async()=>({access_token:'synthetic-token'})};
  const payload=JSON.parse(init.body);const requests=payload.requests||[payload];
  if (requests.length === 2) {
   const [daily,period]=requests;
   assert.deepEqual(daily.dimensions,[{name:'date'}]);
   assert.deepEqual(period.dimensions,[]);
   assert.equal(daily.keepEmptyRows,true);
   for(const r of requests) {
    assert.deepEqual(r.metrics.map(m=>m.name),metricNames);
    assert.deepEqual(r.dateRanges,[{startDate:'2026-11-26',endDate:'2026-12-02'}]);
    const [host,options]=r.dimensionFilter.andGroup.expressions;
    assert.equal(host.filter.fieldName,'hostName');
    assert.deepEqual(host.filter.inListFilter.values,['www.poolauthoritycny.com','poolauthoritycny.com']);
    const tuples=options.orGroup.expressions.map(group=>group.andGroup.expressions.map(({filter})=>{
     assert.equal(filter.stringFilter.matchType,'EXACT');
     assert.equal(filter.stringFilter.caseSensitive,true);
     return [filter.fieldName,filter.stringFilter.value];
    }));
    assert.deepEqual(tuples.map(t=>Object.fromEntries(t)).sort((a,b)=>a.sessionSource.localeCompare(b.sessionSource)),[
     {sessionSource:'bing',sessionMedium:'organic',sessionDefaultChannelGroup:'Organic Search'},
     {sessionSource:'site0.example',sessionMedium:'referral',sessionDefaultChannelGroup:'Referral'}]);
   }
   return {ok:true,json:async()=>({reports:[
     response(['date'],metricNames,[[['20261128'],[2,1,6]],[['20261201'],[1,1,2]]],{subjectToThresholding:true}),
     response([],metricNames,[[[],[3,1,8]]]),
   ]})};
  }
  for(const r of requests){assert.deepEqual(r.dimensionFilter.filter.inListFilter.values,['www.poolauthoritycny.com','poolauthoritycny.com']);assert.equal(r.dateRanges[0].startDate,'6daysAgo');assert(!JSON.stringify(r).includes('userId'));}
  if(payload.requests){
   assert.equal(payload.requests.length,4);
   const acquisition=payload.requests[2];
   assert.equal(acquisition.limit,'1000');
   const dims=['sessionSource','sessionMedium','sessionDefaultChannelGroup'];
   assert.deepEqual(acquisition.dimensions.map(d=>d.name),dims);
   const rows=Array.from({length:20},(_,i)=>[['site'+i+'.example','referral','Referral'],[2,1]]);
   rows.push([['bing','organic','Organic Search'],[1,1]]);
   return {ok:true,json:async()=>({reports:[response([],['sessions','activeUsers','screenPageViews','engagementRate'],[[[],[15,7,30,.7]]]),response(['pagePath'],['screenPageViews','activeUsers']),{...response(dims,['sessions','activeUsers'],rows,{subjectToThresholding:failGeo}),rowCount:failGeo?1024:rows.length},response(['eventName'],['eventCount'])]})};
  }
  if(payload.dimensions[0].name==='date'){if(failDaily)throw Error('Synthetic date failure');assert.equal(payload.limit,'7');return {ok:true,json:async()=>response(['date'],metricNames,[[['20261201'],[15,7,30]]])};}
  assert.equal(payload.limit,'500');if(failGeo)return {ok:false,json:async()=>({error:'Synthetic location failure'})};
  return {ok:true,json:async()=>({...response(['city','region','country','countryId'],metricNames,[[['Fayetteville','New York','United States','US'],[10,5,20]],[['(not set)','New York','United States','US'],[5,2,10]]],{subjectToThresholding:true}),rowCount:600})};
 };
 const report=createWebsiteAnalytics({env,fetcher,now:()=>time});
 const [a,b]=await Promise.all([report(7),report(7)]);assert.equal(a,b);assert.equal(calls.length,4);assert.equal(a.daily.length,7);assert.equal(a.totals.activeUsers,7);assert.equal(a.locations[0].latitude,fayNY.latitude);assert.equal(a.locations[1].latitude,null);assert(a.locationsTruncated);assert(a.locationQuality.thresholded);
 assert.equal(a.acquisitionRowCount,21);assert.equal(a.acquisitionTruncated,false);
 assert.deepEqual(a.acquisition[20],{sessionSource:'bing',sessionMedium:'organic',sessionDefaultChannelGroup:'Organic Search',sessions:1,activeUsers:1});
 await report(7);assert.equal(calls.length,4);
 assert.equal(a.sourceKeys.length,21);
 const keys=[a.sourceKeys[0],a.sourceKeys[20]];
 for(const invalid of ['',keys,'all','foo.bar',keys[0]+','+keys[0],Array(101).fill(keys[0]).join(',')]){
  assert.equal((await report(7,invalid)).invalid,true);
 }
 assert.equal((await report(7,'f'.repeat(20))).stale,true);
 assert.equal(calls.length,4);
 const [slice,again]=await Promise.all([report(7,keys.join(',')),report(7,keys.slice().reverse().join(','))]);
 assert.equal(slice,again);assert.equal(calls.length,5);
 assert.equal(slice.filtered,true);assert.equal(slice.daily.length,7);assert.equal(slice.daily[0].sessions,null);
 assert.equal(slice.daily[2].sessions,2);assert.equal(slice.daily[5].sessions,1);
 assert.equal(slice.totals.activeUsers,1);assert.equal(slice.totals.screenPageViews,8);
 assert.equal(slice.locations,undefined);assert.equal(slice.acquisition,undefined);
 time+=6*60000;failGeo=true;const partial=await report(7);assert(partial.connected);assert.equal(partial.locationsStatus,'unavailable');assert.equal(partial.locations,null);assert.equal(partial.dailyStatus,'ready');assert.equal(calls.filter(url=>url.endsWith('/token')).length,1);
 assert.equal(partial.acquisitionTruncated,true);assert.equal(partial.acquisitionQuality.thresholded,true);
 time+=31000;failGeo=false;failDaily=true;const partialDates=await report(7);assert.equal(partialDates.daily,null);assert.equal(partialDates.dailyStatus,'unavailable');assert.equal(partialDates.locationsStatus,'ready');
 await assert.rejects(()=>report(999));
 assert.equal((await createWebsiteAnalytics({env:{}})(7)).connected,false);
 console.log('PASS: GA report contract, single-flight caching, dates/DST, withheld gaps, partial failures, town/state matching, unknown locations and truncation. Synthetic data only.');
 if(process.argv.includes('--fixture'))require('node:fs').writeFileSync('tmp/analytics-api-fixture.json',JSON.stringify(a,null,2));
}
main().catch(e=>{console.error(e);process.exit(1)});
