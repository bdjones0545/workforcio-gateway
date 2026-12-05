import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';import { homedir, tmpdir } from 'node:os';import { dirname, join } from 'node:path';import { StringDecoder } from 'node:string_decoder';
import { runStreaming } from './process-runner.mjs';import { parseAgentOutput } from './attachments.mjs';
import { STEPS_PLUGIN_NAME, STEPS_PLUGIN_PY, STEPS_PLUGIN_YAML, stepOf, stepsPluginStatus, totalUsage } from './steps.mjs';
import { modelArgs, parseEnabledToolsets, profileModel, profileProviders, profileSettings, providerFailure, validModel } from './models.mjs';
import { createAgentFiles } from './agent-files.mjs';
import { createAgentSchedules } from './agent-schedules.mjs';
import { restartHermesGateway } from './hermes-reload.mjs';
// Hermes prints provider notices ("⚠️  Primary auth failed — switching to fallback: …") on stdout even with --quiet; they are not the agent's reply.
const NOTICE=/^\s*(?:⚠️?|\u{1f504})[^\n]*switching to fallback/iu;
const MAY_BE_NOTICE=/^\s*(?:(?:⚠|\u{1f504})[^\n]*)?$/u;
// A meeting relay is a Fast Chat answer to another agent, but it carries the room's context and often lands on a busy machine.
const RELAY_TIMEOUT_MS=4*60_000;
// Fast Chat with Workforcio tools may take a few tool turns (a question card, a follow-up) before it answers.
const FAST_TOOLS_TIMEOUT_MS=150_000;
// Full Task is real work (research, several tool calls, a write-up): ten turns ended most of it unfinished, so it gets thirty and the time to use them.
export const TASK_MAX_TURNS=30;
const TASK_TIMEOUT_MS=15*60_000;
// The owner can give an agent longer Full Tasks (a coding agent building and testing needs an hour, not fifteen minutes):
// Workforcio sends them with each message as payload.taskLimits {minutes, steps} from gateway 0.14.0. A value missing or out
// of these bounds keeps the default, so a bad message cannot run an agent for days or stop it at once.
export const TASK_LIMIT_BOUNDS={minutes:[5,180],steps:[10,200]};
/** A Full Task's step and time limits: the message's own when it sent valid ones, else thirty steps and fifteen minutes. */
export function taskLimitsFor(payload){
  const limits=payload?.taskLimits&&typeof payload.taskLimits==='object'?payload.taskLimits:{};
  const pick=(value,[low,high],fallback)=>Number.isInteger(value)&&value>=low&&value<=high?value:fallback;
  return{turns:pick(limits.steps,TASK_LIMIT_BOUNDS.steps,TASK_MAX_TURNS),timeoutMs:pick(limits.minutes,TASK_LIMIT_BOUNDS.minutes,TASK_TIMEOUT_MS/60_000)*60_000};
}
// Hermes prints one of these as the whole reply when a run used every turn and its closing summary failed. That is not an answer.
const TURN_LIMIT=/^I reached (?:the maximum iterations \(\d+\) but couldn't summarize|the iteration limit and couldn't generate a summary)/;
/** Drops notice lines from streamed output, holding back only a line start that could still turn out to be one. */
export function createNoticeFilter(emit,onNotice=()=>{}){let pending='';let lineStart=true;return{push(text){pending+=String(text);let index;while((index=pending.indexOf('\n'))!==-1){const line=pending.slice(0,index+1);pending=pending.slice(index+1);if(lineStart&&NOTICE.test(line))onNotice(line.trim());else emit(line);lineStart=true}if(pending&&!(lineStart&&MAY_BE_NOTICE.test(pending))){emit(pending);pending='';lineStart=false}},end(){if(pending){if(lineStart&&NOTICE.test(pending))onNotice(pending.trim());else emit(pending)}pending=''}}}
export function stripNotices(text){let output='';const notices=[];const filter=createNoticeFilter(part=>{output+=part},notice=>notices.push(notice));filter.push(text);filter.end();return{output,notices:[...new Set(notices)]}}
export function parseAgents(text){return String(text).split('\n').map(line=>{const match=line.match(/^\s*([✓✗])\s+([a-z][a-z0-9_-]*)\b/i);if(!match||['default','state'].includes(match[2].toLowerCase()))return null;const id=match[2].toLowerCase();return{id,name:id.replace(/[-_]/g,' ').replace(/\b\w/g,letter=>letter.toUpperCase()),status:match[1]==='✓'?'online':'offline'}}).filter(Boolean)}
// Fast Chat answers what it can itself: a weaker model told mostly what it may not do here treats a sum or "reply with
// exactly this" as work for a Full Task.
const FAST='Fast Chat mode: answer the user yourself, directly and concisely, from what you know and can work out; most messages (a question, a calculation, writing, an instruction on how to reply) need nothing more. Do not browse, call tools, run commands, inspect files, or modify anything. Only if the request truly needs those actions, say that Full Task mode is required.';
const FAST_WITH_TOOLS='Fast Chat mode: answer the owner yourself, directly and concisely, from what you know and can work out. Most messages need no tool at all: a question, a calculation, advice, writing, or an instruction on exactly how to reply (follow it to the letter). Use a Workforcio tool only when it clearly helps (a question with buttons, an approval, a follow-up, or web_search and read_page for current facts), then finish your answer. In Fast Chat you cannot run commands, read or change files on your machine, or work through many steps; only when the request truly needs that, call ask_for_full_task with a one-line reason (the owner gets a one-tap button to rerun it as a Full Task) and say in one or two lines what the Full Task would do. Never offer a Full Task for something you can answer now.';
// Workforcio sends the note for each message's mode (payload.modeNote) so it can change without a gateway release; these
// copies are used when it does not (an older server, or a note that is empty or too long).
const MODE_NOTE_MAX=4000;
/** The note added after the message: Workforcio's for this message when it sent one, else the gateway's own. */
export function modeNoteFor(payload,fallback){const note=typeof payload?.modeNote==='string'?payload.modeNote.trim():'';return note&&note.length<=MODE_NOTE_MAX?note:fallback}
const TASK='If a tool is unavailable or not configured, do not retry it. Explain the limitation briefly and continue with the tools and knowledge you have. To give the owner a file you made (an image, PDF, CSV, spreadsheet, document), include [[workforcio-file:/absolute/path/to/file]] in your final response, at most 4 files of up to 4 MB each, so Workforcio attaches it securely.';
// Workforcio's MCP server is registered in each tools-enabled profile with its token read from the profile's .env, so the
// agent has the tools in Workforcio chats and in its own Hermes jobs alike.
const ENV_TOKEN='WORKFORCIO_AGENT_TOKEN';
const ENV_TOKEN_ID='WORKFORCIO_AGENT_TOKEN_ID';
// An agent whose connection failed is left alone this long, so a broken profile cannot re-issue a token every heartbeat.
export const HARNESS_RETRY_MS=5*60_000;
const lastLine=(text)=>String(text).trim().split('\n').pop()?.trim()??'';
export const envValue=(text,key)=>String(text).split('\n').find(line=>line.startsWith(`${key}=`))?.slice(key.length+1).trim();
/** Sets (or, with null, removes) KEY=value lines and keeps every other line as it was. */
export function setEnvLines(text,values){const keys=Object.keys(values);const kept=String(text).split('\n').filter(line=>!keys.some(key=>line.startsWith(`${key}=`)));while(kept.length&&kept.at(-1)==='')kept.pop();for(const [key,value] of Object.entries(values))if(value!==null)kept.push(`${key}=${value}`);return kept.length?`${kept.join('\n')}\n`:''}
async function readText(path){try{return await readFile(path,'utf8')}catch(error){if(error.code==='ENOENT')return'';throw error}}
/**
 * Reads the steps the plugin appends to a run's steps file as they land, and once more when the run ends; then removes it.
 * A line cut off mid-write waits for the rest.
 */
