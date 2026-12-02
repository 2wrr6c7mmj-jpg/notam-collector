/**
 * Malaysia Marine Department (Jabatan Laut Malaysia): Notices to Mariners for
 * firing and military exercises, Peninsular and Sarawak series.
 *
 * One listing request per collection: the site's WordPress media list of PDFs
 * posted in the last 30 days (light JSON, titles and file links). Titles name
 * the activity, so only military exercise notices are read; their PDFs (text
 * PDFs) are read once each, at most four per collection. The PDF text holds
 * officers' names and telephone numbers, so it is never stored or published:
 * only the extracted number, area, dates and vessel-free summary are kept.
 * Sabah notices are scanned images with untitled uploads and are not read.
 */
import type {Notice,Shape,Point} from './notam';
import type {NavSource} from './nav-sources';
import type {SourceRecord} from './nav-store';
import type {NavRequestBudget} from './nav-collection-budget';
import {simpleRing,type NavareaEvidence} from './navarea-pacific';

export const MY_JLM_ORIGIN='https://www.marine.gov.my';
export const MY_JLM_PAGE=`${MY_JLM_ORIGIN}/informasi/notis/notis-kepada-pelaut/`;
export const myJlmSource:NavSource={id:'my-jlm',name:'マレーシア海事局 NTM',region:'マレー半島・サラワク周辺',country:'MY',parser:'my-jlm-ntm',url:MY_JLM_PAGE};
export const MY_JLM_WINDOW={south:-5,north:66,west:99,east:180} as const;
export const MY_JLM_LIST_DAYS=30,MY_JLM_MAX_PDFS=4,MY_JLM_LIST_BYTES=512*1024,MY_JLM_PDF_BYTES=2*1024*1024;
const REQUEST_MS=20000,DAY=86400000,HOUR=3600000,MINUTE=60000,LOCAL=8*HOUR,KEEP_DAYS=90,MAX_ATTEMPTS=3;
const MONTHS=['JANUARY','FEBRUARY','MARCH','APRIL','MAY','JUNE','JULY','AUGUST','SEPTEMBER','OCTOBER','NOVEMBER','DECEMBER'];
const MON=`(${MONTHS.join('|')}|${MONTHS.map(m=>m.slice(0,3)).join('|')})`;

/**
 * Stop switch: keep the source profile and stop here. No request is made and
 * the source is published with no warnings and an explicitly empty
 * membership. Set this to false, or the repository variable MY_JLM=off.
 */
export const MY_JLM_COLLECTION_ENABLED=true;
export function myJlmCollectionEnabled(env:Record<string,string|undefined>|undefined=(globalThis as {process?:{env?:Record<string,string|undefined>}}).process?.env){
 return MY_JLM_COLLECTION_ENABLED&&String(env?.MY_JLM??'').trim().toLowerCase()!=='off';
}

export type MyJlmSeries='P'|'SWK';
export type MyJlmMedia={id:number;date_gmt:string;modified_gmt?:string;title:{rendered:string};source_url:string};
export type MyJlmEntry={mediaId:number;series:MyJlmSeries;number:number;year:number;title:string;url:string;postedAt:number;modified:string|null;kind:'notice'|'cancel'|'amendment';target?:string};
export type MyJlmSeen={status:'read'|'failed'|'skipped';attempts:number;sha256?:string;at:number;modified?:string|null};
/** The daily time window of a notice (minutes from local midnight), 'day' for whole days, null when unknown. */
export type MyJlmWindow={from:number;to:number}|'day'|null;
export type MyJlmEvidence=Omit<NavareaEvidence,'navarea'>&{navarea:'MY-NTM'};
export type MyJlmNotice=Notice&{navareaEvidence:MyJlmEvidence;myJlm:{mediaId:number;series:MyJlmSeries;position:string;activity:string;window?:MyJlmWindow}};
export type MyJlmRecord=SourceRecord&{myJlm?:{schemaVersion:1;stopped?:true;listedAt:number|null;listComplete:boolean;seen:Record<string,MyJlmSeen>;cancelled:string[];amendments:Record<string,string>}};

