import assert from "node:assert/strict";
import { mkdir,writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright";
const BASE_URL=(process.env.STAGING_BASE_URL||"https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev").replace(/\/$/,"");
const EXPECTED_HOST="smart-bioinformatics-toolkit-staging.m-2396.workers.dev";
const OUT=resolve(process.env.STAGING_SMOKE_OUT||"test-results/staging-smoke");
const checks=[],findings=[],headers={},consoleErrors=[],pageErrors=[],failedRequests=[],failedResponses=[],nonReadRequests=[];
function check(name,pass,detail=""){
 const item={name,pass:Boolean(pass),detail};checks.push(item);console.log(item.pass?"PASS":"FAIL",name,detail);if(!item.pass)findings.push(item);
}
function getHeaders(name,response){
 const h=response.headers();headers[name]={status:response.status(),contentType:h["content-type"]||null,csp:h["content-security-policy"]||null,
 xFrame:h["x-frame-options"]||null,nosniff:h["x-content-type-options"]||null,referrer:h["referrer-policy"]||null,
 permissions:h["permissions-policy"]||null,cache:h["cache-control"]||null,hsts:h["strict-transport-security"]||null};return h;
}
function checkStatic(name,h){
 check(name+" CSP",Boolean(h["content-security-policy"]?.includes("script-src 'self'")));
 check(name+" X-Frame-Options",h["x-frame-options"]?.toLowerCase()==="deny");
 check(name+" nosniff",h["x-content-type-options"]?.toLowerCase()==="nosniff");
 check(name+" Referrer-Policy",h["referrer-policy"]==="strict-origin-when-cross-origin");
 check(name+" Permissions-Policy",Boolean(h["permissions-policy"]));
}
async function main(){
 const base=new URL(BASE_URL);check("staging URL is HTTPS",base.protocol==="https:");check("target is approved staging Worker",base.hostname===EXPECTED_HOST,base.hostname);
 assert.equal(base.protocol,"https:");assert.equal(base.hostname,EXPECTED_HOST);
 await mkdir(OUT,{recursive:true});const browser=await chromium.launch({headless:true});
 try{
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  page.on("console",m=>{if(m.type()==="error")consoleErrors.push(m.text().slice(0,300));});
  page.on("pageerror",e=>pageErrors.push(String(e.message||e).slice(0,300)));
  page.on("requestfailed",r=>{const u=new URL(r.url());if(u.hostname===EXPECTED_HOST&&["document","script","stylesheet","image","font"].includes(r.resourceType()))failedRequests.push({path:u.pathname,type:r.resourceType(),error:r.failure()?.errorText||"unknown"});});
  page.on("request",r=>{const u=new URL(r.url());if(u.hostname===EXPECTED_HOST&&!["GET","HEAD"].includes(r.method()))nonReadRequests.push({method:r.method(),path:u.pathname});});
  page.on("response",r=>{const u=new URL(r.url());if(u.hostname===EXPECTED_HOST&&r.status()>=400&&["document","script","stylesheet","image","font"].includes(r.request().resourceType()))failedResponses.push({status:r.status(),path:u.pathname,type:r.request().resourceType()});});
  const home=await page.goto(BASE_URL+"/",{waitUntil:"networkidle"});assert.ok(home);
  const hh=getHeaders("html",home);check("homepage HTTP 200",home.status()===200,String(home.status()));checkStatic("HTML",hh);
  const html=await home.text();
  const css=[...html.matchAll(/<link\b[^>]*href=["']([^"']+\.css(?:\?[^"']*)?)["']/gi)].map(m=>m[1]);
  const js=[...html.matchAll(/<script\b[^>]*src=["']([^"']+\.js(?:\?[^"']*)?)["']/gi)].map(m=>m[1]);
  check("homepage has CSS asset",css.length>0);check("homepage has JavaScript asset",js.length>0);
  for(const [kind,refs] of [["css",css],["js",js]])if(refs[0]){
   const url=new URL(refs[0],BASE_URL+"/");const response=await page.request.get(url.toString());const h=getHeaders(kind,response);
   check(kind.toUpperCase()+" asset HTTP 200",response.status()===200,url.pathname);checkStatic(kind.toUpperCase(),h);
  }
  const api=await page.request.get(BASE_URL+"/api/tools/catalog");const ah=getHeaders("api",api);
  check("tool catalog API HTTP 200",api.status()===200,String(api.status()));check("API CSP present",Boolean(ah["content-security-policy"]));
  check("API nosniff",ah["x-content-type-options"]?.toLowerCase()==="nosniff");check("API Referrer-Policy",Boolean(ah["referrer-policy"]));
  check("API Cache-Control no-store",/no-store/i.test(ah["cache-control"]||""));
  let valid=false;try{const body=await api.json();valid=typeof body.catalog_version==="string"&&Array.isArray(body.tools)&&body.tools.length>0;}catch{}
  check("tool catalog JSON shape",valid);
  const workspaceGroup=page.locator('details.nav-group[data-nav-group="workspace"]');
  check("Workspace navigation group exists",await workspaceGroup.count()===1);
  await workspaceGroup.locator("summary").click();
  const workbench=workspaceGroup.locator('a[href="workbench.html"]').first();
  check("Workbench link becomes visible after opening Workspace menu",await workbench.isVisible());
  await workbench.click();await page.waitForURL(url=>url.pathname.endsWith("/workbench.html"),{timeout:15000});
  check("Workbench navigation succeeds",new URL(page.url()).pathname.endsWith("/workbench.html"));
  await page.goto(BASE_URL+"/",{waitUntil:"networkidle"});
  // The FASTA test is browser-local: no uploaded file, provider call or scientific job.
  await page.locator("#load-example").click();await page.locator("#run-primary").click();await page.locator("#result-status").waitFor({state:"visible"});
  check("local FASTA validation passes",(await page.locator("#result-status").innerText()).trim()==="All records valid");
  await page.screenshot({path:resolve(OUT,"fasta-validation-desktop.png"),fullPage:true});
  await page.locator('[data-tool="statistics"]').click();await page.locator("#run-primary").click();
  await page.waitForFunction(()=>document.querySelector("#result-status")?.textContent?.trim()==="Statistics calculated"
   &&document.querySelector("#results-title")?.textContent?.trim()==="Sequence statistics",null,{timeout:10000});
  const summary=await page.locator("#summary-cards").innerText();check("local sequence statistics pass",summary.includes("Analyzed sequences")&&summary.includes("N50"));
  await page.screenshot({path:resolve(OUT,"sequence-statistics-desktop.png"),fullPage:true});
  const hsts=Object.values(headers).map(v=>v.hsts).filter(Boolean);
  checks.push({name:"HTTPS HSTS observation",pass:true,detail:hsts.length?"present: "+hsts[0]:"not observed on sampled responses; smoke did not change HSTS"});
  check("no first-party static request failed",failedRequests.length===0,JSON.stringify(failedRequests));
  check("no first-party static 4xx/5xx response",failedResponses.length===0,JSON.stringify(failedResponses));
  check("no first-party non-GET request",nonReadRequests.length===0,JSON.stringify(nonReadRequests));
  check("no browser console errors",consoleErrors.length===0,JSON.stringify(consoleErrors));
  check("no uncaught page exceptions",pageErrors.length===0,JSON.stringify(pageErrors));
 }finally{await browser.close();}
}
let fatal=null;
try{await main();}catch(error){fatal=String(error?.stack||error).slice(0,1200);findings.push({name:"staging smoke did not complete",pass:false,detail:fatal});console.error("FAIL staging smoke",fatal);}
finally{await mkdir(OUT,{recursive:true});await writeFile(resolve(OUT,"staging-smoke.json"),JSON.stringify({
 generated_at:new Date().toISOString(),target:BASE_URL,evidence_grade:"REAL STAGING BROWSER SMOKE; local FASTA analysis only",
 prohibited_external_submissions:0,checks,findings,console_errors:consoleErrors,page_errors:pageErrors,
 failed_first_party_requests:failedRequests,failed_first_party_responses:failedResponses,non_read_requests:nonReadRequests,
 response_headers:headers,fatal_error:fatal
},null,2));}
if(findings.length||fatal)process.exitCode=1;else console.log("STAGING_BROWSER_SMOKE: PASS");
