import { execFile } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { validateSshAlias } from './group-matcher'
import {
  DANGEROUS_EXTERNAL_OPEN_EXTENSIONS,
  MAX_REMOTE_PREVIEW_BYTES,
  MAX_TEXT_BYTES,
  MAX_TREE_DEPTH,
  createPluginError
} from './path-safety'
import type {
  CreateNoteInput,
  CreateNoteResult,
  ListMentionsResult,
  WorkspaceRole
} from './protocol'
import {
  FALLBACK_SEARCH_QUERY,
  MAX_MENTIONS_PER_FILE,
  MAX_RETURNED_FILES,
  MAX_SNIPPET_CHARS,
  MAX_TRANSCRIPT_TAIL_BYTES,
  SEARCH_MENTION_QUERY,
  type PreDiscoveredSearchHit
} from './session-discovery'

/**
 * 100% static Node.js runner executed on the remote SSH host.
 * IMPORTANT: Contains zero single quotes (') and zero dynamic interpolation.
 * All dynamic parameters arrive exclusively via stdin JSON.
 */
export const REMOTE_RUNNER_JS = [
  'const fs=require("fs");',
  'const os=require("os");',
  'const path=require("path");',
  'const crypto=require("crypto");',
  'const cp=require("child_process");',
  'const EXTS=new Set([".md",".txt",".json",".jsonl",".ndjson",".html",".htm",".png",".jpg",".jpeg",".webp",".svg",".gif",".pdf",".csv",".tsv",".yaml",".yml",".toml",".ts",".tsx",".js",".jsx",".mjs",".cjs",".py",".sh",".rs",".go",".sql",".css",".scss",".log",".tex",".ipynb",".xml",".conf",".ini",".cfg",".properties",".drawio",".dbml",".mmd",".mermaid",".excalidraw",".zip",".gz",".tar",".tgz",".docx",".xlsx",".pptx",".rtf",".epub",".mp4",".mov",".mp3",".wav",".c",".cc",".cpp",".h",".hpp",".java",".kt",".swift",".rb",".php",".lua",".zig",".proto",".graphql",".tf",".hcl",".diff",".patch",".sqlite",".db",".parquet",".npy",".npz"]);',
  'const BINARY=new Set([".png",".jpg",".jpeg",".webp",".svg",".gif"]);',
  'const CODE_EXTS=new Set([".ts",".tsx",".js",".jsx",".mjs",".cjs",".py",".sh",".rs",".go",".sql",".css",".scss",".yaml",".yml",".toml",".xml",".tex",".ipynb",".conf",".ini",".cfg",".properties",".c",".cc",".cpp",".h",".hpp",".java",".kt",".swift",".rb",".php",".lua",".zig",".proto",".graphql",".tf",".hcl",".diff",".patch",".dbml",".mmd",".mermaid"]);',
  `const DANG_EXTS=new Set(${JSON.stringify(Array.from(DANGEROUS_EXTERNAL_OPEN_EXTENSIONS))});`,
  'const WRITE_TOOLS=new Set(["write_file","edit_file","create_file","write_to_file","replace_file_content","multi_replace_file_content","write","edit","multiedit"]);',
  'const SKIP=new Set([".git","node_modules",".DS_Store"]);',
  'const SENS_DIRS=new Set([".ssh",".aws",".gnupg",".kube",".mcp-auth"]);',
  'const SENS_EXTS=new Set([".pem",".key",".p12",".pfx"]);',
  'const SENS_EXACT=new Set([".env",".npmrc",".netrc","credentials.json"]);',
  `const MAX_TEXT=${MAX_TEXT_BYTES};`,
  `const MAX_PREV=${MAX_REMOTE_PREVIEW_BYTES};`,
  `const MAX_DEPTH=${MAX_TREE_DEPTH};`,
  `const MAX_TAIL=${MAX_TRANSCRIPT_TAIL_BYTES};`,
  `const MAX_FILES=${MAX_RETURNED_FILES};`,
  `const MAX_MENTIONS=${MAX_MENTIONS_PER_FILE};`,
  `const MAX_SNIP=${MAX_SNIPPET_CHARS};`,
  `const SEARCH_Q=${JSON.stringify(SEARCH_MENTION_QUERY)};`,
  `const FALLBACK_Q=${JSON.stringify(FALLBACK_SEARCH_QUERY)};`,
  'const CTRL=/[\\x00-\\x1f\\x7f]/;',
  'const DRIVE=/^[A-Za-z]:/;',
  'const NOISE=["/Applications/Orca.app/","/.system_generated/","/path/to/","/abs/path/","/absolute/path/"];',
  'const BAD_URL_HOSTS=new Set(["example.com","example.org","example.net","yourdomain.com","your-domain.com","schemas.openxmlformats.org","schemas.microsoft.com"]);',
  'const W3_NOISE=["/2000/svg","/1999/xhtml","/1999/xlink","/2001/xmlschema","/2000/xmlns"];',
  'const GEN_URL_LBL=new Set(["link","here","url","this","more","click","click here","source","ref","reference","website","site","page","doc","docs","链接","点击","点击这里","点此","查看","详情","原文","地址","网址","这里"]);',
  'function validUrlHost(h){const s=String(h||"").trim().toLowerCase();if(!s||s.length>253)return false;if(s==="localhost")return true;const v4=/^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/.exec(s);if(v4)return Number(v4[1])<=255&&Number(v4[2])<=255&&Number(v4[3])<=255&&Number(v4[4])<=255;if(/^\\[[0-9a-f:]+\\]$/i.test(s))return s.includes(":");if(!s.includes(".")||s.startsWith(".")||s.endsWith(".")||s.includes(".."))return false;const ls=s.split(".");for(const l of ls){if(!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(l))return false;}const t=ls[ls.length-1];return /^[a-z]{2,63}$/.test(t)||t.startsWith("xn--");}',
  'function normUrl(raw){if(typeof raw!=="string")return null;const tr=raw.trim();if(!tr||tr.length>2048||tr.startsWith("-")||CTRL.test(tr)||/\\s/.test(tr)||/[<>{}]|\\$\\{|%3c|%3e|%7b|%7d|\\.\\.\\./i.test(tr))return null;let u;try{u=new URL(tr);}catch{return null;}if(u.protocol!=="http:"&&u.protocol!=="https:")return null;if(u.username||u.password)return null;const h=u.hostname.toLowerCase();if(!validUrlHost(h))return null;for(const b of BAD_URL_HOSTS){if(h===b||h.endsWith("."+b))return null;}const pl=u.pathname.toLowerCase();if(h==="www.w3.org"||h==="w3.org"){for(const wp of W3_NOISE){if(pl===wp||pl.startsWith(wp+"/"))return null;}}if(h==="purl.org"&&(pl==="/dc"||pl.startsWith("/dc/")))return null;let href=u.href;if(!u.search&&!u.hash){href=href.replace(/[?#]+$/,"");}else if(!u.hash&&href.endsWith("#")){href=href.slice(0,-1);}if(u.pathname==="/"&&!u.search&&!u.hash&&href.endsWith("/"))href=href.slice(0,-1);if(href.length>2048||CTRL.test(href))return null;return href;}',
  'function fmtUrlDisp(u){const w=u.replace(/^https?:\\/\\//i,"");return w.endsWith("/")&&!w.slice(0,-1).includes("/")?w.slice(0,-1):w;}',
  'function cleanUrlLbl(raw,nu){if(typeof raw!=="string")return null;const cl=raw.replace(/[*_`~]+/g,"").replace(/\\s+/g," ").trim();if(cl.length<2)return null;const lo=cl.toLowerCase();if(GEN_URL_LBL.has(lo)||/^https?:\\/\\//i.test(cl))return null;const dp=fmtUrlDisp(nu).toLowerCase();if(lo===dp||lo===dp.replace(/^www\\./,""))return null;return cl.length>80?cl.slice(0,79)+"…":cl;}',
  'function deriveUrlName(nu){try{const u=new URL(nu);const rh=u.hostname.replace(/^www\\./i,"");const h=u.port?rh+":"+u.port:rh;const segs=u.pathname.split("/").filter(Boolean);if(rh==="github.com"&&segs.length>=2){const repo=segs[0]+"/"+segs[1];if(segs.length>=4&&(segs[2]==="pull"||segs[2]==="issues"||segs[2]==="discussions")&&/^\\d+$/.test(segs[3]))return repo+"#"+segs[3];if(segs.length===2)return repo;const tail=segs[segs.length-1];if(tail&&tail!==segs[1]){const c=repo+"/"+tail;return c.length<=56?c:c.slice(0,55)+"…";}return repo;}if(segs.length===0)return h;const cp="/"+segs.join("/");const comb=h+cp;if(comb.length<=56)return comb;if(segs.length>=2){const cmp=h+"/…/"+segs[segs.length-1];if(cmp.length<=56)return cmp;}return comb.slice(0,55)+"…";}catch{return fmtUrlDisp(nu).slice(0,56);}}',
  'function trimUrlCand(raw){let s=raw;const re=/[.,;:!?\\x27"`\\]}>，。；：！？、（）【】《》「」『』“”‘’]+$/;while(s.length>0){const st=s.replace(re,"");if(st!==s){s=st;continue;}if(s.endsWith(")")){let o=0,c=0;for(let k=0;k<s.length;k++){if(s[k]==="(")o++;else if(s[k]===")")c++;}if(c>o){s=s.slice(0,-1);continue;}}break;}return s;}',
  'function extractUrls(text){if(!text||!text.trim())return [];const prose=text.replace(/(^|\\n) {0,3}(`{3,}|~{3,})[^\\n]*\\n[\\s\\S]*?(?:\\n {0,3}\\2[ \\t]*(?=\\n|$)|$)/g,"\\n");if(!/https?:\\/\\//i.test(prose))return [];const out=[];const seen=new Map();const spans=[];const push=(ru,sn,rl)=>{const nu=normUrl(ru);if(!nu)return;const cl=rl?cleanUrlLbl(rl,nu):null;const ex=seen.get(nu);if(ex){if(cl&&!ex.label)ex.label=cl;return;}const it={normalizedUrl:nu,snippet:String(sn||"").slice(0,MAX_SNIP)};if(cl)it.label=cl;seen.set(nu,it);out.push(it);};let i=0;while(i<prose.length){const ob=prose.indexOf("[",i);if(ob===-1)break;const cb=prose.indexOf("]",ob+1);if(cb===-1||cb-ob>200){i=ob+1;continue;}const lt=prose.slice(ob+1,cb);if(lt.includes("\\n")||lt.includes("[")){i=ob+1;continue;}if(prose[cb+1]!=="("){i=cb+1;continue;}const us=cb+2;const pf=prose.slice(us,us+8).toLowerCase();if(!pf.startsWith("http://")&&!pf.startsWith("https://")){i=cb+2;continue;}let d=1,pos=us,ve=-1;while(pos<prose.length&&pos-us<=2050){const ch=prose[pos];if(ch==="\\n"||ch==="\\r"||ch===" "||ch==="\\t")break;if(ch==="(")d++;else if(ch===")"){d--;if(d===0){ve=pos;break;}}pos++;}if(ve>us){spans.push([ob,ve+1]);push(prose.slice(us,ve),mkSnip(prose,ob,ve+1-ob),lt);i=ve+1;}else{i=us;}}const inSpan=(idx)=>{for(const sp of spans){if(idx>=sp[0]&&idx<sp[1])return true;}return false;};const br=/https?:\\/\\/[^\\s"\\x27`<>\\[\\]{}|,;，。；：！？、（）【】《》「」『』“”‘’\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef]+/gi;let m;while((m=br.exec(prose))!==null){if(inSpan(m.index))continue;if(m.index>0&&/[A-Za-z0-9_]/.test(prose[m.index-1]))continue;const nc=prose[m.index+m[0].length]||"";if(nc==="<"||nc==="{")continue;const cd=trimUrlCand(m[0]);if(cd)push(cd,mkSnip(prose,m.index,cd.length));}return out;}',
  'function fail(code,message){process.stdout.write(JSON.stringify({ok:false,code,message}));process.exit(0);}',
  'function sha256(d){return crypto.createHash("sha256").update(d).digest("hex");}',
  'function mime(e){return ({".png":"image/png",".jpg":"image/jpeg",".jpeg":"image/jpeg",".webp":"image/webp",".svg":"image/svg+xml",".gif":"image/gif",".html":"text/html",".htm":"text/html",".json":"application/json",".md":"text/markdown",".txt":"text/plain",".log":"text/plain"})[e]||"application/octet-stream";}',
  'function cat(e){if(e===".md")return "markdown";if(BINARY.has(e))return "image";if(e===".html"||e===".htm")return "html";if(e===".json"||e===".jsonl"||e===".ndjson")return "json";if([".txt",".log",".csv",".tsv",".rtf"].includes(e))return "text";if(CODE_EXTS.has(e))return "code";return "other";}',
  'function contained(root,target){const nr=root.endsWith(path.sep)&&root.length>path.sep.length?root.slice(0,-path.sep.length):root;if(target===nr)return true;const p=nr.endsWith(path.sep)?nr:nr+path.sep;return target.startsWith(p);}',
  'function expandTilde(p,home){const t=String(p||"").trim();if(t==="~")return home;if(t.startsWith("~/"))return path.join(home,t.slice(2));return t;}',
  'function isSens(p,home){if(typeof p!=="string"||!p.trim())return true;const n=p.trim().replace(/\\\\/g,"/");const nh=home.replace(/\\\\/g,"/").replace(/\\/+$/,"");for(const d of SENS_DIRS){if(n===nh+"/"+d||n.startsWith(nh+"/"+d+"/")||n.includes("/"+d+"/")||n.endsWith("/"+d))return true;}const b=path.posix.basename(n).toLowerCase();if(!b)return false;if(SENS_EXACT.has(b)||b.startsWith(".env."))return true;if(b==="id_rsa"||b.startsWith("id_rsa.")||b==="id_ed25519"||b.startsWith("id_ed25519.")||b==="id_ecdsa"||b.startsWith("id_ecdsa.")||b==="id_dsa"||b.startsWith("id_dsa."))return true;const e=path.posix.extname(b);if(SENS_EXTS.has(e))return true;if(e===".json"&&b.includes("secret"))return true;return false;}',
  'function findOrca(){const cands=[process.env.ORCA_CLI_COMMAND,"/Applications/Orca.app/Contents/Resources/bin/orca","/opt/homebrew/bin/orca","/usr/local/bin/orca","orca"].filter(Boolean);for(const c of cands){if(c==="orca")return c;try{fs.accessSync(c,fs.constants.X_OK);return c;}catch{}}return "orca";}',
  'function runSearch(orcaBin,args){try{const out=cp.execFileSync(orcaBin,args,{maxBuffer:16*1024*1024,timeout:12000,encoding:"utf8"});const j=JSON.parse(out);return j&&j.ok&&j.result&&Array.isArray(j.result.hits)?j.result.hits:[];}catch{return [];}}',
  'function isSafeSid(sid){return typeof sid==="string"&&sid.length>0&&sid.length<=128&&!sid.includes("/")&&!sid.includes("\\\\")&&!sid.includes("..")&&!sid.includes("\\0")&&!CTRL.test(sid);}',
  'function mkTranscriptResolver(home){let agyDirs=null;let claudeDirs=null;let codexFiles=null;const listSubDirs=(parents,cap)=>{const out=[];for(const p of parents){try{const ents=fs.readdirSync(p,{withFileTypes:true});for(const d of ents){if(d.isDirectory()){out.push(path.join(p,d.name));if(out.length>=cap)return out;}}}catch{}}return out;};const getAgy=()=>{if(agyDirs===null)agyDirs=listSubDirs([path.join(home,"Library","Application Support","orca","agy-sessions"),path.join(home,".orca","agy-sessions"),path.join(home,".config","orca","agy-sessions"),path.join(home,".local","share","orca","agy-sessions")],200);return agyDirs;};const getClaude=()=>{if(claudeDirs===null)claudeDirs=listSubDirs([path.join(home,".claude","projects")],500);return claudeDirs;};const getCodex=()=>{if(codexFiles===null){codexFiles=[];const walk=(dir,depth)=>{if(depth>4||codexFiles.length>=5000)return;let ents;try{ents=fs.readdirSync(dir,{withFileTypes:true});}catch{return;}for(const d of ents){if(codexFiles.length>=5000)return;const full=path.join(dir,d.name);if(d.isDirectory()){walk(full,depth+1);}else if(d.isFile()&&d.name.endsWith(".jsonl")){codexFiles.push(full);}}};walk(path.join(home,".codex","sessions"),0);}return codexFiles;};const checkFile=(fp)=>{try{const st=fs.statSync(fp);if(st.isFile())return fs.realpathSync(fp);}catch{}return null;};const findAgy=(sid)=>{for(const d of getAgy()){const full=checkFile(path.join(d,"brain",sid,".system_generated","logs","transcript_full.jsonl"));if(full)return full;const compact=checkFile(path.join(d,"brain",sid,".system_generated","logs","transcript.jsonl"));if(compact)return compact;}return null;};const findClaude=(sid)=>{for(const d of getClaude()){const p=checkFile(path.join(d,sid+".jsonl"));if(p)return p;}return null;};const findCodex=(sid)=>{for(const fp of getCodex()){if(path.basename(fp).includes(sid)){const r=checkFile(fp);if(r)return r;}}return null;};return (agent,sid)=>{if(!isSafeSid(sid))return null;const ag=String(agent||"").trim().toLowerCase();if(ag==="antigravity"||ag==="agy")return findAgy(sid);if(ag==="claude"||ag==="claude-code")return findClaude(sid);if(ag==="codex")return findCodex(sid);return findAgy(sid)||findClaude(sid)||findCodex(sid);};}',
  'function readTail(fp){const st=fs.statSync(fp);if(!st.isFile()||st.size===0)return "";if(st.size<=MAX_TAIL)return fs.readFileSync(fp,"utf8");const fd=fs.openSync(fp,"r");try{const buf=Buffer.alloc(MAX_TAIL);const br=fs.readSync(fd,buf,0,MAX_TAIL,st.size-MAX_TAIL);const txt=buf.subarray(0,br).toString("utf8");const nl=txt.indexOf("\\n");return nl>=0?txt.slice(nl+1):txt;}finally{fs.closeSync(fd);}}',
  'function decUri(s){try{return decodeURIComponent(s);}catch{return s;}}',
  'function unwrapStr(raw){if(typeof raw!=="string")return null;let s=raw.trim();if(!s)return null;if(s.startsWith("\\"")&&s.endsWith("\\"")&&s.length>=2){try{const p=JSON.parse(s);if(typeof p==="string")s=p.trim();}catch{s=s.slice(1,-1).trim();}}if(s.startsWith("file://"))s=decUri(s.slice(7));return s||null;}',
  'function extAttach(o){const out=[];for(const arr of [o.attachments,o.attached_files]){if(!Array.isArray(arr))continue;for(const it of arr){if(typeof it==="string"){const p=unwrapStr(it);if(p)out.push(p);}else if(it&&typeof it==="object"){const p=unwrapStr(it.path??it.filePath??it.file_path??it.uri);if(p)out.push(p);}}}return out;}',
  'function extAgyTools(tcs){if(!Array.isArray(tcs))return [];const out=[];for(const tc of tcs){if(!tc||typeof tc!=="object")continue;const nm=typeof tc.name==="string"?tc.name.trim().toLowerCase().replace(/^default_api:/,""):"";if(!WRITE_TOOLS.has(nm))continue;const a=(tc.args&&typeof tc.args==="object")?tc.args:(tc.arguments&&typeof tc.arguments==="object")?tc.arguments:null;if(!a)continue;const p=unwrapStr(a.Path??a.path??a.TargetFile??a.AbsolutePath??a.file_path);if(p)out.push(p);}return out;}',
  'function extClaude(c){if(typeof c==="string")return {text:c,toolPaths:[]};if(!Array.isArray(c))return {text:"",toolPaths:[]};const p=[];const tp=[];for(const it of c){if(!it||typeof it!=="object")continue;if((it.type==="text"||it.type==="input_text"||it.type==="output_text")&&typeof it.text==="string"&&it.text.trim()){p.push(it.text);continue;}if(it.type==="tool_use"){const nm=typeof it.name==="string"?it.name.trim().toLowerCase():"";if(WRITE_TOOLS.has(nm)&&it.input&&typeof it.input==="object"){const fp=unwrapStr(it.input.file_path??it.input.path??it.input.Path??it.input.TargetFile??it.input.AbsolutePath);if(fp)tp.push(fp);}}}return {text:p.join("\\n"),toolPaths:tp};}',
  'function extPatch(raw){const out=[];const re=/^\\*\\*\\*\\s+(?:Add|Update)\\s+File:\\s+(.+)$/gm;let m;while((m=re.exec(raw))!==null){const p=m[1]&&m[1].trim();if(p)out.push(p);}return out;}',
  'function cleanPrompt(raw){if(typeof raw!=="string"||!raw.trim())return "";let t=raw;const blocks=[];const re=/<USER_REQUEST>([\\s\\S]*?)<\\/USER_REQUEST>/g;let m;while((m=re.exec(raw))!==null){if(m[1].trim())blocks.push(m[1]);}if(blocks.length>0)t=blocks.join("\\n\\n");const ti=t.indexOf("=== TASK ===");if(ti!==-1&&t.includes("You are working inside Orca, a multi-agent IDE."))t=t.slice(ti+12);t=t.replace(/<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>[\\s\\S]*?<\\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>/g,"");t=t.replace(/\\[Orca:\\s*(?:your live work now|your items in Needs you|your unread|your pending)[\\s\\S]*?\\]\\s*/gi,"");return t.trim();}',
  'function normTs(v){if(typeof v==="string"&&v.trim())return v.trim();if(typeof v==="number"&&Number.isFinite(v)&&v>0)return new Date(v).toISOString();return null;}',
  'function parseJsonl(raw){const msgs=[];for(const ln of raw.split("\\n")){const tr=ln.trim();if(!tr||!tr.startsWith("{"))continue;let o;try{o=JSON.parse(tr);}catch{continue;}if(!o||typeof o!=="object")continue;const ty=typeof o.type==="string"?o.type:"";const ts=normTs(o.created_at??o.timestamp??o.ts);if(ty==="USER_INPUT"){const rc=typeof o.content==="string"?o.content:"";const cl=cleanPrompt(rc);const at=extAttach(o);if(cl||at.length>0){const mg={role:"user",text:cl,rawUserText:rc,timestamp:ts};if(at.length>0)mg.toolFilePaths=at;msgs.push(mg);}continue;}if(ty==="PLANNER_RESPONSE"){const rr=typeof o.content==="string"?o.content:typeof o.response==="string"?o.response:typeof o.modified_response==="string"?o.modified_response:typeof o.text==="string"?o.text:"";const tx=rr.trim();const wt=extAgyTools(o.tool_calls);if(tx||wt.length>0){const mg={role:"assistant",text:tx,timestamp:ts};if(wt.length>0)mg.toolFilePaths=wt;msgs.push(mg);}continue;}if(ty==="GENERIC")continue;if(ty==="event_msg"&&o.payload&&typeof o.payload==="object"){const pt=o.payload.type;if(pt==="user_message"||pt==="agent_message"){const rt=typeof o.payload.message==="string"?o.payload.message:typeof o.payload.text==="string"?o.payload.text:"";const tx=pt==="user_message"?cleanPrompt(rt):rt.trim();if(tx){const mg={role:pt==="user_message"?"user":"assistant",text:tx,timestamp:ts};if(pt==="user_message")mg.rawUserText=rt;msgs.push(mg);}}continue;}if(ty==="response_item"&&o.payload&&typeof o.payload==="object"){const pty=typeof o.payload.type==="string"?o.payload.type:"";if((pty==="custom_tool_call"||pty==="function_call")&&typeof o.payload.name==="string"&&o.payload.name.toLowerCase()==="apply_patch"){const pt=typeof o.payload.input==="string"?o.payload.input:typeof o.payload.arguments==="string"?o.payload.arguments:"";const pp=extPatch(pt);if(pp.length>0)msgs.push({role:"assistant",text:"",timestamp:ts,toolFilePaths:pp});continue;}if(o.payload.role==="user"||o.payload.role==="assistant"){const r=extClaude(o.payload.content);const tx=o.payload.role==="user"?cleanPrompt(r.text):r.text.trim();if(tx||r.toolPaths.length>0){const mg={role:o.payload.role,text:tx,timestamp:ts};if(o.payload.role==="user")mg.rawUserText=r.text;if(r.toolPaths.length>0)mg.toolFilePaths=r.toolPaths;msgs.push(mg);}}continue;}const mo=o.message&&typeof o.message==="object"?o.message:null;const rc=(ty==="user"||ty==="assistant")?ty:(mo&&(mo.role==="user"||mo.role==="assistant"))?mo.role:(o.role==="user"||o.role==="assistant")?o.role:null;if(rc){const r=extClaude(mo?mo.content:o.content);const tx=rc==="user"?cleanPrompt(r.text):r.text.trim();if(tx||r.toolPaths.length>0){const mg={role:rc,text:tx,timestamp:ts};if(rc==="user")mg.rawUserText=r.text;if(r.toolPaths.length>0)mg.toolFilePaths=r.toolPaths;msgs.push(mg);}}}return msgs;}',
  'function escRe(s){return s.replace(/[.*+?^${}()|[\\]\\\\]/g,"\\\\$&");}',
  'function detGroup(raw,name){const cn=String(name||"").trim().replace(/^Group\\s*\\|\\s*/i,"");if(!cn)return {matched:false,botSpeaker:null};const re=new RegExp("You are responding in the shared group\\\\s+\\"(?:Group\\\\s*\\\\|\\\\s*)?"+escRe(cn)+"\\"(?:\\\\s+as\\\\s+\\"([^\\"]+)\\")?","i");const m=re.exec(raw);return m?{matched:true,botSpeaker:m[1]?m[1].trim():null}:{matched:false,botSpeaker:null};}',
  'function hasExt(fp,home,any){const n=fp.replace(/\\\\/g,"/");if(n.endsWith("/"))return false;const b=path.posix.basename(n);if(!b||b==="."||b==="..")return false;if(isSens(n,home))return true;if(any)return n!=="/"&&b.length>0;const e=path.posix.extname(b).toLowerCase();return Boolean(e&&b!==e&&EXTS.has(e));}',
  'function mkSnip(t,i,l){const s=Math.max(0,i-56);const e=Math.min(t.length,i+l+56);return ((s>0?"…":"")+t.slice(s,e).replace(/\\s+/g," ").trim()+(e<t.length?"…":"")).slice(0,MAX_SNIP);}',
  'function parseLine(c){const tr=c.replace(/[.,;:!?)"\\x27\\]}>，。；：！？、（）【】《》「」『』“”‘’]+$/,"");const lm=/^(.*?)(?:#L(\\d+)(?:-L?(\\d+))?|:(\\d+)(?::\\d+)?)$/.exec(tr);if(lm){const s=Number(lm[2]??lm[4]);const e=lm[3]?Number(lm[3]):undefined;if(lm[1]&&Number.isInteger(s)&&s>0)return {cleanPath:lm[1],lineStart:s,lineEnd:e&&e>=s?e:undefined};}return {cleanPath:tr};}',
  'function extractMentions(text,wsPath,home,existsFn,toolPaths){const out=[];const seen=new Map();const push=(ap,sn,ls,le,any)=>{const ta=String(ap||"").trim().replace(/\\\\/g,"/");if(!ta||ta.endsWith("/"))return;const np=path.posix.normalize(ta);if(!np||np.includes("\\0")||np.length>1024||/^https?:\\/\\//i.test(np))return;for(const f of NOISE){if(np.includes(f))return;}if(!hasExt(np,home,any))return;const ex=seen.get(np);if(ex){if(ls&&!ex.lineStart){ex.lineStart=ls;if(le!==undefined)ex.lineEnd=le;}return;}const it={absPath:np,snippet:String(sn||"").slice(0,MAX_SNIP)};if(ls!==undefined)it.lineStart=ls;if(le!==undefined)it.lineEnd=le;seen.set(np,it);out.push(it);};if(Array.isArray(toolPaths)&&toolPaths.length>0){const nw=wsPath?path.posix.normalize(wsPath.replace(/\\\\/g,"/")):"";for(const rt of toolPaths){const cl=String(rt||"").trim();if(!cl)continue;const ex=expandTilde(cl,home);const res=ex.startsWith("/")?ex:nw?path.posix.normalize(path.posix.join(nw,ex)):"";if(res&&res.startsWith("/"))push(res,"写入/修改文件 "+path.posix.basename(res),undefined,undefined,true);}}if(!text||!text.trim())return out;let m;const flRe=/\\[([^\\]]*)\\]\\(file:\\/\\/([^)\\s#]+)(?:#L(\\d+)(?:-L?(\\d+))?)?\\)/g;while((m=flRe.exec(text))!==null){const d=decUri(m[2]);if(d.startsWith("/"))push(d,mkSnip(text,m.index,m[0].length),m[3]?Number(m[3]):undefined,m[4]?Number(m[4]):undefined,true);}const bfRe=/(^|[^\\w])file:\\/\\/(\\/[^\\s"\\x27`<>()[\\]{}|,;，。；：！？、（）【】《》「」『』“”‘’#]+)(?:#L(\\d+)(?:-L?(\\d+))?)?/g;while((m=bfRe.exec(text))!==null){const d=decUri(m[2].replace(/[.,;:!?)"\\x27\\]}>，。；：！？、（）【】《》「」『』“”‘’]+$/,""));if(d.startsWith("/"))push(d,mkSnip(text,m.index+m[1].length,m[0].length-m[1].length),m[3]?Number(m[3]):undefined,m[4]?Number(m[4]):undefined,true);}const qpRe=/([`"\\x27])((?:~\\/|\\/(?:Users|home|tmp|var|opt|private|Volumes|etc|mnt|srv)\\/)[^`"\\x27\\n]{2,500})\\1/g;while((m=qpRe.exec(text))!==null){const rc=m[2].trim();if(!rc||rc.includes("://"))continue;const pl=parseLine(rc);const ex=expandTilde(pl.cleanPath,home);if(ex.startsWith("/"))push(ex,mkSnip(text,m.index,m[0].length),pl.lineStart,pl.lineEnd,false);}const apRe=/(^|[^\\w/.-])((?:~\\/|\\/(?:Users|home|tmp|var|opt|private|Volumes|etc|mnt|srv)\\/)[^\\s"\\x27`<>()[\\]{}|,;，。；：！？、（）【】《》「」『』“”‘’]+)(?=$|[\\s"\\x27`<>()[\\]{}|,;，。；：！？、（）【】《》「」『』“”‘’])/g;while((m=apRe.exec(text))!==null){const rc=m[2];if(!rc||rc.includes("://"))continue;const pl=parseLine(rc);const ex=expandTilde(pl.cleanPath,home);if(ex.startsWith("/"))push(ex,mkSnip(text,m.index+m[1].length,rc.length),pl.lineStart,pl.lineEnd,false);}if(wsPath){const prose=text.replace(/(^|\\n) {0,3}(`{3,}|~{3,})[^\\n]*\\n[\\s\\S]*?(?:\\n {0,3}\\2[ \\t]*(?=\\n|$)|$)/g,"\\n");const nw=path.posix.normalize(wsPath.replace(/\\\\/g,"/"));const tryRel=(rc,sn,es,ee)=>{const tr=rc.trim();if(!tr||tr.startsWith("/")||tr.startsWith("~")||tr.startsWith("#")||tr.includes("://")||/^[A-Za-z][A-Za-z0-9+.-]*:/.test(tr)||tr.includes("\\\\")||/\\s/.test(tr))return;const pl=parseLine(tr);const cr=decUri(pl.cleanPath).replace(/^\\.\\//,"");if(!cr||cr.startsWith("/")||cr.includes("..")||!hasExt(cr,home,false))return;const res=path.posix.normalize(path.posix.join(nw,cr));if(!contained(nw,res)||!existsFn(res))return;push(res,sn,es??pl.lineStart,ee??pl.lineEnd,false);};const rmRe=/\\[([^\\]]*)\\]\\(([^)\\s#]+)(?:#L(\\d+)(?:-L?(\\d+))?)?\\)/g;while((m=rmRe.exec(prose))!==null)tryRel(m[2],mkSnip(prose,m.index,m[0].length),m[3]?Number(m[3]):undefined,m[4]?Number(m[4]):undefined);const btRe=/`([^`\\n]{2,260})`/g;while((m=btRe.exec(prose))!==null)tryRel(m[1],mkSnip(prose,m.index,m[0].length));}return out;}',
  'function cmpIso(a,b){if(a===b)return 0;if(!a)return 1;if(!b)return -1;return b.localeCompare(a);}',
  'function dispPath(ap,ws,home){const nt=ap.replace(/\\\\/g,"/");const nw=ws.replace(/\\\\/g,"/").replace(/\\/+$/,"");const nh=home.replace(/\\\\/g,"/").replace(/\\/+$/,"");if(nw&&(nt===nw||nt.startsWith(nw+"/"))){const rel=nt===nw?"":nt.slice(nw.length+1);return {displayPath:rel||path.posix.basename(nt),inWorkspace:true,relPathInWorkspace:rel||null};}if(nh&&nt.startsWith(nh+"/"))return {displayPath:"~/"+nt.slice(nh.length+1),inWorkspace:false,relPathInWorkspace:null};return {displayPath:nt,inWorkspace:false,relPathInWorkspace:null};}',
  'function valRelNote(raw){if(typeof raw!=="string")fail("invalid_params","Path must be a string.");const rel=raw.trim();if(!rel||rel.length>512||rel.includes("\\0")||CTRL.test(rel)||rel.includes("\\\\")||rel.startsWith("/")||rel.endsWith("/")||DRIVE.test(rel))fail("invalid_params","Invalid note path.");const segs=rel.split("/");if(segs.length>MAX_DEPTH+1)fail("invalid_params","Path nesting too deep.");for(const s of segs){if(!s||s==="."||s==="..")fail("invalid_params","Invalid segment.");if(s.startsWith(".")||SKIP.has(s))fail("not_permitted","Hidden/skipped segment forbidden.");}const fn=segs[segs.length-1];const ext=path.posix.extname(fn).toLowerCase();if(ext!==".md"||fn===ext)fail("invalid_params","New notes must use .md extension.");return {rel,segs};}',
  'function handle(req){',
  'const home=os.homedir();',
  'if(req.op==="discoverMentions"){',
  'const wsPath=String(req.workspacePath||"").trim();if(!wsPath)fail("invalid_params","workspacePath required.");',
  'const wsName=String(req.workspaceName||"");const wsRole=req.workspaceRole||"folder";const maxS=Math.max(1,Math.min(50,Number(req.maxSessions)||15));',
  'const normWs=path.posix.normalize(wsPath.replace(/\\\\/g,"/"));let realWs=normWs;try{realWs=fs.realpathSync(wsPath);}catch{}',
  'const pathFlags=realWs!==wsPath?["--path",wsPath,"--path",realWs]:["--path",wsPath];',
  'const preHits=Array.isArray(req.preDiscoveredHits)?req.preDiscoveredHits:[];',
  'const ded=new Map();const addHits=(arr)=>{for(const h of arr){const fp=h&&h.source&&h.source.presence==="present"&&h.source.filePath?String(h.source.filePath).trim():"";const k=fp||(h&&h.sessionId?String(h.sessionId).trim():"");if(!k)continue;const ex=ded.get(k);if(!ex||cmpIso(h.updatedAt||null,ex.updatedAt||null)<0)ded.set(k,h);}};',
  'if(preHits.length>0){addHits(preHits);}else{const orcaBin=findOrca();const lim2=String(Math.min(100,maxS*2));if(wsRole==="group"){const cg=wsName.trim().replace(/^Group\\s*\\|\\s*/i,"");addHits(runSearch(orcaBin,["search",SEARCH_Q,"--fresh",...pathFlags,"--sort","newest","--limit",lim2,"--json"]));if(cg){addHits(runSearch(orcaBin,["search","Group | "+cg,"--fresh","--sort","newest","--limit",lim2,"--json"]));addHits(runSearch(orcaBin,["search",cg,"--fresh","--sort","newest","--limit",lim2,"--json"]));}}else{addHits(runSearch(orcaBin,["search",SEARCH_Q,"--fresh",...pathFlags,"--sort","newest","--limit",lim2,"--json"]));if(ded.size<maxS)addHits(runSearch(orcaBin,["search",FALLBACK_Q,...pathFlags,"--sort","newest","--limit",String(maxS),"--json"]));}}',
  'const cands=Array.from(ded.values()).sort((a,b)=>cmpIso(a.updatedAt||null,b.updatedAt||null)).slice(0,wsRole==="group"?maxS*3:maxS);',
  'const resolveTranscript=mkTranscriptResolver(home);',
  'const exCache=new Map();const exFn=(p)=>{if(exCache.has(p))return exCache.get(p);let ok=false;try{ok=fs.statSync(p).isFile();}catch{}exCache.set(p,ok);return ok;};',
  'const canon=(p)=>{try{return fs.realpathSync(p);}catch{return path.posix.normalize(p.replace(/\\\\/g,"/"));}};',
  'const aggs=new Map();const urlAggs=new Map();const sessions=[];let scanned=0;',
  'const rec=(ap,prov,opts)=>{const c=canon(ap);let e=aggs.get(c);if(!e){e={path:c,mentionCount:0,lastMentionedAt:null,mentions:[],pinnedNote:Boolean(opts&&opts.pinnedNote)};if(opts&&opts.lineStart!==undefined)e.lineStart=opts.lineStart;if(opts&&opts.lineEnd!==undefined)e.lineEnd=opts.lineEnd;aggs.set(c,e);}if(opts&&opts.pinnedNote)e.pinnedNote=true;if(opts&&opts.lineStart!==undefined&&e.lineStart===undefined){e.lineStart=opts.lineStart;if(opts.lineEnd!==undefined)e.lineEnd=opts.lineEnd;}if(prov){e.mentionCount++;if(prov.timestamp&&(!e.lastMentionedAt||prov.timestamp>e.lastMentionedAt))e.lastMentionedAt=prov.timestamp;e.mentions.push(prov);}};',
  'const recUrl=(nu,prov,lbl)=>{let e=urlAggs.get(nu);if(!e){e={url:nu,label:null,labelTs:null,mentionCount:0,lastMentionedAt:null,mentions:[]};urlAggs.set(nu,e);}e.mentionCount++;if(prov.timestamp&&(!e.lastMentionedAt||prov.timestamp>e.lastMentionedAt))e.lastMentionedAt=prov.timestamp;if(lbl&&(!e.label||(prov.timestamp&&(!e.labelTs||prov.timestamp>=e.labelTs)))){e.label=lbl;e.labelTs=prov.timestamp;}e.mentions.push(prov);};',
  'for(const h of cands){if(scanned>=maxS)break;let tp=h&&h.source&&h.source.presence==="present"&&h.source.filePath?String(h.source.filePath).trim():"";if(!tp&&h&&h.sessionId){tp=resolveTranscript(h.agent,String(h.sessionId).trim())||"";}if(!tp)continue;let raw="";try{raw=readTail(tp);}catch{continue;}if(!raw)continue;const msgs=parseJsonl(raw);let spk=h.agent||"assistant";let gSpk=null;if(wsRole==="group"){const hc=h.cwd?path.posix.normalize(String(h.cwd).replace(/\\\\/g,"/")):"";const isDir=Boolean(hc&&(hc===normWs||hc===realWs));const userTxt=msgs.filter((mg)=>mg.role==="user").map((mg)=>mg.rawUserText??mg.text).join("\\n");const det=detGroup(userTxt,wsName);if(!det.matched&&!isDir)continue;if(det.botSpeaker){gSpk=det.botSpeaker;spk=det.botSpeaker;}}scanned++;const sid=h.sessionId||tp;const stitle=(h.title&&String(h.title).trim())||"对话";const base=(h.cwd&&String(h.cwd).trim())||wsPath;let sCnt=0;for(const mg of msgs){const items=extractMentions(mg.text,base,home,exFn,mg.toolFilePaths);for(const it of items){sCnt++;const lo={};if(it.lineStart!==undefined)lo.lineStart=it.lineStart;if(it.lineEnd!==undefined)lo.lineEnd=it.lineEnd;rec(it.absPath,{sessionId:sid,sessionTitle:stitle,speaker:mg.role==="user"?"User":spk,role:mg.role,timestamp:mg.timestamp||h.updatedAt||null,snippet:it.snippet},lo);}const urls=extractUrls(mg.text);for(const u of urls){sCnt++;recUrl(u.normalizedUrl,{sessionId:sid,sessionTitle:stitle,speaker:mg.role==="user"?"User":spk,role:mg.role,timestamp:mg.timestamp||h.updatedAt||null,snippet:u.snippet},u.label);}}sessions.push({sessionId:sid,title:stitle,agent:h.agent||"agent",speaker:gSpk,updatedAt:h.updatedAt||null,mentionCount:sCnt});}',
  'const pinned=new Set(Array.isArray(req.pinnedNotePaths)?req.pinnedNotePaths:[]);const rn=path.join(realWs,"NOTES.md");if(exFn(rn))pinned.add(rn);for(const np of pinned){if(exFn(np)){let mi=null;try{mi=new Date(fs.statSync(np).mtimeMs).toISOString();}catch{}rec(np,null,{pinnedNote:true});const a=aggs.get(canon(np));if(a&&!a.lastMentionedAt&&mi)a.lastMentionedAt=mi;}}',
  'const files=[];for(const a of aggs.values()){const prot=isSens(a.path,home);let exists=false;let size=null;let mtimeMs=null;let isDir=false;let rr=a.path;try{const st=fs.statSync(a.path);if(st.isDirectory()){isDir=true;}else if(st.isFile()){exists=true;size=st.size;mtimeMs=st.mtimeMs;rr=fs.realpathSync(a.path);}}catch{}if(isDir)continue;const nm=path.posix.basename(a.path.replace(/\\\\/g,"/"));const ex=path.posix.extname(nm).toLowerCase();const dp=dispPath(rr,realWs,home);const seenSids=new Set();const rm=[];for(const m of [...a.mentions].sort((x,y)=>cmpIso(x.timestamp,y.timestamp))){if(m.sessionId&&seenSids.has(m.sessionId))continue;if(m.sessionId)seenSids.add(m.sessionId);rm.push(m);if(rm.length>=MAX_MENTIONS)break;}const fe={entryKind:"file",path:rr,displayPath:dp.displayPath,name:nm,ext:ex,category:cat(ex),exists,size,mtimeMs,canEdit:false,canOpenInOrcaEditor:false,protected:prot,pinnedNote:a.pinnedNote,inWorkspace:dp.inWorkspace,relPathInWorkspace:dp.relPathInWorkspace,mentionCount:a.mentionCount,lastMentionedAt:a.lastMentionedAt,mentions:rm};if(a.lineStart!==undefined)fe.lineStart=a.lineStart;if(a.lineEnd!==undefined)fe.lineEnd=a.lineEnd;files.push(fe);}',
  'for(const ua of urlAggs.values()){const seenSids=new Set();const rm=[];for(const m of [...ua.mentions].sort((x,y)=>cmpIso(x.timestamp,y.timestamp))){if(m.sessionId&&seenSids.has(m.sessionId))continue;if(m.sessionId)seenSids.add(m.sessionId);rm.push(m);if(rm.length>=MAX_MENTIONS)break;}files.push({entryKind:"url",path:ua.url,displayPath:fmtUrlDisp(ua.url),name:ua.label||deriveUrlName(ua.url),ext:"",category:"url",exists:true,size:null,mtimeMs:null,canEdit:false,canOpenInOrcaEditor:false,protected:false,pinnedNote:false,inWorkspace:false,relPathInWorkspace:null,mentionCount:ua.mentionCount,lastMentionedAt:ua.lastMentionedAt,mentions:rm});}',
  'const cmpFiles=(a,b)=>{if(a.pinnedNote!==b.pinnedNote)return a.pinnedNote?-1:1;const tc=cmpIso(a.lastMentionedAt,b.lastMentionedAt);if(tc!==0)return tc;if(a.mentionCount!==b.mentionCount)return b.mentionCount-a.mentionCount;return a.name.localeCompare(b.name);};',
  'files.sort(cmpFiles);',
  'const maxF=Number.isInteger(req.maxFiles)&&req.maxFiles>0?req.maxFiles:MAX_FILES;',
  'let bounded=files;if(files.length>maxF){const ex=files.filter((f)=>f.exists);const ms=files.filter((f)=>!f.exists);const ke=ex.slice(0,maxF);const rem=Math.max(0,maxF-ke.length);bounded=[...ke,...(rem>0?ms.slice(0,rem):[])].sort(cmpFiles);}',
  'return {files:bounded,sessions,scannedSessions:scanned,truncated:ded.size>scanned||files.length>maxF,hiddenMissingCount:0};',
  '}',
  'if(req.op==="readPreviewBytes"){',
  'const fp=String(req.filePath||"").trim();if(!fp||!path.isAbsolute(fp))fail("invalid_params","filePath must be absolute.");if(isSens(fp,home))fail("not_permitted","Sensitive file blocked.");if(DANG_EXTS.has(path.extname(fp).toLowerCase()))fail("not_permitted","Guarded executable/script file blocked.");',
  'let rt;try{rt=fs.realpathSync(fp);}catch{fail("action_failed","File not found: "+fp);}if(isSens(rt,home))fail("not_permitted","Sensitive file blocked.");',
  'const nm=path.basename(rt);const ex=path.extname(nm).toLowerCase();if(DANG_EXTS.has(ex))fail("not_permitted","Guarded executable/script file blocked.");',
  'const st=fs.statSync(rt);if(!st.isFile())fail("invalid_params","Not a regular file.");if(st.size>MAX_PREV)fail("too_large","File exceeds maximum remote preview size (16 MiB).");',
  'const buf=fs.readFileSync(rt);return {filePath:rt,name:nm,size:buf.length,base64:buf.toString("base64")};',
  '}',
  'if(req.op==="createNote"){',
  'const wsPath=String(req.workspacePath||"").trim();let root;try{root=fs.realpathSync(wsPath);}catch{fail("unavailable","Workspace directory not found.");}if(!fs.statSync(root).isDirectory())fail("unavailable","Workspace path is not a directory.");',
  'const content=typeof req.content==="string"?req.content:"";if(Buffer.byteLength(content,"utf8")>MAX_TEXT)fail("too_large","Content too large.");const {rel,segs}=valRelNote(req.relPath);',
  'let cur=root;let deep=root;for(let i=0;i<segs.length;i++){const last=i===segs.length-1;cur=path.join(cur,segs[i]);try{const ls=fs.lstatSync(cur);if(ls.isSymbolicLink())fail("not_permitted","Refusing to write through symlink.");if(!last&&!ls.isDirectory())fail("invalid_params","Parent not dir.");if(last&&!ls.isFile())fail("invalid_params","Target not file.");deep=cur;}catch(e){if(e&&e.code==="ENOENT")break;throw e;}}',
  'if(!contained(root,fs.realpathSync(deep)))fail("not_permitted","Note escapes workspace.");const tp=path.join(root,...segs);if(!contained(root,tp)||isSens(tp,home))fail("not_permitted","Note path forbidden.");',
  'try{const ls=fs.lstatSync(tp);if(ls.isSymbolicLink())fail("not_permitted","Symlink forbidden.");const eb=fs.readFileSync(tp);const co={ok:false,conflict:true,filePath:tp,relPath:rel,currentMtimeMs:ls.mtimeMs,currentHash:sha256(eb),message:"File already exists."};if(eb.length<=MAX_TEXT)co.currentContent=eb.toString("utf8");return co;}catch(e){if(!e||e.code!=="ENOENT")throw e;}',
  'const pd=path.dirname(tp);fs.mkdirSync(pd,{recursive:true});if(!contained(root,fs.realpathSync(pd)))fail("not_permitted","Parent escapes workspace.");fs.writeFileSync(tp,content,"utf8");const ns=fs.statSync(tp);',
  'return {ok:true,filePath:tp,relPath:rel,size:ns.size,mtimeMs:ns.mtimeMs,hash:sha256(content)};',
  '}',
  'fail("invalid_params","Unknown op.");',
  '}',
  'const chunks=[];let total=0;',
  'process.stdin.on("data",(c)=>{total+=c.length;if(total>2*1024*1024)fail("too_large","Request too large.");chunks.push(c);});',
  'process.stdin.on("end",()=>{try{const req=JSON.parse(Buffer.concat(chunks).toString("utf8"));const data=handle(req);process.stdout.write(JSON.stringify({ok:true,data}));}catch(e){fail("action_failed",String(e&&e.message||e));}});'
].join('')

