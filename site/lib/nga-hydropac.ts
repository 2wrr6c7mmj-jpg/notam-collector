/**
 * NGA HYDROPAC: long-range navigational warnings for the western Pacific and
 * Indian Ocean, published by the US National Geospatial-Intelligence Agency.
 *
 * The whole in-force list is one plain-text document stamped with the time it
 * describes ("HYDROPAC IN FORCE AS OF 011420Z DEC 26."), the same shape as the
 * AMSA NAVAREA X page. Only warnings with at least one coordinate inside the
 * East Asian window are kept. US government works are in the public domain;
 * the public projection still carries extracted facts only, like NAVAREA.
 */
import type {Notice,Shape,Point} from './notam';
import type {NavSource} from './nav-sources';
import type {SourceRecord} from './nav-store';
import type {NavRequestBudget} from './nav-collection-budget';
import {jcgCoordinates,militaryNav} from './nav-jcg';
import {navareaUtcDtg,simpleRing,type NavareaCancellation,type NavareaEvidence} from './navarea-pacific';

export const HYDROPAC_PRIMARY_URL='https://msi.nga.mil/api/publications/download?type=view&key=16694640/SFH00000/DailyMemPAC.txt';
export const HYDROPAC_FALLBACK_URL='https://msi.nga.mil/apology_objects/DailyMemPAC.txt';
const HYDROPAC_URLS=[HYDROPAC_PRIMARY_URL,HYDROPAC_FALLBACK_URL].map(u=>new URL(u).href);
export const hydropacSource:NavSource={id:'nga-hydropac',name:'NGA HYDROPAC',region:'西太平洋・東アジア',country:'US',parser:'nga-hydropac',url:HYDROPAC_PRIMARY_URL};
/** At least one coordinate must fall inside this window (degrees, east positive). */
export const HYDROPAC_WINDOW={south:-5,north:66,west:99,east:180} as const;
export const HYDROPAC_MAX_BYTES=512*1024;
const REQUEST_MS=15000,DAY=86400000,MINUTE=60000;
/**
 * The second request of a collection waits until every other source is done
 * and at least this long after the first. Both addresses are on one host, and
 * its name resolution fails for minutes at a time; 15 seconds was not enough.
 */
export const HYDROPAC_RETRY_DELAY_MS=5*60000;
/** A pending second request belongs to the collection that recorded it. */
export const HYDROPAC_RETRY_TTL_MS=50*60000;
const MONTHS=['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
const MON='(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)';
const WEEKDAYS=['SUNDAY','MONDAY','TUESDAY','WEDNESDAY','THURSDAY','FRIDAY','SATURDAY'];

export type HydropacEvidence=Omit<NavareaEvidence,'navarea'>&{navarea:'HYDROPAC'};
export type HydropacNotice=Notice&{navareaEvidence:HydropacEvidence};
export type HydropacState={schemaVersion:1;asOf:number;url:string;sha256:string;listed:number;inRange:number;unrecognized:number;fetchedAt:number;via?:'mirror'}|{schemaVersion:1;stopped:true;stoppedAt:number};
/**
 * Stop switch. HYDROPAC is stopped by the collector, never by changing the
 * source profile: once regional-30 is published, the assembler cannot read it
 * with an older profile list. Stopped, no request is made and the source is
 * published with no warnings and an explicitly empty membership, so every
 * HYDROPAC warning leaves the site as a verified removal.
 * Either set this to false, or set the repository variable NGA_HYDROPAC=off
 * (read by the collect workflow).
 */
export const HYDROPAC_COLLECTION_ENABLED=true;
export function hydropacCollectionEnabled(env:Record<string,string|undefined>|undefined=(globalThis as {process?:{env?:Record<string,string|undefined>}}).process?.env){
 return HYDROPAC_COLLECTION_ENABLED&&String(env?.NGA_HYDROPAC??'').trim().toLowerCase()!=='off';
}
export type HydropacRetry={schemaVersion:1;at:number;url:string;first:string};
/**
 * What a failed request answered, for the operators' records only (never the
 * public wording): which address, status, type, size, redirect target, the
 * first bytes of the body with line breaks collapsed, and the check it failed.
 */
export type HydropacFailure={at:number;url:'primary'|'fallback';status:number|null;contentType:string|null;bytes:number|null;location:string|null;head:string|null;check:string};
export type HydropacRecord=SourceRecord&{hydropac?:HydropacState;hydropacRetry?:HydropacRetry;hydropacFailures?:HydropacFailure[]};
export const HYDROPAC_DIAG_HEAD=200,HYDROPAC_DIAG_KEEP=6;
const which=(url:string):'primary'|'fallback'=>new URL(url).href===HYDROPAC_URLS[0]?'primary':'fallback';
/** The first bytes of a body as one line (no more than the first chunk is read). */
export function diagnosticHead(text:string){return text.slice(0,HYDROPAC_DIAG_HEAD*2).replace(/[\u0000-\u001f\u007f]+/g,' ').replace(/\s+/g,' ').trim().slice(0,HYDROPAC_DIAG_HEAD);}
export async function peekBody(response:Response){
 const reader=response.body?.getReader();if(!reader)return null;
 try{const part=await reader.read();await reader.cancel().catch(()=>{});return part.done?'':diagnosticHead(new TextDecoder().decode(part.value.subarray(0,HYDROPAC_DIAG_HEAD*4)));}catch{return null;}
}
export function hydropacFailure(at:number,url:string,check:string,response?:Response|null,extra:{bytes?:number|null;head?:string|null}={}):HydropacFailure{
 const length=Number(response?.headers.get('content-length'));
 return {at,url:which(url),status:response?response.status:null,contentType:response?.headers.get('content-type')?.slice(0,100)??null,
  bytes:extra.bytes??(Number.isFinite(length)&&response?.headers.has('content-length')?length:null),location:response?.headers.get('location')?.slice(0,300)??null,head:extra.head??null,check:check.slice(0,120)};
}
export type HydropacListEntry={number:number;year:number;dtg:string|null;header:string;body:string};

/** Only the two published addresses; the primary one is the sole URL with a query. */
export function isHydropacUrl(value:string){
 try{const u=new URL(value);return !u.username&&!u.password&&!u.hash&&HYDROPAC_URLS.includes(u.href);}catch{return false;}
}
/** Public link of one warning: the list it was read from, with the warning as fragment. */
export function hydropacWarningUrl(listUrl:string,id:string){
 const m=id.match(/^HYDROPAC (\d{1,5})\/(20\d{2})$/);
 if(!m||!isHydropacUrl(listUrl))throw Error('HYDROPAC warning link invalid');
 const u=new URL(listUrl);u.hash=`HYDROPAC-${m[1]}-${m[2]}`;return u.href;
}
export function isHydropacWarningUrl(value:string){
 try{const u=new URL(value),hash=u.hash;u.hash='';return /^#HYDROPAC-\d{1,5}-20\d{2}$/.test(hash)&&isHydropacUrl(u.href);}catch{return false;}
}
export const hydropacId=(number:number|string,year:number|string)=>`HYDROPAC ${Number(number)}/${String(year).length===2?'20'+year:year}`;

function utc(year:number,month:number,day:number,hour=0,minute=0){
 if(month<0||month>11||hour>23||minute>59)return null;
 const n=Date.UTC(year,month,day,hour,minute),d=new Date(n);
 return d.getUTCFullYear()===year&&d.getUTCMonth()===month&&d.getUTCDate()===day?n:null;
}
async function sha256(s:string){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s)))].map(x=>x.toString(16).padStart(2,'0')).join('');}

