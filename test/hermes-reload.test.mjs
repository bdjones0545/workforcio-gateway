import test from 'node:test';
import assert from 'node:assert/strict';
import { isHermesGatewayRun, restartHermesGateway, startTicks, supervisorOf, withoutProfileSelectors } from '../src/hermes-reload.mjs';

const PROFILE='/root/.hermes/profiles/bill';
// What a Linux VM showed for an agent's gateway on 2026-11-15: the pid file Hermes writes and the matching /proc entries.
const record={pid:24842,kind:'hermes-gateway',argv:['/usr/local/lib/hermes-agent/venv/bin/hermes','gateway','run','--replace'],start_time:701987258,hermes_home:PROFILE};
const stat=(ticks)=>`24842 (hermes (gw) x) S 1 24842 24842 0 -1 4194560 1 0 0 0 5 2 0 0 20 0 3 0 ${ticks} 123 456`;
const CMDLINE=['/usr/local/lib/hermes-agent/venv/bin/python3','/usr/local/lib/hermes-agent/venv/bin/hermes','-p','bill','gateway','run','--replace',''].join('\0');
const SUPERVISED=['PATH=/usr/bin','SUPERVISOR_ENABLED=1','SUPERVISOR_PROCESS_NAME=bill-hermes-gateway',''].join('\0');
const enoent=()=>Object.assign(new Error('missing'),{code:'ENOENT'});

function machine(overrides={}){
  const files={[`${PROFILE}/gateway.pid`]:JSON.stringify(record),'/proc/self/stat':stat(1),'/proc/24842/stat':stat(record.start_time),'/proc/24842/cmdline':CMDLINE,'/proc/24842/environ':SUPERVISED,...overrides};
  const signals=[];
  return{signals,options:{read:async(path)=>{const value=files[path];if(value===undefined)throw enoent();if(value instanceof Error)throw value;return value},signal:(pid,name)=>signals.push([pid,name])}};
}

test('tells which service manager started a process from its environment',()=>{
  assert.equal(supervisorOf(SUPERVISED),'supervisord');
  assert.equal(supervisorOf('INVOCATION_ID=4f2a9c\0HOME=/root\0'),'systemd');
  assert.equal(supervisorOf('HERMES_GATEWAY_EXTERNAL_SUPERVISOR=1\0'),'external');
  assert.equal(supervisorOf('HERMES_GATEWAY_EXTERNAL_SUPERVISOR=0\0SUPERVISOR_ENABLED=\0HOME=/root\0'),null);
  assert.equal(supervisorOf(''),null);
});

test('reads a start time past a process name holding spaces and brackets, and only a Hermes gateway run counts',()=>{
  assert.equal(startTicks(stat(701987258)),701987258);
  assert.equal(startTicks('garbage'),null);
  assert.equal(isHermesGatewayRun(CMDLINE),true);
  assert.equal(isHermesGatewayRun(['/usr/local/bin/hermes','gateway','run',''].join('\0')),true);
  assert.equal(isHermesGatewayRun(['/usr/local/bin/hermes','-p','bill','chat','--query','gateway run',''].join('\0')),false);
  assert.equal(isHermesGatewayRun(['/usr/bin/python3','server.py','gateway','run',''].join('\0')),false);
  assert.equal(isHermesGatewayRun(['/usr/local/bin/hermes','-p','bill','gateway','status',''].join('\0')),false);
});

test('asks a supervised Hermes gateway to restart gracefully with SIGUSR1',async()=>{
  const {signals,options}=machine();
  assert.equal(await restartHermesGateway(PROFILE,options),'restarting');
  assert.deepEqual(signals,[[24842,'SIGUSR1']]);
});

test('leaves a gateway nothing would start again running as it was',async()=>{
  const {signals,options}=machine({'/proc/24842/environ':'PATH=/usr/bin\0HOME=/root\0'});
  assert.equal(await restartHermesGateway(PROFILE,options),'unsupervised');
  assert.deepEqual(signals,[]);
});