if (REMOTE_RUNNER_JS.includes("'")) {
  throw new Error('REMOTE_RUNNER_JS must never contain single quotes.')
}

/**
 * 100% static remote probe checking whether a workspace directory exists on a candidate SSH host.
 * Zero single quotes, zero dynamic interpolation; rootPath travels strictly via stdin JSON.
 */
export const REMOTE_PROBE_JS = [
  'const fs=require("fs");',
  'const c=[];let n=0;',
  'process.stdin.on("data",(d)=>{n+=d.length;if(n>65536)process.exit(1);c.push(d);});',
  'process.stdin.on("end",()=>{try{const r=JSON.parse(Buffer.concat(c).toString("utf8"));const p=typeof r.rootPath==="string"?r.rootPath.trim():"";let exists=false;if(p){try{exists=fs.statSync(p).isDirectory();}catch{exists=false;}}process.stdout.write(JSON.stringify({ok:true,exists}));}catch{process.stdout.write(JSON.stringify({ok:false,exists:false}));}});'
].join('')

if (REMOTE_PROBE_JS.includes("'")) {
  throw new Error('REMOTE_PROBE_JS must never contain single quotes.')
}

/**
 * Fixed static remote command passed as the final argument to `ssh`.
 * Prepends Homebrew paths so macOS non-interactive SSH resolves `node`.
 */