/** Split the in-force list. Throws when the document is not the list (maintenance page, HTML, truncated). */
/**
 * A date-time group without a year ("031535Z DEC"), read against the time the
 * list was fetched: of this year and the year before, the one nearest to it.
 * More than a day ahead of the fetch is refused (null), as is a fetch time
 * that is not known.
 */
export function dtgWithoutYear(dtg:string,reference:number|undefined){
 const m=dtg.trim().toUpperCase().match(new RegExp(`^(\\d{2})(\\d{2})(\\d{2})Z\\s+${MON}$`));
 if(!m||!Number.isFinite(reference))return null;
 const y=new Date(reference!).getUTCFullYear(),candidates=[y-1,y,y+1].map(year=>utc(year,MONTHS.indexOf(m[4]),+m[1],+m[2],+m[3])).filter((t):t is number=>t!==null);
 if(!candidates.length)return null;
 const nearest=candidates.reduce((a,b)=>Math.abs(b-reference!)<Math.abs(a-reference!)?b:a);
 return nearest>reference!+DAY?null:nearest;
}
/**
 * Split the in-force list. Throws when the document is not the list
 * (maintenance page, HTML, truncated). The in-force time is written with a
 * year ("011420Z DEC 26.") or, since 2026-12-03, without one and followed on
 * the same line by the subscription notice ("031535Z DEC. To receive …");
 * a time without a year is read against fetchedAt.
 */
export function splitHydropacList(raw:string,context:{fetchedAt?:number}={}){
 const text=raw.replace(/\r\n?/g,'\n');
 if(/^\s*</.test(text)||/<(?:html|body|head)\b/i.test(text.slice(0,4000)))throw Error('HYDROPAC list is an HTML page');
 const head=text.split('\n').slice(0,6).join('\n').match(new RegExp(`^\\s*HYDROPAC IN FORCE AS OF (\\d{6}Z ${MON})(?: (\\d{2}|20\\d{2}))?\\.?(?=\\s|$)`,'m'));
 const asOf=!head?null:head[3]?navareaUtcDtg(`${head[1]} ${head[3]}`):dtgWithoutYear(head[1],context.fetchedAt);
 if(asOf===null)throw Error('HYDROPAC in-force time missing');
 const lines=text.split('\n');
 const header=/^\s*HYDROPAC\s+(\d{1,5})\/(\d{2})(?:\s*\([0-9A-Z]{1,6}\))?\.?\s*$/;
 const dtg=new RegExp(`^\\s*(\\d{6}Z\\s+${MON})(?:\\s+(\\d{2}))?\\s*$`);
 const starts:{line:number;header:number;dtg:string|null;m:RegExpMatchArray}[]=[];let unrecognized=0;
 for(let i=0;i<lines.length;i++){
  const m=lines[i].match(header);
  if(!m){if(i>2&&/^\s*HYDROPAC\s+\d/.test(lines[i]))unrecognized++;continue;}
  let j=i-1;while(j>=0&&!lines[j].trim())j--;
  const d=j>=0?lines[j].match(dtg):null;
  // An issue time without a year takes the year of the warning's own number
  // (HYDROPAC n/yy is numbered by the year it was issued in).
  starts.push({line:d?j:i,header:i,dtg:d?`${d[1].replace(/\s+/g,' ')} ${d[3]??m[2]}`:null,m});
 }
 const warnings:HydropacListEntry[]=starts.map((s,k)=>({number:+s.m[1],year:2000+ +s.m[2],dtg:s.dtg,header:lines[s.header].trim(),body:lines.slice(s.header+1,k+1<starts.length?starts[k+1].line:lines.length).join('\n').trim()}));
 if(!warnings.length)throw Error('HYDROPAC list has no warnings');
 return {asOf,warnings,unrecognized};
}

const inWindow=([lat,lon]:Point)=>lat>=HYDROPAC_WINDOW.south&&lat<=HYDROPAC_WINDOW.north&&lon>=HYDROPAC_WINDOW.west&&lon<=HYDROPAC_WINDOW.east;
/** Cancellation clauses run from CANCEL to the next numbered paragraph. */
function clauses(body:string){
 const parts=body.split(/\n(?=\s*\d{1,2}\.\s)/),cancels:string[]=[],activity:string[]=[];
 for(const part of parts){
  const at=part.search(/\bCANCEL\b/);
  if(at<0){activity.push(part);continue;}
  activity.push(part.slice(0,at));cancels.push(part.slice(at).replace(/\s+/g,' ').trim());
 }
 return {activity:activity.join('\n'),cancels};
}

