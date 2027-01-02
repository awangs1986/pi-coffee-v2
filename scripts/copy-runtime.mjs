import {checkedReleaseVersion} from './lib/release-version.mjs';
import { cp, mkdir, lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
await checkedReleaseVersion(root);
await cp(resolve(root,'src/web/business-worker.mjs'), resolve(root,'dist/src/web/business-worker.mjs'));
const reader='src/host/tool-registry/inspection.mjs';
await cp(resolve(root,reader),resolve(root,'dist',reader));
await mkdir(resolve(root, "dist/src/host"), { recursive: true });
await cp(resolve(root, "src/host/import-zip.py"), resolve(root, "dist/src/host/import-zip.py"));
await cp(resolve(root, 'src/host/native-custody-supervisor.py'), resolve(root, 'dist/src/host/native-custody-supervisor.py'));
await cp(resolve(root, 'src/host/native-custody-launcher.mjs'), resolve(root, 'dist/src/host/native-custody-launcher.mjs'));
for(const name of ['managed-native-profile.py','managed-runtime-init.py','administrator-test-run.py'])await cp(resolve(root,'src/host',name),resolve(root,'dist/src/host',name));

await cp(resolve(root, 'src/host/github-tools.mjs'), resolve(root, 'dist/src/host/github-tools.mjs'));

await cp(resolve(root, 'src/host/mishu-mcp.mjs'), resolve(root, 'dist/src/host/mishu-mcp.mjs'));
await cp(resolve(root, 'src/host/github-token.mjs'), resolve(root, 'dist/src/host/github-token.mjs'));
await cp(resolve(root, 'src/host/gitea-identity.mjs'), resolve(root, 'dist/src/host/gitea-identity.mjs'));

await mkdir(resolve(root, 'dist/src/shared'), { recursive: true });
await cp(resolve(root, 'src/shared/release-version.mjs'), resolve(root, 'dist/src/shared/release-version.mjs'));
await mkdir(resolve(root,'dist/maintenance'),{recursive:true});
await cp(resolve(root,'scripts/restart-worker.py'),resolve(root,'dist/maintenance/restart-worker.py'));
await cp(resolve(root,'deploy/restart'),resolve(root,'dist/maintenance/restart'),{recursive:true});

// Versioned cross-engine feature assets stay alongside their compiled policy.
await mkdir(resolve(root,'dist/packages/completion-speech'),{recursive:true});
for(const name of ['package.json','SKILL.md','README.md','LICENSE.upstream','browser.js','browser.d.ts','presentation.js'])await cp(resolve(root,'packages/completion-speech',name),resolve(root,'dist/packages/completion-speech',name));

await cp(resolve(root, 'src/host/backup-unix-peer.py'), resolve(root, 'dist/src/host/backup-unix-peer.py'));
await cp(resolve(root, 'src/host/provider-loopback.mjs'), resolve(root, 'dist/src/host/provider-loopback.mjs'));
await cp(resolve(root, 'src/host/managed-pi-provider.mjs'), resolve(root, 'dist/src/host/managed-pi-provider.mjs'));

for(const name of ['codex-store.py','codex-schema-01591.json','codex-schema-01773.json'])await cp(resolve(root,'src/host',name),resolve(root,'dist/src/host',name));

await cp(resolve(root, 'src/host/ordinary-backup-start.py'), resolve(root, 'dist/src/host/ordinary-backup-start.py'));
await cp(resolve(root,'src/host/pi-native-audit.mjs'),resolve(root,'dist/src/host/pi-native-audit.mjs'));

await cp(resolve(root, 'src/host/git-email-privacy.mjs'), resolve(root, 'dist/src/host/git-email-privacy.mjs'));


// Authenticate the packed source and installed tree before a release can be staged.
const {verifyDesktopBuild}=await import('../dist/src/host/desktop-artifacts.js');
await verifyDesktopBuild(root,process.env.PI_COFFEE_BUILD_DESKTOP);

// A signed release may carry its own content-addressed CU selection. Never
// include machine-specific paths, credentials or the device archives in it.
const desktopIndex='src/host/desktop-rust.pin.json';
if(await lstat(resolve(root,desktopIndex)).catch(error=>{if(error.code!=='ENOENT')throw error;}))
 await cp(resolve(root,desktopIndex),resolve(root,'dist',desktopIndex));
