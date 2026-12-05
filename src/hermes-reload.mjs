import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

// A profile's long-running Hermes gateway (its Slack, Telegram and other chats, its cron jobs, its async delegations) reads
// ${WORKFORCIO_AGENT_TOKEN} once, when it starts. So after Workforcio gives the agent a new token (tools switched off and on,
// a renamed profile) or takes it away, that process keeps the old one, which Workforcio has revoked, and loses its Workforcio
// tools until it restarts (Bill, 2026-11-14: seven hours of 401s). SIGUSR1 is Hermes's own graceful restart: running turns
// finish, then it exits for its service manager to start it again. So a gateway is signalled only when its pid file, command
// line and start time show it is this profile's Hermes gateway, and a service manager will bring it back; otherwise it is
// left running as it was and the result says why.

const MANAGERS=[['SUPERVISOR_ENABLED','supervisord'],['INVOCATION_ID','systemd'],['HERMES_GATEWAY_EXTERNAL_SUPERVISOR','external']];
const OFF=new Set(['','0','false','no','off']);

/** Which service manager started a process, from its environment (/proc/<pid>/environ): supervisord, systemd, Hermes's --external-supervisor flag, or null. */
export function supervisorOf(environ){
  const vars=new Map();
  for(const entry of String(environ).split('\0')){const at=entry.indexOf('=');if(at>0)vars.set(entry.slice(0,at),entry.slice(at+1))}
  for(const [key,name] of MANAGERS)if(!OFF.has(String(vars.get(key)??'').trim().toLowerCase()))return name;
  return null;
}

/** A process's start time in clock ticks since boot: field 22 of /proc/<pid>/stat. The name before it, in brackets, may hold spaces and brackets. */
export function startTicks(stat){
  const text=String(stat);const end=text.lastIndexOf(')');if(end<0)return null;
  const value=Number(text.slice(end+2).split(' ')[19]);
  return Number.isSafeInteger(value)?value:null;
}

/** Drops `-p X`, `--profile X`, `--profile=X` and `-p=X`, as Hermes does before it records its argv. */
export function withoutProfileSelectors(args){
  const kept=[];
  for(let i=0;i<args.length;i++){const arg=args[i];if(arg==='-p'||arg==='--profile'){i++;continue}if(arg.startsWith('--profile=')||arg.startsWith('-p='))continue;kept.push(arg)}
  return kept;
}

/**
 * Whether a command line (/proc/<pid>/cmdline) is a Hermes gateway run: `hermes … gateway run …`, or a gateway started
 * through a wrapper launcher (for example `python …/launcher.py -p ops gateway run --replace`, which runs Hermes in the
 * same process). A wrapper counts only when the argv Hermes recorded for itself in the pid file is `<launcher> gateway run …`
 * and the live command line, without profile flags, ends with exactly that argv. The pid file's start time is checked by
 * the caller, so a reused pid never counts. Mirrors Hermes's own rule (gateway/status.py _live_process_runs_recorded_gateway).
 */
export function isHermesGatewayRun(cmdline,recordedArgv=null){
  const args=String(cmdline).split('\0').filter(Boolean);
  const gateway=args.indexOf('gateway');
  if(gateway>0&&args[gateway+1]==='run'&&args.slice(0,gateway).some(arg=>/(^|\/)hermes$/.test(arg)))return true;
  if(!Array.isArray(recordedArgv)||!recordedArgv.every(arg=>typeof arg==='string'&&arg))return false;
  const tail=withoutProfileSelectors(recordedArgv.slice(1));
  if(tail[0]!=='gateway'||tail[1]!=='run')return false;
  const live=withoutProfileSelectors(args);
  const start=live.length-recordedArgv.length;
  return start>=0&&recordedArgv.every((arg,index)=>live[start+index]===arg);
}

/**
 * Asks a profile's running Hermes gateway to restart, so it reads the profile's .env again. Never throws. Returns
 * 'restarting' (signalled), 'not_running', 'unsupervised' (nothing would start it again), 'unverified' (not provably this
 * profile's gateway, or not ours to signal) or 'unsupported' (no /proc to check, as on macOS).
 */
export async function restartHermesGateway(profileDir,{read=path=>readFile(path,'utf8'),signal=(pid,name)=>process.kill(pid,name),proc='/proc'}={}){
  let record;
  try{record=JSON.parse(await read(join(profileDir,'gateway.pid')))}catch(error){return error?.code==='ENOENT'?'not_running':'unverified'}
  const pid=Number(record?.pid);
  if(!Number.isSafeInteger(pid)||pid<=1||record.kind!=='hermes-gateway'||!Number.isSafeInteger(record.start_time))return'unverified';
  if(record.hermes_home&&resolve(String(record.hermes_home))!==resolve(profileDir))return'unverified';
  try{await read(join(proc,'self','stat'))}catch{return'unsupported'}
  let stat,cmdline,environ;
  try{[stat,cmdline,environ]=await Promise.all(['stat','cmdline','environ'].map(name=>read(join(proc,String(pid),name))))}
  catch(error){return error?.code==='ENOENT'?'not_running':'unverified'}
  // A pid file outlives its process, and the number can be reused: the start time must be the one Hermes recorded.
  if(startTicks(stat)!==record.start_time)return'not_running';
  if(!isHermesGatewayRun(cmdline,record.argv))return'unverified';
  if(!supervisorOf(environ))return'unsupervised';
  try{signal(pid,'SIGUSR1')}catch(error){return error?.code==='ESRCH'?'not_running':'unverified'}
  return'restarting';
}