export function hydropacCancellations(cancels:string[],id:string,issued:number|null):NavareaCancellation[]{
 const effects:NavareaCancellation[]=[];
 for(const clause of cancels){
  const self=clause.match(/^CANCEL THIS (?:MSG|MESSAGE)\b\s*(.*?)\.?$/);
  if(self){
   const at=/^\d{6}Z [A-Z]{3} \d{2}$/.test(self[1])?navareaUtcDtg(self[1]):null;
   effects.push(at===null?{targetId:id,self:true,effectiveAt:null,uncertain:true,conditional:false,basis:'unknown'}:{targetId:id,self:true,effectiveAt:at,uncertain:issued!==null&&at<issued,conditional:false,basis:'explicit-utc'});
   continue;
  }
  const list=clause.match(/^CANCEL HYDROPAC ((?:\d{1,5}\/\d{2}(?:,? AND |, ))*\d{1,5}\/\d{2})\.?$/);
  const targets=[...(list?list[1]:clause).matchAll(/\b(\d{1,5})\/(\d{2})\b/g)].map(m=>hydropacId(m[1],m[2]));
  if(!/^CANCEL HYDROPAC\b/.test(clause)||!targets.length)continue;
  // Anything beyond a plain list is a condition we do not read; never apply it.
  const plain=!!list&&issued!==null;
  for(const targetId of new Set(targets))effects.push({targetId,self:targetId===id,effectiveAt:plain?issued:null,uncertain:!plain,conditional:!list,basis:plain?'issue-dtg':'unknown'});
 }
 return effects;
}

/** Year of a day/month named in a warning: the nearest to its issue time. */
function nearest(issued:number,month:number,day:number){
 const base=new Date(issued).getUTCFullYear();let best:number|null=null;
 for(const y of [base-1,base,base+1]){const t=utc(y,month,day);if(t!==null&&(best===null||Math.abs(t-issued)<Math.abs(best-issued)))best=t;}
 return best!==null&&Math.abs(best-issued)<=250*DAY?best:null;
}
/** First date not before `after` with this day and month. */
function onOrAfter(after:number,month:number,day:number){
 const base=new Date(after).getUTCFullYear();
 for(const y of [base,base+1]){const t=utc(y,month,day);if(t!==null&&t>=after)return t;}
 return null;
}
type Ref={d:number;m:number|null};
/** Day lists such as "31 OCT AND 01, 13, 15 THRU 20, 22 THRU 27 AND 29 NOV". */
function dayList(s:string,from:number){
 const token=new RegExp(`\\s*(?:(\\d{1,2})\\b|${MON}\\b|(THRU)\\b|(AND)\\b|(,))`,'y');
 const entries:{a:Ref;b?:Ref}[]=[];let at=from,end=from,last='',m:RegExpExecArray|null;
 token.lastIndex=from;
 while((m=token.exec(s))){
  at=token.lastIndex;
  if(m[1]){const ref={d:+m[1],m:null};if(last==='THRU'&&entries.length&&!entries.at(-1)!.b)entries.at(-1)!.b=ref;else entries.push({a:ref});last='day';}
  else if(m[2]){const month=MONTHS.indexOf(m[2]);for(const e of entries){if(e.a.m===null)e.a.m=month;if(e.b&&e.b.m===null)e.b.m=month;}last='month';end=at;}
  else if(m[3]){if(last!=='day'&&last!=='month')break;last='THRU';}
  else last=m[4]||m[5]||'';
 }
 if(!entries.length||entries.some(e=>e.a.m===null||e.b&&e.b.m===null))return null;
 return {entries,end};
}
function expandDays(entries:{a:Ref;b?:Ref}[],issued:number){
 const days:number[]=[];
 for(const e of entries){
  const a=nearest(issued,e.a.m!,e.a.d);if(a===null)return null;
  const b=e.b?onOrAfter(a,e.b.m!,e.b.d):a;if(b===null||b-a>400*DAY)return null;
  for(let t=a;t<=b;t+=DAY)days.push(t);
 }
 return days.length<=400?[...new Set(days)].sort((x,y)=>x-y):null;
}
type Period={start:number;end:number};
/**
 * Read only the schedule forms named in the publisher's practice. Every
 * consumed clause is blanked; any leftover date or clock word makes the
 * schedule uncertain. Nothing is borrowed from the issue, list or cancel times.
 */
