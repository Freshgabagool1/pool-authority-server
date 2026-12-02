// Regenerate a public town-centre gazetteer. No customer or Analytics data is used.
const fs = require('node:fs/promises'), path = require('node:path');
const { gzipSync } = require('node:zlib');
const JSZip = require('jszip');
async function main() {
 const base='https://download.geonames.org/export/dump/';
 const responses=await Promise.all(['cities500.zip','admin1CodesASCII.txt'].map(name=>fetch(base+name)));
 if(responses.some(r=>!r.ok))throw Error('GeoNames download failed');
 const [zipBytes,regionsText]=await Promise.all([responses[0].arrayBuffer(),responses[1].text()]);
 const zip=await JSZip.loadAsync(zipBytes);const cityText=await zip.file('cities500.txt').async('string');
 const regions=new Map(regionsText.trim().split('\n').map(line=>{const f=line.trim().split('\t');return[f[0],f[1]]}));
 const records=[];
 for(const line of cityText.trim().split('\n')) {
  const f=line.split('\t');const country=f[8],population=Number(f[14]);
  if(country!=='US' && population<15000 && f[7]!=='PPLC')continue;
  const region=regions.get(country+'.'+f[10]);if(!region)continue;
  records.push([country,region,[...new Set([f[1],f[2]])],Number(f[4]),Number(f[5])]);
 }
 records.sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
 const output=path.join(__dirname,'../data');await fs.mkdir(output,{recursive:true});
 const compressed=gzipSync(JSON.stringify(records),{level:9});
 await fs.writeFile(path.join(output,'analytics-towns.json.gz'),compressed);
 await fs.writeFile(path.join(output,'analytics-towns-source.json'),JSON.stringify({source:'GeoNames',urls:[base+'cities500.zip',base+'admin1CodesASCII.txt'],retrievedAt:new Date().toISOString(),license:'CC BY 4.0',licenseUrl:'https://creativecommons.org/licenses/by/4.0/',records:records.length,selection:'US places in cities500; international cities with population >=15000 or national capitals. Primary/ASCII names, region, and approximate centre coordinates only.'},null,2)+'\n');
 console.log(`Saved ${records.length} public town centres (${compressed.length} bytes compressed).`);
}
main().catch(e=>{console.error(e.message);process.exit(1)});