export const STATIC_REMOTE_COMMAND = `PATH="/opt/homebrew/bin:/usr/local/bin:$PATH" exec node -e '${REMOTE_RUNNER_JS}'`
export const STATIC_PROBE_COMMAND = `PATH="/opt/homebrew/bin:/usr/local/bin:$PATH" exec node -e '${REMOTE_PROBE_JS}'`

export type RemoteRequestPayload =
  | {
      op: 'discoverMentions'
      workspacePath: string
      workspaceName: string
      workspaceRole: WorkspaceRole
      maxSessions: number
      maxFiles?: number
      pinnedNotePaths: readonly string[]
      preDiscoveredHits?: readonly PreDiscoveredSearchHit[]
    }
  | {
      op: 'readPreviewBytes'
      filePath: string
    }
  | {
      op: 'createNote'
      workspacePath: string
      relPath: string
      content: string
    }

export type SshExecFileFn = (
  file: string,
  args: readonly string[],
  options: { maxBuffer: number; timeout: number; encoding: 'utf8' },
  callback: (error: Error | null, stdout: string, stderr: string) => void
) => ChildProcess

export function buildSshArgs(alias: string): string[] {
  if (!validateSshAlias(alias)) {
    throw createPluginError(
      'invalid_params',
      `Invalid SSH alias "${alias}". Only [A-Za-z0-9._@:-] without a leading "-" is allowed.`
    )
  }
  return [
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-T',
    '--',
    alias,
    STATIC_REMOTE_COMMAND
  ]
}