export function hydropacSchedule(activityText:string,issued:number|null){
 let s=activityText.toUpperCase().replace(/\s+/g,' ').replace(/\b\d{1,2}-\d{2}(?:\.\d+)?[NS] \d{1,3}-\d{2}(?:\.\d+)?[EW]\b/g,' ');
 const periods:Period[]=[];let uncertain=issued===null,alternate=false,clauses=0;
 const blank=(from:number,to:number)=>{s=s.slice(0,from)+' '.repeat(to-from)+s.slice(to);};
 const isAlternate=(index:number)=>/\bALTERNATE,?\s*$/.test(s.slice(Math.max(0,index-14),index));
 const add=(index:number,list:Period[]|null)=>{
  clauses++;
  if(isAlternate(index)){alternate=true;return;}
  if(!list||!list.length){uncertain=true;return;}
  periods.push(...list);
 };
 // 1. 290600Z NOV THRU 041930Z DEC
 for(const m of [...s.matchAll(new RegExp(`\\b(\\d{2})(\\d{2})(\\d{2})Z ${MON},? (?:THRU|TO) (\\d{2})(\\d{2})(\\d{2})Z ${MON}\\b`,'g'))]){
  let list:Period[]|null=null;
  if(issued!==null){const a=nearest(issued,MONTHS.indexOf(m[4]),+m[1]),b=a===null?null:onOrAfter(a,MONTHS.indexOf(m[8]),+m[5]);
   const start=a===null||+m[2]>23||+m[3]>59?null:a+(+m[2]*60+ +m[3])*MINUTE,end=b===null||+m[6]>23||+m[7]>59?null:b+(+m[6]*60+ +m[7])*MINUTE;
   if(start!==null&&end!==null&&end>start&&end-start<=400*DAY)list=[{start,end}];}
  add(m.index!,list);blank(m.index!,m.index!+m[0].length);
 }
 // 2. 061800Z TO 061853Z, 071756Z TO 071848Z AND 081751Z TO 081844Z DEC
 for(const m of [...s.matchAll(new RegExp(`\\b((?:\\d{6}Z TO \\d{6}Z(?:,? AND |, ))*\\d{6}Z TO \\d{6}Z),? ${MON}\\b`,'g'))]){
  let list:Period[]|null=issued===null?null:[];const month=MONTHS.indexOf(m[2]);
  for(const p of m[1].matchAll(/(\d{2})(\d{2})(\d{2})Z TO (\d{2})(\d{2})(\d{2})Z/g)){
   if(!list)break;
   const b=nearest(issued!,month,+p[4]),year=b===null?0:new Date(b).getUTCFullYear(),wraps=+p[1]>+p[4];
   // The month is written once, after the last time. A start day after the end
   // day can only be the end of the month before, and only for a short span.
   const a=b===null?null:wraps?utc(month===0?year-1:year,month===0?11:month-1,+p[1]):utc(year,month,+p[1]);
   const start=a===null||+p[2]>23||+p[3]>59?null:a+(+p[2]*60+ +p[3])*MINUTE,end=b===null||+p[5]>23||+p[6]>59?null:b+(+p[5]*60+ +p[6])*MINUTE;
   if(start===null||end===null||end<=start||end-start>(wraps?3:31)*DAY){list=null;break;}
   list.push({start,end});
  }
  add(m.index!,list);blank(m.index!,m.index!+m[0].length);
 }
 // 3. 0330Z TO 0530Z AND 0830Z TO 1030Z DAILY 02 THRU 04 DEC [EXCEPT FRIDAYS AND SATURDAYS]
 for(const m of [...s.matchAll(/\b((?:\d{4}Z TO \d{4}Z(?:,? AND |, ))*\d{4}Z TO \d{4}Z),? DAILY\b/g)]){
  const days=dayList(s,m.index!+m[0].length);
  let to=days?days.end:m.index!+m[0].length,list:Period[]|null=null;
  if(days&&issued!==null){
   let excluded=new Set<number>(),bad=false;
   const except=new RegExp(`\\s*,?\\s*EXCEPT ((?:(?:${WEEKDAYS.join('|')})S?)(?:(?:,? AND |, )(?:${WEEKDAYS.join('|')})S?)*)\\b`,'y');except.lastIndex=days.end;
   const ex=except.exec(s);
   if(ex){to=except.lastIndex;excluded=new Set([...ex[1].matchAll(new RegExp(`(${WEEKDAYS.join('|')})`,'g'))].map(w=>WEEKDAYS.indexOf(w[1])));}
   const windows=[...m[1].matchAll(/(\d{2})(\d{2})Z TO (\d{2})(\d{2})Z/g)].map(w=>{const a=+w[1]*60+ +w[2],b=+w[3]*60+ +w[4];if(+w[1]>23||+w[3]>23||+w[2]>59||+w[4]>59)bad=true;return {a,b:b<=a?b+1440:b};});
   const dates=expandDays(days.entries,issued);
   if(dates&&!bad){list=[];for(const d of dates){if(excluded.has(new Date(d).getUTCDay()))continue;for(const w of windows)list.push({start:d+w.a*MINUTE,end:d+w.b*MINUTE});}}
  }
  add(m.index!,list);blank(m.index!,to);
 }
 // 4. Whole days: 02 THRU 07 DEC, 25 MAY THRU 31 DEC, 30 NOV THRU 02 DEC
 for(const m of [...s.matchAll(new RegExp(`\\b(\\d{1,2})(?: ${MON})? THRU (\\d{1,2}) ${MON}\\b`,'g'))]){
  // "UNTIL FURTHER NOTICE" or a following open condition leaves the end unknown.
  const after=s.slice(m.index!+m[0].length,m.index!+m[0].length+24);
  let list:Period[]|null=null;
  if(issued!==null&&!/^\s*(?:UNTIL|AND|,|\d{4}Z)/.test(after)){
   const a=nearest(issued,MONTHS.indexOf(m[2]||m[4]),+m[1]),b=a===null?null:onOrAfter(a,MONTHS.indexOf(m[4]),+m[3]);
   if(a!==null&&b!==null&&b-a<=400*DAY)list=[{start:a,end:b+DAY}];
  }
  add(m.index!,list);blank(m.index!,m.index!+m[0].length);
 }
 const residual=new RegExp(`\\b\\d{4,6}Z\\b|\\bDAILY\\b|\\bTHRU\\b|\\bUNTIL\\b|\\bEXCEPT\\b|\\bALTERNATE\\b|\\bIN PROGRESS\\b|\\bCOMMENCING\\b|\\bINTERMITTENT\\w*|\\bSUNRISE\\b|\\bSUNSET\\b|\\bWEEK(?:DAY|END)S?\\b|\\b(?:${WEEKDAYS.join('|')})S?\\b|\\b\\d{1,2} ${MON}\\b|\\b${MON} \\d{2}\\b`);
 if(residual.test(s))uncertain=true;
 const unique=[...new Map(periods.map(p=>[`${p.start}/${p.end}`,p])).values()].sort((a,b)=>a.start-b.start);
 return {periods:unique,timeUncertain:uncertain||alternate||!unique.length,clauses,alternate};
}