export function tailSteps(file,onStep,{intervalMs=400}={}){
  let offset=0;let partial='';let busy=null;const decoder=new StringDecoder('utf8');
  const read=async()=>{
    const handle=await open(file,'r').catch(()=>null);if(!handle)return;
    try{
      for(;;){const buffer=Buffer.alloc(64*1024);const {bytesRead}=await handle.read(buffer,0,buffer.length,offset);if(!bytesRead)break;offset+=bytesRead;partial+=decoder.write(buffer.subarray(0,bytesRead))}
      const lines=partial.split('\n');partial=lines.pop()??'';
      for(const line of lines){const step=line.trim()?stepOf(line):null;if(step)try{onStep(step)}catch{/* a bad listener must not stop the run */}}
    }finally{await handle.close()}
  };
  const tick=()=>{if(!busy)busy=read().catch(()=>{}).finally(()=>{busy=null})};
  const timer=setInterval(tick,intervalMs);timer.unref?.();
  return{async stop(){clearInterval(timer);await busy;await read().catch(()=>{});await rm(file,{force:true}).catch(()=>{})}};
}
async function writeText(path,text){const temporary=`${path}.${process.pid}.tmp`;await writeFile(temporary,text,{mode:0o600});await chmod(temporary,0o600);await rename(temporary,path)}