export function buildSshTestArgs(alias: string): string[] {
  if (!validateSshAlias(alias)) {
    throw createPluginError(
      'invalid_params',
      `Invalid SSH alias "${alias}". Only [A-Za-z0-9._@:-] without a leading "-" is allowed.`
    )
  }
  return [
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=6',
    '-T',
    '--',
    alias,
    'true'
  ]
}

export function buildSshProbeArgs(alias: string): string[] {
  if (!validateSshAlias(alias)) {
    throw createPluginError(
      'invalid_params',
      `Invalid SSH alias "${alias}". Only [A-Za-z0-9._@:-] without a leading "-" is allowed.`
    )
  }
  return [
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=4',
    '-T',
    '--',
    alias,
    STATIC_PROBE_COMMAND
  ]
}

export async function probeRemoteWorkspacePath(
  alias: string,
  rootPath: string,
  execFileImpl: SshExecFileFn = execFile as unknown as SshExecFileFn
): Promise<{ reachable: boolean; exists: boolean }> {
  let args: string[]
  try {
    args = buildSshProbeArgs(alias)
  } catch {
    return { reachable: false, exists: false }
  }

  const serialized = JSON.stringify({ rootPath })
  return new Promise((resolve) => {
    let settled = false
    const finish = (res: { reachable: boolean; exists: boolean }): void => {
      if (settled) {
        return
      }
      settled = true
      resolve(res)
    }

    const child = execFileImpl(
      'ssh',
      args,
      { maxBuffer: 64 * 1024, timeout: 6_000, encoding: 'utf8' },
      (error, stdout) => {
        if (error || !stdout) {
          finish({ reachable: false, exists: false })
          return
        }
        try {
          const parsed = JSON.parse(stdout) as { ok?: boolean; exists?: boolean }
          if (parsed && parsed.ok) {
            finish({ reachable: true, exists: Boolean(parsed.exists) })
            return
          }
          finish({ reachable: true, exists: false })
        } catch {
          finish({ reachable: false, exists: false })
        }
      }
    )

    if (child?.stdin) {
      child.stdin.on('error', () => {
        // Handled by execFile callback.
      })
      child.stdin.end(serialized, 'utf8')
    }
  })
}

