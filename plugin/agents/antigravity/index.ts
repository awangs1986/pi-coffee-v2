import {acpAgent} from '../acp.js';
import {exec} from '../cli.js';
import {NativeProcess} from '../../../src/host/native/process.js';
import {acpArguments,initializeAcp,compatibleAntigravity,antigravityAuthRequired,ANTIGRAVITY_LOGIN_REQUIRED} from '../../runtime/acp/acp.js';

export default acpAgent('antigravity','Antigravity',context=>async()=>{
    const config=context.options.antigravity;
    const original={available:false};
    if(!config)return {...original,status:'not_configured',reason:'Not configured on this Host'};
    let version:string;
    try{
      const prepared=await context.command(config,['--version'],undefined,'antigravity');
      version=(await exec(prepared.command,prepared.args,{env:prepared.env,timeout:5000,maxBuffer:8192})).stdout.trim();
    }catch{return {...original,status:'unavailable',reason:'Native executable unavailable'};}
    if(version!=='1.5.19'){
        return {...original,...(/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version)?{version}:{}),status:'unsupported',reason:'Antigravity requires the verified CLI release 1.5.19'};
    }
    const cwd=context.options.workspaces.root;
    let release:(()=>void)|undefined,probe:NativeProcess|undefined;
    try{
      release=await context.admit(false);
      probe=new NativeProcess(config,acpArguments('antigravity'),cwd,true);
      const initialized=await initializeAcp(probe,5000);
      if(!compatibleAntigravity(initialized))return {...original,version,status:'unsupported',reason:'Unsupported Antigravity ACP session protocol'};
      const result=await probe.call('session/list',{cwd},5000);
      if(!Array.isArray(result?.sessions))throw new Error('Unexpected Antigravity session-list response');
      return {...original,version,available:true,status:'ready',modelCatalog:false,authentication:'configured',reason:undefined};
    }catch(error){
      if(antigravityAuthRequired(error))return {...original,version,status:'login_required',authentication:'required',reason:ANTIGRAVITY_LOGIN_REQUIRED};
      return {...original,version,status:'unverified',authentication:'unknown',reason:'Antigravity native authentication status unavailable'};
    }finally{try{await probe?.stop();}finally{release?.();}}
});