// shareFiles: the owner can read and change each agent's markdown files from Workforcio (config shareAgentFiles, on unless false).
// restartGateway: how a profile's running Hermes gateway is restarted after its Workforcio token changes (tests replace it).
export function createHermesAdapter({executable='/usr/local/bin/hermes',run,hermesHome=process.env.HERMES_HOME||join(homedir(),'.hermes'),shareFiles=true,shareSchedules=true,restartGateway=restartHermesGateway}={}){
  async function invoke(args,timeout,signal,onStdout,extraEnv){const options={encoding:'utf8',timeout,signal,maxBuffer:2*1024*1024,env:{...process.env,NO_COLOR:'1',...extraEnv}};const {stdout}=run?await run(executable,args,options):await runStreaming(executable,args,{...options,onStdout});if(run&&onStdout&&stdout)onStdout(stdout);return String(stdout).trim()}
  const harness={synced:new Map(),envFiles:new Map(),scanned:false,retryAt:new Map()};
  // Each agent's enabled toolsets, asked of Hermes (one process per agent, too slow for every check-in) in the background,
  // and again only when its config.yaml changes. Until they are known the agent is reported without its profile.
  const toolsets={known:new Map(),pending:null};
  function resolveToolsets(stale){
    if(toolsets.pending||!stale.length)return;
    toolsets.pending=(async()=>{
      for(const {id,stamp} of stale){
        const output=await invoke(['-p',id,'tools','list','--platform','cli'],60_000).catch(()=>null);
        toolsets.known.set(id,{stamp,names:output===null?null:parseEnabledToolsets(output)});
      }
    })().finally(()=>{toolsets.pending=null});
  }
  // Whether each agent's profile has the steps plugin: written and enabled once per gateway start, unless the owner disabled
  // it there (hermes plugins disable workforcio-steps). A profile that could not be set up is tried again after a while.
  const steps=new Map();
  async function installSteps(agentId){
    const dir=join(dirname(await envFile(agentId)),'plugins',STEPS_PLUGIN_NAME);
    await mkdir(dir,{recursive:true});
    for(const [name,text] of [['plugin.yaml',STEPS_PLUGIN_YAML],['__init__.py',STEPS_PLUGIN_PY]])if(await readText(join(dir,name))!==text)await writeFile(join(dir,name),text,{mode:0o644});
    const status=stepsPluginStatus(await invoke(['-p',agentId,'plugins','list'],30_000));
    if(status==='disabled')return false;
    if(status!=='enabled')await invoke(['-p',agentId,'plugins','enable',STEPS_PLUGIN_NAME],30_000);
    return true;
  }
  function stepsReady(agentId,now=Date.now()){
    const known=steps.get(agentId);
    if(known&&(known.ok!==null||known.retryAt>now))return known.ready;
    const entry={ok:null,retryAt:0,ready:installSteps(agentId).then(ok=>{entry.ok=ok;return ok},()=>{entry.retryAt=Date.now()+HARNESS_RETRY_MS;return false})};
    steps.set(agentId,entry);
    return entry.ready;
  }
  async function envFile(agentId){
    if(!harness.envFiles.has(agentId)){
      const conventional=join(hermesHome,'profiles',agentId,'.env');
      const exists=await stat(join(hermesHome,'profiles',agentId)).then(info=>info.isDirectory(),()=>false);
      harness.envFiles.set(agentId,exists?conventional:lastLine(await invoke(['-p',agentId,'config','env-path'],30_000)));
    }
    return harness.envFiles.get(agentId);
  }
  // Both return whether they changed the profile's token or server, which its running Hermes gateway only reads when it starts.
  async function connect(agentId,tokenId,mcpUrl,mint){
    const path=await envFile(agentId);const env=await readText(path);let current=tokenId;let changed=false;
    if(!tokenId||envValue(env,ENV_TOKEN_ID)!==tokenId||!envValue(env,ENV_TOKEN)){const minted=await mint(agentId);await writeText(path,setEnvLines(env,{[ENV_TOKEN]:minted.token,[ENV_TOKEN_ID]:minted.tokenId}));current=minted.tokenId;changed=true}
    if(lastLine(await invoke(['-p',agentId,'config','get','mcp_servers.workforcio.url'],30_000).catch(()=>''))!==mcpUrl){
      await invoke(['-p',agentId,'config','set','mcp_servers.workforcio.url',mcpUrl],30_000);
      await invoke(['-p',agentId,'config','set','mcp_servers.workforcio.headers.Authorization',`Bearer \${${ENV_TOKEN}}`],30_000);
      changed=true;
    }
    harness.synced.set(agentId,current);
    return changed;
  }
  async function disconnect(agentId){
    const path=await envFile(agentId);const env=await readText(path);let changed=false;
    if(envValue(env,ENV_TOKEN)!==undefined){await invoke(['-p',agentId,'config','unset','mcp_servers.workforcio'],30_000).catch(()=>'');await writeText(path,setEnvLines(env,{[ENV_TOKEN]:null,[ENV_TOKEN_ID]:null}));changed=true}
    harness.synced.delete(agentId);
    return changed;
  }
  /** Restarts the agent's running Hermes gateway so it picks up the change; what happened is reported, never thrown. */
  async function reload(agentId){return{agentId,result:await restartGateway(dirname(await envFile(agentId))).catch(()=>'unverified')}}
  return{
    files:shareFiles?createAgentFiles({profileDir:async agentId=>dirname(await envFile(agentId))}):undefined,
    // The cron jobs each agent runs on its own schedule here, read only, so the owner sees them in Workforcio.
    schedules:shareSchedules?createAgentSchedules({profileDir:async agentId=>dirname(await envFile(agentId)),cron:(agentId,verb,jobId)=>invoke(['-p',agentId,'cron',verb,jobId],30_000)}):undefined,
    // Each agent with its default model and the providers it can use, so the owner can pick a main and a backup model, and
    // the settings Workforcio compares across the fleet (toolsets, terminal, guardrails).
    async agents(){
      const agents=parseAgents(await invoke(['gateway','list'],20_000));
      const shared=await readText(join(hermesHome,'auth.json')).catch(()=>'');
      const stale=[];
      const listed=await Promise.all(agents.map(async agent=>{
        try{
          const dir=dirname(await envFile(agent.id));
          const [config,env,auth,info]=await Promise.all([readText(join(dir,'config.yaml')),readText(join(dir,'.env')),readText(join(dir,'auth.json')),stat(join(dir,'config.yaml')).catch(()=>null)]);
          const model=profileModel(config);
          const stamp=info?`${info.mtimeMs}:${info.size}`:'none';
          const known=toolsets.known.get(agent.id);
          if(known?.stamp!==stamp)stale.push({id:agent.id,stamp});
          const profile=known?.stamp===stamp&&known.names?{...profileSettings(config),toolsets:known.names}:null;
          return{...agent,...(model?{model}:{}),providers:profileProviders({env,auth:[auth,shared]}),...(profile?{profile}:{})};
        }catch{return agent}
      }));
      resolveToolsets(stale);
      return listed;
    },
    /** Waits for the toolsets being asked of Hermes in the background (for tests and a clean stop). */
    async profilesSettled(){await toolsets.pending},
    /** Hermes's own version line (release, upstream and local commits), so Workforcio can tell when machines run different builds. */
    async runtime(){return String(await invoke(['--version'],20_000)).split('\n').map(line=>line.trim()).find(Boolean)?.slice(0,200)??''},
    /**
     * Connects the agents the owner gave Workforcio tools and disconnects the rest. Agents already connected with the current
     * token are skipped. Returns {gateways}: each changed agent whose running Hermes gateway was asked to restart, and how.
     */
    async syncHarness({mcpUrl,agents,knownAgents=[],mint,now=Date.now}){
      const wanted=new Map(agents.map(agent=>[agent.agentId,agent.tokenId]));
      const failed=[];const gateways=[];
      const restarted=async(agentId,changed)=>{if(changed)gateways.push(await reload(agentId))};
      // Each agent is connected on its own: one broken profile does not stop the rest, and it waits before trying again.
      const attempt=async(agentId,work)=>{if((harness.retryAt.get(agentId)??0)>now())return;try{await work();harness.retryAt.delete(agentId)}catch(error){harness.retryAt.set(agentId,now()+HARNESS_RETRY_MS);failed.push({agentId,reason:String(error?.code??error?.message??'UNKNOWN').slice(0,80)})}};
      for(const [agentId,tokenId] of wanted)if(!tokenId||harness.synced.get(agentId)!==tokenId)await attempt(agentId,async()=>restarted(agentId,await connect(agentId,tokenId,mcpUrl,mint)));
      // After a start, any agent might still carry a token from before; after that only agents switched off since the last sync.
      const stale=(harness.scanned?[...harness.synced.keys()]:knownAgents).filter(agentId=>!wanted.has(agentId));
      harness.scanned=true;
      for(const agentId of stale)await attempt(agentId,async()=>restarted(agentId,await disconnect(agentId)));
      if(failed.length)throw Object.assign(new Error('HARNESS_SYNC_PARTIAL'),{code:'HARNESS_SYNC_PARTIAL',agents:failed.map(item=>item.agentId),reasons:failed,gateways});
      return{gateways};
    },
    async execute(command,{onProgress,onResponseDelta,onStep,signal}={}){
      if(command.kind!=='message'||typeof command.payload?.message!=='string')throw Object.assign(new Error('UNSUPPORTED_COMMAND'),{code:'UNSUPPORTED_COMMAND',retryable:false});
      await onProgress?.('Command accepted by local agent');
      const fast=command.payload.mode==='fast';
      // Workforcio marks agents the owner gave tools; in Fast Chat Hermes then gets those tools and nothing else. The MCP server
      // name is the toolset to pass: Hermes accepts it before discovery and aliases it to mcp-workforcio, while the toolset name
      // itself printed "Warning: Unknown toolsets" into the reply.
      const tools=command.payload.harness?.tools===true;
      const prompt=`${command.payload.message}\n\n${modeNoteFor(command.payload,fast?(tools?FAST_WITH_TOOLS:FAST):TASK)}`;
      const task=taskLimitsFor(command.payload);
      const timeout=fast?(command.payload.relay?RELAY_TIMEOUT_MS:tools?FAST_TOOLS_TIMEOUT_MS:90_000):task.timeoutMs;
      // The model Workforcio named for this message (the owner's pick for it, or the agent's main or backup model); none keeps the profile's default.
      const chosen=validModel(command.payload.model);
      const args=['-p',command.agentId,'chat','--query',prompt,'--quiet','--source','workforce-command','--max-turns',fast?(tools?'4':'1'):String(task.turns),...modelArgs(chosen),...(fast&&tools?['-t','workforcio']:[])];
      const filter=onResponseDelta?createNoticeFilter(onResponseDelta):undefined;
      // Each tool call the agent makes reaches the owner as a step while it works (see steps.mjs).
      // Each session's usage line is kept for the reply instead (tokens per model, see steps.mjs).
      const stepsFile=onStep&&await stepsReady(command.agentId)?join(tmpdir(),`workforcio-steps-${String(command.id).replace(/[^\w-]/g,'')}.jsonl`):null;
      const usageLines=[];let exitReason;
      // Subagents' sessions end inside the run, so the last session to end is the run itself.
      const tail=stepsFile?tailSteps(stepsFile,step=>{if(step.event==='usage')usageLines.push(step);else if(step.event==='session_end')exitReason=step.reason;else onStep(step)}):null;
      let raw;
      try{raw=await invoke(args,timeout,signal,filter&&(delta=>filter.push(delta)),stepsFile?{WORKFORCIO_STEPS_FILE:stepsFile}:undefined)}
      // A model provider that failed (login gone, rate limit, outage) will fail again on a retry: Workforcio tries the backup model instead.
      catch(error){const failure=error?.code==='AGENT_EXIT_FAILED'?providerFailure(error.output??error.message):null;if(failure)throw Object.assign(error,{code:failure,retryable:false,model:chosen});throw error}
      finally{await tail?.stop()}
      filter?.end();
      const {output,notices}=stripNotices(raw);
      if(TURN_LIMIT.test(output.trim()))throw Object.assign(new Error('AGENT_TURN_LIMIT'),{code:'AGENT_TURN_LIMIT',retryable:false,output});
      const usage=totalUsage(usageLines);
      const metadata={...(notices.length?{notices}:{}),...(usage?{usage}:{}),...(exitReason?{exitReason}:{}),...(chosen?{model:chosen}:{})};
      return{...parseAgentOutput(output),...(Object.keys(metadata).length?{metadata}:{})};
    },
  };
}