export async function testRemoteSshAlias(
  alias: string,
  execFileImpl: SshExecFileFn = execFile as unknown as SshExecFileFn
): Promise<{ ok: true } | { ok: false; error: string }> {
  let args: string[]
  try {
    args = buildSshTestArgs(alias)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }

  return new Promise((resolve) => {
    let settled = false
    const finish = (res: { ok: true } | { ok: false; error: string }): void => {
      if (settled) {
        return
      }
      settled = true
      resolve(res)
    }
    const child = execFileImpl(
      'ssh',
      args,
      { maxBuffer: 256 * 1024, timeout: 8_000, encoding: 'utf8' },
      (error, _stdout, stderr) => {
        if (!error) {
          finish({ ok: true })
          return
        }
        const rawDetail = (stderr || error.message || 'SSH connection failed').trim()
        if (rawDetail.toLowerCase().includes('timed out') || ('killed' in error && error.killed)) {
          finish({ ok: false, error: `SSH 连接 "${alias}" 超时（请确认主机在线且免密登录已配置）。` })
          return
        }
        const firstLine = rawDetail.split(/\r?\n/).find((l) => l.trim()) || rawDetail
        finish({ ok: false, error: `SSH 连接 "${alias}" 失败：${firstLine.slice(0, 220)}` })
      }
    )
    if (child?.stdin) {
      child.stdin.on('error', () => {
        // Handled by execFile callback.
      })
      child.stdin.end()
    }
  })
}