export const myJlmId=(series:MyJlmSeries,number:number|string,year:number|string)=>`MALAYSIA NTM ${series} ${Number(number)}/${year}`;
const decode=(s:string)=>s.replace(/&#(x[\da-f]+|\d+);/gi,(_,n)=>String.fromCodePoint(n[0].toLowerCase()==='x'?parseInt(n.slice(1),16):+n)).replace(/&amp;/g,'&').replace(/&quot;/g,'"').replace(/&#039;|&apos;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>');
// Exercises at sea by armed forces or the maritime enforcement agency.
const MILITARY=/\b(?:FIRING|MISSILE|GUNNERY|LIVE[ -]?FIR\w*|MILITARY EXERCISE|NAVAL EXERCISE|WARSHIP|DECK LANDING|MINE COUNTER ?MEASURE|MCMEX|ROCKET|BOMBING|TORPEDO|OSTEX|AMPHIBIOUS|GUN FIRING)\b/;
const NOT_MILITARY=/\b(?:RESCUE|SAREX|SEARCH AND RESCUE|OIL SPILL|DISASTER|SALVAGE)\b/;
export const isMilitaryTitle=(title:string)=>{const t=title.toUpperCase();return MILITARY.test(t)&&!NOT_MILITARY.test(t);};

/** Titles of the Peninsular and Sarawak series. Anything else is not read. */
export function classifyMyJlmMedia(m:MyJlmMedia):MyJlmEntry|null{
 const title=decode(m?.title?.rendered||'').replace(/\s+/g,' ').trim(),T=title.toUpperCase();
 const postedAt=Date.parse((m?.date_gmt||'')+'Z');
 if(!Number.isSafeInteger(m?.id)||!Number.isFinite(postedAt)||!isMyJlmPdfUrl(m?.source_url))return null;
 let series:MyJlmSeries,number:number,year:number,rest:string;
 const p=T.match(/^PENINSULAR (?:NOTICE TO MARINERS )?NTM\s*(\d{1,3})\s*(?:\(\s*[TR]\s*\)|[TR]\b)?\s*\/?\s*(20\d{2})\b(.*)$/);
 const s=T.match(/^(\d{1,3})[-/](20\d{2})\s*\(\s*[TR]\s*\)\s*[–—-]\s*(.*)$/);
 if(p){series='P';number=+p[1];year=+p[2];rest=p[3];}
 else if(s){series='SWK';number=+s[1];year=+s[2];rest=s[3];}
 else return null;
 if(!isMilitaryTitle(rest))return null;
 const amend=rest.match(/\b(?:AMENDMENT|CORRIGENDUM) TO (?:PENINSULAR )?NTM\s*(\d{1,3})\s*[-/(]?\s*(?:\(\s*[TR]\s*\)|[TR])?\s*[-/]?\s*(20\d{2})?/);
 const kind=/\bCANCEL(?:LED|LATION)?\b/.test(rest)?'cancel':amend?'amendment':'notice';
 const modified=typeof m.modified_gmt==='string'&&/^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(m.modified_gmt)?m.modified_gmt:null;
 return {mediaId:m.id,series,number,year,title,url:new URL(m.source_url).href,postedAt,modified,kind,...(amend?{target:myJlmId(series,amend[1],amend[2]||year)}:{})};
}

export function myJlmListUrl(now:number){
 const after=new Date(now-MY_JLM_LIST_DAYS*DAY).toISOString().slice(0,10)+'T00:00:00';
 return `${MY_JLM_ORIGIN}/wp-json/wp/v2/media?mime_type=application%2Fpdf&after=${after}&orderby=date&order=desc&per_page=100&_fields=id,date_gmt,modified_gmt,title,source_url`;
}
/** The listing request, with exactly these parameters. */
export function isMyJlmListUrl(value:string){
 try{const u=new URL(value);if(u.origin!==MY_JLM_ORIGIN||u.pathname!=='/wp-json/wp/v2/media'||u.username||u.password||u.hash)return false;
  const keys=[...u.searchParams.keys()];
  return keys.length===6&&new Set(keys).size===6&&u.searchParams.get('mime_type')==='application/pdf'&&/^20\d{2}-\d{2}-\d{2}T00:00:00$/.test(u.searchParams.get('after')||'')&&u.searchParams.get('orderby')==='date'&&u.searchParams.get('order')==='desc'&&u.searchParams.get('per_page')==='100'&&u.searchParams.get('_fields')==='id,date_gmt,modified_gmt,title,source_url';
 }catch{return false;}
}
export function isMyJlmPdfUrl(value:unknown){
 try{const u=new URL(String(value));return u.origin===MY_JLM_ORIGIN&&!u.search&&!u.hash&&!u.username&&/^\/wp-content\/uploads\/20\d{2}\/\d{2}\/[^/]+\.pdf$/i.test(u.pathname);}catch{return false;}
}

// Degrees and minutes, with optional seconds: 03° 50.20' N, 05° 50 00 N, 2°27'24.600"N.
const ANGLE=/(\d{1,3})\s*°\s*(\d{1,2}(?:\.\d+)?)(?:\s*['’′])?(?:\s*(\d{1,2}(?:\.\d+)?)\s*(?:["”″]|'')?)?\s*['’′]?\s*([NSEW])\b/g;
export function myJlmCoordinates(text:string):Point[]{
 const marks=[...text.matchAll(ANGLE)],out:Point[]=[];
 for(let i=0;i<marks.length-1;i++){
  const a=marks[i],b=marks[i+1];
  if(!/[NS]/.test(a[4])||!/[EW]/.test(b[4])||b.index!-(a.index!+a[0].length)>40)continue;
  const v=(m:RegExpMatchArray)=>+m[2]<60&&+(m[3]||0)<60?+m[1]+ +m[2]/60+ +(m[3]||0)/3600:NaN;
  const lat=v(a)*(a[4]==='S'?-1:1),lon=v(b)*(b[4]==='W'?-1:1);
  if(Number.isFinite(lat)&&Number.isFinite(lon)&&Math.abs(lat)<=90&&Math.abs(lon)<=180){out.push([lat,lon]);i++;}
 }
 return out;
}
const latitudes=(t:string)=>[...t.matchAll(ANGLE)].filter(m=>/[NS]/.test(m[4])).length;
export function myJlmGeometry(text:string):{shapes:Shape[];uncertain:boolean}{
 const t=text.replace(/\s+/g,' '),coords=myJlmCoordinates(t);
 if(!coords.length)return {shapes:[],uncertain:true};
 const points=(uncertain:boolean)=>({shapes:coords.map(p=>({kind:'point',points:[p],provenance:'text',...(uncertain?{approx:true,partialBoundary:true}:{})}) as Shape),uncertain});
 if(latitudes(t)!==coords.length||/\b(?:EXCEPT|EXCLUDING|OUTSIDE)\b/i.test(t))return points(coords.length>1);
 if(/\b(?:ENCLOSED|BOUNDED) BY\b/i.test(t)){
  // Each "Point Coordinates" table is one area; areas are never joined.
  const blocks=t.split(/\bPOINT\s+(?:COORDINATES|LATITUDE\s+LONGITUDE)\b/i).slice(1).map(myJlmCoordinates).filter(b=>b.length);
  if(!blocks.length||blocks.flat().length!==coords.length)return points(true);
  const rings=blocks.map(b=>b.length>3&&b[0][0]===b.at(-1)![0]&&b[0][1]===b.at(-1)![1]?b.slice(0,-1):b);
  if(rings.some(r=>r.length<3||!simpleRing(r)))return points(true);
  return {shapes:rings.map(r=>({kind:'polygon',points:r,inferredClose:true,provenance:'text'}) as Shape),uncertain:false};
 }
 const radius=t.match(/\bRADIUS OF (\d+(?:\.\d+)?)\s*(?:NM|NAUTICAL MILES?)\b/i);
 if(radius&&coords.length===1)return {shapes:[{kind:'circle',points:coords,radius:+radius[1]*1852,provenance:'text'}],uncertain:false};
 if(coords.length===1)return {shapes:[{kind:'point',points:coords,provenance:'text'}],uncertain:false};
 return points(true);
}

type Period={start:number;end:number;precision?:'date'};
const localDay=(y:number,m:number,d:number)=>{const t=Date.UTC(y,m,d),x=new Date(t);return x.getUTCFullYear()===y&&x.getUTCMonth()===m&&x.getUTCDate()===d?t-LOCAL:null;};
const month=(s:string)=>{const i=MONTHS.findIndex(m=>m===s||m.slice(0,3)===s);return i;};
function clock(h:string,m:string,ap?:string){let hh=+h;const mm=+m;if(ap){if(hh<1||hh>12)return null;hh=hh%12+(ap==='PM'?12:0);}return hh<=24&&mm<60?hh*60+mm:null;}
/**
 * Dates are Malaysian local time (UTC+8). One stated day, day list or day
 * range is read, with at most one daily time window; anything else stays
 * uncertain and nothing is filled in.
 */
export function myJlmSchedule(activityText:string,postedAt:number){
 let t=' '+activityText.toUpperCase().replace(/[‘’′]/g,"'").replace(/\s+/g,' ')+' ';
 const D='(\\d{1,2})(?:ST|ND|RD|TH)?',SEP='\\s*(?:,|&|AND)\\s*';
 const empty={periods:[] as Period[],timeUncertain:true,window:null as MyJlmWindow};
 const days:number[]=[];let found=0;
 const take=(re:RegExp,fn:(m:RegExpMatchArray)=>number[]|null)=>{for(const m of [...t.matchAll(re)]){found++;const d=fn(m);if(!d){found=Infinity;return;}days.push(...d);t=t.replace(m[0],' ');}};
 // 21st, 26th, 27th & 30th April 2026
 take(new RegExp(`\\b((?:${D}${SEP})+)${D} ${MON},? (20\\d{2})\\b`,'g'),m=>{const mo=month(m[4]),y=+m[5];const list=[...m[1].matchAll(/(\d{1,2})/g)].map(x=>+x[1]).concat(+m[3]);const out=list.map(d=>localDay(y,mo,d));return out.every(x=>x!==null)?out as number[]:null;});
 // 10th – 14th November 2026, 30th November to 2nd December 2026, 7th to 10th August 2026
 take(new RegExp(`\\b${D}(?: ${MON})?(?: (20\\d{2}))?\\s*(?:–|—|-|TO|UNTIL|TILL)\\s*${D} ${MON},? (20\\d{2})\\b`,'g'),m=>{const m2=month(m[5]),y2=+m[6],m1=m[2]?month(m[2]):m2,y1=m[3]?+m[3]:y2,a=localDay(y1,m1,+m[1]),b=localDay(y2,m2,+m[4]);if(a===null||b===null||b<a||b-a>120*DAY)return null;const out:number[]=[];for(let d=a;d<=b;d+=DAY)out.push(d);return out;});
 // 3rd November 2026
 take(new RegExp(`\\b${D} ${MON},? (20\\d{2})\\b`,'g'),m=>{const d=localDay(+m[3],month(m[2]),+m[1]);return d===null?null:[d];});
 if(found!==1||!days.length||days.some(d=>d<postedAt-40*DAY||d>postedAt+400*DAY))return empty;
 // A daily window: 9:00 AM to 5:00 PM, 9am to 6pm, 0800H - 1700H.
 const ampm=[...t.matchAll(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(AM|PM)\s*(?:–|—|-|TO|UNTIL)\s*(\d{1,2})(?:[:.](\d{2}))?\s*(AM|PM)\b/g)];
 for(const m of ampm)t=t.replace(m[0],' ');
 const h24=[...t.matchAll(/\b(\d{2})[:.]?(\d{2})\s*(?:H|HRS?|HOURS|LT)?\s*(?:–|—|-|TO|UNTIL)\s*(\d{2})[:.]?(\d{2})\s*(?:H|HRS?|HOURS|LT)\b/g)];
 for(const m of h24)t=t.replace(m[0],' ');
 // Any clock left unread makes the times uncertain rather than whole days.
 if(ampm.length+h24.length>1||/\b\d{1,2}(?:[:.]\d{2})?\s*(?:AM|PM)\b|\b\d{4}\s*(?:H|HRS?|LT)\b/.test(t))return empty;
 const sorted=[...new Set(days)].sort((a,b)=>a-b);
 if(!ampm.length&&!h24.length){
  // Whole days; consecutive days form one span.
  const spans:Period[]=[];for(const d of sorted){const last=spans.at(-1);if(last&&last.end===d)last.end=d+DAY;else spans.push({start:d,end:d+DAY,precision:'date'});}
  return {periods:spans,timeUncertain:false,window:'day' as MyJlmWindow};
 }
 let from:number|null,to:number|null;
 if(ampm.length){const m=ampm[0];from=clock(m[1],m[2]||'00',m[3]);to=clock(m[4],m[5]||'00',m[6]);}
 else{const m=h24[0];from=clock(m[1],m[2]);to=clock(m[3],m[4]);}
 if(from===null||to===null||to<=from)return empty;
 return {periods:sorted.map(d=>({start:d+from!*MINUTE,end:d+to!*MINUTE})),timeUncertain:false,window:{from,to} as MyJlmWindow};
}

export type MyJlmParsed={id:string;series:MyJlmSeries;position:string;activity:string;shapes:Shape[];geometryUncertain:boolean;periods:Period[];timeUncertain:boolean;window:MyJlmWindow;clearanceNm:number|null;amendedTarget?:string;amendedPeriods?:Period[]};
const ACTIVITY:[RegExp,string][]=[[/MISSILE/,'ミサイル射撃'],[/GUN(?:NERY| FIRING)|GPMG/,'射撃訓練'],[/FIRING/,'射撃訓練'],[/DECK LANDING/,'艦上離着艦訓練'],[/MINE COUNTER ?MEASURE|MCMEX/,'対機雷戦訓練'],[/AMPHIBIOUS/,'上陸訓練'],[/MILITARY EXERCISE|NAVAL EXERCISE|WARSHIP|OSTEX/,'軍事演習']];
/** Read one notice's text. The header must name the same series, number and year as the listing. */
export function parseMyJlmText(raw:string,entry:MyJlmEntry):MyJlmParsed{
 const text=raw.replace(/\r/g,''),T=text.toUpperCase().replace(/[’′]/g,"'");
 const id=myJlmId(entry.series,entry.number,entry.year);
 const header=entry.series==='P'?T.match(/NOTICE TO MARINERS\s+NTM\s*(\d{1,3})\s*(?:\(\s*[TR]\s*\))?\s*\/\s*(20\d{2})/):T.match(/\b(\d{1,3})\/(20\d{2})\s*\(\s*[TR]\s*\)/);
 if(!header||+header[1]!==entry.number||+header[2]!==entry.year)throw Error('Malaysia NTM header does not match the listing');
 if(entry.series==='SWK'&&!/SARAWAK REGION/.test(T))throw Error('Malaysia NTM region does not match the listing');
 // The activity ends before the advice, the source line and the signature; the notice date below them is not an activity date.
 const end=T.search(/MARINERS ARE ADVISED TO (?:NAVIGATE|AVOID|KEEP)|\bSOURCE\s*:|\bFOR (?:THE )?DIRECTOR|\bCHART\s*:|BERKHIDMAT/);
 const body=end>0?T.slice(0,end):T;
 const start=body.search(/\bAUTHORITY\s*:|BORNEO|MARINERS ARE HEREBY|MARINERS ARE ADVISED THAT/);
 const activity=start>=0?body.slice(start):body;
 const position=(T.match(/POSITION\s*:\s*([^\n]{2,60})/)?.[1]||T.match(/^(BORNEO [A-Z ]{3,40})$/m)?.[1]||'').trim().replace(/\s+/g,' ');
 const geo=myJlmGeometry(activity);
 // Coordinates are removed before reading dates (minutes look like clock times).
 const dated=activity.replace(ANGLE,' ');
 const kinds=[...new Set(ACTIVITY.filter(([re])=>re.test(T)).map(([,l])=>l))].slice(0,2);
 const clearance=T.match(/WITHIN\s+(\d+(?:\.\d+)?)\s*NM\s+OF THE (?:PERIMETER|AREA)/);
 const parsed:MyJlmParsed={id,series:entry.series,position,activity:kinds.join('・')||'軍事演習',shapes:geo.shapes,geometryUncertain:geo.uncertain,periods:[],timeUncertain:true,window:null,clearanceNm:clearance?+clearance[1]:null};
 if(entry.kind==='amendment'){
  const flat=dated.replace(/\s+/g,' '),m=flat.match(/\bAMENDED TO ([^.]{4,80})\./),rest=/ALL OTHER INFORMATION[^.]*REMAINS? UNCHANGED/.test(flat);
  const s=m&&rest?myJlmSchedule(m[1],entry.postedAt):null;
  return {...parsed,amendedTarget:entry.target,...(s&&!s.timeUncertain?{amendedPeriods:s.periods}:{})};
 }
 const s=myJlmSchedule(dated,entry.postedAt);
 return {...parsed,periods:s.periods,timeUncertain:s.timeUncertain,window:s.window};
}

const inWindow=([lat,lon]:Point)=>lat>=MY_JLM_WINDOW.south&&lat<=MY_JLM_WINDOW.north&&lon>=MY_JLM_WINDOW.west&&lon<=MY_JLM_WINDOW.east;
async function sha256(bytes:Uint8Array|string){const b=typeof bytes==='string'?new TextEncoder().encode(bytes):bytes;return [...new Uint8Array(await crypto.subtle.digest('SHA-256',b))].map(x=>x.toString(16).padStart(2,'0')).join('');}
export function myJlmNotice(p:MyJlmParsed,entry:MyJlmEntry,context:{now:number;contentVersion:string;previous?:MyJlmNotice}):MyJlmNotice|null{
 const points=p.shapes.flatMap(s=>s.points);
 if(!points.length||!points.some(inWindow))return null;
 const periods=p.periods,sourceUrl=entry.url,old=context.previous?.navareaEvidence;
 const text=[p.id,...(p.position?[`海域：${p.position}`]:[]),`内容：${p.activity}`].join('\n');
 return {id:p.id,location:['マレーシア NTM',p.position].filter(Boolean).join(' / '),text,issued:entry.postedAt,start:periods[0]?.start??null,end:periods.at(-1)?.end??null,permanent:false,
  validityPeriods:periods,timeUncertain:p.timeUncertain,lifecycleUncertain:false,cancelled:false,purpose:'firing',shapes:p.shapes,
  warnings:[...(p.timeUncertain?['実施日時を読み取れていません。']:[]),...(p.geometryUncertain?['区域の形を確定できないため、座標を点で示しています。']:[])],
  sourceUrl,sourceName:myJlmSource.name,sourceCountry:'MY',maritimeTimeBasis:{zone:'UTC+08:00',disclosure:'原文の日付・時刻はマレーシア時間（UTC+8）です。',sourceUrl},
  myJlm:{mediaId:entry.mediaId,series:entry.series,position:p.position,activity:p.activity,window:p.window},
  navareaEvidence:{schemaVersion:2,parserVersion:2,navarea:'MY-NTM',warningIdentity:p.id,contentVersion:context.contentVersion,sourceInForceAt:null,observedInCurrentList:null,publishedAt:entry.postedAt,publishedAtKind:'website-posting',
   bodyFetchedAt:context.now,firstSeenAt:old?.firstSeenAt??context.now,checkedAt:context.now,selfCancelAt:null,selfCancelImmediately:false,cancels:[],cancellationEffects:[],cancellationUncertain:false,
   activityComplete:!p.timeUncertain,geometryUncertain:p.geometryUncertain,kind:'warning',clearanceNm:p.clearanceNm,historyState:'current-publisher-snapshot'}} as unknown as MyJlmNotice;
}

async function defaultExtract(bytes:Uint8Array){
 const {getDocumentProxy,extractText}=await import('unpdf');
 const pdf=await getDocumentProxy(bytes);const {text}=await extractText(pdf,{mergePages:true});return String(text);
}
class Rejected extends Error{}
async function readCapped(response:Response,cap:number){
 if(Number(response.headers.get('content-length'))>cap){await response.body?.cancel();throw new Rejected('サイズ超過');}
 const reader=response.body?.getReader();if(!reader)throw new Rejected('本文なし');
 const chunks:Uint8Array[]=[];let size=0;
 for(;;){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>cap){await reader.cancel();throw new Rejected('サイズ超過');}chunks.push(part.value);}
 const bytes=new Uint8Array(size);let at=0;for(const c of chunks){bytes.set(c,at);at+=c.byteLength;}return bytes;
}
/** The window of a saved notice: as read, or (older records) as its periods show. */
export function myJlmWindow(n:MyJlmNotice):MyJlmWindow{
 if(n.myJlm&&n.myJlm.window!==undefined)return n.myJlm.window;
 const p=n.validityPeriods||[];if(!p.length||n.timeUncertain)return null;
 if(p.every(x=>x.precision==='date'))return 'day';
 const local=(t:number)=>((t+LOCAL)%DAY+DAY)%DAY/MINUTE;
 const w={from:local(p[0].start),to:local(p[0].start)+(p[0].end-p[0].start)/MINUTE};
 return p.every(x=>x.precision!=='date'&&local(x.start)===w.from&&(x.end-x.start)/MINUTE===w.to-w.from)?w:null;
}
/**
 * Cancel and amendment notices apply to notices already read; a cancelled
 * notice keeps no area or times. New dates given as whole days take the
 * daily window of the notice they amend; when that window is unknown the
 * days are kept and the times stay uncertain.
 */
function applyLifecycle(items:MyJlmNotice[],cancelled:Set<string>,amendments:Record<string,Period[]|null>){
 return items.map(n=>{
  if(cancelled.has(n.id))return {...n,cancelled:true,shapes:[],validityPeriods:[],start:null,end:null,timeUncertain:false,navareaEvidence:{...n.navareaEvidence,activityComplete:false}};
  if(!Object.hasOwn(amendments,n.id))return n;
  const amended=amendments[n.id];
  // An amendment whose new dates could not be read leaves the dates unknown, never the old ones.
  if(!amended||!amended.length)return {...n,validityPeriods:[],start:null,end:null,timeUncertain:true,lifecycleUncertain:true,navareaEvidence:{...n.navareaEvidence,activityComplete:false},warnings:[...new Set([...n.warnings,'日程の変更を読み取れていません。'])]};
  const w=n.myJlm?.window;
  let periods:Period[]=amended,known=true;
  if(amended.every(p=>p.precision==='date')){
   if(w&&typeof w==='object'){periods=[];for(const p of amended)for(let d=p.start;d<p.end;d+=DAY)periods.push({start:d+w.from*MINUTE,end:d+w.to*MINUTE});}
   else if(w!=='day')known=false;
  }
  return {...n,validityPeriods:periods,start:periods[0].start,end:periods.at(-1)!.end,timeUncertain:!known,navareaEvidence:{...n.navareaEvidence,activityComplete:known},
   warnings:known?n.warnings:[...new Set([...n.warnings,'変更後の日の時間帯を読み取れていません。'])]};
 });
}

export function stoppedMyJlm(source:NavSource,previous:MyJlmRecord,now:number):MyJlmRecord{
 return {...previous,items:[],myJlm:{schemaVersion:1,stopped:true,listedAt:previous.myJlm?.listedAt??null,listComplete:true,seen:previous.myJlm?.seen||{},cancelled:previous.myJlm?.cancelled||[],amendments:previous.myJlm?.amendments||{}},status:{...previous.status,...source,state:'partial',checkedAt:now,fetchedAt:previous.status.fetchedAt,count:0,pages:0,detail:'取得を止めています。'}};
}

/**
 * One listing request, then at most MY_JLM_MAX_PDFS new notice PDFs, each read
 * once. A failed listing keeps the previous record; a failed PDF is tried again
 * on a later collection, three times at most.
 */
export async function collectMyJlmSource(source:NavSource,previous:MyJlmRecord,options:{fetcher:typeof fetch;budget:NavRequestBudget;now?:number;extract?:(bytes:Uint8Array)=>Promise<string>;enabled?:boolean}):Promise<MyJlmRecord>{
 const now=options.now??Date.now();
 if(source.id!==myJlmSource.id||source.url!==myJlmSource.url)throw Error('Unverified Malaysia NTM source');
 if(options.enabled===false)return stoppedMyJlm(source,previous,now);
 const state=previous.myJlm&&!previous.myJlm.stopped?previous.myJlm:{schemaVersion:1 as const,listedAt:null,listComplete:false,seen:{} as Record<string,MyJlmSeen>,cancelled:[] as string[],amendments:{} as Record<string,string>};
 const seen={...state.seen},cancelled=new Set(state.cancelled),amendmentRaw:Record<string,string>={...state.amendments};
 const prior=new Map((previous.items as MyJlmNotice[]).map(n=>[n.id,n]));
 const fetchOnce=async(url:string,cap:number,accept:string)=>{
  const reserved=await options.budget.reserve('listing',cap);
  let response:Response;
  try{response=await options.fetcher(url,{method:'GET',redirect:'manual',headers:{Accept:accept},signal:AbortSignal.timeout(REQUEST_MS)});}catch{throw new Rejected('接続失敗');}
  if(response.url&&response.url!==url){await response.body?.cancel();throw new Rejected('転送');}
  if(response.status!==200){await response.body?.cancel();throw new Rejected(`HTTP ${response.status}`);}
  return {bytes:await readCapped(response,reserved),headers:response.headers};
 };
 let media:MyJlmMedia[],total:number;
 try{
  const url=myJlmListUrl(now);if(!isMyJlmListUrl(url))throw new Rejected('一覧の URL');
  const {bytes,headers}=await fetchOnce(url,MY_JLM_LIST_BYTES,'application/json');
  const value=JSON.parse(new TextDecoder().decode(bytes));if(!Array.isArray(value))throw new Rejected('一覧の形式');
  const declared=Number(headers.get('x-wp-total'));
  media=value;total=Number.isSafeInteger(declared)&&declared>=0?declared:value.length;
 }catch(error){
  const reason=error instanceof Rejected?error.message:error instanceof Error&&error.name==='MaritimeBudgetDeferred'?'取得量の上限で保留':'一覧の形式を確認できない';
  return {...previous,status:{...previous.status,...source,state:'error',checkedAt:now,detail:`一覧を取得できませんでした（${reason}）。${previous.items.length?'前回の内容を表示しています。':''}`}};
 }
 const entries=media.map(classifyMyJlmMedia).filter((e):e is MyJlmEntry=>e!==null);
 for(const e of entries)if(e.kind==='cancel')cancelled.add(myJlmId(e.series,e.number,e.year));
 // Newest first. A notice already read is read again only when its upload
 // was replaced (the list's modified time changed); a replacement starts a fresh count of attempts.
 const replaced=(e:MyJlmEntry)=>{const v=seen[e.mediaId];return !!v&&!!e.modified&&v.modified!==undefined&&v.modified!==null&&v.modified!==e.modified;};
 for(const e of entries){const v=seen[e.mediaId];if(v&&v.status==='read'&&(v.modified===undefined||v.modified===null)&&e.modified)seen[e.mediaId]={...v,modified:e.modified};}
 const queue=entries.filter(e=>e.kind!=='cancel'&&(replaced(e)||seen[e.mediaId]?.status!=='read'&&(seen[e.mediaId]?.attempts??0)<MAX_ATTEMPTS)).sort((a,b)=>b.postedAt-a.postedAt);
 const extract=options.extract??defaultExtract,fresh:MyJlmNotice[]=[],failures:string[]=[];let read=0;
 for(const e of queue.slice(0,MY_JLM_MAX_PDFS)){
  const attempts=(replaced(e)?0:seen[e.mediaId]?.attempts??0)+1;
  try{
   const {bytes}=await fetchOnce(e.url,MY_JLM_PDF_BYTES,'application/pdf');
   if(new TextDecoder().decode(bytes.subarray(0,5))!=='%PDF-')throw new Rejected('PDF ではない');
   const digest=await sha256(bytes),parsed=parseMyJlmText(await extract(bytes),e);read++;
   if(e.kind==='amendment'&&parsed.amendedTarget)amendmentRaw[parsed.amendedTarget]=JSON.stringify(parsed.amendedPeriods??null);
   else{const n=myJlmNotice(parsed,e,{now,contentVersion:digest,previous:prior.get(parsed.id)});if(n)fresh.push(n);}
   seen[e.mediaId]={status:'read',attempts,sha256:digest,at:now,modified:e.modified};
  }catch(error){
   if(error instanceof Error&&error.name==='MaritimeBudgetDeferred')break;
   seen[e.mediaId]={status:'failed',attempts,at:now,modified:e.modified};failures.push(`${e.series} ${e.number}/${e.year}: ${error instanceof Rejected?error.message:'読み取り失敗'}`);
  }
 }
 const byId=new Map((previous.items as MyJlmNotice[]).map(n=>[n.id,n]));for(const n of fresh)byId.set(n.id,n);
 const amendments=Object.fromEntries(Object.entries(amendmentRaw).map(([k,v])=>[k,JSON.parse(v) as Period[]|null]));
 // Kept while their dates are recent: 90 days after the end, or after posting when undated.
 const keep=[...byId.values()].filter(n=>(n.end??n.issued??0)>now-KEEP_DAYS*DAY);
 // Older records carry no window; it is read from periods that no earlier amendment has changed.
 const windowed=keep.map(n=>n.myJlm&&n.myJlm.window===undefined&&!Object.hasOwn(state.amendments,n.id)?{...n,myJlm:{...n.myJlm,window:myJlmWindow(n)}}:n);
 const items=applyLifecycle(windowed,cancelled,amendments).sort((a,b)=>(b.issued??0)-(a.issued??0));
 // Only seen-records of uploads still in the listing window (and recent failures) are kept.
 const listed=new Set(media.map(m=>String(m.id)));
 const keptSeen=Object.fromEntries(Object.entries(seen).filter(([k,v])=>listed.has(k)||v.at>now-KEEP_DAYS*DAY));
 const pending=queue.length-read-failures.length;
 // The window holds every upload only when the site reports no more than one page.
 const listComplete=total<=media.length&&media.length<=100;
 const state2={schemaVersion:1 as const,listedAt:now,listComplete,seen:keptSeen,cancelled:[...cancelled].slice(-500),amendments:amendmentRaw};
 return {...previous,items,myJlm:state2,status:{...previous.status,...source,state:failures.length||pending>0||!listComplete?'partial':'ok',checkedAt:now,fetchedAt:now,count:items.length,pages:1+read,
  detail:`直近${MY_JLM_LIST_DAYS}日の掲載から射撃・軍事演習の通報${entries.filter(e=>e.kind==='notice').length}件を確認し、区域が南緯5度〜北緯66度・東経99〜180度にある${items.length}件。${pending>0?`未読${pending}件は次回以降に読みます。`:''}${failures.length?`読めなかった通報：${failures.slice(0,3).join('、')}。`:''}サバ州の通報は画像のため読んでいません。`}};
}

export type PublicMyJlmNotice=Notice&{sourceId:string;publicProjection:'facts-only';navareaEvidence:MyJlmEvidence};
/** Facts only, built field by field; no extracted body text is carried. */
export function projectMyJlmPublicNotice(n:MyJlmNotice):PublicMyJlmNotice|null{
 const e=n?.navareaEvidence;
 if(!e||e.navarea!=='MY-NTM'||e.warningIdentity!==n.id||!/^MALAYSIA NTM (?:P|SWK) \d{1,3}\/20\d{2}$/.test(n.id)||!isMyJlmPdfUrl(n.sourceUrl)||!Array.isArray(n.shapes)||!Array.isArray(n.validityPeriods))return null;
 const sourceUrl=new URL(n.sourceUrl!).href,active=!n.cancelled;
 return {id:n.id,location:n.location,text:n.text,issued:n.issued,start:active?n.start:null,end:active?n.end:null,permanent:false,purpose:'firing',
  shapes:active?n.shapes:[],validityPeriods:active?n.validityPeriods.map(p=>({start:p.start,end:p.end,...(p.precision?{precision:p.precision}:{})})):[],timeUncertain:active?n.timeUncertain===true:false,lifecycleUncertain:n.lifecycleUncertain===true,cancelled:!active,
  warnings:[...n.warnings],sourceUrl,sourceName:myJlmSource.name,sourceCountry:'MY',sourceId:myJlmSource.id,publicProjection:'facts-only',
  maritimeTimeBasis:{zone:'UTC+08:00',disclosure:'原文の日付・時刻はマレーシア時間（UTC+8）です。',sourceUrl},
  navareaEvidence:{...e,cancels:[],cancellationEffects:[],activityComplete:active&&e.activityComplete}};
}
/** A record from a complete listing proves the current membership, so dropped notices are verified removals. */
export function projectMyJlmPublicRecord(record:MyJlmRecord){
 const items=(record.items as MyJlmNotice[]).map(projectMyJlmPublicNotice).filter((n):n is PublicMyJlmNotice=>n!==null);
 const rejected=record.items.length-items.length,s=record.myJlm;
 const complete=!!s&&!rejected&&s.listComplete&&s.listedAt!==null&&['ok','partial'].includes(record.status.state);
 return {...record,items,status:{...record.status,count:items.length,...(rejected?{state:'partial' as const}:{}),
  ...(complete?{collection:{listingScopeComplete:true,pagination:false,metadataConflicts:0,listingDiagnostics:[{phase:'complete',outcome:'accepted'}],entries:items.map(n=>({url:n.sourceUrl}))}}:{})}};
}
