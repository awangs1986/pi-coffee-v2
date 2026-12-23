import {acpAgent} from '../acp.js';
import {cliProbe,loginStatus} from '../cli.js';

export default acpAgent('cursor','Cursor',context=>
  cliProbe(context,'cursor',context.options.cursor,/^2026\.10\.01-e373342$/,
    config=>loginStatus(config,['status','--format','json'],'isAuthenticated')));