const KNOWN_ERROR_CODES = new Set([
  'invalid_request',
  'invalid_params',
  'unknown_method',
  'capability_denied',
  'consent_required',
  'not_permitted',
  'rate_limited',
  'unavailable',
  'action_failed',
  'cancelled',
  'timeout',
  'conflict',
  'too_large'
])

function normalizeRemoteCode(code: unknown) {
  if (typeof code === 'string' && KNOWN_ERROR_CODES.has(code)) {
    return code as Parameters<typeof createPluginError>[0]
  }
  return 'action_failed'
}

export async function runRemoteSshOp<T>(
  alias: string,
  payload: RemoteRequestPayload,
  execFileImpl: SshExecFileFn = execFile as unknown as SshExecFileFn
): Promise<T> {
  const args = buildSshArgs(alias)
  const serializedPayload = JSON.stringify(payload)

  const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    let settled = false
    const child = execFileImpl(
      'ssh',
      args,
      { maxBuffer: 32 * 1024 * 1024, timeout: 25_000, encoding: 'utf8' },
      (error, out, errOut) => {
        if (settled) {
          return
        }
        settled = true
        if (error) {
          const detail = (errOut || error.message || 'SSH command failed').trim()
          if (detail.toLowerCase().includes('timed out') || ('killed' in error && error.killed)) {
            reject(createPluginError('timeout', `SSH connection to "${alias}" timed out.`))
            return
          }
          reject(createPluginError('unavailable', `SSH (${alias}) failed: ${detail}`))
          return
        }
        resolve({ stdout: out, stderr: errOut })
      }
    )

    if (child.stdin) {
      child.stdin.on('error', () => {
        // Handled by execFile callback on process exit.
      })
      child.stdin.end(serializedPayload, 'utf8')
    }
  })

  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    const snippet = (stderr || stdout || 'empty response').trim().slice(0, 240)
    throw createPluginError('action_failed', `Invalid response from SSH host "${alias}": ${snippet}`)
  }

  if (!parsed || typeof parsed !== 'object') {
    throw createPluginError('action_failed', `Unexpected response from SSH host "${alias}".`)
  }
  const envelope = parsed as { ok?: boolean; data?: T; code?: string; message?: string }
  if (!envelope.ok) {
    throw createPluginError(
      normalizeRemoteCode(envelope.code),
      envelope.message || `Remote operation failed on "${alias}".`
    )
  }
  return envelope.data as T
}