test('never signals a process that is not provably this profile\'s gateway',async()=>{
  // The pid was reused by another process after the gateway exited: its start time differs.
  for(const [overrides,expected] of [
    [{'/proc/24842/stat':stat(5)},'not_running'],
    [{'/proc/24842/cmdline':['/usr/bin/python3','-m','http.server',''].join('\0')},'unverified'],
    [{[`${PROFILE}/gateway.pid`]:JSON.stringify({...record,hermes_home:'/root/.hermes/profiles/tim'})},'unverified'],
    [{[`${PROFILE}/gateway.pid`]:JSON.stringify({...record,kind:'other'})},'unverified'],
    [{[`${PROFILE}/gateway.pid`]:JSON.stringify({...record,pid:1})},'unverified'],
    [{[`${PROFILE}/gateway.pid`]:JSON.stringify({...record,start_time:undefined})},'unverified'],
    [{[`${PROFILE}/gateway.pid`]:'not json'},'unverified'],
    [{[`${PROFILE}/gateway.pid`]:undefined},'not_running'],
    [{'/proc/24842/stat':undefined},'not_running'],
    [{'/proc/24842/environ':Object.assign(new Error('denied'),{code:'EACCES'})},'unverified'],
    [{'/proc/self/stat':undefined},'unsupported'],
  ]){
    const {signals,options}=machine(overrides);
    assert.equal(await restartHermesGateway(PROFILE,options),expected,JSON.stringify(overrides));
    assert.deepEqual(signals,[],JSON.stringify(overrides));
  }
});

test('reports a gateway that exited or is not ours to signal without throwing',async()=>{
  for(const [code,expected] of [['ESRCH','not_running'],['EPERM','unverified']]){
    const {options}=machine();
    const result=await restartHermesGateway(PROFILE,{...options,signal:()=>{throw Object.assign(new Error(code),{code})}});
    assert.equal(result,expected);
  }
});

// A wrapper-launched gateway: a release launcher runs Hermes in-process, so its command line names the launcher.
const WRAPPED='/root/.hermes/profiles/ops';
const LAUNCHER='/opt/example-release/379ad884/ops/launcher.py';
const WRAPPED_CMDLINE=['/usr/local/lib/hermes-agent/venv/bin/python',LAUNCHER,'-p','ops','gateway','run','--replace',''].join('\0');
const wrappedRecord={pid:17893,kind:'hermes-gateway',argv:[LAUNCHER,'gateway','run','--replace'],start_time:297814757,hermes_home:WRAPPED};

test('a gateway started through a wrapper launcher counts only when it runs exactly the argv Hermes recorded',()=>{
  assert.equal(isHermesGatewayRun(WRAPPED_CMDLINE),false,'not without the pid record');
  assert.equal(isHermesGatewayRun(WRAPPED_CMDLINE,wrappedRecord.argv),true);
  assert.equal(isHermesGatewayRun(['/usr/bin/python3','/opt/other/launcher.py','-p','ops','gateway','run','--replace',''].join('\0'),wrappedRecord.argv),false,'another launcher');
  assert.equal(isHermesGatewayRun(['/usr/bin/python3',LAUNCHER,'-p','ops','gateway','run',''].join('\0'),wrappedRecord.argv),false,'different arguments');
  for(const tail of [['gateway','status'],['gateway','stop'],['serve']]){
    const cmdline=['/usr/bin/python3',LAUNCHER,'-p','ops',...tail,''].join('\0');
    assert.equal(isHermesGatewayRun(cmdline,[LAUNCHER,...tail]),false,tail.join(' '));
  }
  for(const argv of [[],[LAUNCHER],'not a list',[LAUNCHER,'gateway',7]])assert.equal(isHermesGatewayRun(WRAPPED_CMDLINE,argv),false,JSON.stringify(argv));
});

test('asks a wrapper-launched gateway to restart, and still never signals a reused pid',async()=>{
  const files={[`${WRAPPED}/gateway.pid`]:JSON.stringify(wrappedRecord),'/proc/self/stat':stat(1),'/proc/17893/stat':stat(wrappedRecord.start_time),'/proc/17893/cmdline':WRAPPED_CMDLINE,'/proc/17893/environ':SUPERVISED};
  const run=async(overrides={})=>{const all={...files,...overrides};const signals=[];const result=await restartHermesGateway(WRAPPED,{read:async(path)=>{if(all[path]===undefined)throw enoent();return all[path]},signal:(pid,name)=>signals.push([pid,name])});return{result,signals}};
  assert.deepEqual(await run(),{result:'restarting',signals:[[17893,'SIGUSR1']]});
  assert.deepEqual(await run({'/proc/17893/stat':stat(5)}),{result:'not_running',signals:[]});
  assert.deepEqual(await run({'/proc/17893/cmdline':['/usr/bin/python3','-m','http.server',''].join('\0')}),{result:'unverified',signals:[]});
});

test('drops profile flags the way Hermes does before recording its argv',()=>{
  assert.deepEqual(withoutProfileSelectors(['a','-p','ops','--profile=x','-p=y','--profile','z','gateway']),['a','gateway']);
});
