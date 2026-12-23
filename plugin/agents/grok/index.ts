import {acpAgent} from '../acp.js';
import {cliProbe} from '../cli.js';
import {NativeProcess} from '../../../src/host/native/process.js';
import {acpArguments,initializeAcp,acpAuthentication} from '../../runtime/acp/acp.js';

export default acpAgent('grok','Grok Build',context=>
  cliProbe(context,'grok',context.options.grok,/\b1\.0\.46\b/,async config=>{
      const probe=new NativeProcess(config,acpArguments('grok'),process.cwd(),true);
      try{
        const initialized=await initializeAcp(probe,5000);
        if(initialized.protocolVersion!==1)throw new Error('Unsupported Grok ACP protocol');
        let params:Record<string,unknown>;try{params=acpAuthentication('grok',initialized,config);}catch{return false;}
        await probe.call('authenticate',params,5000);return true;
      }finally{await probe.stop();}
  }));