export async function discoverRemoteMentions(
  alias: string,
  params: {
    workspaceId: string
    workspacePath: string
    workspaceName: string
    workspaceRole: WorkspaceRole
    maxSessions: number
    maxFiles?: number
    pinnedNotePaths: readonly string[]
    preDiscoveredHits?: readonly PreDiscoveredSearchHit[]
  },
  execFileImpl?: SshExecFileFn
): Promise<ListMentionsResult> {
  const raw = await runRemoteSshOp<Omit<ListMentionsResult, 'workspaceId'>>(
    alias,
    {
      op: 'discoverMentions',
      workspacePath: params.workspacePath,
      workspaceName: params.workspaceName,
      workspaceRole: params.workspaceRole,
      maxSessions: params.maxSessions,
      ...(typeof params.maxFiles === 'number' && Number.isInteger(params.maxFiles) && params.maxFiles > 0
        ? { maxFiles: params.maxFiles }
        : {}),
      pinnedNotePaths: params.pinnedNotePaths,
      ...(params.preDiscoveredHits && params.preDiscoveredHits.length > 0
        ? { preDiscoveredHits: params.preDiscoveredHits }
        : {})
    },
    execFileImpl
  )
  return { ...raw, workspaceId: params.workspaceId }
}

export type RemotePreviewBytesResult = {
  filePath: string
  name: string
  size: number
  bytes: Buffer
}

export async function readRemotePreviewBytes(
  alias: string,
  filePath: string,
  execFileImpl?: SshExecFileFn
): Promise<RemotePreviewBytesResult> {
  const raw = await runRemoteSshOp<{
    filePath: string
    name: string
    size: number
    base64: string
  }>(alias, { op: 'readPreviewBytes', filePath }, execFileImpl)
  return {
    filePath: raw.filePath,
    name: raw.name,
    size: raw.size,
    bytes: Buffer.from(raw.base64, 'base64')
  }
}

export async function createRemoteWorkspaceNote(
  alias: string,
  workspacePath: string,
  input: CreateNoteInput,
  execFileImpl?: SshExecFileFn
): Promise<CreateNoteResult> {
  return runRemoteSshOp<CreateNoteResult>(
    alias,
    {
      op: 'createNote',
      workspacePath,
      relPath: input.relPath,
      content: typeof input.content === 'string' ? input.content : ''
    },
    execFileImpl
  )
}
