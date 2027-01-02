import {prepareDependencies,vendorBuild} from './lib/release-content.mjs';
import {deliver,pack} from './lib/release-delivery.mjs';
const [action,...args]=process.argv.slice(2);
if(action==='prepare')console.log(JSON.stringify(await prepareDependencies(process.cwd(),args[0])));
else if(action==='vendor'){
 if(process.env.COFFEE_CONTENT_ROOT)console.log(JSON.stringify(await vendorBuild(process.cwd())));
 else await import('./build-vendor.mjs');
}else if(action==='pack')console.log(JSON.stringify(await pack(...args)));
else if(action==='deliver')console.log(JSON.stringify(await deliver(...args)));
else throw Error('Expected prepare, vendor, pack or deliver');
