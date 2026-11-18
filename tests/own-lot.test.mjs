import assert from 'node:assert/strict';
import handler from '../api/lead.js';
for (const k of ['SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY','NOTIFICATION_EMAIL']) delete process.env[k];
process.env.RESEND_API_KEY='test';
let emails=[];
globalThis.fetch=async (url,opts)=>{ assert.ok(String(url).includes('resend')); emails.push(JSON.parse(opts.body)); return {ok:true}; };
const lead={name:'Test Lot Owner',phone:'6615550100',email:'owner@example.com',inquiryType:'own-lot',parcelLocation:'Tehachapi <parcel>',when:'Not sure yet',timeline:'Build on my lot — feasibility conversation',notes:'Discuss access',source:'Build on your lot'};
async function run(body,headers={}){const out={}; await handler({method:'POST',body,headers},{setHeader(k,v){out[k]=v;},status(c){out.code=c;return this;},json(b){out.body=b;return this;},end(){}});return out;}
for(const patch of [{parcelLocation:''},{when:''}]){assert.equal((await run({...lead,...patch})).code,400);assert.equal(emails.length,0);}
assert.equal((await run(lead)).code,200);
assert.match(emails[0].subject,/Own lot feasibility/);
assert.match(emails[0].html,/Parcel location: Tehachapi &lt;parcel&gt;/);
assert.match(emails[0].html,/Not sure yet/);
assert.equal((await run(lead,{'content-type':'application/x-www-form-urlencoded'})).code,303);
console.log('Own-lot validation, routing, escaped email and no-JS response checks passed (mocked; no live lead).');

process.env.SUPABASE_URL='https://test.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY='sb_secret_test';
let saved;
globalThis.fetch=async(url,opts)=>{
 if(String(url).includes('test.invalid')){if(opts.method==='POST')saved=JSON.parse(opts.body);return {ok:true,json:async()=>[{id:'mock-own-lot'}]};}
 return {ok:true};
};
assert.equal((await run(lead)).code,200);
assert.match(saved.notes,/Parcel location: Tehachapi <parcel>/);
assert.equal(saved.buy_window,'Not sure yet');
assert.equal(saved.source,'Build on your lot');
assert.ok(saved.raw.tags.includes('Own lot feasibility'));
console.log('Own-lot CRM storage mapping passed with mocked database.');
