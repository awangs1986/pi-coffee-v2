import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type {AgentContext,AgentPlugin} from '../../src/host/agent-plugin.js';
import type {AgentEngine} from '../../src/shared/protocol.js';
import {nativeEnvironment,type NativeCommand} from '../../src/host/native/process.js';

import {SourceGroupLockError} from '../../src/host/source-group-lock.js';
import type {EngineAvailability} from '../../src/host/agent-adapter.js';

function unavailable(reasonCode:NonNullable<EngineAvailability['reasonCode']>,reason:string){
  return {available:false,status:'unavailable' as const,reasonCode,reason};
}

function preparationFailure(error:unknown){
  // Never send the command, path or supervisor stderr to the browser.
  return error instanceof SourceGroupLockError
    ? unavailable('source_group_lock_changed','Source group lock identity changed. Native writes are blocked until storage is verified.')
    : unavailable('native_prepare_failed','Native command preparation failed. Check writer custody and storage.');
}

export const exec=promisify(execFile);
export function cliProbe(context:AgentContext,id:AgentEngine,config:NativeCommand|undefined,
  supported:RegExp,authenticate:(command:NativeCommand)=>Promise<boolean>,modelCatalog=false):AgentPlugin['probe']{
  return async()=>{
    if(!config)return {available:false,status:'not_configured',reason:'Not configured on this Host'};
    let prepared,version:string;
    try{
      prepared=await context.command(config,['--version'],undefined,id);
    }catch(error){return preparationFailure(error);}
    try{
      version=(await exec(prepared.command,prepared.args,{env:prepared.env,timeout:5000,maxBuffer:8192})).stdout.trim();
    }catch(error){
      const {code,killed,stderr}=error as {code?:string|number;killed?:boolean;stderr?:string};
      if(code==='ENOENT'||code===127&&stderr?.trim()==='coffee:exec-missing')return unavailable('native_executable_missing','Native executable not found');
      if(code==='EACCES'||code==='EPERM'||code===126&&stderr?.trim()==='coffee:exec-denied')return unavailable('native_executable_denied','Native executable permission denied');
      if(killed||code==='ETIMEDOUT')return unavailable('native_probe_timeout','Native CLI version check timed out');
      return unavailable('native_probe_failed','Native CLI version check failed');
    }
    if(!supported.test(version))return {
      ...(/^(?:codex-cli )?\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version)?{version}:{}),
      available:false,status:'unsupported',reasonCode:'native_version_unsupported',reason:'Unsupported native CLI version; use the verified release'
    };
    try{
      const ready=await authenticate(config);
      return {version,available:ready,status:ready?'ready':'login_required',modelCatalog,
        authentication:ready?'configured':'required',reason:ready?undefined:'Native authentication required; configure this CLI on the User VM'};
    }catch(error){if(error instanceof SourceGroupLockError)return preparationFailure(error);return {version,available:false,status:'unverified',authentication:'unknown',reason:'Native authentication status unavailable; inspect this CLI on the User VM'};}
  };
}
export async function loginStatus(config:NativeCommand,args:string[],key:string){
  const result=await exec(config.command,[...(config.args??[]),...args],{env:nativeEnvironment(config.env),timeout:5000,maxBuffer:8192}).catch(error=>{
    if(error.code===1&&error.stdout)return {stdout:String(error.stdout)};
    throw error;
  });
  return JSON.parse(result.stdout)[key]===true;
}