const WORD_MILES:Record<string,number>={ONE:1,TWO:2,THREE:3,FOUR:4,FIVE:5,SIX:6,SEVEN:7,EIGHT:8,NINE:9,TEN:10,TWELVE:12,FIFTEEN:15,TWENTY:20};
const NM=1852;
/** Areas, circles and tracklines in the forms the list uses. Unproven shapes fall back to points. */
export function hydropacGeometry(activityText:string):{shapes:Shape[];uncertain:boolean}{
 const t=activityText.toUpperCase().replace(/[–—]/g,'-').replace(/\s+/g,' '),coords=jcgCoordinates(t);
 const points=(uncertain:boolean)=>({shapes:coords.map(p=>({kind:'point',points:[p],provenance:'text',...(uncertain?{approx:true,partialBoundary:true}:{})}) as Shape),uncertain});
 if(!coords.length)return {shapes:[],uncertain:true};
 const written=[...t.matchAll(/\b\d{1,2}-\d{2}(?:\.\d+)?[NS]\b/g)].length;
 const crosses=(ps:Point[])=>ps.some((p,i)=>i>0&&Math.abs(p[1]-ps[i-1][1])>180);
 if(written!==coords.length||/\b(?:EXCEPT|EXCLUDING|EXCL|OUTSIDE|ARC|COAST(?:LINE)?|SHORE(?:LINE)?|BETWEEN)\b/.test(t))return points(coords.length>1);
 const markers=[...t.matchAll(/\bAREAS? BOUND(?:ED)? BY:?/g)],within=t.match(/\bWITHIN (\d+(?:\.\d+)?|[A-Z]+) (?:NAUTICAL )?MILES? OF:?/),track=/\bTRACK ?LINE\b|\bLINE JOINING\b/.test(t);
 if(within&&!markers.length){
  const radius=(WORD_MILES[within[1]]??Number(within[1]))*NM,tail=t.slice(within.index!+within[0].length);
  if(!(radius>0)||jcgCoordinates(tail).length!==coords.length)return points(true);
  if(track)return coords.length>=2&&!crosses(coords)?{shapes:[{kind:'line',points:coords,provenance:'text',corridorHalfWidthMeters:radius}],uncertain:false}:points(true);
  return {shapes:coords.map(p=>({kind:'circle',points:[p],radius,provenance:'text'}) as Shape),uncertain:false};
 }
 if(markers.length===1&&!within&&!track){
  const tail=t.slice(markers[0].index!+markers[0][0].length);
  if(jcgCoordinates(tail).length!==coords.length)return points(true);
  // Lettered areas are separate polygons, never joined.
  const chunks=tail.split(/(?:^|\s)[A-Z]\.\s+(?=\d{1,2}-\d{2})/).map(c=>jcgCoordinates(c)).filter(c=>c.length);
  if(chunks.some(c=>c.length<3||crosses(c)||!simpleRing(c)))return points(true);
  return {shapes:chunks.map(c=>({kind:'polygon',points:c,inferredClose:true,provenance:'text'}) as Shape),uncertain:false};
 }
 if(!markers.length&&!within&&!track&&coords.length===1)return {shapes:[{kind:'point',points:[coords[0]],provenance:'text'}],uncertain:false};
 return points(coords.length>1);
}

const ACTIVITIES:[RegExp,string][]=[
 [/\bROCKET LAUNCH\w*/,'ロケット打上げ'],[/\bMISSILE\w*/,'ミサイル'],[/\bSPACE DEBRIS\b/,'宇宙物体の落下'],[/\bGUNNERY\b/,'射撃訓練'],[/\bFIRING\b/,'射撃'],
 [/\bLIVE[ -]?FIRE\b/,'実弾射撃'],[/\bBOMBING\b/,'爆撃'],[/\b(?:MILITARY|NAVAL) EXERCISES?\b/,'軍事演習'],[/\bHAZARDOUS OPERATIONS?\b/,'危険な作業・活動'],
 [/\bCABLE OPERATIONS?\b/,'ケーブル作業'],[/\bSURVEY OPERATIONS?\b/,'調査作業'],[/\bUNDERWATER OPERATIONS?\b/,'水中作業'],[/\bDRILLING\b/,'掘削'],
 [/\bVOLCANIC\b/,'火山活動'],[/\bWRECK\b/,'沈船'],[/\bADRIFT\b/,'漂流'],[/\bBUOY\b/,'ブイ'],[/\bLIGHT\b[^.]*\b(?:UNLIT|INOPERATIVE|EXTINGUISHED|MISSING|REDUCED)/,'灯火の異常'],
 [/\bPORT\(S\)|\bPORTS? (?:ARE )?CLOSED\b/,'港の閉鎖'],[/\bOFF AIR\b|\bUNRELIABLE\b/,'通信設備の停止'],
];
// "EXERCISE EXTREME CAUTION" is advice to mariners, not a military exercise.
const CAUTION=/\bEXERCISE\s+(?:(?:EXTREME|GREAT|DUE)\s+)?CAUTION\b/gi;
const COORDINATE=/\b\d{1,2}-\d{2}(?:\.\d+)?[NS]\s+\d{1,3}-\d{2}(?:\.\d+)?[EW]?/g;
/** Words only: no coordinates (their decimal points end sentences) and no caution advice. */
const wording=(activityText:string)=>activityText.toUpperCase().replace(COORDINATE,' ').replace(CAUTION,' ').replace(/\s+/g,' ');
export function hydropacPurpose(activityText:string){const s=wording(activityText);return militaryNav.test(s)||/\bHAZARDOUS OPERATIONS?\b/.test(s)?'firing' as const:'other' as const;}
export function hydropacActivities(activityText:string){const s=wording(activityText);return [...new Set(ACTIVITIES.filter(([re])=>re.test(s)).map(([,label])=>label))];}

export async function parseHydropacWarning(entry:HydropacListEntry,context:{asOf:number;listUrl:string;fetchedAt:number;now:number;previous?:HydropacNotice}):Promise<HydropacNotice|null>{
 const id=hydropacId(entry.number,entry.year),issued=entry.dtg?navareaUtcDtg(entry.dtg):null;
 const {activity,cancels}=clauses(entry.body),coords=jcgCoordinates(activity.toUpperCase());
 if(!coords.length||!coords.some(inWindow))return null;
 const schedule=hydropacSchedule(activity,issued),geo=hydropacGeometry(activity),effects=hydropacCancellations(cancels,id,issued);
 // Several schedules over several areas cannot be tied to one area each.
 const timeUncertain=schedule.timeUncertain||schedule.clauses>1&&geo.shapes.length>1;
 const self=effects.filter(e=>e.self),cancellationUncertain=effects.some(e=>e.uncertain||e.conditional);
 const area=entry.body.split('\n').map(l=>l.trim()).filter(Boolean),names:string[]=[];
 for(const line of area){if(!/^[A-Z][A-Z .,'()/-]{1,60}\.$/.test(line)||/\d/.test(line)||/\b(?:OPERATIONS?|REPORTED|LIGHT|BUOY|REQUESTED|DNC)\b/.test(line))break;names.push(line.replace(/\.$/,''));}
 const text=[entry.dtg,entry.header,entry.body].filter(Boolean).join('\n');
 const kinds=hydropacActivities(activity);
 const sourceUrl=hydropacWarningUrl(context.listUrl,id),old=context.previous?.navareaEvidence;
 const warnings=[...(timeUncertain?['実施日時の一部または全部を読み取れていません。']:[]),...(geo.uncertain?['区域の形を確定できないため、座標を点で示しています。']:[])];
 return {id,location:['HYDROPAC',...names].join(' / '),text,issued,start:schedule.periods[0]?.start??null,end:schedule.periods.at(-1)?.end??null,permanent:false,
  validityPeriods:schedule.periods,timeUncertain,lifecycleUncertain:cancellationUncertain,cancelled:false,purpose:hydropacPurpose(activity),shapes:geo.shapes,warnings,
  sourceUrl,sourceName:hydropacSource.name,sourceCountry:hydropacSource.country,
  maritimeTimeBasis:{zone:'UTC',disclosure:'原文に明記されたUTC時刻のみ使用。',sourceUrl},
  hydropacActivities:kinds,hydropacAreas:names,
  navareaEvidence:{schemaVersion:2,parserVersion:2,navarea:'HYDROPAC',warningIdentity:id,contentVersion:await sha256(text.normalize('NFKC').replace(/\s+/g,' ').trim()),
   sourceInForceAt:context.asOf,observedInCurrentList:true,publishedAt:issued,publishedAtKind:issued===null?'unknown':'broadcast-dtg',bodyFetchedAt:context.fetchedAt,
   firstSeenAt:old?.firstSeenAt??context.now,checkedAt:context.now,selfCancelAt:self.find(e=>e.basis==='explicit-utc')?.effectiveAt??null,
   selfCancelImmediately:self.some(e=>e.basis==='issue-dtg'&&!e.uncertain&&!e.conditional),cancels:[...new Set(effects.filter(e=>!e.self).map(e=>e.targetId))],
   cancellationEffects:effects,cancellationUncertain,activityComplete:!timeUncertain,geometryUncertain:geo.uncertain,kind:'warning',clearanceNm:null,historyState:'current-publisher-snapshot'}} as HydropacNotice;
}

export async function parseHydropacList(raw:string,context:{listUrl:string;fetchedAt:number;now:number;previous?:HydropacNotice[]}){
 const list=splitHydropacList(raw,{fetchedAt:context.fetchedAt}),prior=new Map((context.previous||[]).map(n=>[n.id,n]));
 const items:HydropacNotice[]=[],seen=new Set<string>();let duplicates=0;
 for(const entry of list.warnings){
  const id=hydropacId(entry.number,entry.year);
  if(seen.has(id)){duplicates++;continue;}seen.add(id);
  const n=await parseHydropacWarning(entry,{asOf:list.asOf,listUrl:context.listUrl,fetchedAt:context.fetchedAt,now:context.now,previous:prior.get(id)});
  if(n)items.push(n);
 }
 return {asOf:list.asOf,listed:list.warnings.length,unrecognized:list.unrecognized+duplicates,items,sha256:await sha256(raw)};
}

class Rejected extends Error{}
async function readCapped(response:Response,cap:number){
 if(Number(response.headers.get('content-length'))>cap){await response.body?.cancel();throw new Rejected('サイズ超過');}
 const reader=response.body?.getReader();if(!reader)throw new Rejected('本文なし');
 const chunks:Uint8Array[]=[];let size=0;
 for(;;){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>cap){await reader.cancel();throw new Rejected('サイズ超過');}chunks.push(part.value);}
 const bytes=new Uint8Array(size);let at=0;for(const c of chunks){bytes.set(c,at);at+=c.byteLength;}
 return new TextDecoder().decode(bytes);
}

/** A list read now or earlier (fetchedAt), checked the same way either way. */
async function listRecord(source:NavSource,previous:HydropacRecord,body:string,o:{url:string;fetchedAt:number;now:number;via?:'mirror'}):Promise<HydropacRecord>{
 const prior=previous.hydropac&&!('stopped' in previous.hydropac)?previous.hydropac:undefined;
 const parsed=await parseHydropacList(body,{listUrl:o.url,fetchedAt:o.fetchedAt,now:o.now,previous:previous.items as HydropacNotice[]});
 if(parsed.asOf>o.now+3*3600000)throw new Rejected('時点が未来');
 if(prior&&parsed.asOf<prior.asOf)throw new Rejected('前回より古い一覧');
 const state:HydropacState={schemaVersion:1,asOf:parsed.asOf,url:o.url,sha256:parsed.sha256,listed:parsed.listed,inRange:parsed.items.length,unrecognized:parsed.unrecognized,fetchedAt:o.fetchedAt,...(o.via?{via:o.via}:{})};
 const asOf=new Date(parsed.asOf).toISOString().slice(0,16).replace('T',' ')+' UTC';
 const {hydropacRetry:_,...rest}=previous;
 return {...rest,items:parsed.items,revision:previous.revision,hydropac:state,status:{...source,state:parsed.unrecognized?'partial':'ok',checkedAt:o.now,fetchedAt:o.fetchedAt,count:parsed.items.length,pages:1,
  detail:`${asOf} 時点の在効警報${parsed.listed}件のうち、南緯5度〜北緯66度・東経99〜180度に座標がある${parsed.items.length}件。${parsed.unrecognized?`番号を読めない見出し${parsed.unrecognized}件。`:''}`}};
}
type Attempt={record:HydropacRecord}|{failure:{network:boolean;label:string;deferred?:boolean;diag?:HydropacFailure}};
/** One request to one address. A transport failure is a network failure; any answer that is not the list is not. */
async function attempt(source:NavSource,previous:HydropacRecord,url:string,o:{fetcher:typeof fetch;reserve:()=>Promise<number>;now:number}):Promise<Attempt>{
 const now=o.now,prior=previous.hydropac&&!('stopped' in previous.hydropac)?previous.hydropac:undefined;
 let response:Response;
 try{
  const cap=await o.reserve();
  try{response=await o.fetcher(url,{method:'GET',redirect:'manual',headers:{Accept:'text/plain'},signal:AbortSignal.timeout(REQUEST_MS)});}
  catch(error){const e=error as {cause?:{code?:string};name?:string};return {failure:{network:true,label:'接続失敗',diag:hydropacFailure(now,url,'connect: '+(e?.cause?.code||e?.name||'error'))}};}
  if(response.url&&response.url!==url){const head=await peekBody(response);return {failure:{network:false,label:'転送',diag:hydropacFailure(now,url,'redirected response',response,{head})}};}
  if(response.status!==200){const head=await peekBody(response);return {failure:{network:false,label:`HTTP ${response.status}`,diag:hydropacFailure(now,url,'status',response,{head})}};}
  // The body itself decides: a maintenance page is HTML whatever its declared type.
  let body='';
  try{body=await readCapped(response,cap);return {record:await listRecord(source,previous,body,{url,fetchedAt:now,now})};}
  catch(error){
   if(error instanceof Error&&!(error instanceof TypeError)&&error.name!=='TimeoutError'&&error.name!=='AbortError'){
    const label=error instanceof Rejected?error.message:'一覧の形式を確認できない';
    return {failure:{network:false,label,diag:hydropacFailure(now,url,'list: '+error.message,response,{bytes:body?new TextEncoder().encode(body).length:null,head:body?diagnosticHead(body):null})}};
   }
   throw error;
  }
 }catch(error){
  if(error instanceof Error&&error.name==='MaritimeBudgetDeferred')return {failure:{network:false,label:'取得量の上限で保留',deferred:true}};
  // A connection cut while the body is read is still a network failure.
  if(error instanceof TypeError||error instanceof Error&&(error.name==='TimeoutError'||error.name==='AbortError'))return {failure:{network:true,label:'受信の途中で切断'}};
  return {failure:{network:false,label:error instanceof Rejected?error.message:'一覧の形式を確認できない'}};
 }
}
const failed=(source:NavSource,previous:HydropacRecord,now:number,reasons:string[],later:boolean):HydropacRecord=>{
 const {hydropacRetry:_,...rest}=previous;
 return {...rest,status:{...previous.status,...source,state:'error',checkedAt:now,detail:`在効一覧を取得できませんでした（${reasons.join('、')}）。${later?'収集の最後にもう一度取りに行きます。':''}${previous.items.length?'前回の内容を表示しています。':''}`}};
};
const otherUrl=(url:string)=>HYDROPAC_URLS.find(u=>u!==url)!;
/**
 * The first of at most two requests per collection. It goes to the address
 * that answered last (the published one when none has). If it fails, the
 * second request is recorded for the end of the collection
 * (retryHydropacSource): after an answer that is not the list (503, a
 * maintenance page, a redirect, a wrong format) it goes to the other address;
 * after a network failure it goes to the same one, since both addresses share
 * one host and the address that answered last is the likelier to answer.
 */
export async function collectHydropacSource(source:NavSource,previous:HydropacRecord,options:{fetcher:typeof fetch;budget:NavRequestBudget;now?:number;enabled?:boolean}):Promise<HydropacRecord>{
 const now=options.now??Date.now();
 if(source.id!==hydropacSource.id||source.url!==hydropacSource.url)throw Error('Unverified HYDROPAC source');
 if(options.enabled===false){const {hydropacRetry:_,...rest}=stoppedHydropac(source,previous,now);return rest;}
 const prior=previous.hydropac&&!('stopped' in previous.hydropac)?previous.hydropac:undefined;
 const first=prior&&isHydropacUrl(prior.url)?new URL(prior.url).href:HYDROPAC_URLS[0];
 const result=await attempt(source,previous,first,{fetcher:options.fetcher,reserve:()=>options.budget.reserve('listing',HYDROPAC_MAX_BYTES),now});
 if('record' in result)return result.record;
 const keep=(r:HydropacRecord)=>result.failure.diag?{...r,hydropacFailures:[...(previous.hydropacFailures||[]),result.failure.diag].slice(-HYDROPAC_DIAG_KEEP)}:r;
 if(result.failure.deferred)return keep(failed(source,previous,now,[result.failure.label],false));
 const retry:HydropacRetry={schemaVersion:1,at:now,url:result.failure.network?first:otherUrl(first),first:result.failure.label};
 return keep({...failed(source,previous,now,[result.failure.label],true),hydropacRetry:retry});
}
/**
 * The second request, made once at the end of the collection that recorded
 * it. A retry from an earlier collection is dropped without a request.
 */
export async function retryHydropacSource(source:NavSource,previous:HydropacRecord,options:{fetcher:typeof fetch;now?:number}):Promise<HydropacRecord>{
 const now=options.now??Date.now(),r=previous.hydropacRetry;
 if(!r)return previous;
 if(r.schemaVersion!==1||!isHydropacUrl(r.url)||!(now-r.at>=0&&now-r.at<=HYDROPAC_RETRY_TTL_MS)){const {hydropacRetry:_,...rest}=previous;return rest;}
 // The pending record is the single remaining request; it is spent before the request is made.
 let spent=false;
 const result=await attempt(source,previous,r.url,{fetcher:options.fetcher,reserve:async()=>{if(spent)throw Object.assign(new Error('HYDROPAC retry spent'),{name:'MaritimeBudgetDeferred'});spent=true;return HYDROPAC_MAX_BYTES;},now});
 if('record' in result)return result.record;
 const out=failed(source,previous,now,[r.first,`${Math.round((now-r.at)/60000)}分後に${result.failure.label}`],false);
 return result.failure.diag?{...out,hydropacFailures:[...(previous.hydropacFailures||[]),result.failure.diag].slice(-HYDROPAC_DIAG_KEEP)}:out;
}

/** A copy of the list kept by the scheduled mirror job (tools/hydropac-mirror.mjs). */
export type HydropacMirror={text:string;meta:{schemaVersion:1;url:string;fetchedAt:number;asOf:number;sha256:string;bytes:number}};
/** Copies older than this are not used. */
export const HYDROPAC_MIRROR_MAX_AGE_MS=48*3600000;
/**
 * When the direct requests failed, use the mirror job's copy of the list: the
 * same checks as a direct read, plus its hash, an NGA address, an age under
 * 48 hours, and a fetch time not before the one already published (source
 * clocks never go back). The public wording is that of a direct read; the
 * record notes via 'mirror'. Returns null when the copy cannot be used.
 */
export async function useHydropacMirror(source:NavSource,previous:HydropacRecord,mirror:HydropacMirror|null,now:number):Promise<HydropacRecord|null>{
 if(!mirror)return null;
 const m=mirror.meta,bytes=new TextEncoder().encode(mirror.text);
 if(m?.schemaVersion!==1||!isHydropacUrl(m.url)||!Number.isSafeInteger(m.fetchedAt)||m.fetchedAt>now+60000||now-m.fetchedAt>HYDROPAC_MIRROR_MAX_AGE_MS||bytes.length!==m.bytes||bytes.length>HYDROPAC_MAX_BYTES)return null;
 if(await sha256(mirror.text)!==m.sha256)return null;
 if(previous.status.fetchedAt!==null&&m.fetchedAt<previous.status.fetchedAt)return null;
 try{return await listRecord(source,previous,mirror.text,{url:new URL(m.url).href,fetchedAt:m.fetchedAt,now,via:'mirror'});}catch{return null;}
}

/** The stopped record: no request, no warnings, fetch time kept so source clocks never go back. */
export function stoppedHydropac(source:NavSource,previous:HydropacRecord,now:number):HydropacRecord{
 return {...previous,items:[],hydropac:{schemaVersion:1,stopped:true,stoppedAt:now},status:{...previous.status,...source,state:'partial',checkedAt:now,fetchedAt:previous.status.fetchedAt,count:0,pages:0,detail:'取得を止めています。'}};
}
export type PublicHydropacNotice=Notice&{sourceId:string;publicProjection:'facts-only';navareaEvidence:HydropacEvidence};
const finite=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
/** Facts only, built field by field. A self-cancellation already due removes the area and times. */
export function projectHydropacPublicNotice(n:HydropacNotice,now:number):PublicHydropacNotice|null{
 const e=n?.navareaEvidence;
 if(!e||e.navarea!=='HYDROPAC'||e.warningIdentity!==n.id||!/^HYDROPAC \d{1,5}\/20\d{2}$/.test(n.id)||typeof n.sourceUrl!=='string'||!isHydropacWarningUrl(n.sourceUrl)||!Array.isArray(n.shapes)||!Array.isArray(n.validityPeriods))return null;
 const due=e.cancellationEffects.some(c=>c.self&&!c.uncertain&&!c.conditional&&finite(c.effectiveAt)&&c.effectiveAt!<=now);
 const sourceUrl=new URL(n.sourceUrl).href,x=n as HydropacNotice&{hydropacActivities?:string[];hydropacAreas?:string[]};
 const kinds=(x.hydropacActivities||[]).filter(k=>typeof k==='string').slice(0,6),areas=(x.hydropacAreas||[]).filter(a=>typeof a==='string').slice(0,6);
 const text=[n.id,...(areas.length?[`海域：${areas.join(' / ')}`]:[]),...(kinds.length?[`内容：${kinds.join('・')}`]:[])].join('\n');
 const active=!due;
 return {id:n.id,location:n.location,text,issued:n.issued,start:active?n.start:null,end:active?n.end:null,permanent:false,purpose:n.purpose,
  shapes:active?n.shapes:[],validityPeriods:active?n.validityPeriods.map(p=>({start:p.start,end:p.end})):[],timeUncertain:active?n.timeUncertain===true:false,lifecycleUncertain:n.lifecycleUncertain===true,cancelled:due,
  warnings:[...n.warnings],sourceUrl,sourceName:hydropacSource.name,sourceCountry:hydropacSource.country,sourceId:hydropacSource.id,publicProjection:'facts-only',
  maritimeTimeBasis:{zone:'UTC',disclosure:'原文に明記されたUTC時刻のみ使用。',sourceUrl},
  navareaEvidence:{...e,cancels:[...e.cancels],cancellationEffects:e.cancellationEffects.map(c=>({targetId:c.targetId,self:c.self,effectiveAt:c.effectiveAt,uncertain:c.uncertain,conditional:c.conditional,basis:c.basis})),activityComplete:active&&e.activityComplete}};
}
/**
 * Public record. When the last list was read whole, its warnings are the
 * complete current membership, so a warning that left the list (or was
 * withheld here) is a verified removal rather than a gap to carry forward.
 */
export function projectHydropacPublicRecord(record:HydropacRecord,now:number){
 const items=(record.items as HydropacNotice[]).map(n=>projectHydropacPublicNotice(n,now)).filter((n):n is PublicHydropacNotice=>n!==null);
 const rejected=record.items.length-items.length,h=record.hydropac;
 const stopped=!!h&&'stopped' in h,complete=!!h&&!rejected&&(stopped||h.unrecognized===0)&&['ok','partial'].includes(record.status.state);
 const status={...record.status,count:items.length,...(rejected?{state:'partial' as const,detail:`${record.status.detail} 公開形式を確認できない${rejected}件を除外。`}:{}),
  ...(complete?{collection:{listingScopeComplete:true,pagination:false,metadataConflicts:0,listingDiagnostics:[{phase:'complete',outcome:'accepted'}],entries:items.map(n=>({url:n.sourceUrl}))}}:{})};
 return {...record,items,status};
}
