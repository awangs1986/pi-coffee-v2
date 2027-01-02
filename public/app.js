import { t } from './i18n.js';
import {serviceHealthDialog} from './service-health.js';
import {renderPluginInventory} from './plugin-inventory.js';
import {renderPluginSelection} from './plugin-selection.js';
import {releaseCenterDialog} from './release-center.js';
import {deploymentControls,rollbackControls} from './release-rollback.js';
import {createMaintenanceProgress} from './maintenance-progress.js';
import {initTaskRepositories,repositoryRequest} from './task-repositories.js';
import {setupWorkbench, welcomeHeading, setupPreferences, appendLoadedMatches} from './workbench.js';
import {initSubagentBar} from './subagent-bar.js';
import {appendPluginVersions} from './plugin-versions.js';
import {appendDiskBackupStatus} from './disk-backup-status.js';
import {canonicalTaskPath,previewKind} from './task-file-reference.js';
import {openTaskFilePreview} from './task-file-preview.js';
import {createTaskFileAccess,installTaskDownloads} from './task-file-access.js';
import {createAnswerDeliveries,setAnswerDeliveryKey} from './answer-deliveries.js';
import {createEngineDirectory,launchFailureText} from './engine-directory.js';
import {prepareTask,prepareLegacyTask,preparationLabel,initPreparationRecovery} from './task-preparation.js';
import {mountOptionalSpeech} from './speech-bootstrap.js';
import {initBackupControls} from './backup.js';
import {storageDialog} from './storage-usage.js';
import {CODEX_COMMANDS,parseCodexCommand} from './codex-commands.js';
import {administratorTestDescription} from './administrator-test.js';
import {goalSummary,initGoalControls} from './goal-controls.js';
import {recentHistoryPanel,createRecentContent,historyRetry} from './recent-history.js';
import {isProcessEvent,isTranscriptEvent} from './display-events.js';
import {createSocketHeartbeat} from './socket-heartbeat.js';
import {CompletionReads,completionKey} from './completion-reads.js';
import {initMishuEvidence} from './mishu-evidence.js';
import {initMishuUsage} from './mishu-usage.js';
import {initMishuMemory} from './mishu-memory.js';
import {initMishuCommands} from './mishu-commands.js';
import {initMishuCollaboration} from './mishu-collaboration.js';
import {initMishuControls} from './mishu.js';
import {initMishuRoster, mishuSecretaryIcon, mishuEyeIcon} from './mishu-roster.js';
import {randomId} from './ids.js';
import {createConversationNavigation,conversationHref} from './conversation-navigation.js';
import {ConversationDisplay} from './conversation-display.js';
import {ConversationModels} from './conversation-models.js';
import {balancePreviews,canPreview,encodeImage,fileProof,frameLimit,maxInlineImages,messageParts} from './inline-images.js';
import {splitUploadedFilesText as parseUploadedFiles,uploadManifest} from './uploaded-files.js';
const splitUploadedFilesText = text => parseUploadedFiles(text, downloadUrl);
import {bindWorkspaceArtifactLinks} from './workspace-artifacts.js';
import {createDocumentDownloads} from './document-downloads.js';
import {initForkControls} from "./fork.js";
import {createSidebarInteraction} from './sidebar-interaction.js';
import {renderRuntimeStatus} from './runtime-status.js';
import {initGitHubAccounts,githubAccountRequest} from "./github-accounts.js";
import {createDialogManager} from './dialogs.js';
import {createLoginCoffee} from './login-coffee.js';
import {ConversationRepository} from './conversation-repository.js';
import {ConversationSyncView} from './conversation-sync-view.js';
import {createRenderScheduler} from './render-scheduler.js';
import {createSyncStatus, runningCat} from './sync-status.js';
import {createComposerDrafts} from './composer-drafts.js';
import {RecentConversations} from './recent-conversations.js';
import {ConversationPreviewStore,createConversationPreview} from './conversation-preview-store.js';
import {renderConversationPreview,conversationPreviewNode} from './conversation-preview-view.js';
import {initTakeoverControls} from "./takeover-controls.js";
import {initQueueControls} from './queue-controls.js';
import {initRunners} from "./runners.js";
import {initSshme,parseSshme,SSHME_COMMAND} from './sshme.js';
import {bindOnceLogin,temporaryConnections} from './temporary-ssh.js';
import {createRestartController,isRestart,RESTART_COMMAND} from './restart.js';
import { initSkills } from "./skills.js";
// PI Coffee browser shell — controller. The browser is a view: conversations,
// history, models and running state live on the Host in the User VM. The
// local transcript cache is disposable, user-scoped and never authoritative.
import {

  copyText, boundedTranscriptWindow, renderBoundedText, renderMarkdown, timeGroup, activityGroup, assistantNode, el, fillToolCard, formatBytes, installCopyHandlers,
  noteNode, relativeTime, toolCard, toolResultDetails, toolResultText, updateActivity, updateAssistant, userBubble,

} from './render.js';
import { sidebarGroups, sidebarGroupMembers, attentionOf, conversationActivityAt, createSidebarOrder, orderRecentSessions, formatReset, isTerminalSession, sessionGroups, usageBadge } from './sidebar.js';


const ACTIVE_KEY_BASE = 'pi-coffee.active.v2';
let ACTIVE_KEY = ACTIVE_KEY_BASE;   // suffixed with the login name once /auth/me answers
import { DiffView } from './diff-view.js';
import { compactionNotice, isContextError } from './context-status.js';


let taskSelectionEpoch=0;
let sshmeDraftId=null,sshmeSubmission,sshmePanel;
let creationRequest = (()=>{try{return JSON.parse(sessionStorage.getItem('coffee.pending-creation'));}catch{return null;}})();
let preparingCreation=null;
function saveCreation(){if(creationRequest)sessionStorage.setItem('coffee.pending-creation',JSON.stringify(creationRequest));else sessionStorage.removeItem('coffee.pending-creation');}
function selectedPreparation(){
  return preparingCreation&&preparingCreation.user===currentUser&&preparingCreation.selection===taskSelectionEpoch?preparingCreation:null;
}
const THEME_KEY = 'pi-coffee.theme.v1';

const $ = (selector) => document.querySelector(selector);
const ui = {
  app: $('#app'), thread: $('#thread'), scroller: $('#scroller'), toBottom: $('#to-bottom'),
  brandBtn: $('#brand-menu-btn'), brandMenu: $('#brand-menu'), themeToggle: $('#theme-toggle'), themeLabel: $('#theme-toggle-label'),
  prompt: $('#prompt'), send: $('#send'), stop: $('#stop'), status: $('#status'), dot: $('#dot'), connBanner: $('#conn-banner'),
  composer: $('#composer'), composerWrap: $('.composer-wrap'),
  title: $('#title'), topbarState: $('#topbar-state'), stats: $('#stats'), sessionMeta: $('#session-meta'),
  usage: $('#usage'),
  sessionList: $('#session-list'), search: $('#search'), queue: $('#queue'), slash: $('#slash'),
  attachments: $('#attachments'), attach: $('#attach'), file: $('#file'), hint: $('#hint'),
  agentBtn: $('#agent-menu-btn'), agentMenu: $('#agent-menu'), agentName: $('#agent-name'), agentEffort: $('#agent-effort'), agentNote: $('#agent-menu-note'),
  agentRows: { kind: $('#agent-kind-row'), engine: $('#agent-engine-row'), source: $('#agent-source-row'), model: $('#agent-model-row'), thinking: $('#agent-thinking-row'), context: $('#agent-context-row'), speed: $('#agent-speed-row'), display: $('#agent-display-row') },
  agentPanes: { engine: $('#agent-engine-pane'), kind: $('#agent-kind-pane'), source: $('#agent-source-pane'), model: $('#agent-model-pane'), thinking: $('#agent-thinking-pane'), context: $('#agent-context-pane'), speed: $('#agent-speed-pane'), display: $('#agent-display-pane') },
  agentValues: { engine: $('#agent-engine-value'), kind: $('#agent-kind-value'), source: $('#agent-source-value'), model: $('#agent-model-value'), thinking: $('#agent-thinking-value'), context: $('#agent-context-value'), speed: $('#agent-speed-value'), display: $('#agent-display-value') },
  modelSource: $('#model-source'), model: $('#model'), thinking: $('#thinking'),
  projectSelect: $('#project-select'), startBranch: $('#start-branch'), taskDetails: $('#task-details'), taskDetailsBtn: $('#task-details-btn'),
  modal: $('#modal'), modalTitle: $('#modal-title'), modalText: $('#modal-text'), modalInput: $('#modal-input'),
  modalOk: $('#modal-ok'), modalCancel: $('#modal-cancel'), toast: $('#toast'),
  extStatus: $('#ext-status'), widgets: $('#widgets'),
  pluginsBtn: $('#plugins-btn'), pluginsModal: $('#plugins-modal'), pluginsBody: $('#plugins-body'), pluginsSub: $('#plugins-sub'), pluginsClose: $('#plugins-close'),
  statsWrap: $('#stats-wrap'), statsPop: $('#stats-pop'), spPct: $('#sp-pct'), spCapacity: $('#sp-capacity'), spContextLegend: $('#sp-context-legend'),
  spBar: $('#sp-bar'), spCompact: $('#sp-compact'),
  uiModal: $('#ui-modal'), uiTitle: $('#ui-title'), uiText: $('#ui-text'), uiOptions: $('#ui-options'), uiInput: $('#ui-input'),
  uiEditor: $('#ui-editor'), uiMeta: $('#ui-meta'), uiOk: $('#ui-ok'), uiNo: $('#ui-no'), uiCancel: $('#ui-cancel'),
  uiMinimize: $('#ui-minimize'), uiReopen: $('#ui-reopen'),
  userBtn: $('#user-btn'), userName: $('#user-name'),
};

ui.scroller.dataset.speechScroller='';

// ---------- state ----------
const preferences=setupPreferences();
const subagentBar=initSubagentBar($('#subagent-bar'),ui.scroller);
const workbench=setupWorkbench({
  prompt:ui.prompt, applyTheme, closeMenu:closeBrandMenu, runningIcon:()=>runningCat(document),
  onFilter:renderSessionList,
  onOpen:id=>{if(!takeoverBusy()){switchSession(id);closeSidebarOnMobile();}}
});
let socket, reconnectTimer, connectionEpoch=0;
const maintenanceProgress=createMaintenanceProgress($('#maintenance-progress'));
let maintenanceSupported=false,maintenanceError=null,maintenanceTimer,maintenanceRead=0;
let connectionDeadline=null, connectionExpiresAt=0, connectionAbort=null;
let heartbeat=null, reconnectAttempt=0;
let openHistoryTimer=null, retriedSelection=null, pendingHistoryRead=null;
let connectionAuthEpoch=null, resumeMetadataEpoch=null, resumeMetadataAt=0;
let modelsRequestEpoch=0, modelsSyncTimer=null;

let retryNote;
let finishedWhileHidden = false;
const pendingToolFills = new Set();
let activeRecoveryGeneration=null;
let connected = false, opened = false, streaming = false, compacting = false, modelPending = null;
let activeId = null;
let currentUser = null, signInHref = null;
const completionReads=new CompletionReads();
let closeNativeCommandResult;
let completionSpeech=null;
let completionProof=null, completionIndexState=null, openCompletionKey=null, openedEventCursor=0, receivedEventCursor=0, liveCompletionStart=null, liveCompletionSettled=false;
const loginCoffee=createLoginCoffee();
let activeBindingEpoch=null, activeControlEpoch=null, syncHintTimer=null;
// This cursor describes the live DOM, not durable history. A new tab, a new
// binding or a discarded projection must always request a complete snapshot.
let retainedStream=null, requestedResume=null, streamEpoch=null, retainOnHistory=false;
const preferDurableSync=new URLSearchParams(location.search).get('syncProtocol')!=='1';
const viewScheduler=createRenderScheduler({budgetMs:4});
function currentRenderView(){return {userScope:currentUser,conversationId:activeId,epoch:connectionEpoch,viewGeneration:taskSelectionEpoch};}
const syncStatus=createSyncStatus($('#conversation-sync-status'),{onRetry:()=>{if(pendingHistoryRead?.manual){void retryHistoryOpen(pendingHistoryRead);return;}if(activeId){void conversationRepository.sync(activeId,{priority:0});if(!opened||!historyReady)connect();}},timeoutMs:10000});
let displayMode="compact",displaySaving=false,displayAnchor=null,displayRequest=null,displayTimer=null;
const conversationRepository=new ConversationRepository({displayMode,onUnauthorized:()=>{revokeCachedIdentity();void clearPreviews();}});
const syncedView=new ConversationSyncView({container:ui.thread,scroller:ui.scroller,repository:conversationRepository,context:()=>currentRenderView(),
  onRendered:(visible,state,changed)=>{restoreDisplayAnchor();entries=visible;completionSpeech?.project(visible);if(changed)refreshToolDownloadLinks(changed);renderUncertainPrompts();if(streaming&&state.runState==='running'&&visible.at(-1)?.k!=='user')showThinking(false);for(let i=visible.length-1;i>=0;i--)if(visible[i].k==='user'){lastUserText=splitUploadedFilesText(visible[i].text||'').text;break;}scheduleRecentThread();maybeReadCompletion();},
  onError:()=>syncStatus.update({conversationId:activeId,state:'error',message:'读取失败，可重试；已显示的内容仍保留'})});
function requestConversationSync(){
  if(!activeId||!currentUser)return;
  if(syncHintTimer!==null)return;
  const id=activeId,user=currentUser;
  syncHintTimer=setTimeout(()=>{syncHintTimer=null;if(user===currentUser)void conversationRepository.sync(id,{priority:0}).catch(()=>{});},75);
}
const conversationDisplay=new ConversationDisplay({onState:state=>{completionIndexState=state;maybeReadCompletion();},repository:conversationRepository,view:syncedView,status:syncStatus,renderNative:frame=>{
  // Only a reader who scrolled up in this preview should keep a pixel offset.
  const readingPreview = previewVisible && syncedView.anchor.followTail === false;
  const top = ui.scroller.scrollTop;
  renderHistory(frame);
  if (readingPreview) ui.scroller.scrollTop = top;
  restoreDisplayAnchor();
  if (!readingPreview && nearBottom()) syncedView.anchor.observe({followTail:true});
}});
function selectConversationView(id){
  subagentBar.reset();
  goalControls.reset();
  clearTimeout(displayTimer);displayRequest=null;displayAnchor=null;
  closeNativeCommandResult?.();completionProof=null;completionIndexState=null;openCompletionKey=null;openedEventCursor=0;receivedEventCursor=0;liveCompletionStart=null;liveCompletionSettled=false;
  clearTimeout(syncHintTimer);syncHintTimer=null;
  viewScheduler.setView(currentRenderView());conversationDisplay.select(id);
}
const navigation=createConversationNavigation({onSelect:id=>applyConversationSelection(id),
  onAttach:()=>connect(),onError:error=>toast(error.message)});

function rememberTask(id){navigation.adopt(id);if(id){sessionStorage.setItem(ACTIVE_KEY,id);localStorage.setItem(ACTIVE_KEY,id);}else{sessionStorage.removeItem(ACTIVE_KEY);localStorage.removeItem(ACTIVE_KEY);}}
let pendingOpenId = null, queuedPrompt = null, prepareNew = false;
const textDrafts=createComposerDrafts();
const temporaryVault=temporaryConnections();
let temporaryPending,onceLoginEditor;
// Only a private form can attach a single-use login. Composer text is opaque.
let onceLogins;
function currentLogins(){
  const item=onceLogins;
  if(item&&(item.task!==activeId||item.user!==currentUser||item.epoch!==taskSelectionEpoch||
    item.binding!==activeBindingEpoch||item.connection!==connectionEpoch))cancelTemporary();
  return onceLogins;
}
function addOnceLogin(login){
  if(!opened||!historyReady||!activeId||currentTask()?.workspaceKind!=='project'||
     temporaryPending||queuedPrompt||workspaceState?.capabilities?.workConnections!==true)return false;
  const targets=currentLogins()?.targets??[];
  if(targets.length>=8||targets.some(row=>row.host.toLowerCase()===login.host.toLowerCase()&&
    row.username===login.username&&row.port===login.port))return false;
  onceLogins={task:activeId,user:currentUser,epoch:taskSelectionEpoch,binding:activeBindingEpoch,
    connection:connectionEpoch,targets:[...targets,login]};
  promptEditRevision++;
  refreshSshRetention();
  return true;
}
function refreshSshRetention(){
  onceLoginEditor?.refresh();
  const targets=currentLogins()?.targets??[];
  const list=$('#work-ssh-retention');
  list.hidden=!targets.length;
  list.replaceChildren(...targets.map((login,i)=>{
    const row=document.createElement('div'),notice=document.createElement('span'),button=document.createElement('button');
    row.className='goal-status';
    notice.textContent=login.username+'@'+login.host+':'+login.port+' · 仅下一条消息，不保存登录';
    button.type='button';button.className='context-action';
    button.textContent='移除';
    if(!i){notice.id='work-ssh-notice';button.id='work-ssh-once';}
    button.onclick=()=>{
      if(currentLogins()?.targets!==targets)return;
      cancelTemporary();
      for(const other of targets)if(other!==login)addOnceLogin(other);
      promptEditRevision++;refreshSshRetention();ui.prompt.focus();
    };
    row.append(notice,button);
    return row;
  }));
}
function maskConnectionFields(field) {
  const original=field.value;
  const safe=temporaryVault.mask(original,currentUser,activeId);
  if(safe===original)return;
  const cursor=Math.max(0,field.selectionEnd+safe.length-original.length);
  field.value=safe;
  field.setSelectionRange(cursor,cursor);
}
function cancelTemporary(){
  onceLoginEditor?.reset();
  onceLogins=undefined;
  temporaryPending?.controller.abort();
  temporaryPending=undefined;
}
const attachmentDrafts=new Map();
const draftKey=()=>JSON.stringify([currentUser,activeId]);
function queuedDraft(){return queuedPrompt?.sshmeDraft??queuedPrompt?.text;}
function rememberTextDraft(){
  const pending=queuedDraft()??(temporaryPending?.first&&temporaryPending.task===activeId?temporaryPending.draft:undefined);
  // A restored draft can be edited as ordinary text, never as past authority.
  const entered=administratorTestDescription(ui.prompt.value)??ui.prompt.value;
  textDrafts.set(activeId,pending&&pending!==entered?[pending,entered].filter(Boolean).join('\n\n'):entered);
}
function flushTextDraft(){rememberTextDraft();textDrafts.flush();}
function saveComposerDraft(){
  restoreQueuedPrompt();
  rememberTextDraft();
  const key=draftKey();
  // Preserve original browser Files, never another session's grants or upload paths.
  const files=[...new Set([...draftFiles,...filesAwaitingTransfer,...uploads.filter(u=>u.state!=='cancelled').map(u=>u.file)])].filter(Boolean);
  const images=attachments.filter(image=>!image.file);
  if(files.length||images.length)attachmentDrafts.set(key,{files,images});else attachmentDrafts.delete(key);
}
function restoreComposerDraft(){
  ui.prompt.value=textDrafts.get(activeId);
  const saved=attachmentDrafts.get(draftKey());
  draftFiles=saved?.files.slice()||[];attachments=saved?.images.slice()||[];
  // Encoded previews are disposable; restore their originals without keeping large base64 caches.
  for(const file of draftFiles)file.__inlineAttached=false;
  void decodeDraftImages(draftFiles);
  renderAttachments();autoGrow();refreshComposer();
}
function clearAttachmentDrafts(){
  // Pending Send is account-owned too; changing identity must never promote it.
  queuedPrompt=null;
  attachmentDrafts.clear();draftFiles=[];filesAwaitingTransfer=[];attachments=[];
  resetTransfers();decodingFiles.clear();
}
// Async results belong to a selection occurrence, not merely the task's ID.
function captureSelection({task=true}={}){
  const id=activeId,user=currentUser,epoch=taskSelectionEpoch,connection=connectionEpoch,ws=socket;
  return ()=>user===currentUser && epoch===taskSelectionEpoch && connection===connectionEpoch && ws===socket && connected && (!task || id===activeId);
}
let statusRequest=null,changesRequest=null,detailRequestSeq=0,disposeFilePreview=null;
const dialogs=createDialogManager(ui.app,ui.prompt);
const backupControls=initBackupControls({context:()=>({user:currentUser}),onOpen:()=>{closeBrandMenu();closeSidebarOnMobile();}});
$('#backup-btn')?.addEventListener('click',()=>void backupControls.open());
const serviceHealth=serviceHealthDialog({owner:()=>currentUser,onOpen:()=>{closeBrandMenu();closeSidebarOnMobile();}});
$('#service-health-btn')?.addEventListener('click',()=>void serviceHealth.open());
const storageControls=storageDialog({
  owner:()=>currentUser,onOpen:()=>{closeBrandMenu();closeSidebarOnMobile();},
  recheck:async signal=>{
    const response=await fetch('/auth/me',{signal,cache:'no-store'});
    if(!response.ok)return undefined;
    return authenticatedScope(await response.json());
  },
});
$('#storage-btn')?.addEventListener('click',()=>void storageControls.open());
const releaseCenter=releaseCenterDialog({owner:()=>currentUser,...rollbackControls({owner:()=>currentUser}),...deploymentControls({owner:()=>currentUser}),
  onOpen:()=>{closeBrandMenu();closeSidebarOnMobile();}});
const releaseButton=$('#release-center-btn');
releaseButton?.addEventListener('click',()=>void releaseCenter.open());
function releaseAccess(allowed){
  if(releaseButton)releaseButton.hidden=!allowed;
  if(!allowed)releaseCenter.close();
}
let draftFiles = [];
const decodingFiles=new Map();
let imageBatch;
const imagesDecoding=()=>draftFiles.some(file=>decodingFiles.has(file));
let draftContextPreset='272k', contextToApply=null, contextPending=null;
let draftSpeed='standard',speedToApply=null,speedPending=null,speedTimer=null;
let searchOpen = false, searchFilter = 'all';

let sessions = [], commands = [], models = null, statsCache = null;
const conversationModels=new ConversationModels();
let modelPreview=null;
const visibleModels=()=>sessionHasNoModelControls()?null:models||modelPreview;
function restoreModelPreview(){
  const task=currentTask();
  modelPreview=activeId&&previewAllowed(activeId)?conversationModels.get(activeId,{engine:task?.engine,fingerprint:previewFingerprint(activeId)}):null;
}
function rememberModelPreview(){
  if(workspaceState&&opened&&activeId&&previewAllowed(activeId)&&!modelPending&&!thinkingPending&&!thinkingToApply&&!contextPending&&!contextToApply&&!speedPending&&!speedToApply)
    conversationModels.put(activeId,models,{engine,fingerprint:previewFingerprint(activeId)});
}
let catalogRequest = null, draftModel = null, historyReady = false;
let modelTarget=null,modelConfirmation=null;
let draftThinking='medium',draftThinkingExplicit=false,thinkingToApply=null,thinkingPending=null;
const thinkingLabel=level=>level==='medium'?'med':level;
let entries = [], historyBatch=null;
const recentConversations=new RecentConversations();
const previewStore=new ConversationPreviewStore();
let previewVisible=false, visiblePreviewFingerprint, historyPrefix=[], historyTruncated=false, previewTimer=null;
const CACHE_CLEAR_KEY='pi-coffee.preview-clear.v1';
function announceCacheClear(kind='identity'){try{localStorage.setItem(CACHE_CLEAR_KEY,`${kind}:${Date.now()}:${Math.random()}`);}catch{}}
const previewKey=id=>JSON.stringify([currentUser,id]);
const bindingFingerprint=task=>task?JSON.stringify([task.engine||'pi',task.nativeBinding?.id||task.nativeBinding?.requestedId||null,task.takeover?.id||null]):undefined;
const previewFingerprint=id=>bindingFingerprint(workspaceState?.conversations.find(c=>c.id===id));
function previewAllowed(id){
  const task=workspaceState?.conversations.find(c=>c.id===id);
  return !task?.archived&&!task?.workspaceRemoved&&!task?.cleanupStarted&&!workspaceState?.legacyArchived?.includes(id);
}
function invalidatePreview(id){
  if(id===activeId && workspaceDetailOpen)closeWorkspaceDetail();
  conversationModels.delete(id);
  if(id===activeId){models=null;modelPreview=null;renderAgentSettings();}
  void conversationRepository.invalidate(id);
  if(id===activeId){conversationDisplay.invalidate(id);resetThread();}
  recentConversations.delete(previewKey(id));
  void previewStore.delete(currentUser,id);
  if(id===activeId && previewVisible)resetThread();
}
function clearPreviews(){
  conversationModels.clear();modelPreview=null;models=null;renderAgentSettings();
  clearTimeout(previewTimer);previewTimer=null;recentConversations.clear();return Promise.all([previewStore.clear(),conversationRepository.clear()]);
}
function rememberRecentThread(){
  if(!workspaceState || !activeId || !historyReady || takeoverBusy() || !previewAllowed(activeId))return;
  // Project source strings, never serialize the outgoing DOM or persist file-grant URLs.
  const safe=entries.slice(-40).filter(entry=>!entry.cacheOmit&&!entry.pendingRequestId).map(entry=>({kind:entry.k,name:entry.name,text:entry.k==='tool'?String(entry.result||''):String(entry.text||'')}));
  const bounded=boundedTranscriptWindow(safe);
  const snapshot=createConversationPreview((Array.isArray(bounded)?bounded:bounded.entries).map(entry=>({k:entry.kind,name:entry.name,text:entry.text})));
  snapshot.truncated ||= historyTruncated || historyPrefix.length>0 || entries.length>40;
  snapshot.fingerprint=previewFingerprint(activeId);snapshot.displayMode=displayMode;snapshot.displayProjection=2;
  const bytes=snapshot.entries.reduce((sum,item)=>sum+item.text.length*2+128,256);
  recentConversations.put(previewKey(activeId),snapshot,bytes);
  const user=currentUser,id=activeId;
  clearTimeout(previewTimer);previewTimer=null;
  void previewStore.put(user,id,snapshot);
}
function scheduleRecentThread(){
  if(previewTimer!==null)return;
  previewTimer=setTimeout(()=>{previewTimer=null;rememberRecentThread();},250);
}
function displayPreview(id,snapshot){
  if(snapshot.displayMode!==displayMode||snapshot.displayProjection!==2)return false;
  const fingerprint=previewFingerprint(id);
  // Once metadata arrives, reject either a missing saved binding or a saved
  // binding whose task is now absent. Wait for authoritative history instead.
  if(!previewAllowed(id) || (workspaceState&&(snapshot.fingerprint||fingerprint)&&fingerprint!==snapshot.fingerprint)){invalidatePreview(id);return false;}
  if(!conversationDisplay.preview(()=>{renderConversationPreview(ui.thread,snapshot);return true;}))return false;
  previewVisible=true;visiblePreviewFingerprint=snapshot.fingerprint;
  scrollToEnd();
  ui.thread.removeAttribute('inert');
  return true;
}
function showRecentThread(id){
  if(!id || !previewAllowed(id)||conversationDisplay.hasIndex)return;
  const cached=recentConversations.get(previewKey(id));
  if(cached){displayPreview(id,cached);return;}
  // Identity must have been verified by /auth/me before reading disk on page startup.
  if(!currentUser)return;
  const user=currentUser,selection=taskSelectionEpoch;
  void previewStore.get(user,id).then(snapshot=>{
    if(!snapshot||user!==currentUser||selection!==taskSelectionEpoch||id!==activeId||historyReady||conversationDisplay.hasIndex||previewVisible)return;
    recentConversations.put(previewKey(id),snapshot,snapshot.entries.reduce((n,e)=>n+e.text.length*2+128,256));
    displayPreview(id,snapshot);
  });
}

const nativeItems=new Map();let nativeCursor=0;let pendingDelivery=null;let pendingPromptRequestId=null;let admittedPrompt=null;let mishuChangingId=null;let mishuControls=null;let mishuCommands=null;let mishuMemory=null;let mishuEvidence=null;let mishuUsage=null;let mishuCollaboration=null;
function closeMishuPanels(){mishuRoster.close();mishuMemory?.close();mishuEvidence?.close();mishuUsage?.close();mishuCollaboration?.close();}
// Unacknowledged requests stay in this tab, scoped to their owner and task.
// Never infer acceptance from matching history text or resend automatically.
const promptOutbox=new Map();
const recoveryStatus=$('#recovery-status');
let recoveringTask=null;
function recoveryNotice(text=''){
  recoveryStatus.textContent=text;
  recoveryStatus.classList.toggle('hidden',!text);
}
function rememberDetachedExecution(){
  if(opened&&activeId&&(streaming||pendingDelivery||admittedPrompt||pendingUiAnswers.size)){
    recoveringTask={id:activeId,user:currentUser,selection:taskSelectionEpoch};
    recoveryNotice('连接中断，原轮次状态待核实。未确认的操作不会自动重发。');
  }
  if(filesAwaitingTransfer.length){
    draftFiles.push(...filesAwaitingTransfer);filesAwaitingTransfer=[];
    renderAttachments();
  }
  if(uploads.length)restoreQueuedPrompt();
}
function recoverRunState(){
  const task=recoveringTask;
  if(!task || task.user!==currentUser || task.selection!==taskSelectionEpoch || task.id!==activeId)return;
  const state=sessions.find(session=>session.id===activeId)?.runStatus;
  const text={interrupted:'上次运行已中断，未自动续跑。',failed:'上次运行失败，请核对结果。',
    settled:'上次运行已结束，正在核对对话记录。',running:'原任务仍在运行。'}[state];
  if(text)recoveryNotice(text);
  if(['interrupted','settled','failed'].includes(state))recoveringTask=null;
}
function clearRecovery(){
  recoveringTask=null;recoveryNotice();
}
async function originalReceipt(kind,params){
  const user=currentUser,task=activeId,epoch=connectionEpoch;
  const url='/api/conversations/'+encodeURIComponent(task)+'/'+kind+'-receipt?'+new URLSearchParams(params);
  const result=await fetch(url,{cache:'no-store',signal:AbortSignal.timeout(5000)});
  if(!result.ok)return;
  const row=await result.json();
  if(epoch!==connectionEpoch||!opened||user!==currentUser||task!==activeId||
    row.userScope!==user||row.conversationId!==task||Object.keys(params).some(key=>row[key]!==params[key]))return;
  return row;
}
const firstPromptStorage='pi-coffee.first-prompts.v1';
const firstPromptId=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,256}$/.test(value);
function persistFirstPrompts(){
  if(!currentUser)return false;
  const pending=[...promptOutbox].filter(([,item])=>item.savedFirst&&item.user===currentUser);
  try{
    if(!pending.length)sessionStorage.removeItem(firstPromptStorage);
    else {
      const saved=JSON.stringify({owner:currentUser,rows:pending.map(([id,item])=>({
        id,task:item.task,text:item.text,recoveryGeneration:item.recoveryGeneration,bindingEpoch:item.bindingEpoch,
      }))});
      if(saved.length>2*1024*1024)return false;
      sessionStorage.setItem(firstPromptStorage,saved);
    }
    return true;
  }catch{return false;}
}
function restoreFirstPrompts(){
  if(!currentUser)return;
  try{
    const raw=sessionStorage.getItem(firstPromptStorage);
    if(!raw || raw.length>2*1024*1024)return;
    const saved=JSON.parse(raw);
    if(saved.owner!==currentUser){sessionStorage.removeItem(firstPromptStorage);return;}
    if(!Array.isArray(saved.rows))return;
    for(const row of saved.rows.slice(-20)){
      if(!row || !firstPromptId(row.id)||!firstPromptId(row.task)||typeof row.text!=='string'||!row.text||promptOutbox.has(row.id))continue;
      promptOutbox.set(row.id,{task:row.task,text:row.text,user:currentUser,images:[],bytes:new TextEncoder().encode(row.text).byteLength,
        recoveryGeneration:firstPromptId(row.recoveryGeneration)?row.recoveryGeneration:null,
        bindingEpoch:firstPromptId(row.bindingEpoch)?row.bindingEpoch:null,savedFirst:true,uncertain:true,checkReceipt:true,
        reason:'上次发送后页面中断，尚未确认 Host 是否收到'});
    }
  }catch{ /* Invalid storage must not block signing in. */ }
}
let latestCodexSubmission=null;
const promptReceiptStatus=$('#prompt-receipt');

function matchesPromptScope(item,binding=activeBindingEpoch) {
  return item && item.user===currentUser && item.task===activeId &&
    item.recoveryGeneration===activeRecoveryGeneration &&
    (!item.bindingEpoch || !binding || item.bindingEpoch===binding);
}

function renderPromptReceiptStatus() {
  const phase=matchesPromptScope(latestCodexSubmission)?latestCodexSubmission.phase:null;
  const text=phase==='native'?'Codex 已接收':phase==='host'?'Host 已收到':'';
  if(promptReceiptStatus.textContent!==text)promptReceiptStatus.textContent=text;
  promptReceiptStatus.classList.toggle('hidden',!text);
}

function clearPromptReceiptStatus() {
  latestCodexSubmission=null;
  renderPromptReceiptStatus();
}

function confirmNativePrompt(id,binding) {
  if(!binding)return;
  if(latestCodexSubmission?.id===id && matchesPromptScope(latestCodexSubmission,binding)){
    latestCodexSubmission.phase='native';
    latestCodexSubmission.bindingEpoch ||= binding;
    renderPromptReceiptStatus();
  }
  if(matchesPromptScope(promptOutbox.get(id),binding))confirmPromptDelivery(id);
}

async function refreshNativePromptReceipt() {
  const item=latestCodexSubmission;
  if(item?.phase!=='host'||!matchesPromptScope(item))return;
  const epoch=connectionEpoch,binding=activeBindingEpoch;
  try {
    const receipt=await conversationRepository.commandReceipt(item.task,item.id,item.bindingEpoch||binding);
    if(opened&&connectionEpoch===epoch&&latestCodexSubmission===item&&receipt?.nativeRunId&&receipt.nativeAcceptedAt){
      confirmNativePrompt(item.id,receipt.bindingEpoch);
    }
  }catch { /* A receipt lookup must never affect the execution connection. */ }
}

function abandonPromptDelivery(reason="连接已切换"){
  for(const item of promptOutbox.values())if(item.user===currentUser&&!item.uncertain){item.uncertain=true;item.reason=reason;item.checkReceipt=true;}
  pendingDelivery=null;pendingPromptRequestId=null;
}
function confirmPromptDelivery(id) {
  if(pendingPromptRequestId===id)pendingPromptRequestId=null;
  if(latestCodexSubmission?.id===id&&matchesPromptScope(latestCodexSubmission)&&!latestCodexSubmission.phase){
    latestCodexSubmission.phase='host';
    renderPromptReceiptStatus();
  }
  const item=promptOutbox.get(id);
  if(item?.optimistic)delete item.optimistic.pendingRequestId;
  item?.card?.remove();
  promptOutbox.delete(id);
  if(item?.savedFirst)persistFirstPrompts();
  if(pendingDelivery===id)pendingDelivery=null;
}
function belongsToOpenPrompt(item) {
  return item?.task===activeId&&item.user===currentUser&&
    item.recoveryGeneration===activeRecoveryGeneration&&
    (!item.bindingEpoch||item.bindingEpoch===activeBindingEpoch);
}
function verifyUncertainPrompt(id,item) {
  if(!item.checkReceipt||!item.user||!opened||!matchesPromptScope(item))return false;
  const epoch=connectionEpoch,binding=activeBindingEpoch;
  if(item.receiptEpoch===epoch)return item.receiptPending;
  item.receiptEpoch=epoch;item.receiptPending=true;
  const current=()=>opened&&connectionEpoch===epoch&&currentUser===item.user&&activeId===item.task&&
    activeRecoveryGeneration===item.recoveryGeneration&&activeBindingEpoch===binding&&promptOutbox.get(id)===item;
  void (async()=>{
    try {
      for(const delay of [0,400,1600,4000]){
        if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
        if(!current())return;
        try {
          // A reconnect may fall back to legacy history, but the receipt must
          // still match the original binding when the browser knows it.
          const receipt=await conversationRepository.commandReceipt(item.task,id,item.bindingEpoch||binding);
          if(!current())return;
          if(receipt?.state==='cancelled'){
            item.cancelled=true;item.reason='原请求已取消，请核对原任务。';item.card?.remove();return;
          }
          if(receipt?.nativeRunId&&receipt.nativeAcceptedAt){
            confirmNativePrompt(id,receipt.bindingEpoch);
            return;
          }
          if(['accepted','delivering','running','settled'].includes(receipt?.state)){
            confirmPromptDelivery(id);
            return;
          }
          if(receipt?.state==='uncertain')return;
        }catch(error){
          if(!current()||['unauthorized','stale_receipt','stale_scope','reset_required','not_found'].includes(error?.code))return;
        }
      }
    }finally{
      if(item.receiptEpoch===epoch)item.receiptPending=false;
      if(current())renderUncertainPrompts();
    }
  })();
  return true;
}
function renderUncertainPrompts(){
  for(const [id,item] of promptOutbox){
    if(item.user!==currentUser||item.task!==activeId||!item.uncertain)continue;
    if(item.checkReceipt&&!opened&&(connected||connectionAuthEpoch===connectionEpoch))continue;
    if(verifyUncertainPrompt(id,item)||item.card?.isConnected)continue;
    const recovery=pushNote(item.cancelled?'原请求已取消，未自动重发。':'请求交付状态尚不确定，不会自动重发。请核查历史后再决定是否重试。',true);recovery.cacheOmit=true;
    const card=recovery.node;
    item.card=card;
    if(item.reason){const reason=document.createElement('p');reason.textContent=item.reason;card.append(reason);}
    const content=document.createElement('div');renderBoundedText(content,item.text);content.style.whiteSpace='pre-wrap';card.append(content);
    if(item.images.length){const count=document.createElement('p');count.textContent=t('upload.retainImages','保留 {count} 张图片',{count:item.images.length});card.append(count);}
    const recover=document.createElement('button');recover.type='button';recover.textContent='恢复到输入框';
    recover.onclick=()=>{
      if(item.user!==currentUser||item.task!==activeId)return;
      if(ui.prompt.value.trim()||attachments.length||draftFiles.length||uploads.length){toast('请先处理输入框中现有的内容');return;}
      const explicit=id.startsWith('web-sshme-')&&!id.startsWith('web-sshme-continue-');
      if(item.originals){
        // A fresh SSHME proof requires the original files, not a previous
        // grant, a pasted manifest, or only the smaller inline previews.
        ui.prompt.value=(explicit?'/sshme ':'')+item.originals.text;
        attachments=item.originals.standalone.slice();
        for(const file of item.originals.files)file.__inlineAttached=false;
        void addFiles(item.originals.files);
      }else{
        ui.prompt.value=explicit?'/sshme '+splitUploadedFilesText(item.text).text:item.text;
        attachments=item.images.slice();
      }
      renderAttachments();autoGrow();refreshComposer();ui.prompt.focus();
    };
    const dismiss=document.createElement('button');dismiss.type='button';dismiss.textContent='已核查，移除此提示';
    dismiss.onclick=()=>{promptOutbox.delete(id);if(item.savedFirst)persistFirstPrompts();card.remove();};card.append(recover,dismiss);
  }
}
const pendingRenames=new Map();
function abandonRenames(){if(pendingRenames.size){pendingRenames.clear();toast("重命名结果尚未确认，请重新打开对话核对",5000);}}
const queuedRequests = new Set(); // A rejected queued input does not end the active run.
let mishuEnabled = false;
let mishuRosterEnabled = false;
let mishuSecretaryId, mishuBrainToken, mishuRevision = -1, mishuSelectedIds = new Set(), mishuWatchedIds = new Set();
const isSecretary = () => Boolean(activeId && mishuRosterEnabled && mishuSecretaryId === activeId);
const canSwitchBrain = () => Boolean(isSecretary() && mishuBrainToken && opened && !streaming && !compacting &&
  !takeoverBusy() && !pendingDelivery && !modelControlsLocked());
function setMishuSecretary(snapshot) {
  if (snapshot && snapshot.revision < mishuRevision) return;
  mishuRevision = snapshot?.revision ?? -1;
  mishuSecretaryId = snapshot?.secretaryId;
  mishuBrainToken = snapshot?.brainToken;
  mishuSelectedIds = new Set(snapshot?.selectedIds);
  mishuWatchedIds = new Set(snapshot?.watchedIds);
  renderSessionList();
  renderHeader();
}
let engine="pi", capabilities=null, engineAvailability=[],chatEngines=["pi"],takeoverAvailable=false,forkModes={},clearChatContextAvailable=false,contextResetEngines=["pi"],clearingContextId=null;
const preparationRecovery=initPreparationRecovery({request:workspaceApi,scope:()=>currentUser??'',toast:message=>toast(message),complete:task=>{void loadWorkspace().then(()=>switchSession(task.id));}});
const forkControls=initForkControls({durable:()=>Boolean(workspaceState?.capabilities?.taskPreparation),scope:()=>currentUser??'',task:id=>workspaceState?.conversations.find(c=>c.id===id),modes:engine=>forkModes[engine]??[],request:workspaceApi,refresh:()=>loadWorkspace(),changed:()=>{refreshComposer();renderHeader();},selection:()=>taskSelectionEpoch,complete:(id,epoch)=>{send({v:1,type:"list_sessions"});if(epoch===taskSelectionEpoch)switchSession(id);},toast:message=>toast(message)});
const takeoverControls=initTakeoverControls({context:()=>currentTask(),request:value=>workspaceApi(value),refresh:()=>loadWorkspace(),changed:()=>{refreshComposer();renderHeader();},complete:id=>{clearPreviews();announceCacheClear('cache');if(id===activeId)connect();},toast:message=>toast(message)});
let repositoryChangingId=null,repositoryControls;
const takeoverBusy=()=>Boolean(activeId&&(repositoryChangingId===activeId||clearingContextId===activeId||takeoverControls.busy(activeId)||forkControls.busy(activeId)));
function canTakeover(){const task=currentTask();return takeoverAvailable&&opened&&task?.workspaceKind==='project'&&!task.archived&&['pi','codex'].includes(task.engine||'pi')&&!streaming&&!compacting&&!takeoverBusy()&&!pendingDelivery;}
// Only pre-directory Hosts need the static select as a compatibility catalog.
const legacyAgents=[...$('#task-engine').options].map(option=>({id:option.value,name:option.textContent.split(' · ')[0]}));
let agentMetadata=new Map(legacyAgents.map(row=>[row.id,row]));
const engineName=(value=engine)=>agentMetadata.get(value)?.name||legacyAgents.find(row=>row.id===value)?.name||value;
const agentCapability=(id,key,fallback)=>agentMetadata.get(id)?.capabilities?.[key]??fallback;
function installAgentDirectory(data){
  const select=$('#task-engine'),previous=select.value;
  const choices=Array.isArray(data?.engines)?data.engines:legacyAgents;
  agentMetadata=new Map(choices.map(row=>[row.id,row]));
  select.replaceChildren(...choices.map(row=>{
    const option=document.createElement('option');
    option.value=row.id;option.textContent=engineName(row.id);
    option.disabled=row.enabled===false;
    return option;
  }));
  if(agentMetadata.has(previous))select.value=previous;
}
const supports=(name)=>name==='steer'&&engine==='codex'&&mishuControls?.isSelected()?false:capabilities ? capabilities[name]===true : engine==="pi";
const engineDirectory = createEngineDirectory({
  ids: legacyAgents.map(row=>row.id),
  onChange(rows, metadata) {
    const reloadCatalog = rows.some(row => row.id===$('#task-engine').value && row.available && row.modelCatalog &&
      !engineAvailability.some(old => old.id===row.id && old.available && old.modelCatalog));
    engineAvailability = rows;
    if (metadata !== undefined) {
      installAgentDirectory(metadata);
      const previouslyEnabled = mishuEnabled, previousRoster = mishuRosterEnabled;
      mishuEnabled = metadata?.mishuEnabled === true && [undefined,1].includes(metadata.mishuRosterVersion);
      mishuRosterEnabled = mishuEnabled && metadata.mishuRosterVersion === 1;
      $('.mishu-menu-wrap').classList.toggle('hidden', !mishuEnabled);
      $('#mishu-menu-btn').setAttribute('aria-haspopup', mishuRosterEnabled ? 'dialog' : 'menu');
      $('#mishu-menu-btn').setAttribute('aria-controls', mishuRosterEnabled ? 'mishu-roster' : 'mishu-submenu');
      $('#mishu-menu-btn span').hidden = mishuRosterEnabled;
      if (previouslyEnabled && (!mishuEnabled || previousRoster !== mishuRosterEnabled)) closeMishuPanels();
      setMishuSecretary(mishuRosterEnabled ? metadata.mishuRoster ?? {
        secretaryId:metadata.mishuSecretaryId, revision:0
      } : undefined);
      if (mishuEnabled && !mishuRosterEnabled && !previouslyEnabled) void mishuControls?.refresh();
      chatEngines = Array.isArray(metadata?.chatEngines) ? metadata.chatEngines.filter(id=>agentMetadata.has(id)) : ['pi'];
      contextResetEngines = Array.isArray(metadata?.contextResetEngines) ? metadata.contextResetEngines.filter(id=>agentMetadata.has(id)) : ['pi'];
      takeoverAvailable = metadata?.takeover === true;
      clearChatContextAvailable = metadata?.clearChatContext === true;
      forkModes = metadata?.forkModes ?? {};
      if (metadata?.runtime) renderRuntimeStatus($('#runtime-banner'),metadata.runtime);
    }
    renderProjectContext();
    if (!ui.agentPanes.engine.classList.contains('hidden')) renderAgentPane('engine');
    if (reloadCatalog) loadDraftModels();
  },
});
function engineAvailabilityLabel(row) {
  if (!row) return '等待检查';
  if (row.stale) return row.checking ? '上次可用 · 检查中' : '上次可用 · 本次未核实';
  if (row.checking) return row.available ? '可用 · 检查中' : '检查中';
  if (row.status==='login_required' || row.authentication==='required') return '需要登录';
  if (row.status==='not_configured' || row.reason==='Not configured on this Host') return 'Host 未配置';
  if (row.status==='unsupported') return 'CLI 版本不受支持';
  switch (row.reasonCode) {
    case 'source_group_lock_changed': return '写入锁身份变化，已暂停写入';
    case 'native_prepare_failed': return '启动准备失败';
    case 'native_executable_missing': return '未找到 CLI';
    case 'native_executable_denied': return '无权执行 CLI';
    case 'native_probe_timeout': return 'CLI 检查超时';
    case 'native_probe_failed': return 'CLI 检查失败';
  }
  if (row.status==='unverified' || row.authentication==='unknown') return '暂未核实';
  return row.available ? '' : '暂不可用';
}
async function loadRuntimeStatus(){
  try{const response=await fetch('/api/runtime');if(response.ok)renderRuntimeStatus($('#runtime-banner'),await response.json());}catch{}
}
let requestNumber = 0;
let currentAssistant, currentActivity, activityCount = 0;
const openTools = new Map();
let lastTool, thinkingNode;
let lastUserText = '';
let attachments = [];          // small inline images: { type, mimeType, data }
let uploads = [];              // files transferred straight to the User VM (ADR-0009)
let uploadLog = [];            // completed uploads for the current conversation: { name, size, path }
let workspaceState = null, showArchived = false, workspaceRequestSeq = 0;
let projectCreating = false;
// Code forges (ADR-0022): Gitea Projects (the default) and GitHub repositories added through the picker.
const FORGE_NAMES = { gitea: 'Gitea', github: 'GitHub' };
const ADD_GITHUB = '__add_github__', ADD_GITEA = '__add_gitea__';
let repositoryPicked=null;
let repositoryPickerForge = 'github', draftProjectForge = 'gitea';
let lastProjectValue = '';            // restores the dropdown after the pseudo-option opens the picker
let githubAccountId='',githubAccountRows=[];
let githubRepos = null, githubError = '', githubAdding = '', githubSeq = 0;
function projectForge(project) { return project?.forge === 'github' ? 'github' : 'gitea'; }
function forgeName(project) { return FORGE_NAMES[projectForge(project)]; }
function forgeCapabilities() { const forges = workspaceState?.capabilities?.forges; return { gitea: forges?.gitea !== false, github: Boolean(forges?.github) }; }
function workForgeLabel() { return forgeCapabilities().github ? 'Gitea / GitHub' : 'Gitea 项目'; }
let transferRevision=0;
let transfer = null;           // { url, scope, token, inbox, maxFileBytes, maxBatchBytes } from the Host
let workspaceChanges = null;   // aggregate Checkout status from `/api/workspace` action `changes`
let workspaceSync = null;
let selectedChangedPath = null;
let reviewLayout='unified', diffTaskId=null, diffEpoch=0, diffView=null;
let diffScope='branch', diffData=null, diffReturnFocus=null, filesPanelBeforeDiff=false;
// Codex edits prompt a fast refresh. Poll more slowly for Pi and silent tools.
const TURN_DIFF_REFRESH_MS=1500, TURN_DIFF_POLL_MS=5000;
let turnDiffTimer=null, turnDiffDue=0, turnDiffRequest=null, turnDiffQueued=null;
let prBusy='';                 // progress label while 创建 PR runs checkpoint → push → pull request
let workspaceDetailOpen = false; // true while a Diff/Checks document replaces the change list
let lastChangeCardSignature = '';
let changeCardEpoch = 0, changeCardChecked = '';
let filesAwaitingTransfer = []; // picked before the Session/transfer endpoint was known
let preferSameOriginTransfer = false;
let renderTimer = null;

// ---------- helpers ----------
const scrollToEnd = () => { ui.scroller.scrollTop = ui.scroller.scrollHeight; };
const nearBottom = () => ui.scroller.scrollHeight - ui.scroller.scrollTop - ui.scroller.clientHeight < 120;
function toast(text, ms = 1800) {
  ui.toast.textContent = text;
  ui.toast.classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => ui.toast.classList.add('hidden'), ms);
}
function withBinding(frame){
  return opened&&activeBindingEpoch&&activeId&&frame.type!=='open'
    ?{...frame,conversationId:activeId,bindingEpoch:activeBindingEpoch}:frame;
}
function send(frame) {
  if(maintenanceError)return false;
  if(frame.type==='abort'){
    // Until admission is acknowledged the displayed epoch can still be the
    // previous turn's. Follow-ups do not take over the Stop button.
    const target=pendingPromptRequestId?{promptRequestId:pendingPromptRequestId}
      :activeControlEpoch?{controlEpoch:activeControlEpoch}:{};
    frame={...frame,requestId:frame.requestId??requestId('stop'),...target};
  }
  if(frame.type==='queue_action'&&frame.action==='promote'){
    frame={...frame,insertionState:streaming?'active':'idle',...(activeControlEpoch?{controlEpoch:activeControlEpoch}:{})};
  }
  if(frame.type==='prompt'&&frame.mode==='steer'&&activeControlEpoch)frame={...frame,controlEpoch:activeControlEpoch};
  if(frame.type==='queue_action'&&activeRecoveryGeneration)frame={...frame,recoveryGeneration:activeRecoveryGeneration};
  frame=withBinding(frame);
  if(takeoverBusy() && !['list_sessions','get_state','get_queue'].includes(frame.type))return false;
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  try {
    const encoded=JSON.stringify(frame);
    if(new TextEncoder().encode(encoded).byteLength>frameLimit){toast('消息超过 1 MiB 传输上限，内容仍保留，请拆分或改为附件',6000);return false;}
    socket.send(encoded);return true;
  }catch{return false;}
}
function requestId(prefix) { return prefix + '-' + Date.now() + '-' + (++requestNumber); }
function isMobileSidebar() { return window.matchMedia('(max-width: 820px)').matches; }
function applyTheme(theme) {
  const next = ['dark','white'].includes(theme) ? theme : 'light';
  for(const button of document.querySelectorAll('[data-set-theme]'))button.setAttribute('aria-pressed',String(button.dataset.setTheme===next));
  document.documentElement.dataset.theme = next;
  diffView?.setTheme(next==='dark'?'dark':'light');
  try { localStorage.setItem(THEME_KEY, next); } catch { /* private-mode storage can fail */ }
  ui.themeToggle?.setAttribute('aria-pressed', String(next === 'dark'));
  if (ui.themeLabel) ui.themeLabel.textContent = next === 'dark' ? t("theme.lightMode",'浅色模式') : t("theme.darkMode",'深色模式');
}
function closeBrandMenu() {
  $('#mishu-submenu')?.classList.add('hidden');
  $('#mishu-menu-btn')?.setAttribute('aria-expanded','false');
  ui.brandMenu?.classList.add('hidden');
  ui.brandBtn?.setAttribute('aria-expanded', 'false');
}
function toggleBrandMenu() {
  const open = ui.brandMenu?.classList.contains('hidden');
  if (!open) { closeBrandMenu(); return; }
  if (mishuEnabled && !mishuRosterEnabled) void mishuControls.refresh();
  void completionSpeech?.refresh();
  void loadReleaseStatus();
  ui.brandMenu.classList.remove('hidden');
  ui.brandBtn?.setAttribute('aria-expanded', 'true');
}

let releaseStatusRequest=0;
function resetReleaseStatus() {
  releaseAccess(false);
  clearDesktopReceipt();
  releaseStatusRequest++;
  const target = $('#release-status');
  if (target) {
    target.textContent = t("release.info",'版本信息');
    target.removeAttribute('title');
  }
  closeBrandMenu();
}

async function loadReleaseStatus({discoveryOnly=false}={}){
  const target=$('#release-status');if(!target)return;
  const request=++releaseStatusRequest,user=currentUser;
  if(!discoveryOnly){target.textContent=t("release.loading",'版本查询中…');target.removeAttribute('title');}
  try{
    const response=await fetch('/api/release',{cache:'no-store',signal:AbortSignal.timeout(3000)});
    if(!response.ok)throw Error('Unavailable');const data=await response.json();
    if(request!==releaseStatusRequest||user!==currentUser)return;
    if(discoveryOnly)return;
    const versions=[['Web',data.webVersion,data.webBackendCommit],['Host',data.hostVersion,data.hostBackendCommit],['页面',data.frontendVersion,data.frontendCommit]];
    const commit=value=>typeof value==='string'&&/^[a-f0-9]{7,40}$/.test(value)?value.slice(0,7):'未标记';
    target.replaceChildren(...versions.map(([name,version,sha])=>{
      const row=document.createElement('div');row.textContent=name+' '+(typeof version==='string'&&/^(0|[1-9]\d{0,6})(?:\.\d{2}|(?:\.(?:0|[1-9]\d{0,6})){2})$/.test(version)?'v'+version:'未标记')+' · '+commit(sha);return row;
    }));
    target.title=versions.map(([name,,sha])=>name+' '+commit(sha)).join('\n');
    const page=document.querySelector('meta[name="coffee-build"]')?.content;
    if(/^[a-f0-9]{64}$/.test(page)&&/^[a-f0-9]{64}$/.test(data.pageBuild)){
      const row=document.createElement('div');
      row.textContent='本页 '+page.slice(0,10)+(page===data.pageBuild?' · 当前入口':' · 新入口 '+data.pageBuild.slice(0,10));
      target.append(row);
    }
    appendPluginVersions(target,data.hostPlugins,data.desktopPlugin);
    appendDiskBackupStatus(target,data.diskBackup);
  }catch{
    if(request!==releaseStatusRequest||user!==currentUser)return;
    if(!discoveryOnly)target.textContent=t("release.unavailable",'版本信息暂不可用');
  }
}

// ---------- Agent settings menu ----------
const draftModelEngine = () => !activeId && !pendingOpenId && engineAvailability.some(e=>e.id===$('#task-engine').value && e.available && e.modelCatalog) ? $('#task-engine').value : null;
const sessionHasNoModelControls = () => opened && capabilities?.models === false;
const sessionHasNoThinkingControls = () => opened && capabilities?.thinking === false;
const modelControlsLocked = () => takeoverBusy() || compacting || !!modelPending || !!thinkingPending || !!speedPending || !connected || sessionHasNoModelControls() || (!opened && !draftModelEngine());
function loadDraftModels() {
  if (!connected || !draftModelEngine()) return;
  catalogRequest=requestId("catalog");
  send({v:1,type:"get_model_catalog",engine:draftModelEngine(),requestId:catalogRequest});
}
function flushFirstPrompt() {
  if (!historyReady || modelPending || thinkingPending || thinkingToApply || contextPending || contextToApply || speedPending || speedToApply || queuedPrompt === null || uploadsBusy() || uploads.some(u=>u.state==='failed')) return;
  const q=queuedPrompt;queuedPrompt=null;
  if(q.afterUpload){
    // XHR and the socket may complete the same upload. Consume the intent
    // once, before asking for the association bound to the finished files.
    if(q.afterUpload()&&!draftFiles.length&&!imagesDecoding())ui.composer.requestSubmit();
    else toast('附件已上传，输入或连接已变化。请确认后发送。');
    return;
  }
  const draft=ui.prompt.value,laterImages=attachments.filter(image=>!q.images?.includes(image));
  const files=completedUploads();
  if(submitPrompt(q.text || (files.length ? '（附件）' : '（图片）'),q.images,q.sshmeId,undefined,true,undefined,q.administratorTest)===false){queuedPrompt=q;restoreQueuedPrompt();}
  else if(temporaryPending?.first)temporaryPending.laterImages=laterImages;
  else {ui.prompt.value=draft;attachments=laterImages;renderAttachments();autoGrow();refreshComposer();}
}
function sourceLabel(source) {
  return source === 'relay' ? 'Relay' : 'Native';
}
function selectedModelInfo() {
  if (!models) return null;
  return models.models.find((m) => m.provider === models.current?.provider && m.id === models.current?.id) || models.current || null;
}
function closeAgentPanes() {
  for (const pane of Object.values(ui.agentPanes)) pane.classList.add('hidden');
  for (const row of Object.values(ui.agentRows)) row.setAttribute('aria-expanded', 'false');
}
function backToAgentChoices(){
  const selected=ui.agentMenu.querySelector('.agent-menu-row[aria-expanded=true]');
  closeAgentPanes();
  selected?.focus({preventScroll:true});
}
$('#agent-back').onclick=backToAgentChoices;
function closeAgentMenu() {
  agentDraft=null;
  ui.agentMenu?.classList.add('hidden');
  ui.agentBtn?.setAttribute('aria-expanded', 'false');
  closeAgentPanes();
}
function toggleAgentMenu() {
  if (!ui.agentMenu || ui.agentBtn.disabled || agentSaveBusy) return;
  const open = ui.agentMenu.classList.contains('hidden');
  closeBrandMenu();
  closeTaskDetails();
  if (!open) { closeAgentMenu(); return; }
  beginAgentDraft();
  renderAgentSettings();
  ui.agentMenu.classList.remove('hidden');
  ui.agentBtn.setAttribute('aria-expanded', 'true');
  setTimeout(() => Object.values(ui.agentRows).find((row) => !row.disabled && !row.classList.contains('hidden'))?.focus(), 0);
}
function openAgentPane(kind) {
  if(!agentDraft)beginAgentDraft();
  closeAgentPanes();
  const pane = ui.agentPanes[kind];
  if (!pane || ui.agentRows[kind]?.disabled) return;
  renderAgentPane(kind);
  pane.classList.remove('hidden');
  ui.agentRows[kind].setAttribute('aria-expanded', 'true');
}
function agentOption({ label, meta = '', selected = false, disabled = false, plain = false, onClick }) {
  const button = el('button', 'agent-option' + (selected ? ' selected' : '') + (plain ? ' plain' : ''));
  button.type = 'button';
  button.setAttribute('role', 'menuitemradio');
  button.setAttribute('aria-checked', String(selected));
  button.disabled = disabled;
  button.append(el('span', 'agent-option-label', label));
  if (meta) button.append(el('span', 'agent-option-meta', meta));
  if (selected) button.append(el('span', 'agent-option-check', '✓'));
  button.addEventListener('click',event=>{
    event.stopPropagation();
    onClick();
    if(ui.agentMenu.clientWidth&&$('.main').clientWidth<=700)backToAgentChoices();
  });
  return button;
}
function appendEngineChoice(pane, {value, meta, selected, disabled}) {
  const observation=engineAvailability.find(item=>item.id===value);
  const row=el('div','agent-option-row');
  const button=agentOption({label:engineName(value),meta,plain:true,selected,disabled,onClick:()=>stageAgentSetting('engine',value)});
  if(observation?.checkedAt && Number.isFinite(Date.parse(observation.checkedAt))) {
    button.title='最近核实 · '+new Date(observation.checkedAt).toLocaleString();
  }
  row.append(button);
  if(observation?.retry && !observation.checking){
    const retry=el('button','btn small agent-retry',t("agent.retry",'重试'));
    retry.type='button';
    retry.setAttribute('aria-label','重试检查 '+engineName(value));
    retry.onclick=event=>{event.stopPropagation();void engineDirectory.retry(value);};
    row.append(retry);
  }
  pane.append(row);
}
function renderAgentPane(kind) {
  const pane=ui.agentPanes[kind];pane.replaceChildren();
  const draft=agentDraft, catalog=draft?.catalog||models;
  if(kind==='engine'){
    if(isSecretary()){
      for (const value of ['pi','codex']) {
        const observation=engineAvailability.find(e=>e.id===value);
        appendEngineChoice(pane,{value,meta:value===engine?'当前 Agent':engineAvailabilityLabel(observation),
          selected:(draft?.engine||engine)===value,
          disabled:!canSwitchBrain()||!observation?.available||!observation.modelCatalog});
      }
    }else if(activeId){
      for(const value of new Set([currentTask()?.engine||engine,'pi','codex'])){
        const current=value===currentTask()?.engine, observation=engineAvailability.find(e=>e.id===value);
        appendEngineChoice(pane,{value,meta:current?'当前 Agent':engineAvailabilityLabel(observation)||'自动交接',
          selected:(draft?.engine||currentTask()?.engine)===value,disabled:!canTakeover()||!observation?.available});
      }
    }else{
      for(const option of $('#task-engine').options) {
        const value=option.value, observation=engineAvailability.find(e=>e.id===value);
        const workOnly=(draft?.kind||taskSource())==='chat'&&!chatEngines.includes(value);
        appendEngineChoice(pane,{value,meta:workOnly?'仅 Work':engineAvailabilityLabel(observation),
          selected:draft?.engine===value,disabled:workOnly||(observation?!observation.available:value!=='pi')});
      }
    }
    return;
  }
  if(kind==='kind'){
    for(const source of ['chat','gitea','github'])pane.append(agentOption({label:source==='chat'?'Chat':FORGE_NAMES[source],selected:(draft?.kind||taskSource())===source,meta:source!=='chat'&&!forgeCapabilities()[source]?t("agent.settingsDenied",'当前账号的仓库授权尚未配置'):'',disabled:source!=='chat'&&!forgeCapabilities()[source],onClick:()=>stageAgentSetting('kind',source)}));return;
  }
  if(kind==='display'){
    for(const [value,label] of [['compact',t("agent.displayCompact",'精简')],['detailed',t("agent.displayDetailed",'详细')]])pane.append(agentOption({label,selected:(draft?.display||displayMode)===value,onClick:()=>stageAgentSetting('display',value)}));return;
  }
  if(kind==='context'){
    for(const value of ['272k','maximum'])pane.append(agentOption({label:value==='272k'?'272k（默认）':'500K',selected:(draft?.context||(activeId?models?.context?.preset:draftContextPreset))===value,onClick:()=>stageAgentSetting('context',value)}));return;
  }
  const current=draft?.model||catalog?.current;
  const info=catalog?.models.find(m=>m.provider===current?.provider&&m.id===current?.id);
  if(kind==='speed'){
    const available=info?.fastMode??catalog?.speed?.fastAvailable;
    for(const [value,label] of [['standard','1x'],['fast','1.5x']])pane.append(agentOption({label,meta:value==='fast'?'高速模式 · 额外费用':'普通模式',selected:(draft?.speed||(activeId?models?.speed?.mode:draftSpeed))===value,disabled:value==='fast'&&!available,onClick:()=>stageAgentSetting('speed',value)}));return;
  }
  if(!catalog)return;
  if(kind==='source'){
    for(const source of new Set(catalog.models.map(m=>m.source||'native')))pane.append(agentOption({label:sourceLabel(source),selected:(info?.source||'native')===source,onClick:()=>stageAgentSetting('model',catalog.models.find(m=>(m.source||'native')===source))}));return;
  }
  if(kind==='model'){
    for(const model of catalog.models)pane.append(agentOption({label:model.id,meta:model.provider,selected:current?.provider===model.provider&&current?.id===model.id,onClick:()=>stageAgentSetting('model',model)}));return;
  }
  for(const level of info?.thinkingLevels||catalog.thinkingLevels||[])pane.append(agentOption({label:thinkingLabel(level),selected:(draft?.thinking||catalog.thinkingLevel)===level,onClick:()=>stageAgentSetting('thinking',level)}));
}
let agentDraft=null,agentSaveBusy=false,agentSaveFailure=null;
function beginAgentDraft(){
  agentDraft={changes:new Set(),id:activeId,user:currentUser,epoch:taskSelectionEpoch,connection:connectionEpoch,engine:agentMenuState().agent,kind:taskSource(),catalog:models,model:models?.current,thinking:models?.thinkingLevel,context:activeId?models?.context?.preset:draftContextPreset,speed:activeId?models?.speed?.mode:draftSpeed,display:displayMode};
  if (isSecretary()) Object.assign(agentDraft,{brainToken:mishuBrainToken,revision:mishuRevision});
}
function stageAgentSetting(key,value){
  if(!agentDraft||agentSaveBusy)return;
  if(key==='engine'&&agentDraft.engine===value)return;
  if(activeId&&key==='engine'&&value!==agentMenuState().agent&&[...agentDraft.changes].some(field=>field!=='engine')){toast('Agent 交接需单独确认，请先保存或取消其他设置');return;}
  agentDraft.changes.add(key);
  agentDraft[key]=value;
  if(key==='kind'&&value==='chat'&&!chatEngines.includes(agentDraft.engine))stageAgentSetting('engine',chatEngines[0]??'pi');
  if(key==='engine'){
    agentDraft.catalog=null;agentDraft.model=null;agentDraft.thinking=null;agentDraft.speed='standard';
    agentDraft.catalogRequest=null;
    if(activeId&&value===agentMenuState().agent){agentDraft.catalog=models;agentDraft.model=models?.current;agentDraft.thinking=models?.thinkingLevel;agentDraft.speed=models?.speed?.mode;}
    else if((!activeId||isSecretary())&&engineAvailability.find(e=>e.id===value)?.modelCatalog){
      const draft=agentDraft,request=requestId('menu-catalog');draft.catalogRequest=request;
      send({v:1,type:'get_model_catalog',engine:value,requestId:request});
      setTimeout(()=>{if(agentDraft===draft&&draft.catalogRequest===request){draft.catalogRequest=null;toast('模型列表暂不可用，可确认 Agent 后重新加载');renderAgentSettings();}},10000);
    }
  }
  if(key==='model'&&value){
    const levels=value.thinkingLevels||agentDraft.catalog?.thinkingLevels||[];
    if(!sessionHasNoThinkingControls()&&!levels.includes(agentDraft.thinking)){agentDraft.thinking=levels.includes('medium')?'medium':levels[0];agentDraft.changes.add('thinking');}
    if(modelControl(agentDraft.engine,'speed')&&agentDraft.speed==='fast'&&value.fastMode!==true){agentDraft.speed='standard';agentDraft.changes.add('speed');}
  }
  renderAgentSettings();renderAgentPane(key);
}
function renderAgentDraft(){
  const d=agentDraft;if(!d)return;
  if(!d.changes.has('engine')){
    d.catalog=models;
    for(const [key,value] of Object.entries({model:models?.current,thinking:models?.thinkingLevel,context:activeId?models?.context?.preset:draftContextPreset,speed:activeId?models?.speed?.mode:draftSpeed}))if(!d.changes.has(key))d[key]=value;
  }
  const info=d.catalog?.models.find(m=>m.provider===d.model?.provider&&m.id===d.model?.id);
  const values={engine:engineName(d.engine),kind:d.kind==='chat'?'Chat':FORGE_NAMES[d.kind],model:d.model?.id||(d.catalogRequest?'加载中…':'—'),source:sourceLabel(info?.source),thinking:thinkingLabel(d.thinking||'—'),context:d.context==='maximum'?'500K':'272k',speed:d.speed==='fast'?'1.5x':'1x',display:d.display==='detailed'?'详细':'精简'};
  for(const [key,value] of Object.entries(values))ui.agentValues[key].textContent=value;
  const changingEngine=activeId&&d.engine!==agentMenuState().agent;
  for(const key of ['source','model','thinking'])ui.agentRows[key].disabled=agentSaveBusy||changingEngine||!d.catalog||(!activeId?false:modelControlsLocked());
  ui.agentRows.thinking.classList.toggle('hidden',sessionHasNoThinkingControls()||!(info?.thinkingLevels||d.catalog?.thinkingLevels||[]).length);
  renderModelControls(d.engine);
  if(!activeId){ui.agentRows.context.disabled=agentSaveBusy||!d.catalog?.context;ui.agentRows.speed.disabled=agentSaveBusy||!d.catalog;}
  if(!activeId&&d.catalog){ui.agentNote.classList.add('hidden');}
  if(changingEngine){ui.agentRows.display.disabled=true;ui.agentRows.speed.disabled=true;ui.agentRows.context.disabled=true;ui.agentNote.textContent=t("agent.switchNote",'确认后进行 Agent 交接，完成后可调整新 Agent 的模型。');ui.agentNote.classList.remove('hidden');}
  if(changingEngine&&isSecretary()){
    ui.agentRows.model.disabled=agentSaveBusy||!canSwitchBrain()||!d.catalog?.models.length;
    ui.agentNote.textContent=d.catalogRequest?t("agent.loadingModels",'正在读取可用模型…'):info?t("agent.mishuModel",'仅切换 MISHU 的 Agent 和模型，保留关注名单。'):t("agent.noModels",'暂无可用模型，请重新选择 Agent。');
  }
  $('#agent-confirm').disabled=agentSaveBusy||Boolean(d.catalogRequest)||Boolean(changingEngine&&isSecretary()&&(!info||!canSwitchBrain()));
}
async function switchMishuBrain(d) {
  if (!canSwitchBrain() || d.brainToken!==mishuBrainToken || !d.model) throw Error('当前秘书设置已改变，请重新选择。');
  const operationId=requestId('brain');
  const submission={action:'switchBrain',operationId,secretaryId:d.id,expectedRevision:d.revision,brainToken:d.brainToken,
    engine:d.engine,provider:d.model.provider,model:d.model.id};
  let result;
  try {result=await mishuRequest(submission,AbortSignal.timeout(30000),d.user);}
  catch(error) {
    if(error.status>=400 && error.status<500)throw error;
    result=await mishuRequest({action:'openRoster',operationId},AbortSignal.timeout(15000),d.user);
    if(result.committedRevision!==d.revision+1)throw Error('无法确认切换结果，请重新打开 MISHU 核对。');
  }
  if(d.user!==currentUser||d.id!==activeId||d.epoch!==taskSelectionEpoch)return;
  setMishuSecretary(result);
  if (d.connection===connectionEpoch) connect();
}
async function confirmAgentSettings(){
  const d=agentDraft;if(!d||agentSaveBusy)return;
  let reconcile=false;
  const edited=key=>d.changes.has(key);
  const valid=()=>d.id===activeId&&d.user===currentUser&&d.epoch===taskSelectionEpoch&&d.connection===connectionEpoch;
  if(!valid()){closeAgentMenu();return;}
  // Billing consent precedes every mutation. Closing these dialogs never commits a partial draft.
  agentSaveBusy=true;agentSaveFailure=null;renderAgentDraft();refreshComposer();
  const oldContext=activeId?models?.context?.preset:draftContextPreset,oldSpeed=activeId?models?.speed?.mode:draftSpeed;
  try{
    if(edited('context')&&d.context==='maximum'&&oldContext!=='maximum'&&!await askModal({title:'使用 500K 上下文',text:'过大的上下文会产生额外费用。具体计费以所用模型和服务商为准。',okLabel:'确认使用'}))return;
    if(edited('speed')&&d.speed==='fast'&&oldSpeed!=='fast'&&!await askModal({title:'启用 1.5x 高速模式',text:'高速模式收费为普通模式的 2 倍（付费额度）；订阅内含额度按 2.5 倍消耗。实际速度取决于服务可用性。',okLabel:'确认启用'}))return;
    if(!valid())return;
    closeAgentMenu();renderAgentSettings();
    if(activeId&&d.engine!==agentMenuState().agent){
      if(isSecretary()){await switchMishuBrain(d);return;}
      if(!canTakeover()||d.brainToken)throw Error('当前任务无法进行 Agent 交接');
      takeoverControls.open(d.engine);return;
    }
    if(!activeId){
      if(d.kind!==taskSource())chooseTaskSource(d.kind);
      if(d.engine!==$('#task-engine').value){$('#task-engine').value=d.engine;$('#task-engine').dispatchEvent(new Event('change'));}
      if(d.catalog){catalogRequest=null;models=d.catalog;if(d.model)chooseModel(d.model.provider,d.model.id);if(d.thinking)chooseThinking(d.thinking);}
      draftContextPreset=d.context||'272k';draftSpeed=d.speed||'standard';
    }else{
      const waitFor=async(pending,confirmed)=>{
        const deadline=Date.now()+16000;
        while(valid()&&!agentSaveFailure&&(pending()||!confirmed())&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,50));
        if(!valid())throw Error('对话或连接已变更，未继续保存');
        if(agentSaveFailure)throw Error('设置保存失败：'+agentSaveFailure);
        if(pending()||!confirmed()){reconcile=true;throw Error('部分设置尚未确认，正在重新读取实际设置；不会自动重试修改');}
      };
      const nativeChanged=(edited('model')&&d.model&&(d.model.provider!==models?.current?.provider||d.model.id!==models?.current?.id))||(edited('thinking')&&d.thinking&&d.thinking!==models?.thinkingLevel)||(edited('context')&&d.context&&d.context!==models?.context?.preset)||(edited('speed')&&d.speed&&d.speed!==models?.speed?.mode);
      if(nativeChanged&&(modelControlsLocked()||streaming||contextPending))throw Error('当前任务正在处理操作，请稍后重试');
      if(edited('model')&&d.model&&(d.model.provider!==models?.current?.provider||d.model.id!==models?.current?.id)){
        chooseModel(d.model.provider,d.model.id);
        await waitFor(()=>modelPending,()=>models?.current?.provider===d.model.provider&&models?.current?.id===d.model.id);
      }
      if(edited('thinking')&&d.thinking&&d.thinking!==models?.thinkingLevel){
        if(!models?.thinkingLevels?.includes(d.thinking))throw Error('当前模型不支持所选思考强度');
        chooseThinking(d.thinking);await waitFor(()=>thinkingPending,()=>models?.thinkingLevel===d.thinking);
      }
      if(edited('context')&&modelControl(d.engine,'contextPreset')&&d.context&&d.context!==models?.context?.preset){
        contextPending=requestId('context');if(!send({v:1,type:'set_context',requestId:contextPending,preset:d.context})){contextPending=null;throw Error('上下文设置未发送');}
        await waitFor(()=>contextPending,()=>models?.context?.preset===d.context);
      }
      if(edited('speed')&&modelControl(d.engine,'speed')&&d.speed&&d.speed!==models?.speed?.mode){if(!applySpeed(d.speed))throw Error('速度设置未发送');await waitFor(()=>speedPending,()=>models?.speed?.mode===d.speed);}
    }
    if(edited('display')&&d.user===currentUser&&d.id===activeId&&d.display!==displayMode)await chooseDisplayMode(d.display);
  }catch(error){
    if(reconcile&&valid()){
      restoreQueuedPrompt();abandonPendingSettings();contextPending=null;contextToApply=null;models=null;modelPreview=null;
      send({v:1,type:'get_models'});
    }
    toast(error.message);
  }
  finally{agentSaveBusy=false;closeAgentMenu();renderAgentSettings();refreshComposer();}
}
function restoreDisplayAnchor(){if(displayAnchor?.id===activeId){syncedView.anchor.restore(displayAnchor.anchor);displayAnchor=null;}}
function requestDisplaySync(){
  if(!activeId||!opened)return;
  clearTimeout(displayTimer);displayRequest=requestId('display');
  if(!send({v:1,type:'set_display_mode',mode:displayMode,requestId:displayRequest})){displayRequest=null;toast('显示模式已保存，连接恢复后生效');return;}
  const request=displayRequest;
  displayTimer=setTimeout(()=>{if(displayRequest===request){displayRequest=null;toast('上下文显示同步超时；可重新选择当前模式重试');}},10000);
}
function applyDisplayMode(mode) {
  if(mode===displayMode)return;
  displayAnchor=activeId?{id:activeId,anchor:syncedView.capture()}:null;
  displayMode=mode;renderDesktopReceipt();clearTimeout(previewTimer);previewTimer=null;recentConversations.clear();
  conversationRepository.setDisplayMode(mode);syncedView.clear();
  if(activeId){conversationDisplay.select(activeId);requestDisplaySync();}
  renderAgentSettings();
}
async function chooseDisplayMode(mode) {
  if(displaySaving)return;
  if(mode===displayMode){closeAgentMenu();requestDisplaySync();return;}
  const user=currentUser;displaySaving=true;closeAgentMenu();renderAgentSettings();
  try{await workspaceApi({action:'conversation_display',mode});if(currentUser===user){workspaceRequestSeq++;if(workspaceState)workspaceState.displayMode=mode;applyDisplayMode(mode);}}
  catch(error){if(currentUser===user)toast('显示设置未保存：'+error.message);}
  finally{if(currentUser===user){displaySaving=false;renderAgentSettings();}}
}
// Speed changes are scoped to this conversation and never replayed after disconnect.
function clearSpeedPending(){clearTimeout(speedTimer);speedTimer=null;speedPending=null;}
function applySpeed(mode){
  const id=requestId('speed');speedPending={id,mode};
  if(!send({v:1,type:'set_speed',requestId:id,mode})){clearSpeedPending();restoreQueuedPrompt();toast('速度设置未发送，请重新连接后再选择');return false;}
  speedTimer=setTimeout(()=>{
    if(speedPending?.id!==id)return;
    clearSpeedPending();restoreQueuedPrompt();models=null;modelPreview=null;
    toast('速度设置尚未确认，输入已保留。正在重新读取设置；不会自动重试修改。',6000);
    send({v:1,type:'get_models'});renderAgentSettings();refreshComposer();
  },15000);
  refreshComposer();return true;
}
// Current sessions can narrow the directory's advertised controls. Hosts
// predating the optional flags keep the original two built-in defaults.
function modelControl(id,key){
  const current=activeId&&id===engine?capabilities?.[key]:undefined;
  const declared=current??agentCapability(id,key,undefined);
  if(declared!==undefined)return declared===true;
  if(key==='modelSource')return id==='pi';
  if(key==='contextPreset')return id==='pi'||id==='codex';
  return key==='speed'&&id==='codex';
}
function renderModelControls(id){
  for(const [row,key] of [['source','modelSource'],['speed','speed'],['context','contextPreset']]){
    ui.agentRows[row].classList.toggle('hidden',!modelControl(id,key));
  }
}
function agentMenuState() {
  const task = currentTask();
  const agent = isSecretary() ? engine : task ? (task.engine || 'pi') : activeId ? engine : $('#task-engine').value;
  const kind = task ? (task.workspaceKind === 'chat' ? 'chat' : 'project') : $('#task-kind').value;
  const choiceLocked = Boolean(task) || !!pendingOpenId;
  const modelLocked = modelControlsLocked() || !models;
  return { task, agent, kind, choiceLocked, modelLocked };
}
function renderAgentTrigger() {
  if (!ui.agentBtn) return;
  const { task, agent, kind, choiceLocked, modelLocked } = agentMenuState();
  const existing = Boolean(task || activeId || pendingOpenId);
  const display=visibleModels(),model = display?.current?.id;
  ui.agentName.textContent = existing && !sessionHasNoModelControls() ? (model || t("agent.loadingModel",'模型加载中')) : (draftModel?.id || engineName(agent));
  $('#agent-badge').textContent=engineName(agent).slice(0,1).toUpperCase();
  const effort=existing&&model?display?.thinkingLevel:(!existing&&draftModel?draftThinking:'');
  ui.agentEffort.textContent=effort?({off:'off',none:'off',minimal:'min',low:'low',medium:'med',high:'hig',xhigh:'xhi',max:'max',ultra:'ult',persistent:'per'}[effort]||Array.from(effort).slice(0,3).join('')):'';
  ui.agentEffort.classList.toggle('hidden',!effort);
  ui.agentEffort.title=effort?t('agent.effort','思考强度：{effort}',{effort}):'';
  for (const icon of ui.agentBtn.querySelectorAll('svg')) icon.classList.toggle('hidden', existing);
  ui.agentBtn.setAttribute('aria-label', `Agent 设置：${engineName(agent)}${existing && model ? `，模型 ${model}` : ''}${effort?`，思考强度 ${effort}`:''}`);
  ui.agentBtn.title = [`Agent：${engineName(agent)}`, kind === 'chat' ? 'Chat' : 'Work', display?.current ? `模型 ${display.current.provider}/${display.current.id}` : '', display?.thinkingLevel ? `思考 ${display.thinkingLevel}` : '', !models&&modelPreview?'上次确认的设置，正在同步':''].filter(Boolean).join(' · ');
  ui.agentBtn.disabled = takeoverBusy() || !connected || (!currentUser && choiceLocked && modelLocked && !canTakeover());
  renderModelControls(agent);
}
function renderAgentSettings() {
  if (!ui.agentBtn) return;
  const { task, agent, kind, choiceLocked, modelLocked } = agentMenuState();
  ui.agentValues.engine.textContent = engineName(agent);
  ui.agentValues.kind.textContent = kind === 'chat' ? 'Chat' : FORGE_NAMES[taskSource()];
  // A legacy task (open without a workspace record) keeps its Agent; only its directory type is chosen.
  ui.agentRows.engine.disabled = isSecretary() ? !canSwitchBrain() : activeId ? !canTakeover() : choiceLocked;
  ui.agentRows.kind.disabled = choiceLocked;
  const current = selectedModelInfo();
  const display=visibleModels();
  if(!models){ui.model.replaceChildren();ui.thinking.replaceChildren();}
  const source = display?.current?.source || current?.source || 'native';
  ui.agentValues.source.textContent = display ? sourceLabel(source) : '—';
  ui.agentValues.model.textContent = display?.current ? display.current.id : '—';
  ui.agentValues.model.title = display?.current ? `${display.current.provider}/${display.current.id}` : '';
  const levels = models?.thinkingLevels || [];
  ui.agentRows.thinking.classList.toggle('hidden', sessionHasNoThinkingControls()||(levels.length === 0&&!display?.thinkingLevel));
  ui.agentValues.thinking.textContent = thinkingLabel(display?.thinkingLevel || levels[0] || '—');
  for (const row of ['source', 'model', 'thinking']) ui.agentRows[row].disabled = modelLocked;
  renderModelControls(agent);
  ui.agentRows.context.disabled=takeoverBusy()||streaming||compacting||Boolean(contextPending)||Boolean(speedPending)||!models?.context;
  ui.agentValues.context.textContent=(activeId?display?.context?.preset:draftContextPreset)==='maximum'?'500K':'272k';
  ui.agentRows.speed.disabled=modelLocked||streaming||compacting||Boolean(contextPending)||Boolean(activeId&&!models?.speed);
  ui.agentValues.speed.textContent=(activeId?display?.speed?.mode:draftSpeed)==='fast'?'1.5x':'1x';
  const note = sessionHasNoModelControls() ? '当前会话不支持在网页调整模型。'
    : isSecretary() ? '选择为 MISHU 答复的 Agent 和模型。'
    : !models && !opened && !choiceLocked ? (agent === 'claude' ? 'Claude Code 使用 CLI 自己的模型设置。' : '模型在任务创建后可选。')
    : task && !pendingOpenId ? (task.workspaceKind==='project'&&['pi','codex'].includes(task.engine||'pi')?'来源固定；Pi／Codex 可通过交接切换。':'此任务的 Agent 和来源固定。') : '';
  ui.agentNote.textContent = note;
  ui.agentNote.classList.toggle('hidden', !note);
  if (display) ui.agentBtn.dataset.state = `${source} · ${display.current ? display.current.id : 'no model'} · ${display.thinkingLevel || 'default'}`;
  else delete ui.agentBtn.dataset.state;
  renderAgentTrigger();
  ui.agentValues.display.textContent=displayMode==='detailed'?t("agent.displayDetailed",'详细'):t("agent.displayCompact",'精简');
  ui.agentRows.display.disabled=displaySaving||!currentUser||Boolean(agentDraft&&activeId&&agentDraft.engine!==agent);
  renderAgentDraft();
  for (const pane of ['source', 'model', 'thinking', 'context', 'speed', 'display']) renderAgentPane(pane);
}
// 任务详情 (scroll button): VM, path, copy path and local compaction.
function closeTaskDetails() {
  ui.taskDetails?.classList.add('hidden');
  ui.taskDetailsBtn?.setAttribute('aria-expanded', 'false');
}
function toggleTaskDetails() {
  const open = ui.taskDetails.classList.contains('hidden');
  closeAgentMenu();
  closeBrandMenu();
  if (!open) { closeTaskDetails(); return; }
  renderProjectContext();
  ui.taskDetails.classList.remove('hidden');
  ui.taskDetailsBtn.setAttribute('aria-expanded', 'true');
}
function openSidebar() {
  if (isMobileSidebar()) ui.app.classList.add('side-open');
  ui.app.classList.remove('side-collapsed');
}
function collapseSidebar() {
  if (isMobileSidebar()) ui.app.classList.remove('side-open');
  else ui.app.classList.add('side-collapsed');
}

// ---------- modal ----------
function askModal({ title, text, input, okLabel = t("common.confirm",'确定'), danger = false }) {
  return new Promise((resolve) => {
    ui.modalTitle.textContent = title;
    ui.modalText.textContent = text || '';
    ui.modalText.classList.toggle('hidden', !text);
    ui.modalInput.classList.toggle('hidden', input === undefined);
    ui.modalOk.textContent = okLabel;
    ui.modalOk.classList.toggle('danger', danger);
    if (input !== undefined) ui.modalInput.value = input;
    dialogs.show(ui.modal,()=>done(null),input!==undefined?ui.modalInput:ui.modalOk);
    const done = (value) => {
      dialogs.hide(ui.modal);
      ui.modalOk.onclick = ui.modalCancel.onclick = null;
      ui.modalInput.onkeydown = null;
      resolve(value);
    };
    ui.modalOk.onclick = () => done(input !== undefined ? ui.modalInput.value.trim() : true);
    ui.modalCancel.onclick = () => done(null);
    ui.modalInput.onkeydown = (e) => { if (e.isComposing || e.keyCode===229) return; if (e.key === 'Enter') { e.preventDefault(); ui.modalOk.click(); } if (e.key === 'Escape') done(null); };
    setTimeout(() => (input !== undefined ? ui.modalInput : ui.modalOk).focus(), 0);
  });
}

// ---------- thread rendering ----------
let recentContent;
function resetThread({preserveQueue=false}={}) {
  retainedStream=null;
  recentContent?.close();recentContent=undefined;
  lastUserText='';
  viewScheduler.setView(currentRenderView());
  pendingAssistantRenders.clear();pendingToolFills.clear();
  previewVisible=false;visiblePreviewFingerprint=undefined;historyPrefix=[];historyTruncated=false;
  if(!preserveQueue)queueControls.reset();
  ui.thread.innerHTML = '';
  nativeItems.clear();nativeCursor=0;
  entries = [];
  currentAssistant = undefined;
  currentActivity = undefined;
  activityCount = 0;
  openTools.clear();
  lastTool = undefined;
  thinkingNode = undefined;
  uploadLog = [];
}

function taskSource() {
  const task=currentTask();
  if((task?.workspaceKind || $('#task-kind').value)==='chat')return 'chat';
  const project=workspaceState?.projects.find(p=>p.id===(task?.projectId || ui.projectSelect.value));
  return project ? projectForge(project) : draftProjectForge;
}
function chooseTaskSource(source) {
  if(currentTask() || pendingOpenId || (source!=='chat' && !forgeCapabilities()[source]))return;
  taskSelectionEpoch++;closeMishuPanels();closeAgentMenu();closeGitHubPicker();
  const project=workspaceState?.projects.find(p=>p.id===ui.projectSelect.value);
  if(source==='chat' || (project && projectForge(project)!==source)){
    ui.projectSelect.value='';ui.projectSelect.dispatchEvent(new Event('change'));
  }
  if(source!=='chat')draftProjectForge=source;
  const kind=$('#task-kind'),next=source==='chat'?'chat':'project';
  if(kind.value!==next){kind.value=next;kind.dispatchEvent(new Event('change'));}
  renderProjectContext();renderAgentSettings();
  if(source==='chat')ui.prompt.focus();else void openGitHubPicker(source);
}
function refreshHeroChoices() {
  for(const button of document.querySelectorAll('#hero [data-task-source]')){
    const source=button.dataset.taskSource,available=source==='chat' || forgeCapabilities()[source];
    button.disabled=Boolean(activeId || pendingOpenId) || !available;
    button.title=available?'':`当前账号的 ${FORGE_NAMES[source]} 仓库授权尚未配置，请联系管理员`;
  }
}
const CHIPS = ['列出当前目录的文件', '解释这个仓库的结构', '写一个 Python 脚本统计文件行数'];
function renderHero() {
  if($('#hero'))return;
  const hero = activeId ? el('div','hero') : welcomeHeading(ui.userName.textContent);
  hero.id='hero';
  if(activeId)hero.append(el('h1','',t('chat.welcomeHelp','有什么可以帮你？')),el('div','chips'));
  const chips = hero.querySelector('.chips');
  if(!activeId){
    for(const [source,label] of [['chat',t('chat.newChat','新建一个聊天（Chat）')],['gitea',t('chat.newWorkGitea','开启一项任务（Gitea）')],['github',t('chat.newWorkGithub','开启一项任务（GitHub）')]]){
      const chip=el('button','chip');chip.type='button';chip.dataset.taskSource=source;
      const compact=source==='chat'?'Chat':FORGE_NAMES[source];
      const at=label.indexOf(compact);
      if(at<0)chip.textContent=label;
      else chip.append(el('span','source-context',label.slice(0,at)),compact,el('span','source-context',label.slice(at+compact.length)));
      chip.addEventListener('click',()=>chooseTaskSource(source));chips.appendChild(chip);
    }
  } else for (const text of CHIPS) {
    const labels={ [CHIPS[0]]:t('chat.chipList',CHIPS[0]), [CHIPS[1]]:t('chat.chipExplain',CHIPS[1]), [CHIPS[2]]:t('chat.chipPython',CHIPS[2]) };
    const chip = el('button', 'chip', labels[text] || text);
    chip.type = 'button';
    chip.addEventListener('click', () => { if(!ui.prompt.value.includes(text)){ui.prompt.value+=(ui.prompt.value?'\n\n':'')+text;ui.prompt.dispatchEvent(new Event('input',{bubbles:true}));}ui.prompt.focus(); });
    chips.appendChild(chip);
  }
  ui.thread.appendChild(hero);refreshHeroChoices();
}
const removeHero = () => { const hero = $('#hero'); if (hero) hero.remove(); };

function appendNode(node) {
  if(historyBatch){historyBatch.appendChild(node);return;}
  removeHero();
  const stick = nearBottom();
  ui.thread.appendChild(node);
  if (stick) scrollToEnd();
}

function pushUser(text, images, imageCount, files) {
  const entry = { k: 'user', text, images, imageCount, files };
  entry.node = userBubble(entry);
  entries.push(entry);
  appendNode(entry.node);
  bindUserImagePreviews(entry.node);
  if(currentActivity){updateActivity(currentActivity,activityCount,false);if(preferences.collapse)currentActivity.open=false;}
  currentActivity = undefined;
  return entry;
}
function speechAssistantNode(item){const node=assistantNode(item,{done:true});queueMicrotask(()=>{completionSpeech?.project([{...item,k:'assistant',node}]);refreshToolDownloadLinks();});return node;}
function pushAssistant(text,projection={}) {
  const entry = {...projection,k: 'assistant', text: text || '' };
  entry.node = assistantNode(entry,{done:Boolean(historyBatch)});
  entries.push(entry);
  appendNode(entry.node);
  // Once text arrives, the tool group for this run is closed visually.
  if(currentActivity){updateActivity(currentActivity,activityCount,false);if(preferences.collapse)currentActivity.open=false;}
  currentActivity = undefined;
  return entry;
}
function pushNote(text, failure) {
  const entry = { k: 'note', text, failure };
  entry.node = noteNode(entry);
  entries.push(entry);
  appendNode(entry.node);
  return entry;
}
function pushTool(tool) {
  const entry = { k: 'tool', ...tool };
  entry.node = toolCard(entry);
  entries.push(entry);
  if (!currentActivity) {
    currentActivity = activityGroup();
    if(!preferences.collapse)currentActivity.open=true;
    activityCount = 0;
    appendNode(currentActivity);
  }
  activityCount += 1;
  currentActivity.querySelector('.activity-body').appendChild(entry.node);
  updateActivity(currentActivity, activityCount, !tool.done);
  addToolDownloadLink(entry);
  if (!historyBatch && nearBottom()) scrollToEnd();
  return entry;
}
const pendingAssistantRenders = new Set();
let renderEntitySequence=0;
function scheduleEntryRender(entry,tool=false,done=false){
  if(!entry)return;
  if(entry.contentTruncated||entry.contentDigest){
    recentContent?.finish(entry.node);
    entry.contentTruncated=false;
    delete entry.contentToken;delete entry.contentDigest;
  }
  entry.renderId ||= `view-${++renderEntitySequence}`;
  entry.renderRevision=(entry.renderRevision||0)+1;
  const view=currentRenderView();
  viewScheduler.schedule({...view,entityId:entry.renderId,entityRevision:entry.renderRevision,run:()=>{
    if(!entry.node.isConnected)return;
    const stick=nearBottom();
    if(tool)fillToolCard(entry.node,entry);else {if(done)setAnswerDeliveryKey(entry.node,entry);updateAssistant(entry.node,entry.text,{done});}
    if(done)completionSpeech?.project(entries);
    if(stick)scrollToEnd();
    maybeReadCompletion();
  }});
}
function scheduleAssistantRender(){scheduleEntryRender(currentAssistant);}
function showThinking(show) {
  if (show && !thinkingNode) {
    thinkingNode = el('div', 'thinking');
    thinkingNode.append(runningCat(document),el('span','',t("chat.thinking",'Agent 正在思考…')));
    appendNode(thinkingNode);
  } else if (!show && thinkingNode) {
    thinkingNode.remove();
    thinkingNode = undefined;
  }
}


function historyDisplayEntry(item) {
  if(item.kind!=='tool')return item;
  // Authoritative evidence is display-only. The disposable cache uses name/result below.
  return {kind:'tool',failure:Boolean(item.isError),text:[item.isError?'错误':null,item.name,item.result,
    item.args?JSON.stringify(item.args,null,2):null,item.diff].filter(Boolean).join('\n')};
}

function rememberHistoryUploads(files){
  if(!files.length)return;
  const known=new Set(uploadLog.map(file=>file.path));
  for(const {name,path,size,sizeText} of files){
    if(known.has(path))continue;
    known.add(path);
    uploadLog.push({name,path,size,sizeText});
  }
}

function attachRecentEntry(entry,item,older=false) {
  if(!item.contentToken||!recentContent)return;
  const original=entry.node,revision=entry.renderRevision;
  entry.contentTruncated=true;
  recentContent.attach(original,item,(full,auto)=>{
    const stick=auto&&!older&&nearBottom();
    const before=original.getBoundingClientRect();
    const above=before.bottom<=ui.scroller.getBoundingClientRect().top;
    entry.contentTruncated=false;
    delete entry.contentToken;
    if(item.kind==='assistant'){
      entry.text=full.text;
      updateAssistant(original,full.text,{done:true});
      bindWorkspaceArtifacts([original]);
      completionSpeech?.project([entry]);
    }else if(item.kind==='user'){
      const {text,files}=splitUploadedFilesText(full.text);
      Object.assign(entry,{text,files,imageCount:full.imageCount});
      entry.node=userBubble(entry);
      original.replaceWith(entry.node);
      refreshToolDownloadLinks(entry);
      if(!older&&files.length){rememberHistoryUploads(files);renderUploadLogCard();}
      if(!older&&entries.findLast(e=>e.k==='user')===entry){
        lastUserText=text;addRegenerateButton();
      }
    }else if(item.kind==='tool'){
      Object.assign(entry,{args:full.args,result:full.result||'',details:full.diff?{patch:full.diff}:undefined,done:true,error:!!full.isError});
      fillToolCard(original,entry);
      refreshToolDownloadLinks(entry);
    }else{
      entry.text=full.text||'';
      entry.node=noteNode(entry);original.replaceWith(entry.node);
    }
    if(stick)scrollToEnd();
    else if(above)ui.scroller.scrollTop+=entry.node.getBoundingClientRect().height-before.height;
  },()=>entry.node===original&&entry.renderRevision===revision);
}

function renderOlderEntry(item){
  const entry={...item,k:item.kind,contentTruncated:Boolean(item.contentToken)};
  entry.node=item.kind==='user'?userBubble(entry):item.kind==='assistant'?speechAssistantNode(entry):
    item.kind==='tool'?toolCard({...item,done:true}):noteNode(item);
  attachRecentEntry(entry,item,true);
  return entry.node;
}

function renderHistory(frame) {
  resetThread({preserveQueue:frame.displayRefresh===true});
  historyBatch=document.createDocumentFragment();
  const source=frame.entries||[];
  const pageId=activeId,pageUser=currentUser,pageSelection=taskSelectionEpoch,pageMode=displayMode;
  const pageCurrent=()=>activeId===pageId&&currentUser===pageUser&&taskSelectionEpoch===pageSelection&&displayMode===pageMode;
  if(frame.recentPage){
    recentContent=createRecentContent({id:pageId,isCurrent:pageCurrent});
    historyBatch.append(recentHistoryPanel({id:pageId,cursor:frame.recentPage.olderCursor,mode:pageMode,isCurrent:pageCurrent,renderEntry:renderOlderEntry,releaseEntry:recentContent.finish,signal:recentContent.signal,userScope:pageUser}));
  }
  lastUserText='';
  for(let index=source.length-1;index>=0;index--)if(source[index].kind==='user'){lastUserText=source[index].contentToken?'':splitUploadedFilesText(source[index].text||'').text;break;}
  historyPrefix=source.slice(0,-40).map(item=>({k:item.kind,text:item.text,name:item.name,result:item.result}));
  historyTruncated=Boolean(frame.truncated);
  if(historyPrefix.length){
    const older=el('details','history-older'),summary=el('summary','',t('chat.olderRecords','更早的 {count} 条记录',{count:historyPrefix.length})),body=el('div');
    older.append(summary,body);historyBatch.append(older);
    older.addEventListener('toggle',()=>{
      if(older.open&&!body.childNodes.length)renderConversationPreview(body,{entries:source.slice(0,-40).map(historyDisplayEntry)},{cached:false});
    });
  }
  try {
  if (frame.truncated&&!frame.recentPage) pushNote('更早的记录仍保存在 User VM 中，这里只显示最近的部分。');
  const latest=boundedTranscriptWindow(source);
  const visibleSource=source.slice(latest.startIndex);
  const viewCost=item=>new TextEncoder().encode(String(item.kind==='tool'?item.result||'':item.text||'').slice(0,8192)).byteLength;
  let visibleBytes=visibleSource.reduce((sum,item)=>sum+Math.min(8192,viewCost(item)),0);
  while(visibleSource.length>1&&visibleBytes>65536)visibleBytes-=Math.min(8192,viewCost(visibleSource.shift()));
  let visibleBudget=65536;
  for (const item of visibleSource) {
    const beforeCount=entries.length;
    const length=Math.min(8192,String(item.kind==='tool'?item.result||'':item.text||'').length);
    if(length>visibleBudget)break;visibleBudget-=length;
    if (item.kind === 'user') {
      // A preview may end in the middle of an upload path.
      const parsed = item.contentToken?{text:item.text||'',files:[]}:splitUploadedFilesText(item.text || '');
      pushUser(parsed.text, undefined, item.imageCount, parsed.files);
      rememberHistoryUploads(parsed.files);
      lastUserText = item.contentToken?'':parsed.text || lastUserText;
    }
    else if (item.kind === 'assistant') nativeItems.set(item.id,pushAssistant(item.text || '',item));
    else if (item.kind === 'tool') nativeItems.set(item.id,pushTool({ name: item.name, args: item.args, result: item.result || '', done: true, error: Boolean(item.isError), details: item.diff ? { patch: item.diff } : undefined }));
    else if (item.kind === 'note') pushNote(item.text || '');
    if(frame.recentPage&&entries.length>beforeCount)attachRecentEntry(entries.at(-1),item);
  }
  // History groups are finished work: collapse them.
  for (const group of historyBatch.querySelectorAll('.activity')) { group.open = !preferences.collapse; group.classList.remove('running'); }
  } finally {
    ui.thread.appendChild(historyBatch);historyBatch=null;
  }
  currentActivity = undefined;
  if (uploadLog.length) renderUploadLogCard();
  if (entries.length === 0&&!frame.recentPage?.olderCursor) renderHero();
  if (streaming) showThinking(true);
  completionSpeech?.project(entries);
  scrollToEnd();
  addRegenerateButton();
}

function addRegenerateButton() {
  ui.thread.querySelectorAll('.msg-tool.regen').forEach((b) => b.remove());
  const last = [...entries].reverse().find((e) => e.k === 'assistant');
  if (!last || !lastUserText || streaming) return;
  const tools = last.node.querySelector('.msg-tools');
  if (!tools) return;
  const regen = el('button', 'msg-tool regen', t("chat.regenerate",'重新生成'));
  regen.type = 'button';
  regen.title = t("chat.regenerateTitle",'用同一条消息再问一次');
  regen.addEventListener('click', () => { if (!streaming && opened) submitPrompt(lastUserText, []); });
  tools.appendChild(regen);
}

// ---------- sidebar ----------
function startCompletionReadRun(replayed){
  const session=sessions.find(s=>s.id===activeId);
  liveCompletionStart=replayed?completionProof:session?.completionId||completionKey(session);
  completionProof=null;liveCompletionSettled=false;
}
function maybeReadCompletion(){
  if(!connected||!opened||streaming||!historyReady||document.visibilityState!=='visible'||!nearBottom())return;
  const session=sessions.find(s=>s.id===activeId),key=completionKey(session);
  if(!key||!completionReads.unread(session))return;
  if(!conversationDisplay.indexed&&receivedEventCursor<openedEventCursor&&completionProof!==key)return;
  let proof=completionProof;
  const shownReply=entries.findLast(item=>item.k==='assistant');
  if(shownReply?.node.dataset.speechCompletionId&&!completionSpeech?.summaryProof(shownReply,key))return;
  if(conversationDisplay.indexed){
    const state=completionIndexState;
    if(!state||state.conversationId!==activeId||state.status!=='current'||state.sourceFreshness!=='current'||state.runState!=='settled'||syncedView.readingOlder)return;
    if(session.completedAt && !((typeof state.lastSourceCheckAt==='number'?state.lastSourceCheckAt:Date.parse(state.lastSourceCheckAt))>=Date.parse(session.completedAt)))return;
    if(!state.entries?.length||!state.entries.every(item=>{const rendered=syncedView.nodes.get(item.id);return rendered?.node.isConnected&&rendered.revision===String(item.entityRevision??state.appliedRevision??state.baseRevision??'0');}))return;
    const reply=state.entries.findLast(item=>item.kind==='assistant'),renderedReply=reply&&syncedView.nodes.get(reply.id);
    if(renderedReply?.node.dataset.speechCompletionId&&!completionSpeech?.summaryProof(renderedReply,key))return;
    if(reply?.contentTruncated && !completionSpeech?.summaryProof(renderedReply,key) && (renderedReply.displayedContentEnd??((reply.contentOffset||0)+(renderedReply.text?.length||0)))<reply.contentLength)return;
    proof=key;
  }else if(liveCompletionSettled && key!==liveCompletionStart){
    // A fence follows pending native message renders, including fair-scheduler
    // turns. Switching or a new run invalidates it through the view generation.
    const acknowledge=()=>{
      if(!liveCompletionSettled||completionKey(sessions.find(s=>s.id===activeId))!==key)return;
      if(viewScheduler.pendingCount)return acknowledge;
      completionProof=key;liveCompletionSettled=false;maybeReadCompletion();
    };
    viewScheduler.schedule({...currentRenderView(),entityId:'completion-read',entityRevision:key,priority:3,run:acknowledge});
    return;
  }
  if(completionReads.read(session,proof)){renderSessionList();syncCompletionReads();}
}
function syncCompletionReads(){void completionReads.sync(sessions,reads=>workspaceApi({action:'completion_read',reads})).catch(()=>{});}
function sessionTitle(session) {
  if (mishuSecretaryId && session?.id === mishuSecretaryId) return 'MISHU';
  const raw = (session && (session.name || session.preview)) || '';
  // The preview is the first prompt as sent; drop the attachment listing we append.
  const cut = raw.indexOf('[已上传到工作目录的文件]');
  return (cut > 0 ? raw.slice(0, cut).trim() : raw) || '新对话';
}
const sidebarInteraction=createSidebarInteraction(ui.sessionList);
const sidebarOrder=createSidebarOrder();
function sessionDisplayTitle(session){
  const raw=(session && (session.name || session.preview)) || '';
  return !raw.trim() && !(mishuSecretaryId && session?.id === mishuSecretaryId) ? t('chat.new','新对话') : sessionTitle(session);
}
function groupDisplay(label){
  switch(label){
    case "需要你": return t("chat.groupNeeds",label);
    case "本机终端会话": return t("chat.groupTerminal",label);
    case "今天": return t("chat.groupToday",label);
    case "昨天": return t("chat.groupYesterday",label);
    case "最近 7 天": return t("chat.groupWeek",label);
    case "最近 30 天": return t("chat.groupMonth",label);
    case "更早": return t("chat.groupEarlier",label);
    case '运行中': return t('common.running',label);
    default: return label;
  }
}
function renderSessionList() { sidebarInteraction.render(renderSessionListNow); }
function renderSessionListNow() {
  const focused=document.activeElement;
  const row=focused?.closest('.session-item'),group=focused?.closest('[data-sidebar-project]');
  const focusId=row?.dataset.sessionId,focusGroup=group?.dataset.sidebarProject,more=focused?.classList.contains('more');
  renderSessionListContent();
  if(focused?.isConnected || !ui.sessionList.contains(focused) && !focusId && !focusGroup)return;
  const target=focusId?[...ui.sessionList.querySelectorAll('.session-item')].find(node=>node.dataset.sessionId===focusId):[...ui.sessionList.querySelectorAll('[data-sidebar-project]')].find(node=>node.dataset.sidebarProject===focusGroup)?.querySelector('.project-group-toggle');
  (more?target?.querySelector('.more'):target)?.focus({preventScroll:true});
}
// A start event for the open conversation can precede the next sessions list.
// Only use workspace runState for rows the live list hasn't supplied yet.
function sessionRows() {
  const rows = new Map(sessions.map(session=>[session.id,session]));
  for(const task of workspaceState?.conversations ?? []){
    if(rows.has(task.id))continue;
    const preview=task.creationState==='failed'?'创建失败 · 点击重试':task.creationState==='creating'?'创建中 · 点击恢复':task.workspaceKind==='chat'?'Chat 任务':'Work 任务';
    rows.set(task.id,{id:task.id,preview,updatedAt:task.createdAt,running:task.runState==='running'});
  }
  if(activeId && streaming && rows.has(activeId)){
    rows.set(activeId,{...rows.get(activeId),running:true});
  }
  return [...rows.values()];
}
function renderSessionListContent() {
  if(sidebarDragId)return;
  const grouped=workspaceState?.sidebar?.showGroups!==false;
  $('#show-groups').setAttribute('aria-checked',String(grouped));
  $('#show-groups').disabled=!workspaceState || sidebarSaving;
  $('#create-sidebar-group').disabled=!workspaceState || sidebarSaving;
  const groups=sidebarGroups(workspaceState?.projects,workspaceState?.sidebar);
  ui.sessionList.innerHTML = '';
  renderSearchResults();
  let known = sessionRows();
  if (activeId && !known.some((s) => s.id === activeId)) known.unshift({ id: activeId, preview: '', running: streaming, messageCount: 0, updatedAt: new Date().toISOString() });
  if(workspaceState) {
    known=known.filter(s=> {const c=workspaceState.conversations.find(c=>c.id===s.id);return Boolean(c?.archived || workspaceState.legacyArchived?.includes(s.id))===showArchived;});
  }
  // Workspace creation survives native session replacement, resume and refresh.
  const tasksById=new Map((workspaceState?.conversations||[]).map(task=>[task.id,task]));
  known=known.map(session=>{const task=tasksById.get(session.id);return {...session,createdAt:task?.createdAt||session.createdAt,lastActivityAt:task?.lastActivityAt||session.lastActivityAt};});
  known=sidebarOrder.snapshot(known);
  const groupNames=new Map(groups.map(group=>[group.id,group.name]));
  known=workbench.filterSessions(known,showArchived,row=>completionReads.unread(row),sessionDisplayTitle,row=>{
    const assignments=workspaceState?.sidebar?.assignments;
    return groupNames.get(assignments&&Object.hasOwn(assignments,row.id)?assignments[row.id]:tasksById.get(row.id)?.projectId);
  });
  if (!known.length) {
    ui.sessionList.appendChild(el('li', 'empty-list', showArchived?t("chat.noArchived",'归档为空'):t("chat.noMatches",'没有符合条件的对话')));
    return;
  }

  if(!showArchived){
    const manualPins=workspaceState?.sidebar?.pinned||[];
    const pins=mishuSecretaryId ? [mishuSecretaryId,...manualPins.filter(id=>id!==mishuSecretaryId)] : manualPins;
    const byId=new Map(known.map(session=>[session.id,session]));
    const pinned=pins.map(id=>byId.get(id)).filter(Boolean);
    if(pinned.length){
      const section=el('li','pinned-conversations');section.dataset.sidebarPinned='';
      section.append(el('div','side-label',t("chat.pinned",'置顶')));const list=el('ul','project-group-list');
      for(const session of pinned)list.append(sessionRow(session));section.append(list);ui.sessionList.append(section);
      const ids=new Set(pins);known=known.filter(session=>!ids.has(session.id));
    }
  }
  if (!workspaceState || !grouped) { appendSessionGroups(ui.sessionList,known,{byActivity:true}); return; }
  const assigned=new Map(groups.map(p=>[p.id,[]]));
  const ungrouped=[];
  for(const session of known){
    const task=workspaceState.conversations.find(c=>c.id===session.id);
    const overrides=workspaceState.sidebar?.assignments;
    const projectId=overrides && Object.hasOwn(overrides,session.id) ? overrides[session.id] : task?.projectId;
    (assigned.get(projectId) || ungrouped).push(session);
  }
  if(groups.some(project=>assigned.get(project.id).length)){
    const label=el('li','side-label group-label',t("chat.groups",'分组'));
    const create=el('button','icon-btn','＋');create.type='button';create.title=t("chat.createGroup",'新建分组');create.setAttribute('aria-label',create.title);
    create.disabled=$('#create-sidebar-group').disabled;create.onclick=()=>$('#create-sidebar-group').click();
    label.append(create);ui.sessionList.append(label);
  }
  for(const project of groups){
    const items=assigned.get(project.id);
    if(!items.length)continue;
    const group=el('li','project-group');group.dataset.sidebarProject=project.id;
    const folded=workspaceState.sidebar?.collapsed?.includes(project.id) || false;
    const button=el('button','project-group-toggle');button.type='button';
    button.setAttribute('aria-expanded',String(!folded));button.title=project.repoUrl || project.name;
    const folder=document.createElementNS('http://www.w3.org/2000/svg','svg');folder.setAttribute('viewBox','0 0 24 24');folder.setAttribute('class','project-folder');folder.setAttribute('aria-hidden','true');folder.innerHTML='<path d="M3 7V4h6l3 3h9v13H3Z"/><path d="M3 10h18"/>';
    button.append(el('span','project-chevron',folded?'▸':'▾'),folder,el('span','project-group-name',project.name),el('span','project-group-count',String(items.length)));
    const attention=items.filter(s=>attentionOf(s)==='waiting'||attentionOf(s)==='finished').length;
    const running=items.filter(s=>attentionOf(s)==='running').length;
    if(attention)button.append(el('span','project-group-status',attention+' 待查看'));
    else if(running){
      const status=el('span','project-group-status',running+' 运行中');
      if(folded)status.prepend(runningCat(document));
      button.append(status);
    }
    button.addEventListener('click',()=>saveSidebar({action:'sidebar_collapse',projectId:project.id,collapsed:!folded}));
    const list=el('ul','project-group-list');list.hidden=folded;list.setAttribute('aria-label',project.name+' 对话');
    for(const session of orderRecentSessions(items))list.append(sessionRow(session));
    const header=el('div','project-group-header');
    const more=el('button','project-group-more','⋯');more.type='button';more.title=t("chat.groupActions",'分组操作');more.setAttribute('aria-label',project.name+t("chat.groupActions",'分组操作'));
    more.addEventListener('click',event=>{event.stopPropagation();openGroupMenu(project,more);});
    header.append(button,more);group.append(header,list);sidebarDropTarget(group,project.id);ui.sessionList.append(group);
  }
  const outside=el('li','ungrouped-conversations');outside.dataset.sidebarUngrouped='';
  outside.append(el('div','side-label',t("chat.ungrouped",'未分组')));
  const list=el('ul','project-group-list');appendSessionGroups(list,ungrouped,{byActivity:true});
  if(!ungrouped.length)list.append(el('li','sidebar-drop-hint',t("chat.groupDrop",'拖到这里移出分组')));
  outside.append(list);sidebarDropTarget(outside,null);ui.sessionList.append(outside);
}
function appendSessionGroups(parent,list,options){
  for(const group of sessionGroups(list,options)){
    const label=el('li','side-label'+(group.label==='需要你'?' attention':''),groupDisplay(group.label));
    parent.append(label);for(const session of group.sessions)parent.append(sessionRow(session));
  }
}
// Native drag payloads are accepted only when this page started the drag.
let sidebarDragId=null,sidebarSaving=false;
function sidebarDropTarget(node,projectId){
  const accept=event=>{if(!sidebarDragId || sidebarSaving)return;event.preventDefault();event.dataTransfer.dropEffect='move';node.classList.add('drop-target');};
  node.addEventListener('dragenter',accept);
  node.addEventListener('dragover',accept);
  node.addEventListener('dragleave',event=>{if(!node.contains(event.relatedTarget))node.classList.remove('drop-target');});
  node.addEventListener('drop',event=>{
    event.preventDefault();event.stopPropagation();node.classList.remove('drop-target');
    const id=sidebarDragId;sidebarDragId=null;
    if(id && !sidebarSaving)void saveSidebar({action:'sidebar_move',id,projectId});
  });
}
async function saveSidebar(change){
  if(sidebarSaving)return;sidebarSaving=true;const user=currentUser;
  try{
    const sidebar=await workspaceApi(change);
    if(user!==currentUser)return;
    ++workspaceRequestSeq;
    if(workspaceState)workspaceState.sidebar=sidebar;
    return sidebar;
  }catch(error){if(user===currentUser)toast(error.message);}
  finally{sidebarSaving=false;renderSessionList();}
}
async function createSidebarGroup(){
  if(!workspaceState||sidebarSaving)return;
  const user=currentUser;closeBrandMenu();closeMenu();
  const name=await askModal({title:t("chat.createGroup",'新建分组'),text:'输入分组名称（最多 64 个字符）。分组仅用于整理对话，不会创建仓库。',input:'',okLabel:t("common.create",'创建')});
  if(name===null||user!==currentUser)return;
  if(await saveSidebar({action:'sidebar_group_create',name}))toast(t("chat.groupCreated",'分组已创建，可从对话菜单移入对话'));
}
function openGroupMenu(group,anchor){
  closeMenu();sidebarInteraction.menu(true);
  menuNode=el('div','popmenu');menuNode.setAttribute('role','menu');
  const count=sidebarGroupMembers(group.id,workspaceState?.conversations,workspaceState?.sidebar,workspaceState?.deletedIds).size;
  const remove=el('button','popitem danger',t("chat.deleteGroup",'删除分组'));remove.type='button';remove.dataset.deleteSidebarGroup=group.id;
  remove.disabled=sidebarSaving||count>0;remove.title=count?'分组内还有对话（含已归档），请先移出':'仅删除侧栏分组，保留项目和文件';
  remove.addEventListener('click',async()=>{closeMenu();if(await saveSidebar({action:'sidebar_group_delete',groupId:group.id}))toast(t("chat.groupDeleted",'分组已删除'));});
  menuNode.append(remove);document.body.append(menuNode);const rect=anchor.getBoundingClientRect();
  menuNode.style.top=Math.max(8,Math.min(rect.bottom+4,window.innerHeight-menuNode.offsetHeight-8))+'px';
  menuNode.style.left=Math.max(8,Math.min(rect.left,window.innerWidth-menuNode.offsetWidth-8))+'px';
}

function smallRunningCat(){const cat=runningCat(document);cat.classList.add('sidebar-running-cat');return cat;}
function smallFinishedCoffee(){
  const label='已完成，待查看';
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 28 20');svg.setAttribute('class','finished-coffee');
  svg.setAttribute('role','img');svg.setAttribute('aria-label',label);
  svg.setAttribute('focusable','false');svg.setAttribute('shape-rendering','crispEdges');
  // Fixed pixel geometry: steam, cup, handle and saucer.
  svg.innerHTML='<title>'+label+'</title><path d="M8 1h2v3H8zm6 0h2v3h-2zM5 6h16v2h4v7h-6v2H7v-2H5zm2 2v5h2v2h8v-2h2V8zm14 2v3h2v-3zM4 18h20v2H4z" fill-rule="evenodd"/>';
  return svg;
}
function sessionRow(session) {
  const attention = attentionOf(session);
  const terminal = isTerminalSession(session);
  const item = el('li', 'session-item' + (session.id === activeId ? ' active' : '') + (attention ? ' ' + attention : '') + (terminal ? ' terminal' : ''));
  item.dataset.sessionId=session.id;
  if (session.id === mishuSecretaryId) item.append(mishuSecretaryIcon());
  else if (mishuSelectedIds.has(session.id)) item.append(mishuEyeIcon(mishuWatchedIds.has(session.id)));
  const failed=!attention&&['interrupted','failed'].includes(session.runStatus);
  if(failed)item.classList.add('failed');
  if(workspaceState){
    item.draggable=true;
    item.addEventListener('dragstart',event=>{if(sidebarSaving){event.preventDefault();return;}sidebarDragId=session.id;event.dataTransfer.effectAllowed='move';event.dataTransfer.setData('text/plain',session.id);});
    item.addEventListener('dragend',()=>{sidebarDragId=null;document.querySelectorAll('.drop-target').forEach(n=>n.classList.remove('drop-target'));renderSessionList();});
  }
  item.setAttribute('role', 'button');
  item.tabIndex = 0;
  const main = el('a', 'session-main');main.href=conversationHref(session.id);
  main.appendChild(el('span', 'title', sessionDisplayTitle(session)));
  if(workspaceState?.conversations.find(c=>c.id===session.id)?.fork?.status==='preparing')main.append(el('span','interrupted-badge',t("chat.forkPreparing",'Fork 准备中')));
  if(workspaceState?.conversations.find(c=>c.id===session.id)?.fork?.status==='failed')main.append(el('span','interrupted-badge',t("chat.forkIncomplete",'Fork 未完成 · 副本已保留')));
  if(workspaceState?.conversations.find(c=>c.id===session.id)?.runState==='interrupted')main.append(el('span','interrupted-badge',t("chat.interrupted",'上次运行中断 · 未自动续跑')));
  const metaParts = [relativeTime(conversationActivityAt(session)), session.messageCount ? session.messageCount + ' 条' : ''];
  if(failed)metaParts.unshift(session.runStatus==='interrupted'?'运行中断':'运行失败');
  if (attention === 'waiting') metaParts.unshift('等你回答');
  else if (attention === 'running') metaParts.unshift('运行中');
  else if (completionReads.unread(session)) metaParts.unshift('已完成，待查看');
  else if(session.runStatus==='settled')metaParts.unshift('已完成');
  if (terminal) metaParts.push('终端');
  main.title=[sessionDisplayTitle(session),...metaParts].filter(Boolean).join(' · ');
  main.appendChild(el('span','meta',metaParts.filter(Boolean).join(' · ')));
  item.appendChild(main);
  if (attention === 'waiting') item.appendChild(el('span', 'badge waiting', '?'));
  else if (completionReads.unread(session) && attention !== 'running') item.appendChild(smallFinishedCoffee());
  else if (attention === 'running') item.appendChild(smallRunningCat());

  const menu = el('button', 'more', '⋯');
  menu.type = 'button';
  menu.title = workspaceState ? t("chat.renameForkArchive",'重命名 / Fork / 归档') : t("chat.renameDelete",'重命名 / 删除');
  menu.setAttribute('aria-label', t("chat.actions",'对话操作'));
  menu.addEventListener('click', (event) => { event.stopPropagation(); openSessionMenu(session, menu); });
  item.appendChild(menu);
  const open = () => {const task=workspaceState?.conversations.find(c=>c.id===session.id);if(task?.fork&&task.fork.status!=='completed'){toast(task.fork.status==='failed'?'Fork 未完成：'+(task.fork.error||'请检查保留的副本')+' · '+task.cwd:'Fork 正在准备，请稍候');return;}switchSession(session.id); closeSidebarOnMobile(); };
  item.addEventListener('click', event=>{if(event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;event.preventDefault();open();});
  item.addEventListener('keydown', (e) => { if (e.target===item && !e.isComposing && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); open(); } });
  return item;
}
/** Conversations that want the user, for the tab title. */
function attentionCount() {
  return sessions.filter((s) => s.id !== activeId && (s.attention === 'waiting' || s.attention === 'finished')).length;
}

let menuNode;
function closeMenu() { if (menuNode) { menuNode.remove(); menuNode = undefined; } sidebarInteraction.menu(false); }
function openSessionMenu(session, anchor) {
  closeMenu();
  sidebarInteraction.menu(true);
  menuNode = el('div', 'popmenu');
  const rename = el('button', 'popitem', t("chat.rename",'重命名'));
  rename.type = 'button';
  rename.addEventListener('click', async () => { closeMenu(); await renameSession(session); });
  const taskEngine=workspaceState?.conversations.find(c=>c.id===session.id)?.engine || 'pi';
  rename.disabled=session.id===activeId ? !supports('rename') : !agentCapability(taskEngine,'rename',!['cursor','grok','antigravity'].includes(taskEngine));if(rename.disabled)rename.title='此 Agent 不支持在 Web 重命名原生会话';
  const archived=workspaceState?.conversations.find(c=>c.id===session.id)?.archived || workspaceState?.legacyArchived?.includes(session.id);
  const del = el('button', 'popitem', workspaceState ? (archived ? t("chat.restore",'恢复对话') : t("chat.archive",'归档')) : t("common.delete",'删除'));
  del.type = 'button';
  del.addEventListener('click', async () => {
    closeMenu();
    if(workspaceState) {
      try {if(!archived)completionSpeech?.revoke(session.id);await workspaceApi({action:archived ? 'restore' : 'archive',id:session.id});await loadWorkspace();if(!archived && activeId===session.id)newSession(false);} catch(e) {toast(e.message);}return;
    }
    await deleteSession(session);
  });
  if(archived && taskEngine==='pi') {
    const remove=el('button','popitem danger',t("chat.permanentDelete",'永久删除…'));remove.addEventListener('click',async()=> {
      closeMenu();const confirmation=await askModal({title:'永久删除归档对话',text:`将永久删除原生对话历史和本地目录（包括附件、搜索结果、图片及产物）：\n${workspaceState.conversations.find(c=>c.id===session.id)?.cwd || '旧对话历史；旧目录保留'}\nChat 本地文件没有 Git 备份。Work 未提交/未推送代码会阻止删除；远端分支、PR、仓库和旧全局数据保留。运行中的任务须先结束。输入 ID 确认：${session.id}`,input:'',okLabel:'永久删除',danger:true});
      if(confirmation!==session.id)return;
      try {completionSpeech?.revoke(session.id);await workspaceApi({action:'delete',id:session.id,confirmation,includeLocalFiles:true});await loadWorkspace();send({v:1,type:'list_sessions'});}catch(e){toast(e.message);}
    });menuNode.append(remove);
  }
  rename.disabled ||= forkControls.busy(session.id);del.disabled ||= forkControls.busy(session.id);
  const fork=el('button','popitem',t("chat.fork",'Fork（分叉）'));fork.type='button';
  const task=workspaceState?.conversations.find(c=>c.id===session.id);
  fork.disabled=!task||archived||task.creationState==='failed'||task.creationState==='creating'||(task.fork&&task.fork.status!=='completed')||Boolean(session.running)||(forkControls.busy(session.id)&&!forkControls.recoverable(session.id))||!(forkModes[taskEngine]??[]).length;
  if(fork.disabled)fork.title='需已就绪且空闲的任务，以及此 Agent 支持的 Fork 模式';
  fork.addEventListener('click',()=>{closeMenu();forkControls.open(session);});
  const pin=el('button','popitem',workspaceState?.sidebar?.pinned?.includes(session.id)?t("chat.unpin",'取消置顶'):t("chat.pinned",'置顶'));pin.type='button';pin.dataset.pinConversation=session.id;
  if(session.id===mishuSecretaryId)pin.textContent=t("chat.pinnedMishu",'MISHU 已置顶');
  pin.disabled=!workspaceState||archived||sidebarSaving||session.id===mishuSecretaryId;
  pin.addEventListener('click',()=>{const pinned=!workspaceState?.sidebar?.pinned?.includes(session.id);closeMenu();void saveSidebar({action:'sidebar_pin',id:session.id,pinned});});
  menuNode.append(pin,rename, fork, del);
  if(completionSpeech)menuNode.append(completionSpeech.taskAction({id:session.id,engine:taskEngine,archived}));
  const groups=sidebarGroups(workspaceState?.projects,workspaceState?.sidebar);
  if(workspaceState && groups.length){
    const label=el('label','sidebar-move-label',t("chat.moveGroup",'移至侧栏分组'));
    const select=el('select','sidebar-move-select');select.setAttribute('aria-label',t("chat.moveGroup",'移至侧栏分组'));
    const option=el('option','',t("chat.ungrouped",'未分组'));option.value='';select.append(option);
    for(const p of groups){const o=el('option','',p.name);o.value=p.id;select.append(o);}
    const overrides=workspaceState.sidebar?.assignments;
    select.value=(overrides && Object.hasOwn(overrides,session.id)?overrides[session.id]:workspaceState.conversations.find(c=>c.id===session.id)?.projectId) || '';
    select.addEventListener('change',()=>{const projectId=select.value || null;closeMenu();void saveSidebar({action:'sidebar_move',id:session.id,projectId});});
    label.append(select);menuNode.append(label);
  }
  document.body.appendChild(menuNode);
  const rect = anchor.getBoundingClientRect();
  menuNode.style.top = Math.max(8,Math.min(rect.bottom+4,window.innerHeight-menuNode.offsetHeight-8))+'px';
  menuNode.style.left = Math.max(8,Math.min(rect.left,window.innerWidth-menuNode.offsetWidth-8))+'px';
}
ui.brandBtn?.addEventListener('click', toggleBrandMenu);
$('#mishu-menu-btn').addEventListener('click',()=>{
  if(mishuRosterEnabled){
    closeBrandMenu();
    void mishuRoster.open();
    return;
  }
  const menu=$('#mishu-submenu'),button=$('#mishu-menu-btn'),open=menu.classList.contains('hidden');
  menu.classList.toggle('hidden',!open);button.setAttribute('aria-expanded',String(open));
  if(open){
    const rect=button.getBoundingClientRect();
    menu.style.left=Math.max(8,Math.min(rect.right+6,window.innerWidth-menu.offsetWidth-8))+'px';
    menu.style.top=Math.max(8,Math.min(rect.top,window.innerHeight-menu.offsetHeight-8))+'px';
    menu.querySelector('button:not(:disabled):not([hidden])')?.focus();
  }
});
$('#mishu-submenu').addEventListener('keydown',event=>{if(event.key==='Escape'||event.key==='ArrowLeft'){event.stopPropagation();$('#mishu-submenu').classList.add('hidden');$('#mishu-menu-btn').setAttribute('aria-expanded','false');$('#mishu-menu-btn').focus();}});
$('#agent-confirm').addEventListener('click',()=>void confirmAgentSettings());
$('#manage-sidebar-groups').addEventListener('click',event=>{
  event.stopPropagation();closeMenu();
  menuNode=el('div','popmenu group-manager');menuNode.setAttribute('role','menu');
  for(const group of sidebarGroups(workspaceState?.projects,workspaceState?.sidebar)){
    const button=el('button','popitem',group.name);button.type='button';button.dataset.manageGroup=group.id;
    button.addEventListener('click',e=>{e.stopPropagation();closeBrandMenu();openGroupMenu(group,$('#brand-menu-btn'));});menuNode.append(button);
  }
  if(!menuNode.childElementCount)menuNode.append(el('span','',t("chat.groupEmpty",'暂无分组')));
  document.body.append(menuNode);const rect=event.currentTarget.getBoundingClientRect();menuNode.style.left=rect.left+'px';menuNode.style.top=Math.max(8,Math.min(rect.bottom,window.innerHeight-menuNode.offsetHeight-8))+'px';
});
$('#create-sidebar-group').addEventListener('click',()=>void createSidebarGroup());
$('#show-groups').addEventListener('click',()=>saveSidebar({action:'sidebar_display',showGroups:workspaceState?.sidebar?.showGroups===false}));
ui.themeToggle?.addEventListener('click', () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'));
ui.agentBtn?.addEventListener('click', toggleAgentMenu);
ui.agentRows.engine?.addEventListener('click', () => openAgentPane('engine'));
ui.agentRows.kind?.addEventListener('click', () => openAgentPane('kind'));
ui.agentRows.source?.addEventListener('click', () => openAgentPane('source'));
ui.agentRows.model?.addEventListener('click', () => openAgentPane('model'));
ui.agentRows.thinking?.addEventListener('click', () => openAgentPane('thinking'));
ui.agentRows.context?.addEventListener('click', () => openAgentPane('context'));
ui.agentRows.display?.addEventListener('click',()=>openAgentPane('display'));
ui.agentRows.speed?.addEventListener('click', () => openAgentPane('speed'));
ui.agentMenu?.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') { event.stopPropagation(); closeAgentMenu(); ui.agentBtn.focus(); }
});
document.addEventListener('click', (event) => {
  if (menuNode && !menuNode.contains(event.target)) closeMenu();
  if (!event.target.closest('.brand-wrap')) closeBrandMenu();
  if (!event.target.closest('.agent-menu-wrap')) closeAgentMenu();
  if (!event.target.closest('.task-details-wrap')) closeTaskDetails();
  if (!event.target.closest('.review-scope-wrap')) closeDiffScopeMenu();
  if (!event.target.closest('.project-create-wrap')) closeProjectCreateMenu();
});
ui.taskDetailsBtn?.addEventListener('click', toggleTaskDetails);
ui.taskDetails?.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') { event.stopPropagation(); closeTaskDetails(); ui.taskDetailsBtn.focus(); }
});
// The strip's "Chat · 本地目录" label is a shortcut into the Agent menu's 类型 pane.
$('#strip-kind').addEventListener('click', (event) => {
  event.stopPropagation();
  if (ui.agentBtn.disabled) return;
  if (ui.agentMenu.classList.contains('hidden')) toggleAgentMenu();
  openAgentPane('kind');
  setTimeout(() => ui.agentPanes.kind.querySelector('[aria-checked="true"]')?.focus(), 0);
});

async function renameSession(session) {
  if(session.id===activeId ? !supports('rename') : !agentCapability(workspaceState?.conversations.find(c=>c.id===session.id)?.engine||'pi','rename',!['cursor','grok','antigravity'].includes(session.engine))){toast('此 Agent 不支持在 Web 重命名');return;}
  const user=currentUser;
  const name = await askModal({ title: t("chat.renameDialog",'重命名对话'), input: session.name || session.preview || '', okLabel: t("common.save",'保存') });
  if (name === null || name === '') return;
  if(user!==currentUser){toast('账号已切换，请重新操作');return;}
  const id=requestId('rename');
  pendingRenames.set(id,{sessionId:session.id,name});
  if(!send({v:1,type:'rename_session',requestId:id,sessionId:session.id,name})){
    pendingRenames.delete(id);toast('连接未就绪，标题未保存');return;
  }
  toast(t("chat.titleSaving",'正在保存标题…'));
}
async function deleteSession(session) {
  const ok = await askModal({ title: t("chat.deleteDialog",'删除这个对话？'), text: '会从 User VM 的会话存储中永久删除「' + sessionTitle(session) + '」，不可恢复。', okLabel: t("common.delete",'删除'), danger: true });
  if (!ok) return;
  completionSpeech?.revoke(session.id);invalidatePreview(session.id);if(session.id===activeId)historyReady=false;
  send({ v: 1, type: 'delete_session', requestId: requestId('delete'), sessionId: session.id });
  if (session.id === activeId) newSession(false);
  toast(t("chat.deleted",'已删除'));
}

function renderHeader() {
  const session = sessions.find((s) => s.id === activeId);
  const title = activeId ? sessionDisplayTitle(session || {id:activeId}) : t('chat.new','新对话');
  ui.title.textContent=title;
  ui.title.disabled = takeoverBusy() || !activeId;
  ui.prompt.placeholder=activeId?t("composer.continuePrompt",'让 Agent 继续修改、解释或验证…'):t("composer.newPrompt",'描述一个任务，或者问一个问题…');
  ui.sessionMeta.textContent = activeId ? activeId.slice(0, 8) : '';

  const pending = attentionCount();
  document.title = (finishedWhileHidden ? '✅ ' : '') + (pending ? '(' + pending + ') ' : '') + (activeId && sessionTitle(session || {id:activeId}) !== '新对话' ? title + ' · ' : '') + 'PI Coffee';
  const activity=activeId&&repositoryChangingId===activeId?t("project.preparing","正在准备仓库…"):takeoverBusy() ? (forkControls.busy(activeId)?t('composer.preparingFork','正在准备 Fork…'):t('composer.handover','正在交接 Agent…'))
    : streaming ? t('connection.working','{engine} 正在工作…',{engine:engineName()}) : '';
  if(ui.topbarState.textContent!==activity){
    ui.topbarState.replaceChildren();
    if(activity)ui.topbarState.append(runningCat(document),document.createTextNode(activity));
  }

  renderStats();
}
function fmtTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return String(n);
}

function renderUsage() {
  const badge = usageBadge(statsCache && statsCache.rateLimits);
  ui.usage.classList.toggle('hidden', !badge);
  if (!badge) return;
  ui.usage.textContent = badge.text;
  ui.usage.classList.toggle('warn', badge.level === 'warn');
  ui.usage.classList.toggle('danger', badge.level === 'danger');
  const l = statsCache.rateLimits;
  const lines = ['帐号用量（VM 上登录的那个 Codex 帐号，所有用户共用）'];
  if (l.fiveHour) lines.push('5 小时窗：已用 ' + Math.round(l.fiveHour.usedPercent) + '%' + (formatReset(l.fiveHour.resetsAt) ? '，' + formatReset(l.fiveHour.resetsAt) : ''));
  if (l.weekly) lines.push('每周窗：已用 ' + Math.round(l.weekly.usedPercent) + '%' + (formatReset(l.weekly.resetsAt) ? '，' + formatReset(l.weekly.resetsAt) : ''));
  if (l.plan) lines.push('套餐：' + l.plan);
  ui.usage.title = lines.join('\n');
}
const CONTEXT_CATEGORIES = [
  ['system','系统提示词'], ['tools','工具定义'], ['rules','项目规则'],
  ['skills','技能'], ['dynamic','MCP 与动态工具'], ['subagents','子代理定义'], ['conversation','对话'],
];

function renderStats() {
  renderUsage();
  if (!statsCache || !activeId) { ui.stats.classList.add('hidden'); hideStatsPop(); return; }
  const snapshot=statsCache.contextBreakdown;
  const valid=snapshot?.version===1 && snapshot.categories?.length===7 && CONTEXT_CATEGORIES.every(([id])=>snapshot.categories.some(c=>c.id===id && Number.isSafeInteger(c.tokens) && c.tokens>=0));
  const capacity=valid?snapshot.contextWindow:statsCache.contextUsage?.contextWindow;
  const nativeUsed=statsCache.contextUsage?.tokens;
  const used=valid?snapshot.categories.reduce((n,c)=>n+c.tokens,0):(Number.isFinite(nativeUsed)&&nativeUsed>=0?nativeUsed:null);
  const pct=used!==null && capacity>0?100*used/capacity:null;
  ui.stats.textContent=pct!==null?t('context.percent','上下文 {percent}%',{percent:Math.floor(pct)}):t("context.label",'上下文');
  ui.stats.classList.remove('hidden');ui.stats.classList.toggle('warn',pct!==null && pct>=75);
  ui.spPct.textContent=pct!==null?t("context.usedPrefix",'已用 ')+Math.floor(pct)+'%':t("context.unavailable",'用量暂不可用');
  ui.spCapacity.textContent=`${used!==null?(valid?'~':'')+fmtTokens(used):'—'} / ${fmtTokens(capacity).replace(/\.0([KM])$/,'$1')} 词元`;
  ui.spCapacity.title=valid&&snapshot.method==='native_summary'?`Claude 原生上下文摘要（含估算） · ${snapshot.capturedAt}`:valid?`本地 o200k_base 估算 · ${snapshot.basis==='last_request'?'最近一次实际请求':'当前已加载上下文预览'} · ${snapshot.capturedAt}`:'原生引擎当前上下文用量；不使用累计账单量';
  ui.spBar.replaceChildren();ui.spContextLegend.replaceChildren();
  for(const [id,label] of CONTEXT_CATEGORIES){
    const value=valid?snapshot.categories.find(c=>c.id===id).tokens:null;
    const row=el('div','legend-row');row.append(el('span','dot-sq c-'+id),el('span','legend-label',label),el('span','legend-val',fmtTokens(value)));ui.spContextLegend.append(row);
    if(value>0 && capacity>0){const seg=el('span','seg c-'+id);seg.style.width=(value/Math.max(capacity,used)*100)+'%';seg.style.flexShrink='0';ui.spBar.append(seg);}
  }
  if(!valid&&used!==null&&capacity>0){const seg=el('span','seg c-conversation');seg.style.width=Math.min(100,used/capacity*100)+'%';seg.title=t("context.total",'当前上下文总用量（未分类）');ui.spBar.append(seg);}
  const status=$('#sp-status');
  status.textContent=!valid?(engine==='codex'?'Codex 原生接口提供当前总用量，不提供分类统计；分类显示 —。':'分类统计暂不可用，请检查所属 VM 的 Agent 版本。'):snapshot.mediaOmitted?'~ 本地文本估算；图片、音频等媒体占用未计入。':'';
  status.classList.toggle('hidden',!status.textContent);
  ui.spBar.setAttribute('aria-valuetext',pct!==null?'已用 '+Math.floor(pct)+'%':'用量暂不可用');
  if(pct!==null)ui.spBar.setAttribute('aria-valuenow',String(Math.min(100,pct)));else ui.spBar.removeAttribute('aria-valuenow');
  ui.spCompact.textContent=['pi','codex'].includes(engine) ? t("context.handoff",'交接压缩') : t("context.compact",'压缩上下文');
  ui.spCompact.disabled=takeoverBusy()||!opened || streaming || compacting || !supports('compact');
  ui.spCompact.classList.toggle('hidden',!supports('compact'));
}
function showStatsPop() {
  if (ui.stats.classList.contains('hidden') || ui.statsWrap.classList.contains('hidden')) return;
  if (!ui.statsPop.open) ui.statsPop.showModal();
  ui.stats.setAttribute('aria-expanded', 'true');
  send({ v: 1, type: 'get_stats' });
}
$('#sp-clear-context').addEventListener('click',async()=>{
  const task=currentTask(),id=activeId;
  if($('#sp-clear-context').disabled||!id||task?.workspaceKind!=='chat'||!contextResetEngines.includes(task.engine||'pi'))return;
  const epoch=taskSelectionEpoch;
  clearingContextId=id;hideStatsPop();refreshComposer();
  try{
    await workspaceApi({action:'clear_chat_context',id,operationId:randomId(),expectedNativeId:task.nativeBinding?.id||id});
    await loadWorkspace();await conversationRepository.invalidate(id);recentConversations.delete(previewKey(id));await previewStore.delete(currentUser,id);
    if(id===activeId&&epoch===taskSelectionEpoch){
      disconnectExecution();clearExtensionUi();historyReady=false;models=null;statsCache=null;resetThread();selectConversationView(id);
      clearingContextId=null;connect();toast('上下文已清空');
    }
  }catch(error){toast(error.message||'清空未完成，请刷新核对');}
  finally{if(clearingContextId===id)clearingContextId=null;refreshComposer();}
});
function hideStatsPop() {
  if (ui.statsPop.open) ui.statsPop.close();
  ui.stats.setAttribute('aria-expanded', 'false');
}
ui.stats.addEventListener('click', showStatsPop);
$('#stats-close').addEventListener('click', hideStatsPop);
ui.statsPop.addEventListener('cancel', event => { event.preventDefault(); hideStatsPop(); });
ui.statsPop.addEventListener('close', () => {
  ui.stats.setAttribute('aria-expanded', 'false');
  if (!ui.stats.classList.contains('hidden') && !ui.statsWrap.classList.contains('hidden')) ui.stats.focus();
});
ui.statsPop.addEventListener('click', event => {
  if(event.target !== ui.statsPop)return;
  const box=ui.statsPop.getBoundingClientRect();
  if(event.clientX<box.left || event.clientX>box.right || event.clientY<box.top || event.clientY>box.bottom)hideStatsPop();
});
ui.statsPop.addEventListener('keydown', event => { event.stopPropagation(); });
async function requestLocalCompaction(nativeOnly=false) {
  if (!opened || compacting) return;
  if (capabilities && !supports('compact')) { toast('当前会话不支持压缩。'); return; }
  if (streaming) { toast('请先停止当前任务，再压缩上下文。'); return; }
  const epoch=taskSelectionEpoch, sessionId=activeId, handoff=engine==='pi'||engine==='codex'&&!nativeOnly;
  hideStatsPop();
  const ok = await askModal(handoff
    ? {title:'交接压缩（实验性功能）',text:engine==='codex'?'交接压缩可能造成信息漂移。将生成交接摘要并切换至新的 Codex 原生会话；网页对话、历史和项目文件保留。原生目标自动运行不会继承，摘要保留任务意图。此操作会调用模型，自动压缩仍使用 Codex 原生机制。':'交接压缩不保证避免上下文漂移，适合在多次系统自动压缩后重新聚焦当前项目。自动压缩仍使用 Pi 原生自动压缩。同一对话、历史和项目文件保留。',okLabel:t("context.handoff",'交接压缩')}
    : {title:'压缩上下文？',text:'使用当前 Agent 的原生压缩功能。',okLabel:'压缩'});
  if (!ok || epoch!==taskSelectionEpoch || sessionId!==activeId || !opened || streaming || compacting || (capabilities && !supports('compact'))) return;
  send({ v: 1, type: 'compact', ...(handoff&&engine==='codex'?{mode:'handoff',acceptDrift:true}:{}), requestId: requestId('compact') });
  toast(handoff ? t("composer.handoffCompact",'正在交接压缩…') : t("composer.compacting",'正在压缩上下文…'));
}
function offerContextRecovery(message) {
  if (!isContextError(message)) return;
  const entry = pushNote('上下文过大。可压缩后继续；若仍过大，请缩短本次输入或检查模型窗口配置。');
  const button = document.createElement('button');
  button.type = 'button'; button.className = 'btn small'; button.textContent = engine==='pi' ? t("context.handoff",'交接压缩') : t("context.compact",'压缩上下文');
  const sessionId = activeId;
  button.addEventListener('click', () => { if (sessionId === activeId) void requestLocalCompaction(true); });
  entry.node.append(button);
}
ui.spCompact.addEventListener('click', () => {void requestLocalCompaction();});
ui.title.addEventListener('click', () => {
  const session = sessions.find((s) => s.id === activeId);
  if (session) renameSession(session);
});

// ---------- connection ----------
let connectionMessage='连接中…';
function connectionCaption(text){
  switch(text){
    case "连接中…": return t("connection.connecting",text);
    case "登录已失效。": return t("connection.reauth",text);
    case "登录验证暂时不可用，正在重试…": return t("connection.identityRetry",text);
    case "连接超时，正在重试…": return t("connection.timeout",text);
    case "连接错误": return t("connection.error",text);
    case "连接断开，重连中…（恢复后核对原任务状态）": return t("connection.disconnected",text);
    case "正在核对原对话…": return t("connection.checking",text);
    case "已连接": return t("connection.connected",text);
    default: return text;
  }
}
function renderConnectionCaption(){
  ui.status.textContent=connectionCaption(connectionMessage);
  if(!connected){
    ui.connBanner.textContent=signInHref?t('connection.reauth','登录已失效。'):connectionCaption(connectionMessage)||t('connection.reconnect','连接已断开，正在自动重连…');
    if(signInHref){const link=el('a','',t('connection.signIn','重新登录'));link.href=signInHref;ui.connBanner.append(' ',link);}
  }
}
function setConnection(text, kind) {
  connectionMessage=text;
  ui.dot.className = 'dot' + (kind ? ' ' + kind : '');
  connected = kind === 'ready' || kind === 'busy';
  queueControls.connection(connected);
  // The footer dot is too subtle: the center column must also announce a lost link.
  ui.connBanner.classList.toggle('hidden', connected);
  renderConnectionCaption();
  refreshComposer();
}
function setStreaming(active) {
  if (streaming === active) return;
  streaming = active;
  if (active) {
    scheduleTurnDiffRefresh();
    ++changeCardEpoch;
    lastChangeCardSignature='';changeCardChecked='';
    ui.thread.querySelectorAll('.changes-card').forEach(card=>card.remove());
  }
  if (!active) {
    currentAssistant = undefined;
    showThinking(false);
    if (currentActivity) { updateActivity(currentActivity, activityCount, false); if(preferences.collapse)currentActivity.open = false; }
    currentActivity = undefined;
    addRegenerateButton();
  } else {
    ui.thread.querySelectorAll('.msg-tool.regen').forEach((b) => b.remove());
  }
  refreshComposer();
  renderHeader();
  renderSessionList();
}
function refreshComposer() {
  refreshSshRetention();
  sshmePanel?.renderSession({activeId,user:currentUser,epoch:taskSelectionEpoch,connection:connectionEpoch,
    restore:opened&&connected&&workspaceState?.capabilities?.sshmeResume===true,
    active:workspaceState?.sshmeActive?.includes(activeId)===true});
  goalControls.availability(opened&&connected&&engine==='codex'&&!compacting&&!takeoverBusy());
  mishuControls?.updateAvailability();
  const clearChat=currentTask();
  $('#sp-chat-actions').classList.toggle('hidden',!clearChatContextAvailable||clearChat?.workspaceKind!=='chat'||!contextResetEngines.includes(clearChat?.engine||'pi')||Boolean(clearChat?.archived));
  $('#sp-clear-context').disabled=!opened||!connected||!historyReady||streaming||compacting||takeoverBusy()||Boolean(pendingDelivery)||queueControls.hasPending||queuedRequests.size>0||Boolean(sessions.find(s=>s.id===activeId)?.queued)||Boolean(modelPending||thinkingPending||contextPending||speedPending);
  const switching=takeoverBusy();
  // Inert also covers dynamically rendered queue/file/message action buttons.
  for(const selector of ['#composer-card','#queue','#thread','#project-controls','#workspace-panel','.topbar-actions','#stats-wrap'])$(selector)?.toggleAttribute('inert',switching);
  // Cached views contain only safe text, paging and expansion controls.
  ui.thread.toggleAttribute('inert',switching);
  ui.prompt.disabled=ui.attach.disabled=ui.file.disabled=ui.stop.disabled=switching||Boolean(signInHref);
  if(switching){closeAgentMenu();closeTaskDetails();ui.slash.classList.add('hidden');}

  const pendingNewTaskFiles = !opened && filesAwaitingTransfer.length > 0;
  const activeUploadsBusy = uploads.some((u) => u.state === 'uploading' || u.state === 'finishing') || (opened && filesAwaitingTransfer.length > 0);
  const hasText = ui.prompt.value.trim().length > 0 || draftFiles.length>0 || attachments.length > 0 || completedUploads().length > 0 || pendingNewTaskFiles;
  ui.send.disabled = Boolean(maintenanceError) || uploads.some(u=>u.uncertain) || !isRestart(ui.prompt.value) && (agentSaveBusy || Boolean(mishuChangingId&&mishuChangingId===activeId) || Boolean(activeId && !historyReady) || takeoverBusy() || compacting || !connected || !hasText || imagesDecoding() || activeUploadsBusy || !!modelPending || !!thinkingPending || !!thinkingToApply || !!contextPending || !!speedPending || !!speedToApply || (streaming && !supports("followUp")));
  ui.model.disabled = ui.modelSource.disabled = compacting || modelControlsLocked();
  ui.thinking.disabled = ui.model.disabled || sessionHasNoThinkingControls();
  renderProjectContext();
  renderAgentTrigger();
  ui.stop.classList.toggle('hidden', !(connected && (streaming || compacting)));
  ui.send.title = uploadsBusy() ? t("composer.waitFiles",'等待文件传输完成') : streaming && !supports('followUp') ? t("composer.waitTurn",'等待当前轮次结束，或先停止') : streaming ? t("composer.queueTitle",'发送后排队，可在消息上选择立即插入') : t("composer.send",'发送');
  ui.hint.textContent = streaming && !supports('followUp') ? t("composer.stopHint",'运行中 · 可停止当前轮次') : streaming ? t("composer.queueHint",'运行中 · Enter 排队，发送后可立即插入') : '';
  if(activeId && !historyReady)ui.hint.textContent=t("composer.syncing",'正在同步对话…');
  else if(activeId && opened && !models && modelPreview)ui.hint.textContent=t("composer.modelSync",'模型同步中（可继续输入）');
  if(clearingContextId===activeId&&activeId)ui.hint.textContent=t("composer.clearingContext",'正在清空上下文…');
  else if(activeId&&repositoryChangingId===activeId)ui.hint.textContent=t("composer.preparingRepo",'正在准备仓库，已保留当前草稿。');
  else if(takeoverBusy())ui.hint.textContent=(forkControls.busy(activeId)?t("composer.preparingFork",'正在准备 Fork…'):t("composer.handover",'正在交接 Agent…'))+t("composer.lockedDraft",' 当前对话操作已锁定，草稿已保留。');
  else if(compacting)ui.hint.textContent=['pi','codex'].includes(engine) ? t("composer.handoffCompact",'正在交接压缩…') : t("composer.compacting",'正在压缩上下文…');
  ui.hint.classList.toggle('hidden', !streaming && !compacting && !switching && !(activeId && !historyReady) && !(activeId && opened && !models && modelPreview));
  ui.spCompact.disabled=takeoverBusy()||!opened || streaming || compacting || !supports('compact');
  if(maintenanceError){
    ui.hint.textContent=t("composer.recoverEdit",'可以继续编辑，恢复后请手动发送。');
    ui.hint.classList.remove('hidden');
  }
  if (connected) {
    ui.status.textContent = activeId&&!historyReady?t("connection.checking",'正在核对原对话…'):streaming ? t('connection.working','{engine} 正在工作…',{engine:engineName()}) : t("connection.connected",'已连接');
    ui.dot.className = 'dot ready';
  }
}


// Reconnect checks the Web session before opening a socket. An expired login
// keeps this document open so the user can choose when to sign in again.
function authenticatedScope(info) {
  const user=typeof info.user==='string' ? info.user : info.user?.id ? 'gitea-'+info.user.id : null;
  if(info.auth && !user)throw Error('Missing authenticated account');
  return user;
}
async function whoAmI(epoch, signal, live=false) {
  try {
    const response = await fetch('/auth/me', { cache: 'no-store', signal });
    if(epoch!==connectionEpoch)return false;
    if (response.status === 401) {
      const body = await response.json().catch(() => ({}));
      if(epoch!==connectionEpoch)return false;
      const loginUrl=body?.loginUrl==='/auth/login'?'/auth/login':'/login';
      signInHref=loginUrl+'?returnTo='+encodeURIComponent(location.pathname);
      revokeCachedIdentity();
      setConnection('登录已失效。','error');
      // A short-lived authorization failure may recover without a new login.
      // Keep checking while retaining the explicit login link.
      scheduleReconnect();
      await clearPreviews();
      return false;
    }
    if (!response.ok) throw Error('Identity unavailable');
    const info = await response.json();
    if(epoch!==connectionEpoch)return false;
    const verified=authenticatedScope(info);
    maintenanceSupported=response.headers?.get?.('X-PI-Coffee-Maintenance')==='1';
    if(live){
      if(verified===currentUser)return true;
      revokeCachedIdentity();connect();return false;
    }
    signInHref=null;
    const previousUser=currentUser,previousId=activeId;
    backupControls.close();
    storageControls.close();
    if(previousUser!==verified)serviceHealth.close();
    currentUser = verified;
    if(previousUser!==currentUser){
      closeMishuPanels();
      cancelTemporary();temporaryVault.clear();
      sshmePanel?.reset();
      if(!ui.pluginsModal.classList.contains('hidden'))closePlugins();
      clearRecovery();detachedAnswers.clear();maintenanceProgress.clear();
      subagentBar.reset();workbench.reset();resetReleaseStatus();
      if(currentUser)void loadReleaseStatus({discoveryOnly:true});
    }
    if(previousUser!==currentUser && workspaceDetailOpen)closeWorkspaceDetail();
    if(previousUser!==currentUser){closeGitHubPicker();githubAccountManager.close();}
    if(previousUser!==currentUser){repositoryControls?.resetOwner();repositoryChangingId=null;if(repositoryPicked)closeGitHubPicker();goalControls.reset();completionSpeech?.scopeChanged();displayMode="compact";conversationRepository.setDisplayMode(displayMode);displaySaving=false;models=null;modelPreview=null;capabilities=null;sidebarOrder.clear();if(previousUser!==null){clearPreviews();clearAttachmentDrafts();ui.prompt.value='';workspaceRequestSeq++;workspaceState=null;sessions=[];closeMenu();sidebarDragId=null;ui.sessionList.replaceChildren();renderSessionList();}else recentConversations.clear();clearExtensionUi();uiDrafts.clear();promptOutbox.clear();clearPromptReceiptStatus();resetThread();}
    if(previousUser!==currentUser)restoreFirstPrompts();
    engineDirectory.setScope(currentUser ?? 'local');
    completionReads.setScope(currentUser);conversationRepository.setScope(currentUser);conversationModels.setScope(currentUser);
    if(currentUser)loginCoffee.play(currentUser);
    const key = currentUser ? ACTIVE_KEY_BASE + ':' + currentUser : ACTIVE_KEY_BASE;
    if (key !== ACTIVE_KEY || (activeId === null&&!selectedPreparation())) { ACTIVE_KEY = key; activeId = navigation.initial(sessionStorage.getItem(ACTIVE_KEY) || localStorage.getItem(ACTIVE_KEY) || null); }
    if(previousUser!==currentUser || previousId!==activeId){
      textDrafts.setScope(currentUser);
      if(!queuedPrompt){
        const saved=textDrafts.get(activeId);
        const entered=previousUser===null?ui.prompt.value:'';
        ui.prompt.value=entered&&entered!==saved?[saved,entered].filter(Boolean).join('\n\n'):saved;
        autoGrow();
      }
    }
    if(!models){restoreModelPreview();if(activeId&&!opened)engine=currentTask()?.engine||modelPreview?.engine||engine;refreshComposer();renderAgentSettings();}
    ui.userBtn.classList.toggle('hidden', !info.auth);
    ui.userName.textContent = info.user?.login || currentUser || '';
    ui.userBtn.disabled = !info.auth;
    $('#user-avatar').textContent=Array.from(ui.userName.textContent)[0]?.toUpperCase()||'';
    if(!activeId&&!pendingOpenId&&!selectedPreparation()&&!ui.thread.childElementCount)renderHero();
    if(activeId && !historyReady && !previewVisible){
      if(previousUser!==currentUser || syncedView.active!==activeId)selectConversationView(activeId);
      showRecentThread(activeId);
    }
    return true;
  } catch {
    if(epoch!==connectionEpoch)return false;
    if(live)disconnectExecution();else clearConnectionDeadline();
    setConnection('登录验证暂时不可用，正在重试…', 'error');
    scheduleReconnect();
    return false;
  }
}
function revokeCachedIdentity({discardDrafts=false}={}){
  clearTimeout(maintenanceTimer);clearTimeout(openHistoryTimer);pendingHistoryRead=null;maintenanceError=null;maintenanceProgress.clear();clearRecovery();detachedAnswers.clear();
  repositoryControls?.resetOwner();repositoryChangingId=null;
  subagentBar.reset();workbench.reset();
  if(discardDrafts){textDrafts.clear();try{sessionStorage.removeItem(firstPromptStorage);}catch{ /* Optional storage. */ }}
  else flushTextDraft();
  textDrafts.setScope(null);
  resetReleaseStatus();
  if(workspaceDetailOpen)closeWorkspaceDetail();
  goalControls.reset();
  engineDirectory.setScope(undefined);
  clearConnectionDeadline();
  conversationModels.clear();conversationModels.setScope(null);modelPreview=null;models=null;
  abandonPendingSettings(false);
  connectionEpoch++;taskSelectionEpoch++;closeMishuPanels();modelsRequestEpoch++;clearHeartbeat();clearModelsSyncTimer();clearTimeout(reconnectTimer);clearTimeout(previewTimer);previewTimer=null;
  if(socket){socket.onopen=socket.onmessage=socket.onclose=socket.onerror=null;socket.close();socket=null;}
  loginCoffee.reset();sidebarOrder.clear();completionReads.setScope(null);conversationRepository.setScope(null);conversationDisplay.dispose();navigation.reset();syncedView.clear();syncStatus.select(null);clearAttachmentDrafts();ui.prompt.value='';
  backupControls.close();
  storageControls.close();serviceHealth.close();
  cancelTemporary();temporaryVault.clear();sshmePanel?.reset();
  opened=false;historyReady=false;connected=false;activeBindingEpoch=null;currentUser=null;completionSpeech?.scopeChanged();activeId=null;workspaceState=null;sessions=[];workspaceRequestSeq++;
  if (!ui.modal.classList.contains('hidden')) ui.modalCancel.click();
  ui.userBtn.classList.add('hidden');ui.userBtn.disabled=true;ui.userName.textContent='';
  streaming=false;compacting=false;statsCache=null;capabilities=null;
  workspaceChanges=null;workspaceSync=null;
  skillPanel.close();setWorkspaceOpen(false);closeDiffDialog();closeTaskDetails();closeAgentMenu();
  closeProjectCreateMenu();closeGitHubPicker();closePlugins();closeNativeCommandResult?.();
  githubAccountManager.close();
  ui.projectSelect.replaceChildren(new Option('选择仓库',''));
  ui.startBranch.value='';ui.startBranch.placeholder=t("project.defaultBranch",'默认项目分支');$('#remote-branches').replaceChildren();
  sidebarDragId=null;closeMenu();ui.search.value='';renderSearchResults();setSearchOpen(false);
  renderSessionListContent();renderHeader();
  clearExtensionUi();uiDrafts.clear();promptOutbox.clear();clearPromptReceiptStatus();resetThread();refreshComposer();renderAgentSettings();
  for(const dialog of document.querySelectorAll('dialog[open]'))closeDialogElement(dialog);
  $('#runner-password').value='';$('#sshme-password').value='';
}
window.addEventListener('storage',event=>{
  if(completionReads.key()&&(event.key===null||event.key?.startsWith(completionReads.key()))){completionReads.refresh();renderSessionList();return;}
  if(event.key!==CACHE_CLEAR_KEY)return;
  if(event.newValue?.startsWith('cache:')){void clearPreviews();if(previewVisible)resetThread();connect();return;}
  revokeCachedIdentity({discardDrafts:true});void clearPreviews();connect();
});
ui.userBtn.addEventListener('click', async () => {
  if (!currentUser) return;
  if (!confirm('退出 PI Coffee 的登录？User VM 里正在运行的任务不会被打断。')) return;
  const identityLogin = String(currentUser).startsWith('gitea-');
  sessionStorage.removeItem(ACTIVE_KEY);
  localStorage.removeItem(ACTIVE_KEY);
  revokeCachedIdentity({discardDrafts:true});
  await clearPreviews();
  const result = await fetch('/auth/logout', { method: 'POST' }).catch(() => undefined);
  // Other tabs revoke their sockets after logout has reached the server.
  announceCacheClear();
  if (!result?.ok) {
    toast('未能确认退出。此页已清空，文件和远程协助权限可能仍有效，请检查连接后刷新重试。',15000);
    return;
  }
  location.href = identityLogin ? '/auth/login' : '/login';
});

function renderProjectContext() {
  if (!ui.projectSelect || !ui.startBranch) return;
  refreshHeroChoices();
  const conversation = workspaceState?.conversations.find((c) => c.id === activeId);
  const activeProject = workspaceState?.projects.find((p) => p.id === conversation?.projectId);
  let projectLabel=activeProject?.name;try{if(activeProject?.webUrl)projectLabel=new URL(activeProject.webUrl).pathname.split('/').filter(Boolean).slice(-2).join('/');}catch{}
  const lockedToConversation = Boolean(conversation);
  if (conversation) {
    if ([...ui.projectSelect.options].some((option) => option.value === conversation.projectId)) ui.projectSelect.value = conversation.projectId;
    ui.startBranch.value = conversation.branch || '';
  } else if (!ui.startBranch.value) {
    const project = workspaceState?.projects.find((p) => p.id === ui.projectSelect.value);
    if (project?.branch) ui.startBranch.placeholder = project.branch;
  }
  const agentSelect=$("#task-engine");agentSelect.disabled=lockedToConversation || !!pendingOpenId;
  for(const option of [...agentSelect.options]){
    if(!agentMetadata.has(option.value)&&option.value!==conversation?.engine)option.remove();
  }
  if(conversation){
    const id=conversation.engine||'pi';
    if(![...agentSelect.options].some(option=>option.value===id)){
      const option=document.createElement('option');
      option.value=id;option.disabled=true;option.textContent=engineName(id);
      agentSelect.append(option);
    }
    agentSelect.value=id;
  }
  ui.projectSelect.disabled = lockedToConversation;
  ui.startBranch.disabled = lockedToConversation;
  const kind=$('#task-kind');kind.disabled=lockedToConversation;
  if(conversation)kind.value=conversation.workspaceKind==='chat'?'chat':'project';
  if(!conversation && kind.value==='chat' && !chatEngines.includes(agentSelect.value))agentSelect.value=chatEngines[0]??'pi';
  agentSelect.disabled=lockedToConversation || !!pendingOpenId;
  for(const option of agentSelect.options){
    const found=engineAvailability.find(e=>e.id===option.value);
    const unavailable=found ? !found.available : agentMetadata.get(option.value)?.enabled===false || option.value!=='pi';
    const label=engineAvailabilityLabel(found);
    const workOnly=!lockedToConversation && kind.value==='chat' && !chatEngines.includes(option.value);
    option.disabled=unavailable || workOnly;
    option.textContent=engineName(option.value)+(workOnly?t("project.workOnly",' · 仅 Work'):label?' · '+label:'');
  }
  for(const option of kind.options)option.textContent=option.value==='chat'?(lockedToConversation?'Chat':t("project.localChat",'Chat · 本地目录')):(lockedToConversation?'Work':'Work · '+workForgeLabel());
  const projectWorkspace=kind.value==='project',forges=forgeCapabilities();
  const createButton=$('#project-create'),showCreate=projectWorkspace && !lockedToConversation;
  createButton.classList.toggle('hidden',!showCreate);createButton.closest('.project-create-wrap').classList.toggle('hidden',!showCreate);
  createButton.disabled=projectCreating || !!pendingOpenId;
  createButton.textContent=projectCreating?t("project.creating",'创建中…'):t("project.new",'＋ 新建项目');
  createButton.setAttribute('aria-label',forges.github ? (forges.gitea ? t("project.createOrAdd",'新建 Gitea 项目或添加 GitHub 仓库') : t("project.addGithub",'添加 GitHub 仓库')) : t("project.createGitea",'新建 Gitea 项目'));
  if(forges.github && forges.gitea)createButton.setAttribute('aria-haspopup','menu');else createButton.removeAttribute('aria-haspopup');
  if(!showCreate || createButton.disabled)closeProjectCreateMenu();
  ui.projectSelect.closest('label').classList.toggle('hidden',!projectWorkspace || lockedToConversation);
  ui.startBranch.closest('label').classList.toggle('hidden',!projectWorkspace || lockedToConversation);
  // New tasks are created by the first message; only a pre-directory legacy task keeps an explicit button.
  const legacyTask=!lockedToConversation && Boolean(activeId);
  $('#create-task').classList.toggle('hidden',!legacyTask);
  $('#create-task').textContent=legacyTask?t("project.createLegacyTask",'为旧任务创建目录'):t("project.createTask",'创建任务');
  $('#project-controls').classList.toggle('task-bound',lockedToConversation);
  const stripKind=$('#strip-kind');
  stripKind.classList.toggle('hidden',projectWorkspace);
  $('#project-controls').classList.toggle('work-mode',projectWorkspace);
  stripKind.disabled=lockedToConversation || !!pendingOpenId;
  stripKind.title=lockedToConversation?t("project.chatOnly",'Chat 任务使用本地目录，没有 Git 仓库'):t("project.switchType",'任务类型：点击在 Agent 菜单中切换');
  const shownProject=activeProject || workspaceState?.projects.find(p=>p.id===ui.projectSelect.value);
  const repoIcon=$('.strip-repo-icon');repoIcon.classList.toggle('hidden',!projectWorkspace);
  repoIcon.dataset.forge=projectForge(shownProject);repoIcon.title=`${forgeName(shownProject)} 仓库`;
  const projectLink=$('#task-project');
  const showProject=lockedToConversation && projectWorkspace && Boolean(projectLabel);
  projectLink.classList.toggle('hidden',!showProject);
  repositoryControls?.sync();
  projectLink.textContent=projectLabel || '';projectLink.title=activeProject?.webUrl ? `在 ${forgeName(activeProject)} 打开 ${projectLabel}` : (projectLabel || '');
  if(activeProject?.webUrl)projectLink.href=activeProject.webUrl;else projectLink.removeAttribute('href');
  const taskBranch=lockedToConversation && projectWorkspace ? (workspaceSync?.branch || conversation.branch || '') : '';
  $('#task-branch-field').classList.toggle('hidden',!taskBranch);
  $('#task-branch').textContent=taskBranch;$('#task-branch').title=taskBranch ? `任务分支 ${taskBranch} · 基线 ${repositoryBase(conversation)}` : '';
  $('.context-sep').classList.toggle('hidden',!projectWorkspace || (lockedToConversation && !(showProject && taskBranch)));
  renderStripActions(conversation);
  const detailsEmpty=$('#task-details-empty');detailsEmpty.classList.toggle('hidden',lockedToConversation);
  detailsEmpty.textContent=legacyTask?'这个旧任务还没有独立目录；可用输入框下方的「为旧任务创建目录」创建。':'发送第一条消息后创建任务目录。';
  const context=$('#workspace-context');
  const contextKey=JSON.stringify([conversation?.id,conversation?.engine,conversation?.vmId,workspaceState?.vmId,conversation?.cwd,conversation?.workspaceKind,conversation?.creationState,conversation?.creationError,conversation?.branch,workspaceSync?.branch,projectLabel]);
  if(context.dataset.signature!==contextKey){
  context.dataset.signature=contextKey;context.replaceChildren();
  if(conversation){
    const vm=conversation.vmId || workspaceState.vmId || '未知';
    const state=conversation.creationState==='failed'?'创建失败':conversation.creationState==='creating'?'创建中':'就绪';
    const branch=conversation.workspaceKind==='chat'?'本地文件':workspaceSync?.branch || conversation.branch || '正在核查…';
    const identity=el('span','workspace-identity',`VM ${vm} · ${branch} · ${state}`);
    identity.title=identity.textContent;
    const details=el('button','context-action',t("common.details",'详情'));details.type='button';
    details.onclick=()=>void askModal({title:t("project.details",'任务详情'),text:[
      `任务：${conversation.id}`,`Agent：${engineName(conversation.engine || 'pi')}`,`VM：${vm}`,`项目：${projectLabel || '无项目'}`,
      `本地路径：${conversation.cwd}`,`当前分支：${branch}`,`状态：${state}`,
      `最后核查：${workspaceSync?.lastRemoteAt || '尚未核查远端'}`,conversation.creationError
    ].filter(Boolean).join('\n'),okLabel:t("common.close",'关闭')});
    const path=el('code','workspace-path',conversation.cwd);path.title=conversation.cwd;
    const copy=el('button','context-action',t("workspace.copyPath",'复制路径'));copy.type='button';
    copy.onclick=async()=>{try{await navigator.clipboard.writeText(conversation.cwd);toast(t("workspace.copiedPath",'已复制完整路径'));}catch{const selection=window.getSelection();const range=document.createRange();range.selectNodeContents(path);selection.removeAllRanges();selection.addRange(range);toast('已选中完整路径，可复制');}};
    context.append(identity,details,path,copy);
    if(conversation.creationError){identity.textContent=`VM ${vm} · 创建失败：${conversation.creationError}`;identity.title=identity.textContent;identity.classList.add('workspace-error');}

  }
  }
  ui.projectSelect.title = activeProject ? activeProject.name : forges.github ? t("project.repoBoth",'Gitea / GitHub 仓库') : t("project.repoGitea",'Gitea 仓库');
  ui.projectSelect.setAttribute('aria-label', forges.github ? t("project.repoBoth",'Gitea / GitHub 仓库') : t("project.repoGitea",'Gitea 仓库'));
  if (![ADD_GITHUB,ADD_GITEA].includes(ui.projectSelect.value)) lastProjectValue = ui.projectSelect.value;
  ui.startBranch.title = conversation ? `当前对话固定使用 ${conversation.branch}` : t("project.newBranch",'新对话起始分支');
  ui.projectSelect.classList.toggle('locked', lockedToConversation);
  ui.startBranch.classList.toggle('locked', lockedToConversation);
}


// Identity fetch and WebSocket handshake need a deadline too: heartbeat only
// exists after onopen. Wake checks wall time because hidden-tab timers can pause.
function clearConnectionDeadline() {
  clearTimeout(connectionDeadline);connectionDeadline=null;connectionExpiresAt=0;
  connectionAbort?.abort();connectionAbort=null;
}
function expireConnectionAttempt(epoch) {
  if(epoch!==connectionEpoch)return;
  disconnectExecution();
  setConnection('连接超时，正在重试…','error');
  scheduleReconnect();
}
function clearHeartbeat() { heartbeat?.stop(); heartbeat=null; }
function clearModelsSyncTimer() { clearTimeout(modelsSyncTimer); modelsSyncTimer = null; }
function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  const attempt = reconnectAttempt++;
  const delay = Math.min(30000, 1000 * Math.pow(2, Math.min(attempt, 5))) * (0.8 + Math.random() * 0.4);
  reconnectTimer = setTimeout(connect, delay);
}
function forceReconnect(reason) {
  const ws=socket;
  if(!ws)return;
  // Use ordinary disconnect cleanup, including drafts and pending dialog answers.
  socketDisconnected(ws,{code:1006});
  ws.onopen=ws.onmessage=ws.onclose=ws.onerror=null;
  socket=null;
  try { ws.close(); } catch { /* already disconnected */ }
  setConnection('连接无响应，重连中…（'+reason+'）','error');
}
function armHeartbeat(ws) {
  clearHeartbeat();
  heartbeat=createSocketHeartbeat({
    sendPing:nonce=>{
      if(socket!==ws || ws.readyState!==WebSocket.OPEN)return false;
      // Transport liveness carries no task binding and remains available during takeover.
      try { ws.send(JSON.stringify({v:1,type:'ping',nonce})); return true; } catch { return false; }
    },
    onFailure:reason=>{if(socket===ws)forceReconnect(reason);},
  });
  if(document.visibilityState==='visible')heartbeat.start();
}
function resumeLiveSubscription() {
  if(!ui.thread.isConnected)return;
  if(document.visibilityState!=='visible')return;
  // Focus/pageshow/resume can arrive together while /auth/me is still pending.
  // Keep one recovery attempt; navigation can still replace it via connect().
  if(connectionExpiresAt && Date.now()>=connectionExpiresAt){expireConnectionAttempt(connectionEpoch);connect();return;}
  if(connectionAuthEpoch===connectionEpoch)return;
  if(maintenanceError){void refreshMaintenance();return;}
  if(socket?.readyState===WebSocket.CONNECTING)return;
  if (!socket || socket.readyState !== WebSocket.OPEN || !connected) { connect(); return; }
  heartbeat?.start();heartbeat?.probe();
  const now=Date.now();
  if(resumeMetadataEpoch===connectionEpoch && now-resumeMetadataAt<1000)return;
  resumeMetadataEpoch=connectionEpoch;resumeMetadataAt=now;
  // A healthy WS still has its original cookie. Recheck the tab's current
  // HTTP account before combining any new metadata with the retained view.
  const epoch=connectionEpoch;
  connectionAuthEpoch=epoch;
  void whoAmI(epoch,AbortSignal.timeout(10000),true).then(ok=>{
    if(!ok || epoch!==connectionEpoch || !connected)return;
    if(maintenanceSupported)void refreshMaintenance();
    send({ v: 1, type: 'list_sessions' });
    if (activeId && !takeoverBusy()) void conversationRepository.sync(activeId, { priority: 0 }).catch(() => {});
  }).finally(()=>{if(connectionAuthEpoch===epoch)connectionAuthEpoch=null;});
}
// This status belongs to the resident Web entry. Keep the existing document,
// transcript and original Files. A maintenance decision is never a prompt ACK.
function pauseForMaintenance(error){
  const entering=!maintenanceError;
  maintenanceError=error;
  if(filesAwaitingTransfer.length){
    draftFiles.push(...filesAwaitingTransfer);filesAwaitingTransfer=[];
  }
  if(entering){
    restoreQueuedPrompt();
    flushTextDraft();
    disconnectExecution();
    renderAttachments();
  }else clearConnectionDeadline();
  const message=error==='host_unavailable'
    ? 'Web 已连接，Host 暂未就绪。已保留当前对话和草稿，恢复后将核对原会话。'
    : error==='host_maintenance'
    ? 'Host 维护中，已暂停发送。可继续阅读和编辑草稿，未加载的历史暂不可用。'
    : 'Host 状态等待核实，已暂停发送。可继续阅读和编辑草稿。';
  setConnection(message,'error');
  syncStatus.update({conversationId:activeId,state:'offline',message});
  clearTimeout(maintenanceTimer);
  maintenanceTimer=setTimeout(refreshMaintenance,2000);
}
async function readMaintenance(epoch){
  if(!maintenanceSupported&&!maintenanceError)return true;
  const serial=++maintenanceRead;
  let status;
  try{
    const response=await fetch('/api/maintenance',{cache:'no-store',headers:!connected?{'x-coffee-resume':'1'}:{},signal:AbortSignal.timeout(4000)});
    if(epoch!==connectionEpoch||serial!==maintenanceRead)return false;
    if(response.status===401){revokeCachedIdentity();connect();return false;}
    if(!response.ok)throw Error('Maintenance status unavailable');
    status=await response.json();
    if(typeof status?.blocked!=='boolean')throw Error('Invalid maintenance status');
    if(epoch===connectionEpoch&&serial===maintenanceRead&&status.userScope===currentUser)
      releaseAccess(response.headers?.get?.('X-PI-Coffee-Operator')==='1');
  }catch{
    status={blocked:true,error:'maintenance_unknown'};
  }
  if(epoch!==connectionEpoch||serial!==maintenanceRead)return false;
  if('userScope' in status && status.userScope!==currentUser){
    revokeCachedIdentity();connect();return false;
  }
  if(!maintenanceProgress.update(status)){
    clearTimeout(maintenanceTimer);
    maintenanceTimer=setTimeout(refreshMaintenance,2000);
    return false;
  }
  if(status.blocked){
    pauseForMaintenance(['host_maintenance','host_unavailable'].includes(status.error)?status.error:'maintenance_unknown');
    return false;
  }
  maintenanceError=null;
  return true;
}
async function refreshMaintenance(){
  const epoch=connectionEpoch;
  clearTimeout(maintenanceTimer);
  if(maintenanceError && !await whoAmI(epoch,AbortSignal.timeout(5000),true))return;
  if(epoch!==connectionEpoch || !await readMaintenance(epoch) || epoch!==connectionEpoch)return;
  if(!connected){connect();return;}
  maintenanceTimer=setTimeout(refreshMaintenance,5000);
}
function disconnectExecution() {
  rememberDetachedExecution();
  clearTimeout(maintenanceTimer);
  clearDesktopReceipt();
  subagentBar.reset();
  clearTimeout(openHistoryTimer);pendingHistoryRead=null;admittedPrompt=null;
  goalControls.connection(false);
  clearConnectionDeadline();
  abandonPendingSettings();clearHeartbeat();clearModelsSyncTimer();clearTimeout(reconnectTimer);abandonRenames();unconfirmedUiAnswers();abandonPromptDelivery();
  connectionEpoch++;
  if(socket){socket.onopen=socket.onmessage=socket.onclose=socket.onerror=null;socket.close();socket=null;}
  opened=false;connected=false;historyReady=false;pendingOpenId=selectedPreparation()?.ready===false?'creating':null;activeBindingEpoch=null;
}
function connect() {
  disconnectExecution();
  const epoch=connectionEpoch;viewScheduler.setView(currentRenderView());
  connectionAuthEpoch=epoch;
  connectionAbort=new AbortController();
  connectionExpiresAt=Date.now()+10000;
  connectionDeadline=setTimeout(()=>expireConnectionAttempt(epoch),10000);
  setConnection('连接中…');
  whoAmI(epoch,connectionAbort.signal).then(async ok=>{
    if(ok && epoch===connectionEpoch && await readMaintenance(epoch) && epoch===connectionEpoch)connectSocket();
  }).finally(()=>{
    if(connectionAuthEpoch===epoch)connectionAuthEpoch=null;
  });
}
function connectSocket() {
  clearTimeout(reconnectTimer);clearHeartbeat();
  queuedRequests.clear();
  if (socket) { socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null; try { socket.close(); } catch { /* ignore */ } }
  opened = false;historyReady=false;
  pendingOpenId = selectedPreparation()?.ready===false?'creating':null;
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(scheme + '//' + location.host + '/ws');
  socket = ws;
  setConnection('连接中…');
  ws.onopen = () => {
    if (socket !== ws) return;
    clearConnectionDeadline();
    armHeartbeat(ws);
    if(maintenanceSupported)maintenanceTimer=setTimeout(refreshMaintenance,5000);
    setConnection(activeId?'正在核对原对话…':'已连接', 'ready');
    void loadRuntimeStatus();
    // Host handles frames sequentially: open the selected task before the full sidebar scan.
    if (activeId) openSession(activeId).catch(e=>toast(e.message));
    else if(prepareNew){prepareNew=false;openSession(null).catch(e=>toast(e.message));}
    else if(recoverableCreation())void loadWorkspace();
    send({ v: 1, type: 'list_sessions' });
    loadDraftModels();resetSlashCommands();loadSlashCommands();renderSlash();
  };
  ws.onmessage = (event) => {
    if(socket!==ws)return;
    let frame;
    try { frame = JSON.parse(event.data); } catch { return; }
    handleFrame(frame, ws);
  };
  ws.onclose = event => socketDisconnected(ws,event);
  ws.onerror = () => { if (socket === ws) setConnection('连接错误', 'error'); };
}
function socketDisconnected(ws,event) {
    if (socket !== ws) return;
    clearTimeout(maintenanceTimer);
    rememberDetachedExecution();
    subagentBar.reset();goalControls.connection(false);
    clearConnectionDeadline();
    clearHeartbeat();clearModelsSyncTimer();
    abandonRenames();unconfirmedUiAnswers();
    abandonPromptDelivery(`连接断开（代码 ${event?.code ?? '未知'}）`);
    queuedRequests.clear();
    if(!selectedPreparation())restoreQueuedPrompt();
    abandonPendingSettings();
    contextPending=null;
    opened = false;
    workspaceSync={...workspaceSync,state:'unknown',error:'VM 连接断开；显示上次已知值'};renderSyncState();renderProjectContext();
    syncStatus.update({conversationId:activeId,state:'offline',message:'连接中断，仍可阅读本地内容'});
    setConnection('连接断开，重连中…（恢复后核对原任务状态）', 'error');
    scheduleReconnect();
}

function restoreQueuedPrompt() {
  if (queuedPrompt === null) return;
  if(queuedPrompt.afterUpload){queuedPrompt=null;return;}
  const draft=queuedDraft();
  ui.prompt.value = [draft,ui.prompt.value!==draft?ui.prompt.value:''].filter(Boolean).join('\n\n');
  attachments = [...new Set([...(queuedPrompt.images || []),...attachments])];
  queuedPrompt = null;
  renderAttachments();
  autoGrow();
  if(!opened){setStreaming(false);showThinking(false);}
}
function applyCreationSettings(settings,selectedEngine){
  draftModel=settings.model;
  thinkingToApply=agentCapability(selectedEngine,'thinking',['pi','codex','claude'].includes(selectedEngine))&&draftModel&&settings.thinking?
    {level:settings.thinking,explicit:settings.thinkingExplicit}:null;
  contextToApply=modelControl(selectedEngine,'contextPreset')?settings.context:null;
  speedToApply=modelControl(selectedEngine,'speed')&&settings.speed==='fast'?settings.speed:null;
}
async function openSession(id) {
  if(!id)activeRecoveryGeneration=null;
  if(!connected){restoreQueuedPrompt();toast('等待 VM 连接就绪');return;}
  if (pendingOpenId) return;            // an open is already in flight on this socket
  if (opened) { connect(); return; }    // one socket owns one Session: start over
  let isCurrent=captureSelection({task:false});
  if(!id && !workspaceState){await loadWorkspace();if(!isCurrent())return;if(!workspaceState){restoreQueuedPrompt();toast('工作区服务尚未就绪');return;}}
  const existing=workspaceState?.conversations.find(c=>c.id===id);
  if((!id && workspaceState) || existing?.creationState==='failed' || existing?.creationState==='creating') {
    const workspaceKind=existing?.workspaceKind || $('#task-kind').value;
    const projectId=existing?.projectId || ui.projectSelect.value;
    if(workspaceKind==='project' && !projectId) {restoreQueuedPrompt();toast(forgeCapabilities().github ? '请先选择 Gitea 或 GitHub 仓库' : '请先选择 Gitea 项目');return;}
    const selectedEngine=existing?.engine || $("#task-engine").value;
    const durable=workspaceState?.capabilities?.taskPreparation;
    const queryOnly=Boolean(durable&&existing?.preparationId&&existing.preparationId===existing.id);
    const savedSettings=queryOnly&&creationRequest?.id===existing.id&&creationRequest.owner===currentUser&&creationRequest.engine===selectedEngine
      ? creationRequest.settings:null;
    const signature=JSON.stringify([currentUser,selectedEngine,workspaceKind,projectId,existing?.startBranch || ui.startBranch.value.trim()]);
    if(!creationRequest || creationRequest.signature!==signature)creationRequest={signature,id:existing?.id || sshmeDraftId || [...crypto.getRandomValues(new Uint8Array(16))].map(b=>b.toString(16).padStart(2,'0')).join('')};
    const settings=savedSettings??{model:draftModel?{provider:draftModel.provider,id:draftModel.id}:null,thinking:draftThinking,
      thinkingExplicit:draftThinkingExplicit,context:draftContextPreset,speed:draftSpeed};
    const preparation=durable?{id:creationRequest.id,user:currentUser,selection:taskSelectionEpoch,ready:false}:null;
    if(preparation){
      preparingCreation=preparation;
      // HTTP preparation belongs to this selection and may outlive its socket.
      isCurrent=()=>selectedPreparation()===preparation;
      Object.assign(creationRequest,{owner:currentUser,engine:selectedEngine,settings});
      if(queuedPrompt?.text){textDrafts.set(preparation.id,queuedDraft());textDrafts.flush();}
    }
    saveCreation();pendingOpenId='creating';refreshComposer();$('#create-task').disabled=true;$('#create-task').textContent=t("project.creating",'创建中…');
    try {
      const c=durable
        ? await prepareTask({operationId:creationRequest.id,targetTaskId:creationRequest.id,kind:workspaceKind==='chat'?'create-chat':'create-work',engine:selectedEngine,...(workspaceKind==='project'?{projectId,branch:existing?.startBranch||ui.startBranch.value.trim()||undefined}:{})},{request:workspaceApi,active:isCurrent,changed:operation=>{$('#create-task').textContent=preparationLabel(operation);},queryOnly,timeoutMs:130000})
        : await prepareLegacyTask({action:'conversation',id:creationRequest.id,workspaceKind,engine:selectedEngine,...(workspaceKind==='project'?{projectId,branch:existing?.startBranch||ui.startBranch.value.trim()||undefined}:{})},workspaceApi);
      if(!isCurrent())return;
      if(preparation&&c?.id!==preparation.id)throw Error('创建结果与原任务不一致，首条消息已保留');
      textDrafts.set(activeId,'');attachmentDrafts.delete(draftKey());
      id=c.id;
      activeId=id;rememberTask(id);workspaceSync=null;
      if(preparation)preparation.ready=true;
      else {applyCreationSettings(settings,selectedEngine);creationRequest=null;saveCreation();}
      rememberTextDraft();
      // The preparation coordinator has published a validated native binding.
      // Sidebar/file grants are independent and must never own first-message delivery.
      workspaceState={...workspaceState,conversations:[...(workspaceState?.conversations||[]).filter(task=>task.id!==c.id),c]};
      renderProjectContext();renderSessionList();void loadWorkspace();
    }catch(e){
      if(!isCurrent())return;
      pendingOpenId=null;toast(e.message);if(e.operation)preparationRecovery.open(e.operation);
      // The first message started this creation: give the draft back instead of a stuck "running" state.
      restoreQueuedPrompt();
      void loadWorkspace();return;
    }
    finally{if(isCurrent()){
      if(preparation&&!preparation.ready)preparingCreation=null;
      refreshComposer();$('#create-task').disabled=false;$('#create-task').textContent=t("project.retryCreate",'创建任务 / 重试');
    }}
  }
  if(!isCurrent())return;
  if(!connected){pendingOpenId=null;return;}
  pendingOpenId = id || 'new';
  const frame = { v: 1, type: 'open', nativeProtocol:1, recentHistory:true, displayMode, ...(preferDurableSync?{syncProtocol:2}:{}) };
  if (id) frame.sessionId = id;
  requestedResume=null;
  if (id && retainedStream?.id===id && retainedStream.user===currentUser &&
      retainedStream.mode===displayMode && retainedStream.selection===taskSelectionEpoch &&
      retainedStream.after>0 && conversationDisplay.mode==='native') {
    requestedResume=retainedStream;
    frame.resume={eventEpoch:retainedStream.eventEpoch,after:retainedStream.after};
  }
  if (!send(frame)) {
    pendingOpenId=null;
    if(selectedPreparation())forceReconnect('未能打开新任务');else restoreQueuedPrompt();
    return;
  }
  if (id) {
    const ws=socket, selection=taskSelectionEpoch, user=currentUser;
    pendingHistoryRead={ws,selection,user,id,frame,attempt:0,manual:false};
    clearTimeout(openHistoryTimer);
    openHistoryTimer=setTimeout(()=>{
      if(socket!==ws || !connected || id!==activeId || user!==currentUser || selection!==taskSelectionEpoch || historyReady || (!opened && pendingOpenId!==id))return;
      if(retriedSelection===selection){
        syncStatus.update({conversationId:id,state:'timeout',message:'尚未收到对话记录，可重试连接。草稿已保留。'});
        return;
      }
      retriedSelection=selection;
      connect();
    },20000);
  }
}
// Reissue only a known existing task's display open on the same bridge.
// There is no new-task preparation, user input or execution control here.
function currentHistoryRead(read){
  return read&&read===pendingHistoryRead&&read.ws===socket&&read.selection===taskSelectionEpoch&&
    read.user===currentUser&&read.id===activeId&&read.id===pendingOpenId&&
    read.frame.displayMode===displayMode&&connected&&!opened&&!maintenanceError;
}
async function retryHistoryOpen(read){
  if(!currentHistoryRead(read))return;
  clearTimeout(openHistoryTimer);read.manual=false;
  if(document.visibilityState!=='hidden'&&await whoAmI(connectionEpoch,AbortSignal.timeout(5000),true)&&
      currentHistoryRead(read)&&send(read.frame)){
    syncStatus.update({conversationId:read.id,state:'syncing',message:'正在重新读取历史…'});
    openHistoryTimer=setTimeout(()=>{
      if(currentHistoryRead(read)){
        read.manual=true;
        syncStatus.update({conversationId:read.id,state:'timeout',message:'读取尚未确认，可手动重试。'});
      }
    },10000);
    return;
  }
  if(currentHistoryRead(read)){
    read.manual=true;syncStatus.update({conversationId:read.id,state:'error',message:'请手动重试历史读取。'});
  }
}
function historyBusy(frame){
  const read=pendingHistoryRead;
  if(!currentHistoryRead(read)||frame.requestId)return false;
  const retry=historyRetry(frame,read.attempt);
  if(!retry)return false;
  clearTimeout(openHistoryTimer);
  restoreQueuedPrompt();
  if(filesAwaitingTransfer.length){
    draftFiles.push(...filesAwaitingTransfer);filesAwaitingTransfer=[];renderAttachments();
  }
  refreshComposer();
  read.manual=!retry.delay||document.visibilityState==='hidden';
  syncStatus.update({conversationId:read.id,state:read.manual?'error':'syncing',
    message:retry.message+(read.manual?'，草稿已保留，请手动重试。':'，已保留当前内容，稍后自动重试…')});
  if(!read.manual){
    read.attempt++;
    openHistoryTimer=setTimeout(()=>void retryHistoryOpen(read),retry.delay);
  }
  return true;
}
function afterOpened() {
  refreshComposer();
  if(supports('models') && !modelPending){
    const epoch=++modelsRequestEpoch;
    const id=activeId;
    clearModelsSyncTimer();
    send({ v: 1, type: 'get_models', requestId: 'models-sync-' + epoch });
    modelsSyncTimer=setTimeout(()=>{
      if(epoch!==modelsRequestEpoch || id!==activeId || models)return;
      toast('模型信息同步较慢，可继续输入；选择菜单将在同步后恢复');
      renderAgentSettings();refreshComposer();
    },8000);
  }
  if(supports('commands')){beginCommandRead();send({ v: 1, type: 'get_commands' });}
  if(supports('stats'))send({ v: 1, type: 'get_stats' });
}

function handleFrame(frame, ws) {
  if(frame.type==='pong'){
    if(socket===ws && heartbeat?.pong(frame.nonce))reconnectAttempt=0;
    return;
  }
  if(frame.conversationId&&frame.conversationId!==activeId&&frame.type!=='opened')return;
  if(activeBindingEpoch&&frame.bindingEpoch&&frame.bindingEpoch!==activeBindingEpoch&&!['opened','history','sync_changed'].includes(frame.type))return;
  switch (frame.type) {
    case 'sessions':
      if (mishuRosterEnabled && frame.mishuRoster) setMishuSecretary(frame.mishuRoster);
      void loadWorkspace();
      sessions = Array.isArray(frame.sessions) ? frame.sessions : [];
      recoverRunState();
      void completionSpeech?.refresh();
      syncCompletionReads();
      maybeReadCompletion();
      renderSessionList();
      renderHeader();
      return;
    case 'opened':
      void loadRuntimeStatus();
      if((pendingOpenId && pendingOpenId!=="new" && frame.sessionId!==pendingOpenId) ||
         (!pendingOpenId && activeId && frame.sessionId!==activeId) ||
         (frame.conversationId && frame.conversationId!==frame.sessionId))return;
      engine=frame.engine || workspaceState?.conversations.find(c=>c.id===frame.sessionId)?.engine || "pi";capabilities=frame.capabilities || null;models=null;resetSlashCommands();skillReloadScope=null;
      const sameTransfer=(transfer?.sessionId || transfer?.scope)===frame.sessionId;
      streamEpoch=frame.syncProtocol!==2 && typeof frame.eventEpoch==='string'?frame.eventEpoch:null;
      openedEventCursor=Number.isSafeInteger(frame.cursor)?frame.cursor:0;
      retainOnHistory=Boolean(streamEpoch && requestedResume && requestedResume===retainedStream &&
        requestedResume.eventEpoch===streamEpoch && requestedResume.after===frame.resumedAfter &&
        requestedResume.engine===engine && requestedResume.id===frame.sessionId &&
        requestedResume.recovery===(frame.recoveryGeneration||null) && frame.resumedAfter<=openedEventCursor);
      receivedEventCursor=retainOnHistory?frame.resumedAfter:0;
      nativeCursor=receivedEventCursor;
      requestedResume=null;
      openCompletionKey=completionKey(sessions.find(s=>s.id===frame.sessionId));
      liveCompletionStart=sessions.find(s=>s.id===frame.sessionId)?.completionId||openCompletionKey;
      opened = true;
      pendingOpenId = null;
      activeId = frame.sessionId;
      void refreshDesktopReceipt();
      if(creationRequest?.id===activeId&&creationRequest.owner===currentUser&&creationRequest.engine===engine&&creationRequest.settings){
        applyCreationSettings(creationRequest.settings,engine);
      }
      if(selectedPreparation()?.id===activeId)preparingCreation=null;
      activeControlEpoch=frame.controlEpoch||null;
      activeRecoveryGeneration=frame.recoveryGeneration||null;
      if(activeRecoveryGeneration){restoreQueuedPrompt();abandonPromptDelivery('任务已恢复；旧请求只保留为草稿，请核查历史后重新明确发送');}
      if (mishuEnabled && !mishuRosterEnabled) void mishuControls?.refresh().then(refreshComposer);
      restoreModelPreview();
      if(modelPreview&&modelPreview.engine!==engine){conversationModels.delete(activeId);modelPreview=null;}
      if(syncedView.active!==activeId){resetThread();selectConversationView(activeId);}
      subagentBar.opened(frame);
      activeBindingEpoch=frame.syncProtocol===2?frame.bindingEpoch:null;conversationDisplay.protocol(frame);
      renderPromptReceiptStatus();
      void refreshNativePromptReceipt();
      queuedRequests.clear();
      rememberTask(activeId);
      statsCache = null;
      // Keep the current view through the opened/history gap, even when
      // a fresh Host cannot acknowledge the cursor. History replaces it.
      if(!retainOnHistory && !previewVisible && !conversationDisplay.hasIndex && conversationDisplay.mode!=='native')resetThread();
      clearExtensionUi();
      if(!sameTransfer)resetTransfers();
      void loadWorkspace();
      workspaceChanges=null;selectedChangedPath=null;lastChangeCardSignature='';changeCardChecked='';if(workspaceDetailOpen)closeWorkspaceDetail();renderWorkspaceSummary();renderWorkspaceList();renderProjectContext();
      streaming = false;
  compacting = false;
      compacting=Boolean(frame.state?.isCompacting);
      setStreaming(Boolean(frame.state && frame.state.isStreaming));
      refreshComposer();
      renderHeader();
      renderSessionList();
      historyReady=false;catalogRequest=null;
      if(sessionHasNoModelControls()){
        if(draftModel || contextToApply==='maximum' || speedToApply){
          toast(queuedPrompt ? '当前会话不支持所选模型设置，消息已保留为草稿。' : '当前会话不支持所选模型设置。');
          restoreQueuedPrompt();
          rememberTextDraft();
        }
        draftModel=null;contextToApply=null;speedToApply=null;
      }else if(draftModel && (capabilities?.models ?? agentCapability(engine,'models',agentMetadata.has(engine)))){
        const chosen=draftModel;draftModel=null;chooseModel(chosen.provider,chosen.id);
      }
      if(!supports('models'))thinkingToApply=null;
      if(sessionHasNoThinkingControls() && thinkingToApply){
        if(thinkingToApply.explicit){
          toast(queuedPrompt ? '当前会话不支持所选思考强度，消息已保留为草稿。' : '当前会话不支持所选思考强度。');
          restoreQueuedPrompt();
          rememberTextDraft();
        }
        thinkingToApply=null;
      }
      afterOpened();
      if(engine==='codex'&&supports('commands'))goalControls.opened(activeId);else goalControls.reset();
      refreshComposer();
      return;
    case 'sync_changed':
      if(frame.sessionId===activeId)requestConversationSync();return;
    case 'mishu_report':
      if (frame.sessionId !== activeId || !historyReady) return;
      if (conversationDisplay.indexed) {requestConversationSync();return;}
      if (!nativeItems.has(frame.entry.id))
        nativeItems.set(frame.entry.id,pushAssistant(frame.entry.text,frame.entry));
      return;
    case 'mishu_watch':
      // Tier-1 MISHU watch notice: deterministic text, shown as a transient toast only.
      if(frame.notice&&typeof frame.notice.text==='string')toast(frame.notice.text.slice(0,300),6000);
      return;
    case 'history': {
      if (frame.sessionId !== activeId) return;
      if(activeBindingEpoch && frame.bindingEpoch && activeBindingEpoch!==frame.bindingEpoch)return;
      if(frame.displayMode && frame.displayMode!==displayMode){
        if(!historyReady && !displayRequest)requestDisplaySync();
        return;
      }
      if(retainOnHistory)queueControls.reset();
      if(!conversationDisplay.history(frame,{retainNative:retainOnHistory}))return;
      retainOnHistory=false;
      retainedStream=streamEpoch && !conversationDisplay.indexed
        ? {user:currentUser,id:activeId,mode:displayMode,selection:taskSelectionEpoch,engine,
           recovery:activeRecoveryGeneration,eventEpoch:streamEpoch,after:receivedEventCursor}
        : null;
      clearTimeout(openHistoryTimer);pendingHistoryRead=null;retriedSelection=null;historyReady=true;
      if(connected&&!maintenanceError)setConnection(streaming?t('connection.working','{engine} 正在工作…',{engine:engineName()}):'已连接','ready');
      reconcileAnswers();
      for(const upload of uploads)if(upload.uncertain)void reconcileUpload(upload);
      bindWorkspaceArtifacts();
      if(!conversationDisplay.indexed){completionProof=frame.completionId||(openCompletionKey?.startsWith('legacy:')?openCompletionKey:null);if(!streaming)liveCompletionStart=completionProof;maybeReadCompletion();}
      renderUncertainPrompts();if(!conversationDisplay.indexed)rememberRecentThread();refreshComposer();flushFirstPrompt();
      return;
    }
    case 'model_catalog':
      if(agentDraft?.catalogRequest===frame.requestId&&agentDraft.engine===frame.engine){agentDraft.catalogRequest=null;agentDraft.catalog=frame;stageAgentSetting('model',frame.models.find(m=>m.id===frame.current?.id&&m.provider===frame.current?.provider)||frame.models[0]);return;}
      void loadRuntimeStatus();
      if(!draftModelEngine() || frame.requestId!==catalogRequest || frame.engine!==draftModelEngine())return;
      catalogRequest=null;models={...frame,models:frame.models.map(model=>({
        ...model,
        ...(model.thinkingLevels===undefined&&model.provider===frame.current?.provider&&model.id===frame.current?.id?{thinkingLevels:frame.thinkingLevels||[],defaultThinkingLevel:frame.thinkingLevel}:{}),
      }))};
      if(draftModel && models.models.some(m=>m.provider===draftModel.provider && m.id===draftModel.id))models.current=draftModel;
      draftModel=models.current;syncDraftThinking();
      renderModels();refreshComposer();return;
    case 'models':
      if(sessionHasNoModelControls())return;
      if(frame.sessionId && frame.sessionId!==activeId)return;
      if(speedPending){
        if(frame.requestId!==speedPending.id)return;
        const wanted=speedPending.mode;clearSpeedPending();
        if(frame.speed?.mode!==wanted){restoreQueuedPrompt();toast('速度设置未得到确认，请重新选择');}
      }
      if(modelPending){
        if(!modelConfirmation || frame.requestId!==modelConfirmation)return;
        const confirmed=frame.current?.provider===modelTarget?.provider && frame.current?.id===modelTarget?.id;
        modelPending=null;modelTarget=null;modelConfirmation=null;
        if(!confirmed){thinkingToApply=null;restoreQueuedPrompt();toast('模型设置尚未得到确认，请重新选择');}
      } else if(frame.requestId && String(frame.requestId).startsWith('models-sync-')){
        const epoch=Number(String(frame.requestId).slice('models-sync-'.length));
        if(!Number.isFinite(epoch) || epoch!==modelsRequestEpoch)return;
        clearModelsSyncTimer();
      }
      models = frame;
      modelPreview=null;
      clearModelsSyncTimer();
      if(thinkingToApply && !thinkingPending){
        const wanted=thinkingToApply;thinkingToApply=null;
        if(frame.thinkingLevels?.includes(wanted.level)){
          if(wanted.level!==frame.thinkingLevel)chooseThinking(wanted.level);
        }else if(wanted.explicit){toast('所选模型不支持该思考强度，请重新选择');restoreQueuedPrompt();}
      }
      if(contextToApply){const wanted=contextToApply;contextToApply=null;if(frame.context&&wanted!==frame.context.preset){contextPending=requestId('context');send({v:1,type:'set_context',requestId:contextPending,preset:wanted});}else if(wanted==='maximum'&&!frame.context){toast('Host 尚不支持上下文设置，请稍后刷新');restoreQueuedPrompt();}}
      if(speedToApply&&!contextPending&&!thinkingPending&&!thinkingToApply&&!modelPending){const wanted=speedToApply;speedToApply=null;
        if(frame.speed&&frame.speed.mode!==wanted)applySpeed(wanted);
        else if(wanted==='fast'&&!frame.speed){restoreQueuedPrompt();toast('Host 尚不支持高速模式，消息未发送');}
      }
      rememberModelPreview();refreshComposer();
      renderModels();flushFirstPrompt();
      return;
    case 'command_catalog':
      if(opened||activeId||frame.engine!==$('#task-engine').value||frame.requestId!==commandRequest)return;
      acceptCommands(frame.commands);
      return;
    case 'commands':
      if(opened && capabilities?.commands===false)return;
      acceptCommands(frame.commands);
      return;
    case 'agent_command_result': {
      if(goalControls.receive(frame))return;
      const pending=nativeCommandRequests.get(frame.requestId);if(!pending)return;
      nativeCommandRequests.delete(frame.requestId);clearTimeout(pending.timer);
      if(pending.id!==activeId||pending.user!==currentUser||pending.epoch!==taskSelectionEpoch||frame.sessionId!==activeId)return;
      if(ui.prompt.value.trim()===pending.text){ui.prompt.value='';autoGrow();refreshComposer();}
      showNativeCommandResult(frame.name,frame.text);return;
    }
    case 'stats':
      if (frame.sessionId === activeId) { statsCache = frame.stats; renderStats(); }
      return;
    case 'extensions':
      if (frame.sessionId !== activeId) return;
      renderPlugins(Array.isArray(frame.extensions) ? frame.extensions : []);
      return;
    case 'transfer':
      setTimeout(()=>{if(workspaceState) {renderWorkspaceList();void refreshWorkspaceChanges(false).catch(()=>undefined);}},0);
      if (frame.sessionId !== activeId) return;
      transferRevision++;transfer = normalizeTransferGrant(frame, frame.sessionId);
      refreshToolDownloadLinks();
      renderUploadLogCard(); // relink rows with the fresh token
      bindWorkspaceArtifacts();
      if (filesAwaitingTransfer.length) { const queued = filesAwaitingTransfer; filesAwaitingTransfer = []; void uploadFiles(queued); }
      return;
    case 'queue_state': {
      if(frame.sessionId!==activeId)return;
      const items=frame.items||[];
      for(const row of items){
        if(['pending','sending'].includes(row.status)&&belongsToOpenPrompt(promptOutbox.get(row.requestId))){
          confirmPromptDelivery(row.requestId);
          queuedRequests.delete(row.requestId);
        }
      }
      queueControls.update(items);refreshComposer();return;
    }
    case 'native_prompt_accepted':
      if(opened&&frame.sessionId===activeId)confirmNativePrompt(frame.requestId,frame.bindingEpoch);
      return;
    case 'ack':
      if(frame.operation==='set_display_mode'&&frame.requestId===displayRequest){clearTimeout(displayTimer);displayRequest=null;return;}
      // Acceptance is known even if the connection drops before the turn ends.
      if(frame.operation==='prompt'){admittedPrompt=frame.requestId;if(frame.controlEpoch)activeControlEpoch=frame.controlEpoch;}
      if(['prompt','steer','follow_up'].includes(frame.operation))confirmPromptDelivery(frame.requestId);
      if(frame.operation==='ui_response'){confirmUiAnswer(frame.requestId);return;}
      if(frame.operation==='rename_session' && pendingRenames.has(frame.requestId)){
        const renamed=pendingRenames.get(frame.requestId);pendingRenames.delete(frame.requestId);
        const session=sessions.find(s=>s.id===renamed.sessionId);if(session)session.name=renamed.name;
        renderSessionList();renderHeader();if(searchOpen)renderSearchResults();
        toast(t("chat.renamed",'已重命名'));send({v:1,type:'list_sessions'});return;
      }
      if(frame.operation==='queue_action'&&queueControls.ack(frame.requestId))return;
      // Host treats queued input as a new prompt if the previous run already ended.
      if (frame.operation === 'prompt') queuedRequests.delete(frame.requestId);
      if (frame.operation === 'steer' || frame.operation === 'follow_up') toast(frame.operation === 'steer' ? t("chat.interjected",'已插话') : t("chat.queued",'已排队'));
      if(frame.operation==='set_thinking'&&frame.requestId===thinkingPending){thinkingPending=null;refreshComposer();flushFirstPrompt();}
      if(frame.operation==='set_model'&&frame.requestId===modelPending){
        modelConfirmation=requestId('model-state');send({v:1,type:'get_models',requestId:modelConfirmation});
      }
      if(frame.operation==='set_thinking')send({v:1,type:'get_models'});
      if(frame.operation==='set_context'&&frame.requestId===contextPending){contextPending=null;send({v:1,type:'get_stats'});}
      if (frame.operation === 'compact') send({ v: 1, type: 'get_stats' });
      return;
    case 'answer_deliveries_changed':
      if(frame.sessionId===activeId){refreshSettledFiles();answerDeliveries.refresh(true);}
      return;
    case 'resync_required':
      if(frame.sessionId!==activeId)return;
      retainedStream=null;
      pushNote('正在运行的这一段输出有部分未能补放；已完成的消息以上方历史为准。');
      return;
    case 'event': {
      if(frame.sessionId!==activeId)return;
      if(['agent_start','run_started'].includes(frame.event?.type)&&belongsToOpenPrompt(promptOutbox.get(frame.requestId)))confirmPromptDelivery(frame.requestId);
      if(frame.displayMode&&frame.displayMode!==displayMode&&isProcessEvent(frame.event)){
        return;
      }
      if(Number.isSafeInteger(frame.cursor)){
        if(frame.controlEpoch&&frame.cursor>=receivedEventCursor)activeControlEpoch=frame.controlEpoch;
        // Pending questions can legitimately predate the retained replay window.
        if(retainedStream && frame.cursor<=retainedStream.after &&
           !['native_request','extension_ui_request'].includes(frame.event?.type))return;
        receivedEventCursor=Math.max(receivedEventCursor,frame.cursor);
        if(retainedStream)retainedStream.after=receivedEventCursor;
      }
      if(engine!=="pi" && frame.cursor){if(frame.cursor<=nativeCursor && frame.event?.type!=="native_request")return;nativeCursor=Math.max(nativeCursor,frame.cursor);}
      if(frame.event?.type==='subagent_count'){subagentBar.update(frame);return;}
      if(conversationDisplay.indexed){
        requestConversationSync();
        if(isTranscriptEvent(frame.event))return;
      }
      const observed=['native_request','extension_ui_request'].includes(frame.event?.type)
        ? {...frame.event,controlEpoch:frame.controlEpoch,dialogCursor:frame.cursor}:frame.event;
      handleEvent(observed || {},{replayed:Number.isSafeInteger(frame.cursor)&&frame.cursor<=openedEventCursor});
      maybeReadCompletion();scheduleRecentThread();
      return;
    }
    case 'error':
      if(frame.code==='host_maintenance'||frame.code==='maintenance_unknown'){
        pauseForMaintenance(frame.code);return;
      }
      if(historyBusy(frame))return;
      if(goalControls.receive(frame))return;
      if(agentSaveBusy&&frame.requestId&&[modelPending,thinkingPending,contextPending,speedPending?.id].includes(frame.requestId))agentSaveFailure=frame.message;
      if(nativeCommandRequests.has(frame.requestId)){const pending=nativeCommandRequests.get(frame.requestId);nativeCommandRequests.delete(frame.requestId);clearTimeout(pending.timer);if(pending.id===activeId&&pending.user===currentUser&&pending.epoch===taskSelectionEpoch)toast(frame.message);return;}

      if(frame.requestId?.startsWith('display-')){if(frame.requestId===displayRequest){clearTimeout(displayTimer);displayRequest=null;toast('上下文显示读取失败，可重新选择当前模式重试：'+frame.message);}return;}
      if(speedPending&&frame.requestId===speedPending.id){clearSpeedPending();speedToApply=null;restoreQueuedPrompt();toast('速度设置失败：'+frame.message);renderAgentSettings();refreshComposer();return;}
      void loadRuntimeStatus();
      if(frame.code==='metadata_unavailable'){
        if(modelConfirmation&&frame.requestId===modelConfirmation){abandonPendingSettings();toast('模型设置确认失败，输入已保留');refreshComposer();return;}
        if(frame.operation==='get_commands'||(frame.operation==='get_command_catalog'&&frame.requestId===commandRequest))failCommandRead('读取命令超时或失败');
        if(frame.operation==='get_model_catalog'&&frame.requestId===catalogRequest){catalogRequest=null;refreshComposer();}
        toast('辅助信息读取失败，当前任务仍可继续：'+frame.message,5000);return;
      }
      if(frame.code==='list_unavailable'){toast('对话列表暂时加载失败，当前对话仍可使用',5000);return;}
      if(rejectUiAnswer(frame))return;
      if(pendingRenames.delete(frame.requestId)){toast('重命名失败：'+frame.message,5000);return;}
      if(frame.requestId?.startsWith('queue-')){queueControls.error(frame.requestId,frame.message);return;}
      if(thinkingPending&&frame.requestId===thinkingPending){thinkingPending=null;thinkingToApply=null;restoreQueuedPrompt();toast('思考强度设置失败：'+frame.message);renderModels();refreshComposer();return;}
      if(contextPending&&frame.requestId===contextPending){contextPending=null;contextToApply=null;restoreQueuedPrompt();toast('上下文设置未生效：'+frame.message);refreshComposer();return;} {
      if(commandRequest&&frame.requestId===commandRequest){failCommandRead('读取命令失败：'+frame.message);return;}
      const rejectedQueuedInput = queuedRequests.delete(frame.requestId);
      if (pendingDelivery === frame.requestId) pendingDelivery = null;
      if (pendingPromptRequestId === frame.requestId) pendingPromptRequestId = null;
      if(latestCodexSubmission&&latestCodexSubmission.id===frame.requestId&&latestCodexSubmission.phase!=='native')clearPromptReceiptStatus();
      const rejectedPrompt=promptOutbox.get(frame.requestId);
      if(rejectedPrompt){rejectedPrompt.uncertain=true;rejectedPrompt.reason='请求返回错误：'+frame.code;renderUncertainPrompts();}
      if(modelPending && frame.requestId===modelPending){modelPending=null;modelTarget=null;modelConfirmation=null;thinkingToApply=null;renderModels();refreshComposer();}
      // A transient native-open failure does not make the cached transcript invalid.
      // Identity, binding and lifecycle changes still invalidate it at their own boundaries.
      if(!opened&&pendingOpenId&&activeId&&frame.code!=='operation_failed')invalidatePreview(activeId);
      pushNote(launchFailureText(frame) || ('错误（' + frame.code + '）：' + frame.message), true);
      if (!rejectedQueuedInput && (rejectedPrompt || (frame.requestId && frame.requestId===admittedPrompt))) {
        admittedPrompt=null;setStreaming(frame.code === 'busy' && frame.runActive === true);
      }
      if (!opened || frame.code === 'not_open' || frame.code === 'already_open') {pendingOpenId = null;syncStatus.update({conversationId:activeId,state:'error',message:'同步失败，可重试'});}
      if (queuedPrompt !== null && frame.code !== 'busy') {restoreQueuedPrompt();refreshComposer();}
      if (frame.fatal) ws.close();
      return;
    }
    default:
      return;
  }
}

// A status strip survives history replacement, but never a user/task switch.
// Only the scoped local journal can restore a receipt after a reconnect.
const desktopStatus=document.createElement('div');
desktopStatus.id='desktop-receipt-status';
desktopStatus.className='conversation-sync-status';
desktopStatus.setAttribute('role','status');
desktopStatus.hidden=true;
$('#conversation-sync-status').after(desktopStatus);
let desktopRead=0,desktopSelection=null,desktopReceipt=null;
function clearDesktopReceipt(){
  desktopRead++;desktopReceipt=null;desktopSelection=null;
  desktopStatus.hidden=true;desktopStatus.textContent='';desktopStatus.removeAttribute('title');
}
function desktopSummary(receipt){
  const op=receipt.operation;
  const outcome=op?.status||receipt.outcome;
  const uncertain=outcome==='effect_unknown'||receipt.outcome==='effect_unknown';
  const stop=receipt.confirmed===true?'桌面控制已停止。':'尚未确认桌面控制已停止。';
  const result=uncertain?'上次操作结果未知，请先核对，不要重复执行。':
    op?.dispatch==='not_sent'?'上次操作未发出。':
    outcome==='delivered'?'输入已送达，操作结果以回读为准。':
    outcome==='verified'?'上次操作已核验。':outcome==='refused'?'上次操作已拒绝。':'';
  const display=receipt.displayReturned===false?'unconfirmed':receipt.display;
  const screen=display==='unconfirmed'?'显示会话归还未确认。':display==='returned'?'显示会话已归还。':
    display==='failed'?'显示会话申请失败。':'';
  const doc=receipt.document,check=doc?.file||op?.file;
  const fileFailed=['missing','mismatch','unchanged','file_unavailable','receipt_unavailable'].includes(check);
  const file=check==='disk_verified'?
    (doc?.progress==='reopened'?'上次保存的文件已落盘，重开内容已核验。':
     doc?.progress==='waiting_reopen'?'上次保存的文件已落盘，尚未核验重开内容。':'文件已独立核验。'):
    fileFailed?'上次文件核验未通过。':check==='observed'||check==='changed'?'已观察到文件，内容未核验。':'';
  const source=receipt.purpose==='saved'?'已保存的 SSH 连接 · ':receipt.purpose==='sshme'?'个人协助 · ':'';
  return {text:source+stop+result+file+screen,pending:uncertain||receipt.confirmed!==true||display==='unconfirmed'||display==='failed'||fileFailed};
}
function renderDesktopReceipt(){
  if(!desktopReceipt)return;
  const {receipt}=desktopReceipt;
  const {text,pending}=desktopSummary(receipt);
  desktopStatus.hidden=!pending&&!receipt.document&&displayMode!=='detailed';
  desktopStatus.dataset.state=pending?'error':'confirmed';
  if(desktopStatus.textContent!==text)desktopStatus.textContent=text;
  const id=receipt.operation?.operationId;
  const fileId=receipt.document?.operationId;
  const validId=value=>typeof value==='string'&&/^[a-f0-9-]{36}$/i.test(value);
  const op=receipt.operation;
  const fact=(label,value)=>typeof value==='string'&&/^[a-z_]{1,48}$/.test(value)?label+' '+value:'';
  desktopStatus.title=[validId(id)?'操作号 '+id:'',validId(fileId)&&fileId!==id?'文档操作号 '+fileId:'',
    fact('阶段',op?.phase),fact('原因',op?.reason),fact('效果',op?.effect)].filter(Boolean).join(' · ');
}
async function refreshDesktopReceipt(force=false){
  const task=currentTask();
  if(!opened||!connected||task?.workspaceKind!=='project'||task.archived||!['pi','codex'].includes(task.engine||'pi')){
    clearDesktopReceipt();return;
  }
  const key=JSON.stringify([currentUser,activeId,taskSelectionEpoch,connectionEpoch,task.createdAt,
    task.recoveryReceipt?.operationId,task.contextReset?.id,task.engine,task.takeover?.id,task.retainedNativeIds?.at(-1)]);
  if(desktopSelection!==key){clearDesktopReceipt();desktopSelection=key;}
  else if(!force)return;
  const request=++desktopRead,current=captureSelection(),id=activeId;
  try{
    const response=await fetch('/api/conversations/'+encodeURIComponent(id)+'/desktop-receipt',
      {cache:'no-store',signal:AbortSignal.timeout(5000)});
    if(request!==desktopRead||!current())return;
    if(response.status===404){desktopReceipt=null;desktopStatus.hidden=true;desktopStatus.textContent='';desktopStatus.removeAttribute('title');return;}
    if(!response.ok)throw Error('unavailable');
    const data=await response.json();
    if(request!==desktopRead||!current()||data.conversationId!==id||data.userScope!==currentUser)return;
    const {receipt,binding}=data;
    if(!receipt){desktopReceipt=null;desktopStatus.hidden=true;desktopStatus.textContent='';desktopStatus.removeAttribute('title');return;}
    if(!Number.isSafeInteger(receipt.revision)||typeof binding!=='string')return;
    if(binding===desktopReceipt?.binding&&receipt.revision<=desktopReceipt.receipt.revision)return;
    desktopReceipt={binding,receipt};renderDesktopReceipt();
  }catch{
    if(request===desktopRead&&current()&&force){
      desktopReceipt=null;desktopStatus.hidden=false;desktopStatus.dataset.state='error';desktopStatus.removeAttribute('title');
      desktopStatus.textContent='桌面回执暂不可用，请先核对操作结果。';
    }
  }
}

function handleEvent(event,{replayed=false}={}) {
  const type = event.type;
  if(type==='goal_updated'||type==='goal_unavailable'){if(!replayed)goalControls.event(event);return;}
  if(type==='desktop_receipt_changed'){
    if(!replayed){clearDesktopReceipt();void refreshDesktopReceipt(true);}
    return;
  }
  if(type==='desktop_stopped'){
    if(replayed)return;
    if(Number.isSafeInteger(event.revision)){void refreshDesktopReceipt(true);return;}
    // Older Hosts and failures before persistence can only emit the live warning.
    const {text,pending}=desktopSummary(event);
    if(pending||displayMode==='detailed')pushNote(text,pending);
    return;
  }
  if(type==='display_boundary'){currentAssistant=undefined;return;}
  if(type==='display_notice'){if(displayMode==='detailed')pushNote(event.text,Boolean(event.error));return;}

  if (type === 'agent_start') {admittedPrompt=null;startCompletionReadRun(replayed); setStreaming(true); showThinking(true); currentAssistant = undefined; retryNote = undefined; return; }
  if (type === 'tool_execution_update') {
    // Live output of a running command: refresh the card at most once per frame.
    const entry = event.toolCallId && openTools.get(event.toolCallId);
    if (!entry || entry.done) return;
    entry.result = toolResultText(event.partialResult);
    scheduleEntryRender(entry,true);
    return;
  }
  if (type === 'turn_diff') { scheduleTurnDiffRefresh(); return; }
  if(type==='run_started'){admittedPrompt=null;startCompletionReadRun(replayed);setStreaming(true);showThinking(true);return;}
  if(type==='message_delta' || type==='message_completed'){
    showThinking(false);let entry=nativeItems.get(event.id);
    if(!entry){entry=pushAssistant('');nativeItems.set(event.id,entry);}
    if(type==='message_completed'&&typeof event.id==='string')entry.sourceMessageKey='native-message:'+event.id;
    entry.text=type==='message_completed'?(event.text||''):entry.text+(event.delta||'');scheduleEntryRender(entry,false,type==='message_completed');return;
  }
  if(type==='tool_update'){
    showThinking(false);let entry=nativeItems.get(event.id);
    if(!entry){entry=pushTool({name:event.name||'Tool',args:event.args||{},result:'',done:false});nativeItems.set(event.id,entry);}
    if(event.name)entry.name=event.name;if(event.args)entry.args=event.args;if(event.result!==undefined)entry.result=event.result;
    entry.done=event.status!=='inProgress';entry.error=Boolean(event.isError);scheduleEntryRender(entry,true);return;
  }
  if(type==='native_request'){handleExtensionUi(event);return;}
  if(type==='background_state'){ui.status.textContent=event.known?(event.active?`后台任务：${event.active}`:'后台任务已结束'):'后台任务状态未知';return;}
  if(type==='run_completed'){
    if(recoveringTask&&event.status==='interrupted'){
      recoveryNotice('上次运行已中断，未自动续跑。');recoveringTask=null;
    }
    liveCompletionSettled=true;
    refreshSettledFiles();
    queuedRequests.clear();
    pendingDelivery=null;setStreaming(false);notifyFinished();clearExtensionUi({preserveReplies:true});
    if(supports('models'))send({v:1,type:'get_models'});
    if(supports('stats'))send({v:1,type:'get_stats'});
    if(event.status!=='completed')pushNote(event.message || (event.status==='interrupted'?'当前轮次已停止':'本轮运行失败，请检查保存的结果'),event.status!=='interrupted');
    void refreshWorkspaceChanges(false).then(()=>maybeRenderChangesCard(true)).catch(()=>undefined);
    refreshSettledDiff();
    return;
  }


  const delta = event.assistantMessageEvent;
  if (delta && delta.type === 'thinking_delta') { showThinking(true); return; }
  if (delta && delta.type === 'text_delta') {
    showThinking(false);
    if (!currentAssistant) currentAssistant = pushAssistant('');
    currentAssistant.text += delta.delta || '';
    scheduleAssistantRender();
    return;
  }
  if (type === 'tool_execution_start') {
    showThinking(false);
    currentAssistant = undefined;
    const entry = pushTool({ name: event.toolName, args: event.args, result: '', done: false, error: false });
    if (event.toolCallId) openTools.set(event.toolCallId, entry);
    lastTool = entry;
    return;
  }
  if (type === 'tool_execution_end') {
    const entry = (event.toolCallId && openTools.get(event.toolCallId)) || lastTool;
    if (entry) {
      entry.done = true;
      entry.error = Boolean(event.isError);
      entry.result = toolResultText(event.result);
      entry.details = toolResultDetails(event.result);
      scheduleEntryRender(entry,true);
      if (event.toolCallId) openTools.delete(event.toolCallId);
    }
    if (currentActivity) updateActivity(currentActivity, activityCount, openTools.size > 0);
    showThinking(true);
    return;
  }
  if (type === 'queue_update') { renderQueue(event); return; }
  if (type === 'extension_ui_request') { handleExtensionUi(event); return; }
  if (type === 'transfer_progress' || type === 'transfer_complete' || type === 'transfer_failed') { handleTransferEvent(event); return; }
  if(type==='message_end'&&event.message?.role==='assistant'&&event.message.stopReason!=='error'){
    const text=typeof event.text==='string'?event.text:customMessageText(event.message.content);
    if(text){const entry=currentAssistant||pushAssistant('');entry.text=text;entry.sourceMessageKey=typeof event.message.timestamp==='number'&&Number.isSafeInteger(event.message.timestamp)?'pi-message:'+event.message.timestamp:typeof event.id==='string'?'native-message:'+event.id:undefined;scheduleEntryRender(entry,false,true);currentAssistant=undefined;}
    return;
  }
  if (type === 'message_end' && event.message && event.message.stopReason === 'error') { pushNote('模型调用失败：' + (event.message.errorMessage || '未知错误'), true); offerContextRecovery(event.message.errorMessage); return; }
  if (type === 'message_end' && event.message && event.message.role === 'custom' && event.message.display === true) {
    const text = customMessageText(event.message.content);
    if (text.trim()) { currentAssistant = undefined; showThinking(false); pushNote(text.slice(0, 8000)); }
    return;
  }

  if (type === 'auto_retry_start') {
    // One note per turn, updated in place: Codex can retry many times in a row.
    const text = '上游暂时不可用，正在重试（' + event.attempt + '/' + event.maxAttempts + '）…';
    if (retryNote && retryNote.node.isConnected) { retryNote.text = text; retryNote.node.textContent = text; } else retryNote = pushNote(text);
    return;
  }
  if(type==='context_operation'){compacting=event.active===true;refreshComposer();if(!compacting && event.success===false)pushNote(event.message || '压缩未完成，原对话保留。',true);if(!compacting && event.success===true)pushNote(engine==='pi'||event.mode==='handoff' ? '交接压缩完成，已保留原对话和历史。' : '上下文压缩完成。');return;}
  if (type === 'compaction_end') { if(compacting)return; const notice = compactionNotice(event); pushNote(notice.text, notice.failure); send({ v: 1, type: 'get_stats' }); return; }

  if (type === 'agent_settled') {
    liveCompletionSettled=true;
    refreshSettledFiles();
    queuedRequests.clear();
    pendingDelivery=null;
    setStreaming(false);
    notifyFinished();
    for (const entry of openTools.values()) { entry.done = true; scheduleEntryRender(entry,true); }
    openTools.clear();
    renderQueue({ steering: [], followUp: [] });
    // Any dialog still open was resolved by Pi (timeout/default); drop it.
    if (uiCurrent || uiQueue.length) { uiQueue.length = 0; closeUiDialog(); }
    send({ v: 1, type: 'get_stats' });
    void refreshWorkspaceChanges(false).then(() => maybeRenderChangesCard(true)).catch(() => undefined);
    refreshSettledDiff();
  }
}
function flushToolFills() {
  for (const entry of pendingToolFills) {
    const wasScrolled = nearBottom();
    fillToolCard(entry.node, entry);
    if (!entry.node.open && !entry.node.dataset.userToggled) entry.node.open = true;   // show output as it arrives
    const out = entry.node.querySelector('.tool-out');
    if (out) out.scrollTop = out.scrollHeight;
    if (wasScrolled) scrollToEnd();
  }
  pendingToolFills.clear();
}
ui.thread.addEventListener('toggle', (event) => { if (event.target.classList?.contains('tool')) event.target.dataset.userToggled = '1'; }, true);

// ---------- finished-while-away notification ----------
function notifyFinished() {
  if (!document.hidden) return;
  finishedWhileHidden = true;
  renderHeader();
  if (preferences.notify) {
    const session = sessions.find((s) => s.id === activeId);
    try {
      const n = new Notification('PI Coffee · 这一轮完成了', { body: session ? sessionTitle(session) : '对话', tag: 'pi-coffee-' + activeId });
      n.onclick = () => { window.focus(); n.close(); };
    } catch { /* notifications unavailable */ }
  }
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && finishedWhileHidden) { finishedWhileHidden = false; renderHeader(); }
  if (!document.hidden && workspaceState) void loadWorkspace();
});
function customMessageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((p) => p && p.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n');
}

// ---------- extension UI (Pi ctx.ui.* over RPC) ----------
const extStatuses = new Map();   // statusKey -> text
const extWidgets = new Map();    // widgetKey -> { lines, placement }
const uiQueue = [];              // pending dialog requests, shown one at a time
const uiSeen = new Set();        // request ids already shown or answered
let uiCurrent = null;
const pendingUiAnswers=new Map(),uiDrafts=new Map();
// Only opaque identities survive a lost acknowledgement. Never retain an
// approval value, secret answer or a replayable command in the lookup table.
const detachedAnswers=new Map();
function rememberAnswer(requestId,pending){
  detachedAnswers.set(pending.key,{requestId,user:currentUser,task:pending.sessionId,
    controlEpoch:pending.question.controlEpoch,dialogCursor:pending.question.dialogCursor});
  while(detachedAnswers.size>64)detachedAnswers.delete(detachedAnswers.keys().next().value);
}
function reconcileAnswers(){
  for(const [key,answer] of detachedAnswers){
    if(answer.task!==activeId||answer.user!==currentUser)continue;
    void originalReceipt('control',{requestId:answer.requestId}).then(receipt=>{
      if(!receipt||detachedAnswers.get(key)!==answer||receipt.operation!=='ui_response'||
        receipt.state!=='confirmed'||receipt.controlEpoch!==answer.controlEpoch||
        receipt.dialogCursor!==answer.dialogCursor)return;
      detachedAnswers.delete(key);
      uiDrafts.delete(key);
      if(uiCurrent&&uiDraftKey(uiCurrent)===key){closeUiDialog();showNextUiDialog();}
      toast(t("ui.replyConfirmed",'原问题的回答已确认。'));
    }).catch(()=>{});
  }
}
const uiDraftKey=req=>JSON.stringify([currentUser,activeId,req.id,req.controlEpoch,req.controlEpoch?req.dialogCursor:null]);
function rememberUiDraft(){
  if(!uiCurrent||uiCurrent.secret)return;
  const value=uiCurrent.method==='input'?ui.uiInput.value:uiCurrent.method==='editor'?ui.uiEditor.value:undefined;
  if(value===undefined)return;
  const key=uiDraftKey(uiCurrent);uiDrafts.delete(key);uiDrafts.set(key,value);
  while(uiDrafts.size>10)uiDrafts.delete(uiDrafts.keys().next().value);
}
function uiSending(value){
  ui.uiOk.disabled=ui.uiNo.disabled=ui.uiCancel.disabled=ui.uiInput.disabled=ui.uiEditor.disabled=value;
  ui.uiOptions.querySelectorAll('button').forEach(button=>{button.disabled=value;});
}
function unconfirmedUiAnswers(){
  if(!pendingUiAnswers.size)return;
  for(const [id,pending] of pendingUiAnswers)rememberAnswer(id,pending);
  pendingUiAnswers.clear();
  if(uiCurrent){
    uiCurrent.deliveryUncertain=true;uiSending(true);
    ui.uiMeta.textContent='连接已断开，回答尚未确认，重新连接后请核对。';
  }
}
ui.uiInput.addEventListener('input',rememberUiDraft);ui.uiEditor.addEventListener('input',rememberUiDraft);

function handleExtensionUi(event) {
  switch (event.method) {
    case 'notify':
      pushNote(String(event.message || ''), event.notifyType === 'error');
      offerContextRecovery(event.message);
      return;
    case 'setStatus':
      if (event.statusText === undefined || event.statusText === null || event.statusText === '') extStatuses.delete(event.statusKey);
      else extStatuses.set(event.statusKey, String(event.statusText));
      renderExtStatus();
      return;
    case 'setWidget':
      if (!Array.isArray(event.widgetLines) || event.widgetLines.length === 0) extWidgets.delete(event.widgetKey);
      else extWidgets.set(event.widgetKey, { lines: event.widgetLines.map(String), placement: event.widgetPlacement || 'aboveEditor' });
      renderWidgets();
      return;
    case 'setTitle':
      // Pi means the terminal title; here it is informational only.
      return;
    case 'set_editor_text':
      ui.prompt.value = String(event.text || '');
      autoGrow();
      refreshComposer();
      return;
    case 'select':
    case 'confirm':
    case 'input':
    case 'editor':
      if (!event.id || uiSeen.has(uiDraftKey(event))) return;
      uiSeen.add(uiDraftKey(event));
      uiQueue.push(event);
      pushNote((event.type==='native_request'?'Agent 请求你的输入：':'扩展请求你的输入：') + (event.title || event.method));
      showNextUiDialog();
      return;
    default:
      return;
  }
}

function renderExtStatus() {
  ui.extStatus.innerHTML = '';
  for (const [key, text] of extStatuses) {
    const chip = el('span', 'ext-chip', text);
    chip.title = key;
    ui.extStatus.appendChild(chip);
  }
}
function renderWidgets() {
  ui.widgets.innerHTML = '';
  ui.widgets.classList.toggle('hidden', extWidgets.size === 0);
  for (const [key, widget] of extWidgets) {
    const box = el('pre', 'widget');
    box.title = key;
    box.textContent = widget.lines.join('\n');
    ui.widgets.appendChild(box);
  }
}
function clearExtensionUi({preserveReplies=false}={}) {
  rememberUiDraft();
  if(!preserveReplies)pendingUiAnswers.clear();
  uiSending(false);
  extStatuses.clear();
  extWidgets.clear();
  uiQueue.length = 0;
  uiSeen.clear();
  closeUiDialog();
  renderExtStatus();
  renderWidgets();
}

function showNextUiDialog() {
  if (uiCurrent || uiQueue.length === 0) return;
  uiCurrent = uiQueue.shift();
  const req = uiCurrent;uiSending(false);
  if(document.hidden&&preferences.notify){
    try{
      const notification=new Notification('PI Coffee · 等你回答',{tag:'coffee-question-'+activeId});
      notification.onclick=()=>{window.focus();notification.close();};
    }catch{/* This browser may only support service-worker notifications. */}
  }
  ui.uiTitle.textContent = req.title || ({ select: t("ui.requestChoose",'请选择'), confirm: t("ui.requestConfirm",'请确认'), input: t("ui.requestInput",'请输入'), editor: t("ui.requestEdit",'请编辑') })[req.method];
  ui.uiText.textContent = req.message || '';
  ui.uiText.classList.toggle('hidden', !req.message);
  const inputChoices=req.method==='input'&&Array.isArray(req.options)&&req.options.length>0;
  ui.uiOptions.classList.toggle('hidden', req.method !== 'select'&&!inputChoices);
  ui.uiInput.classList.toggle('hidden', req.method !== 'input');
  ui.uiEditor.classList.toggle('hidden', req.method !== 'editor');
  ui.uiNo.classList.toggle('hidden', req.method !== 'confirm');
  ui.uiOk.classList.toggle('hidden', req.method === 'select');
  ui.uiOk.textContent = req.method === 'confirm' ? t("common.yes",'是') : t("common.confirm",'确定');
  ui.uiMeta.textContent = (req.timeout ? `超时 ${Math.round(req.timeout / 1000)} 秒后按默认处理 · ` : '') + (uiQueue.length ? `还有 ${uiQueue.length} 个请求排队` : '');
  ui.uiOptions.innerHTML = '';
  if (req.method === 'select'||inputChoices) {
    (req.options || []).forEach(option => {
      const button = el('button', 'ui-option', String(option));
      button.type = 'button';
      button.setAttribute('role', 'option');
      button.addEventListener('click', () => {
        if(inputChoices){ui.uiInput.value=String(option);rememberUiDraft();ui.uiInput.focus();}
        else answerUi({ value: String(option) });
      });
      ui.uiOptions.appendChild(button);
    });
  }
  if (req.method === 'input') { ui.uiInput.type=req.secret?'password':'text'; ui.uiInput.value = req.secret?'':uiDrafts.get(uiDraftKey(req))||''; ui.uiInput.placeholder = req.placeholder || ''; }
  if (req.method === 'editor') ui.uiEditor.value = uiDrafts.get(uiDraftKey(req))??req.prefill??'';
  if(detachedAnswers.has(uiDraftKey(req))){
    req.deliveryUncertain=true;uiSending(true);
    ui.uiMeta.textContent=t("ui.replyUnknown",'回答尚未确认，请核对原轮次，勿重复提交。');
  }
  openUiDialog();
}
function openUiDialog() {
  if (!uiCurrent) return;
  ui.uiReopen?.classList.add('hidden');
  const initial = { select: ui.uiOptions.firstElementChild, confirm: ui.uiOk, input: ui.uiInput, editor: ui.uiEditor }[uiCurrent.method];
  dialogs.show(ui.uiModal, () => answerUi({ cancelled: true }), initial && !initial.disabled ? initial : ui.uiMinimize, { nonModal: true });
}
ui.uiMinimize?.addEventListener('click', () => {
  if (!uiCurrent || !ui.uiReopen) return;
  dialogs.hide(ui.uiModal);
  ui.uiReopen.classList.remove('hidden');
  ui.uiReopen.focus({ preventScroll: true });
});
ui.uiReopen?.addEventListener('click', openUiDialog);
function answerUi(answer) {
  if (!uiCurrent || uiCurrent.deliveryUncertain || [...pendingUiAnswers.values()].some(p=>p.question.id===uiCurrent.id)) return;
  if(uiCurrent.required&&!answer.cancelled&&(typeof answer.value!=='string'||!answer.value.trim())){ui.uiMeta.textContent=t("ui.replyRequired",'请选择一个选项或输入回答，再点击确定。');return;}
  rememberUiDraft();
  const request='ui-'+randomId();
  const pending={question:{...uiCurrent},answer,sessionId:activeId,key:uiDraftKey(uiCurrent)};
  pendingUiAnswers.set(request,pending);
  if(!send({v:1,type:'ui_response',requestId:request,id:uiCurrent.id,controlEpoch:uiCurrent.controlEpoch,dialogCursor:uiCurrent.dialogCursor,...answer})){
    pendingUiAnswers.delete(request);ui.uiMeta.textContent=t("ui.replyNotSent",'连接未就绪，回答未发送；输入已保留。');return;
  }
  uiSending(true);ui.uiMeta.textContent=t("ui.replySending",'正在发送回答，等待确认…');
}
function confirmUiAnswer(request){
  const pending=pendingUiAnswers.get(request);if(!pending)return;
  pendingUiAnswers.delete(request);uiDrafts.delete(pending.key);
  if(pending.sessionId!==activeId)return;
  const {question,answer}=pending;
  const summary=question.secret?'已回答':answer.cancelled?'已取消':answer.confirmed!==undefined?(answer.confirmed?'已确认':'已拒绝'):'已回答：'+String(answer.value).slice(0,80);
  pushNote(summary+'（'+(question.title||question.method)+'）');
  if(uiCurrent&&uiDraftKey(uiCurrent)===pending.key){closeUiDialog();showNextUiDialog();}
}
function rejectUiAnswer(frame){
  const pending=pendingUiAnswers.get(frame.requestId);if(!pending)return false;
  pendingUiAnswers.delete(frame.requestId);uiSending(false);
  if(pending.sessionId!==activeId)return true;
  if(frame.code==='control_uncertain'){
    rememberAnswer(frame.requestId,pending);
    const note='回答尚未确认，请核对原轮次，不要重复提交。';
    if(uiCurrent&&uiDraftKey(uiCurrent)===pending.key){
      uiCurrent.deliveryUncertain=true;uiSending(true);ui.uiMeta.textContent=note;
    }else toast(note,5000);
    return true;
  }
  const message='回答未被接收：'+frame.message;
  if(frame.code==='unknown_ui_request'){
    if(!pending.question.secret&&typeof pending.answer.value==='string'){
      ui.prompt.value=[ui.prompt.value,pending.answer.value].filter(Boolean).join('\n\n');autoGrow();refreshComposer();
    }
    if(uiCurrent?.id===pending.question.id){closeUiDialog();showNextUiDialog();}
    uiDrafts.delete(pending.key);toast(message+'；请通过消息补充答案。',6000);
  }else if(uiCurrent?.id===pending.question.id)ui.uiMeta.textContent=message+'；输入已保留，可以重试。';
  else toast(message,5000);
  return true;
}
function closeUiDialog() {
  if(uiCurrent?.secret)ui.uiInput.value='';
  uiCurrent = null;
  uiSending(false);
  dialogs.hide(ui.uiModal);
  ui.uiReopen?.classList.add('hidden');
}
ui.uiOk.addEventListener('click', () => {
  if (!uiCurrent) return;
  if (uiCurrent.method === 'confirm') answerUi({ confirmed: true });
  else if (uiCurrent.method === 'input') answerUi({ value: ui.uiInput.value });
  else if (uiCurrent.method === 'editor') answerUi({ value: ui.uiEditor.value });
});
ui.uiNo.addEventListener('click', () => answerUi({ confirmed: false }));
ui.uiCancel.addEventListener('click', () => answerUi({ cancelled: true }));
ui.uiInput.addEventListener('keydown', (e) => { if (e.isComposing || e.keyCode===229) return; if (e.key === 'Enter') { e.preventDefault(); ui.uiOk.click(); } });

// A Host inventory read must not create or open a conversation.
let pluginsWaiting=null,pluginRequest=0;
const hostPlugins=$('#host-plugins'),sessionExtensions=$('#session-extensions');
async function openPlugins() {
  const epoch=++pluginRequest,owner=currentUser;
  dialogs.show(ui.pluginsModal,closePlugins,ui.pluginsClose);
  ui.pluginsSub.textContent='';
  hostPlugins.textContent=t("plugins.loading",'正在读取 Host 清单…');
  pluginsWaiting=null;
  if(opened&&connected&&activeId&&supports('extensions')&&send({v:1,type:'get_extensions'})){
    pluginsWaiting={owner,task:activeId,connection:connectionEpoch};
    sessionExtensions.textContent=t("plugins.currentSession",'正在查询当前会话…');
    setTimeout(()=>{
      if(epoch===pluginRequest&&pluginsWaiting){
        sessionExtensions.textContent=t("plugins.unknown",'会话加载状态暂时未知。');
      }
    },10000);
  }else sessionExtensions.textContent=opened?t("plugins.noExtensions",'当前 Agent 未提供会话扩展信息。'):t("plugins.noSession",'未打开会话，仅显示 Host 清单。');
  try{
    const response=await fetch('/api/plugins',{cache:'no-store',signal:AbortSignal.timeout(6000)});
    const inventory=await response.json();
    if(owner!==currentUser||epoch!==pluginRequest)return;
    if(!response.ok||inventory.userScope!==owner||!Array.isArray(inventory.plugins))throw Error('Unavailable');
    renderPluginInventory(hostPlugins,inventory);
    renderPluginSelection($('#plugin-actions'),inventory,()=>epoch===pluginRequest&&owner===currentUser,
      fresh=>renderPluginInventory(hostPlugins,fresh));
  }catch{
    if(owner===currentUser&&epoch===pluginRequest)hostPlugins.textContent='Host 清单暂不可用，安装与选用状态未知。';
  }
}
function closePlugins(){
  pluginRequest++;pluginsWaiting=null;
  hostPlugins.replaceChildren();sessionExtensions.replaceChildren();$('#plugin-actions').replaceChildren();
  dialogs.hide(ui.pluginsModal);
}
const ORIGIN_LABEL = { configured: 'PI Coffee 加载', cli: '命令行加载', auto: '自动发现', inline: 'Pi 内置', package: '安装包', settings: '设置' };
const SCOPE_LABEL = { user: '用户级', project: '项目级', temporary: '本次进程' };
function renderPlugins(list) {
  if(!pluginsWaiting||pluginsWaiting.owner!==currentUser||pluginsWaiting.task!==activeId||
    pluginsWaiting.connection!==connectionEpoch||ui.pluginsModal.classList.contains('hidden'))return;
  pluginsWaiting = null;
  const groups = [['extension', '扩展'], ['skill', '技能'], ['prompt', '提示模板']];
  const counts = groups.map(([kind, label]) => `${list.filter((e) => e.kind === kind).length} ${label}`);
  ui.pluginsSub.textContent = counts.join(' · ');
  sessionExtensions.innerHTML = '';
  if (list.length === 0) { sessionExtensions.appendChild(el('div', 'plugins-empty', t("plugins.empty",'当前会话未报告扩展、技能或提示模板。'))); return; }
  for (const [kind, label] of groups) {
    const items = list.filter((e) => e.kind === kind);
    if (items.length === 0) continue;
    sessionExtensions.appendChild(el('div', 'side-label', label));
    for (const item of items) {
      const row = el('div', 'plugin');
      const head = el('div', 'plugin-head');
      head.appendChild(el('span', 'plugin-name', item.name));
      const badge = el('span', 'plugin-badge ' + (item.origin || ''), ORIGIN_LABEL[item.origin] || item.origin || '');
      head.appendChild(badge);
      if (item.scope && SCOPE_LABEL[item.scope]) head.appendChild(el('span', 'plugin-scope', SCOPE_LABEL[item.scope]));
      row.appendChild(head);
      if (item.path) { const p = el('div', 'plugin-path', item.path); p.title = item.path; row.appendChild(p); }
      if (item.commands && item.commands.length) {
        const cmds = el('div', 'plugin-cmds');
        for (const c of item.commands) {
          const chip = el('button', 'plugin-cmd', '/' + c.name);
          chip.type = 'button';
          chip.title = (c.description || '') + '\n点击填入输入框';
          chip.addEventListener('click', () => { closePlugins(); ui.prompt.value = '/' + c.name + ' '; ui.prompt.focus(); autoGrow(); refreshComposer(); });
          cmds.appendChild(chip);
          if (c.description) cmds.appendChild(el('span', 'plugin-cmd-desc', c.description));
        }
        row.appendChild(cmds);
      } else if (kind === 'extension') {
        row.appendChild(el('div', 'plugin-cmd-desc', '未注册斜杠命令（通过事件 / 工具生效）'));
      }
      sessionExtensions.appendChild(row);
    }
  }
}
ui.pluginsBtn.addEventListener('click', () => { closeBrandMenu(); openPlugins(); });
ui.pluginsClose.addEventListener('click', closePlugins);
ui.pluginsModal.addEventListener('click', (e) => { if (e.target === ui.pluginsModal) closePlugins(); });

// ---------- queue strip ----------
const queueControls=initQueueControls({container:ui.queue,send,requestId,toast,canPromote:()=>!streaming||supports('steer'),
  allowsEdit:text=>!text.includes('〔SSH·')});
function renderQueue(event){queueControls.native(event);refreshComposer();}

// ---------- models ----------
function renderModels() {
  if (!models) return;
  const current = models.models.find((m) => m.provider === models.current?.provider && m.id === models.current?.id);
  const source = models.current?.source || current?.source || 'native';
  ui.modelSource.value = source;
  for (const option of ui.modelSource.options) option.disabled = !models.models.some((m) => (m.source || 'native') === option.value);
  ui.model.innerHTML = '';
  for (const m of models.models || []) {
    if ((m.source || 'native') !== source) continue;
    const option = document.createElement('option');
    option.value = m.provider + '/' + m.id;
    option.textContent = m.id + ' · ' + m.provider;
    ui.model.appendChild(option);
  }
  if (models.current && !current) {
    const option = document.createElement('option');
    option.value = models.current.provider + '/' + models.current.id;
    option.textContent = models.current.id + '（当前不可用，请检查 VM 登录/配置）';
    option.disabled = true;
    ui.model.appendChild(option);
  }
  if (models.current) ui.model.value = models.current.provider + '/' + models.current.id;
  ui.thinking.innerHTML = '';
  for (const level of models.thinkingLevels || []) {
    const option = document.createElement('option');
    option.value = level;
    option.textContent = t("agent.thinking",'思考：') + thinkingLabel(level);
    ui.thinking.appendChild(option);
  }
  ui.thinking.value = models.thinkingLevel || '';
  renderAgentSettings();
}
ui.model.addEventListener('change', () => {
  const [provider, ...rest] = ui.model.value.split('/');
  if (!provider || rest.length === 0) return;
  chooseModel(provider,rest.join('/'));
});
function chooseModel(provider,id) {
  if(sessionHasNoModelControls())return;
  if(!opened && draftModelEngine()){draftModel={provider,id};models={...models,current:draftModel};syncDraftThinking();renderModels();refreshComposer();return;}
  modelPending=requestId('model');modelTarget={provider,id};modelConfirmation=null;refreshComposer();
  if(!send({v:1,type:'set_model',requestId:modelPending,provider,id})){abandonPendingSettings();refreshComposer();}
}
ui.modelSource.addEventListener('change',()=>{
  const next=models?.models.find(m=>(m.source || 'native')===ui.modelSource.value);
  if(next)chooseModel(next.provider,next.id);else renderModels();
});
function abandonPendingSettings(restore=true){
  if(restore&&(modelPending||thinkingPending||thinkingToApply||speedPending||speedToApply))restoreQueuedPrompt();
  if(!restore){queuedPrompt=null;draftModel=null;draftThinking='medium';draftThinkingExplicit=false;}
  modelPending=null;modelTarget=null;modelConfirmation=null;thinkingPending=null;thinkingToApply=null;clearSpeedPending();speedToApply=null;
}
function syncDraftThinking(){
  const model=selectedModelInfo(),levels=model?.thinkingLevels||[];
  if(draftSpeed==='fast'&&model?.fastMode!==true){draftSpeed='standard';toast('当前模型未提供高速模式，已恢复 1x');}
  if(!draftThinkingExplicit || !levels.includes(draftThinking)){
    draftThinkingExplicit=false;
    draftThinking=levels.includes('medium')?'medium':levels.includes(model?.defaultThinkingLevel)?model.defaultThinkingLevel:levels[0]||null;
  }
  models={...models,thinkingLevels:levels,thinkingLevel:draftThinking||''};
}
function chooseThinking(level){
  if(sessionHasNoThinkingControls()||!models?.thinkingLevels?.includes(level))return;
  if(!opened && draftModelEngine()){
    draftThinking=level;draftThinkingExplicit=true;models={...models,thinkingLevel:level};renderModels();refreshComposer();return;
  }
  thinkingPending=requestId('thinking');
  if(!send({v:1,type:'set_thinking',requestId:thinkingPending,level})){thinkingPending=null;restoreQueuedPrompt();}
  refreshComposer();
}
ui.thinking.addEventListener('change',()=>chooseThinking(ui.thinking.value));

const nativeCommandRequests=new Map();
let promptEditRevision=0;
const goalControls=initGoalControls({root:$('#goal-status'),send,requestId,details:()=>showNativeCommandResult('goal','')});
function showNativeCommandResult(name,text){
 closeNativeCommandResult?.();
 if(text)try{const value=JSON.parse(text);if(name==='goal')text=goalSummary(value.goal);else if(name==='plan')text=value.mode==='plan'?'原生规划模式已开启，后续消息将使用 Plan mode；重启后保留。\n输入 /plan off 返回默认模式。':'当前使用默认模式。输入 /plan 开启原生规划模式。';else if(name==='pwd')text=value.cwd;}catch{}
 const backdrop=el('div','modal-backdrop'),panel=el('div','modal'),title=el('h2','','Codex /'+name),body=el('pre','',text),button=el('button','btn primary',t("common.close",'关闭'));
 backdrop.id='native-command-result';panel.setAttribute('role','dialog');panel.setAttribute('aria-label','Codex 命令结果');body.style.cssText='max-height:60vh;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere';button.type='button';panel.append(title,body,button);backdrop.append(panel);document.body.append(backdrop);
 let unbind;
 if(name==='goal'&&goalControls.owns(activeId)){
  const actions=el('div','modal-actions goal-actions');
  unbind=goalControls.mount(actions,{body});
  actions.append(button);panel.append(actions);
 }
 const close=()=>{unbind?.();dialogs.hide(backdrop);backdrop.remove();if(closeNativeCommandResult===close)closeNativeCommandResult=null;};closeNativeCommandResult=close;button.onclick=close;dialogs.show(backdrop,close,button,{nonModal:true});
}
function codexCommandAvailable({name,route}){
  if(!opened)return true;
  if(route==='native'||route==='turn')return capabilities?.commands!==false;
  if(name==='compact')return !capabilities||supports('compact');
  if(name==='model')return !sessionHasNoModelControls();
  return true;
}
function handleCodexSlash(text){
 if((opened?engine:draftModelEngine())!=='codex')return false;
 const command=parseCodexCommand(text);if(!command||['restart','sshme','mishu','mishu-setup','mishu-tasks','mishu-disable'].includes(command.name))return false;
 const {entry,name,args}=command;
 if(!entry)return false;
 if(entry.route==='unavailable'){toast(entry.description,7000);return true;}
 if(!codexCommandAvailable(entry)){toast('当前会话不支持 /'+name+'，输入已保留');return true;}
 if(draftFiles.length||attachments.length||uploads.length||filesAwaitingTransfer.length){toast('原生命令不发送附件，请先处理附件草稿');return true;}
 if(entry.route==='turn'){
  if(!opened||!activeId||streaming||compacting||takeoverBusy()){toast('请先打开空闲的 Codex 对话');return true;}
  if(['review','init'].includes(name)&&currentTask()?.workspaceKind!=='project'){toast('此命令需要 Work 项目');return true;}
  submitPrompt(text,[]);return true;
 }
 if(name==='plan'&&args&&!['on','off','status'].includes(args)){
  if(!opened||streaming||compacting){toast('请先打开空闲的 Codex 对话');return true;}submitPrompt(text,[]);return true;
 }
 if(entry.route==='native'){
  if(!opened||!activeId){toast('请先打开已有 Codex 对话，再使用原生命令');return true;}
  if([...nativeCommandRequests.values()].some(p=>p.id===activeId)){toast('上一条原生命令尚未确认，请勿重复提交');return true;}
  if(name==='goal'&&goalControls.owns(activeId)){
   const current=captureSelection(),submittedRevision=promptEditRevision;
   const accepted=goalControls.command(args,{
    done(){
     if(!current())return;
     if(submittedRevision===promptEditRevision&&ui.prompt.value.trim()===text){ui.prompt.value='';ui.slash.classList.add('hidden');autoGrow();refreshComposer();}
     showNativeCommandResult('goal','');
    },
    error(message){if(current())toast(message);}
   });
   if(!accepted)toast('目标暂不可操作，请等待确认或刷新状态');
   return true;
  }
  const id=requestId('native'),pending={id:activeId,user:currentUser,epoch:taskSelectionEpoch,text};
  pending.timer=setTimeout(()=>{if(nativeCommandRequests.get(id)!==pending)return;nativeCommandRequests.delete(id);if(pending.id===activeId&&pending.user===currentUser)toast('原生命令结果未确认；请先查询状态，不要重复执行');},30000);
  nativeCommandRequests.set(id,pending);if(!send({v:1,type:'agent_command',requestId:id,name,args})){clearTimeout(pending.timer);nativeCommandRequests.delete(id);toast('未连接，命令未发送');}return true;
 }
 if(args&&!['new','clear','resume','rename'].includes(name)){toast('/'+name+' 请通过打开的网页面板操作，不接受行内参数');return true;}
 if(!opened&&!['new','clear','resume','model','skills','config'].includes(name)){toast('请先打开已有对话');return true;}
 const task=sessions.find(t=>t.id===activeId)||currentTask(),id=activeId;
 const consume=()=>{if(ui.prompt.value.trim()===text){ui.prompt.value='';ui.slash.classList.add('hidden');autoGrow();refreshComposer();}};
 if(name==='model'){consume();openAgentPane('model');}
 else if(name==='config'){consume();$('#agent-menu-btn').click();}
 else if(name==='skills'){consume();$('#skills-btn').click();}
 else if(['new','clear','quit','exit'].includes(name)){consume();newSession(false);if(args){ui.prompt.value=args;autoGrow();refreshComposer();}}
 else if(name==='resume'){consume();setSearchOpen(true);ui.search.value=args;ui.search.dispatchEvent(new Event('input'));}
 else if(name==='rename'){consume();if(args){const request=requestId('rename');pendingRenames.set(request,{sessionId:id,name:args});send({v:1,type:'rename_session',requestId:request,sessionId:id,name:args});}else void renameSession(task);}
 else if(name==='archive'){consume();void workspaceApi({action:'archive',id}).then(()=>loadWorkspace()).then(()=>{if(activeId===id)newSession(false);}).catch(e=>toast(e.message));}
 else if(name==='fork'){if(streaming||takeoverBusy()){toast('请等待当前任务结束');return true;}consume();forkControls.open(task);}
 else if(name==='compact'){consume();void requestLocalCompaction(true);}
 else if(name==='status'){consume();showStatsPop();}
 else if(name==='diff'){consume();void showWorkspaceReview('diff');}
 else if(name==='mention'){consume();setWorkspaceOpen(true);renderWorkspaceList();}
 else if(name==='export'){
  if(streaming||compacting){toast('请等当前任务结束再导出');return true;}
  const epoch=taskSelectionEpoch,user=currentUser;toast('正在读取完整对话导出…');
  void fetch('/api/conversations/'+encodeURIComponent(id)+'/native-export',{signal:AbortSignal.timeout(120000)}).then(async response=>{if(!response.ok)throw Error('导出失败，请确认任务空闲并重试');const blob=await response.blob();if(activeId!==id||currentUser!==user||taskSelectionEpoch!==epoch)return;const url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='conversation-'+id+'.md';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);consume();}).catch(e=>toast(e.message));
 }
 else if(name==='copy'){const latest=[...entries].reverse().find(e=>e.k==='assistant');const indexed=completionIndexState?.entries?.findLast(e=>e.kind==='assistant');const content=indexed?.text??latest?.text;if(!content){toast('当前显示窗口没有可复制的回答');return true;}void copyText(content).then(ok=>{if(ok){consume();toast('已复制当前显示的最近回答');}else toast('浏览器拒绝剪贴板访问，请手动复制');});}
 return true;
}

// ---------- slash commands ----------
let slashIndex = 0, commandRequest = null, commandState = 'idle', commandError = '', skillReloadScope = null, commandTimer=null;
let pendingSkillSend = null;
function beginCommandRead(){clearTimeout(commandTimer);commandState='loading';commandError='';commandTimer=setTimeout(()=>failCommandRead('读取命令超时，请重试'),12000);}
function finishCommandRead(){clearTimeout(commandTimer);commandTimer=null;commandError='';}
function resetSlashCommands(){finishCommandRead();commands=[];commandRequest=null;commandState='idle';pendingSkillSend=null;ui.slash.classList.add('hidden');}
function failCommandRead(message) {
  finishCommandRead();commandRequest=null;commandState='error';commandError=message;
  if(pendingSkillSend)toast(message+'，输入已保留');
  pendingSkillSend=null;renderSlash();
}
function acceptCommands(catalog) {
  finishCommandRead();commandRequest=null;commandState='ready';
  commands=Array.isArray(catalog)?catalog:[];
  renderSlash();
  const resume=pendingSkillSend;
  pendingSkillSend=null;
  resume?.();
}
function loadSlashCommands({forSkillSend=false}={}) {
  if(!connected||commandState!=='idle')return;
  if(!forSkillSend&&(!ui.prompt.value.startsWith('/')||/\s/.test(ui.prompt.value)))return;
  if(opened){
    if(supports('commands')){
      beginCommandRead();
      if(!send({v:1,type:'get_commands'}))failCommandRead('命令读取请求未发送');
    }
    return;
  }
  if(activeId||pendingOpenId||!(agentMetadata.get($('#task-engine').value)?.commandCatalog??['pi','codex','claude'].includes($('#task-engine').value)))return;
  commandRequest=requestId('commands');beginCommandRead();
  if(!send({v:1,type:'get_command_catalog',engine:$('#task-engine').value,requestId:commandRequest}))failCommandRead('命令读取请求未发送');
}
function codexSkillPrompt(text) {
  if((opened?engine:draftModelEngine())!=='codex')return text;
  if(/^\/(?:restart|sshme)(?:\s|$)|^\/mishu(?:-|\s|$)/i.test(text))return text;
  const match=/^\/([a-zA-Z0-9_-]+(?::[a-zA-Z0-9_-]+)*)(?=\s|$)/.exec(text);
  if(!match)return text;

  if(commandState==='error')commandState='idle';
  loadSlashCommands({forSkillSend:true});
  if(commandState==='loading'){
    const current=captureSelection();
    const composerFiles=()=>[...draftFiles,...attachments,...uploads,...filesAwaitingTransfer];
    const submittedFiles=composerFiles();
    pendingSkillSend=()=>{
      if(!current()||ui.prompt.value.trim()!==text||(opened?engine:draftModelEngine())!=='codex')return;
      const files=composerFiles();
      if(files.length===submittedFiles.length&&files.every((file,index)=>file===submittedFiles[index]))ui.composer.requestSubmit();
    };
    toast('正在读取 Codex 技能，输入已保留');
    return null;
  }
  if(commandState!=='ready'){
    toast('暂时无法读取 Codex 技能，输入已保留');
    return null;
  }
  const name=match[1];
  const skills=commands.filter(command=>command.source==='skill'&&command.invocation==='$'+command.name);
  const short=name.startsWith('skill:')?name.slice('skill:'.length):name;
  const exact=skills.find(skill=>skill.name===name)??skills.find(skill=>skill.name===short);
  const matches=exact?[exact]:short.includes(':')?[]:skills.filter(skill=>skill.name.split(':').at(-1)===short);
  if(matches.length===1)return matches[0].invocation+text.slice(match[0].length);
  toast(matches.length?'有多个同名技能，请输入完整名称（/命名空间:技能名）':'未知 Codex 命令或未启用的技能，输入已保留',7000);
  return null;
}
function slashItems() {
  const value = ui.prompt.value;
  if (!value.startsWith('/') || /\s/.test(value)) return [];
  const query = value.slice(1).toLowerCase();
  const mishuItems=mishuEnabled && !mishuRosterEnabled && currentTask()?.engine==='codex'?[{name:'mishu-setup',invocation:'/mishu-setup',description:'配置 MISHU 联系对象与权限',source:'web'},{name:'mishu-tasks',invocation:'/mishu-tasks',description:'查看 MISHU 跟踪事实',source:'web'},{name:'mishu',invocation:'/mishu',description:'查看秘书身份和当前状态',source:'web'},{name:'mishu-disable',invocation:'/mishu-disable',description:'停用秘书协调',source:'web'}]:[];
  const native=(opened?engine:draftModelEngine())==='codex'?CODEX_COMMANDS.filter(codexCommandAvailable):[];
  if (mishuRosterEnabled && activeId) mishuItems.push({name:'setup-mishu',invocation:'/setup-mishu',
    description:mishuSecretaryId ? '编辑 MISHU 的关注名单' : '将当前对话设为 MISHU',source:'web'});
  return [RESTART_COMMAND,SSHME_COMMAND,...mishuItems,...native,...commands.filter(c=>!['sshme','restart',...native.map(n=>n.name)].includes(c.name.toLowerCase()))].filter((c) => c.name.toLowerCase().startsWith(query) || (c.source==='skill' && c.name.replace(/^.*:/,'').toLowerCase().startsWith(query)));
}
let releaseGoalPicker;
function renderSlash() {
  releaseGoalPicker?.();releaseGoalPicker=undefined;
  const items = slashItems();
  ui.slash.innerHTML = '';
  const querying=ui.prompt.value.startsWith('/')&&!/\s/.test(ui.prompt.value);
  ui.slash.classList.toggle('hidden',!querying);
  if(!querying)return;
  if(commandState==='error'){const retry=el('button','btn small');retry.type='button';retry.textContent=t("slash.reload",'重新读取命令');retry.disabled=!connected;retry.addEventListener('click',()=>{commandState='idle';commandError='';loadSlashCommands();renderSlash();});ui.slash.appendChild(retry);}
  if(skillReloadScope&&opened){
    const reload=el('button','btn small');reload.type='button';reload.textContent=t("slash.reloadSkills",'新安装或变更的 Skills 需要重新加载（仅空闲时）');
    reload.addEventListener('click',async()=>{const targetId=activeId,targetScope=skillReloadScope;reload.disabled=true;try{
      const response=await fetch('/api/skills',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'reload',...targetScope,conversationId:targetId})});
      const result=await response.json();if(!response.ok)throw new Error(result.error||'重新加载失败');
      if(activeId===targetId&&skillReloadScope===targetScope)skillReloadScope=null;
    }catch(e){toast(e.message);reload.disabled=false;}});ui.slash.appendChild(reload);
  }
  if(items.length===0){const note=el('div','skills-help');const commandCatalog=opened?supports('commands'):agentCapability(engine,'commands',agentMetadata.has(engine));note.textContent=commandState==='loading'?t("slash.loading",'正在读取 Agent 命令…'):commandError||(!commandCatalog?t("slash.noCommands",'此 Agent 暂不提供斜杠菜单。'):commandState==='ready'?t("slash.noMatch",'没有匹配的命令；Skill 可按名称搜索。'):t("slash.waitConnection",'连接就绪后读取命令。'));ui.slash.appendChild(note);return;}
  if(commandState==='loading'||commandError){const note=el('div','skills-help');note.textContent=commandError||t("slash.loading",'正在读取 Agent 命令…');ui.slash.appendChild(note);}

  slashIndex = Math.min(slashIndex, items.length - 1);
  items.forEach((c, index) => {
    const row = el('div', 'slash-item' + (index === slashIndex ? ' active' : ''));
    row.setAttribute('role', 'option');
    row.innerHTML = '<span class="slash-name"></span><span class="slash-desc"></span><span class="slash-src"></span>';
    row.querySelector('.slash-name').textContent=c.invocation||'/'+c.name;
    row.querySelector('.slash-desc').textContent = c.description || '';
    row.querySelector('.slash-src').textContent = c.route ? (c.route==='unavailable'?t("common.unavailable",'不可用'):'原生') : c.source === 'web' ? '网页' : c.source === 'extension' ? '扩展' : c.source === 'skill' ? '技能' : '模板';
    row.addEventListener('mousedown', (e) => { e.preventDefault(); applySlash(c); });
    ui.slash.appendChild(row);
    if(c.route==='native'&&c.name==='goal'&&goalControls.owns(activeId)){
      const actions=el('div','goal-actions slash-goal-actions');
      actions.setAttribute('role','group');actions.setAttribute('aria-label','持续目标操作');
      actions.addEventListener('mousedown',event=>event.preventDefault());
      const query=ui.prompt.value;
      releaseGoalPicker=goalControls.mount(actions,{onSent(){
        if(ui.prompt.value===query){ui.prompt.value='';ui.slash.classList.add('hidden');autoGrow();refreshComposer();}
        ui.prompt.focus();
      }});
      ui.slash.append(actions);
    }
  });
}
function applySlash(command) {
  pendingSkillSend=null;
  ui.prompt.value = (command.invocation||'/' + command.name) + ' ';
  ui.slash.classList.add('hidden');
  ui.prompt.focus();
  autoGrow();
  refreshComposer();
}

// ---------- attachments: inline images + direct file transfer ----------
const HASH_LIMIT = 32 * 1024 * 1024;         // sha256 in the browser only for files this small

async function workspaceFileGrant(id){
  const controller=new AbortController();
  const timeout=setTimeout(()=>controller.abort(),30000);
  try{return await workspaceApi({action:'files',id},{signal:controller.signal});}
  finally{clearTimeout(timeout);}
}

function normalizeTransferGrant(grant, fallbackSessionId) {
  if (!grant || typeof grant !== 'object') return null;
  let url = grant.url;
  if (preferSameOriginTransfer) {
    url = location.origin;
  } else {
    try {
      const parsed = new URL(url, location.origin);
      const pageHttps = location.protocol === 'https:';
      const pageLoopback = ['127.0.0.1', 'localhost', '::1'].includes(location.hostname);
      const targetLoopback = ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname);
      if ((pageHttps && parsed.protocol === 'http:') || (!pageLoopback && targetLoopback)) url = location.origin;
    } catch {
      url = location.origin;
    }
  }
  return { ...grant, url, rawUrl: grant.url, sessionId: grant.sessionId || fallbackSessionId || activeId };
}

const imageEncodings=new WeakMap();
async function addFiles(files) {
  // Reserve originals synchronously; decoding must not race Send or removal.
  draftFiles.push(...files);
  await decodeDraftImages(files);
}
async function decodeDraftImages(files) {
  const epoch=taskSelectionEpoch,user=currentUser;
  const images=opened&&!supports('images') ? [] : files.filter(file=>canPreview(file)&&!attachments.some(image=>image.file===file));
  for(const file of images)decodingFiles.set(file,(decodingFiles.get(file)||0)+1);
  renderAttachments();refreshComposer();
  if(!images.length)return;
  // Separate paste and file-picker events can overlap. Queue only within
  // this selection, so a slow decode cannot block a different conversation.
  const prior=imageBatch?.epoch===epoch&&imageBatch.user===user?imageBatch.done:undefined;
  const batch=imageBatch={epoch,user};
  const current=()=>epoch===taskSelectionEpoch&&user===currentUser;
  batch.done=(async()=>{
    if(prior)await prior;
    for(const file of images){
      try {
        if(epoch!==taskSelectionEpoch||user!==currentUser||!draftFiles.includes(file))continue;
        if(attachments.length>=maxInlineImages){toast('最多 8 张内联图片，其余作为文件上传');continue;}
        let encoding=imageEncodings.get(file);
        if(!encoding){
          encoding=encodeImage(file);imageEncodings.set(file,encoding);
          void encoding.finally(()=>{if(imageEncodings.get(file)===encoding)imageEncodings.delete(file);}).catch(()=>{});
        }
        const image=await encoding;
        if(epoch!==taskSelectionEpoch||user!==currentUser||!draftFiles.includes(file)||attachments.some(image=>image.file===file)||attachments.length>=maxInlineImages)continue;
        attachments.push(image);file.__inlineAttached=true;
      } catch {if(epoch===taskSelectionEpoch&&user===currentUser&&draftFiles.includes(file))toast('无法解码图片，将作为原始文件发送');}
    }
    if(current()&&imageBatch===batch&&!queuedPrompt&&!temporaryPending&&!uploadsBusy())
      await balancePreviews(attachments.slice(),()=>current()&&imageBatch===batch);
  })();
  try{await batch.done;}
  finally{
    for(const file of images){
      const remaining=(decodingFiles.get(file)||0)-1;
      if(remaining>0)decodingFiles.set(file,remaining);else decodingFiles.delete(file);
    }
    if(imageBatch===batch)imageBatch=undefined;
    if(current()){renderAttachments();refreshComposer();}
  }
}
function currentUpload(u){return u.epoch===taskSelectionEpoch && u.user===currentUser && u.taskId===activeId && uploads.includes(u) && u.state!=='cancelled';}

// Files go straight from the browser to the User VM over the LocalSend v2 API
// the Host advertises, with same-origin Web gateway fallback (ADR-0009 / ADR-0010).
async function uploadFiles(files) {
  if(maintenanceError){draftFiles.push(...files);restoreQueuedPrompt();renderAttachments();refreshComposer();return;}
  if (!transfer) {
    filesAwaitingTransfer.push(...files);
    renderAttachments();
    refreshComposer();
    const canAutoOpen = !workspaceState || $('#task-kind').value !== 'project' || Boolean(ui.projectSelect.value);
    if(!canAutoOpen){draftFiles.push(...filesAwaitingTransfer);filesAwaitingTransfer=[];restoreQueuedPrompt();toast('请先选择项目');refreshComposer();return;}
    if (!opened && !pendingOpenId && connected && canAutoOpen) { void openSession(activeId); toast('正在为文件建立对话…'); }
    else if (opened && activeId && workspaceState) {
      const id = activeId,isCurrent=captureSelection();
      void workspaceFileGrant(id).then((grant) => {
        if (!isCurrent() || !grant) return;
        transfer = normalizeTransferGrant(grant, id);
        if (filesAwaitingTransfer.length) { const queued = filesAwaitingTransfer; filesAwaitingTransfer = []; void uploadFiles(queued); }
      }).catch(() => {
        if(!isCurrent())return;
        draftFiles.push(...filesAwaitingTransfer);
        filesAwaitingTransfer = [];
        renderAttachments(); refreshComposer();
        toast('这个 Host 没有开启文件传输'); restoreQueuedPrompt();
      });
    } else if (opened) {
      draftFiles.push(...filesAwaitingTransfer);
      filesAwaitingTransfer = [];
      renderAttachments(); refreshComposer();
      toast('这个 Host 没有开启文件传输'); restoreQueuedPrompt();
    }
    return;
  }
  let grant=transfer;
  const active=captureSelection();
  const maxFileBytes = grant.maxFileBytes ?? 256 * 1024 * 1024;
  const maxBatchBytes = grant.maxBatchBytes ?? 1024 * 1024 * 1024;
  const tooBig = files.filter((f) => f.size > maxFileBytes);
  if (tooBig.length) {draftFiles.push(...files);restoreQueuedPrompt();toast(`附件超过 ${formatBytes(maxFileBytes)}，请移除后重试`);return;}
  const batch = files.filter((f) => f.size <= maxFileBytes);
  if (batch.length === 0) return;
  const pending = uploads.filter((u) => u.state === 'uploading').reduce((s, u) => s + u.size, 0);
  if (pending + batch.reduce((s, f) => s + f.size, 0) > maxBatchBytes) { draftFiles.push(...files);restoreQueuedPrompt();toast(`一次最多传输 ${formatBytes(maxBatchBytes)}`); return; }

  const entries = batch.map((file) => ({
    url:grant.url,scope:grant.scope,id: 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    epoch:taskSelectionEpoch,user:currentUser,taskId:activeId,
    file, name: file.name, size: file.size, received: 0, state: 'uploading', path: null, error: null, xhr: null, sessionId: null, token: null,
  }));
  uploads.push(...entries);
  renderAttachments();
  refreshComposer();

  const meta = {};
  for (const u of entries) {
    const sha256 = u.size <= HASH_LIMIT ? await sha256Hex(u.file).catch(() => undefined) : undefined;
    if(!currentUpload(u))continue;
    meta[u.id] = { id: u.id, fileName: u.name, size: u.size, fileType: u.file.type || 'application/octet-stream', ...(sha256 ? { sha256 } : {}) };
  }
  for(const u of entries)if(!currentUpload(u))delete meta[u.id];
  if(!Object.keys(meta).length)return;
  const prepareBody = JSON.stringify({ info: { alias: 'PI Coffee Web', version: '2.0', deviceModel: navigator.platform || 'browser', deviceType: 'web', fingerprint: 'web', port: 0, protocol: 'http', download: false }, files: meta });
  const requestPrepare = (g) => fetch(`${g.url}/api/localsend/v2/prepare-upload?scope=${encodeURIComponent(g.scope)}&token=${encodeURIComponent(g.token)}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: prepareBody, signal:AbortSignal.timeout(30000),
  });
  const prepareWithFallback = async (g) => {
    // Resolve connectivity with a read. A lost prepare response may already
    // have allocated a session, so it cannot justify another POST.
    if(g.url!==location.origin){
      const direct=await fetch(g.url+'/api/localsend/v2/info',{cache:'no-store',
        redirect:'error',signal:AbortSignal.timeout(3000)}).catch(()=>undefined);
      if(!active())throw Error('连接已切换');
      if(!direct?.ok){
        preferSameOriginTransfer=true;g.url=location.origin;
        for(const u of entries)u.url=g.url;
      }
    }
    if(!active()||maintenanceError||!entries.some(currentUpload))throw Error('附件已保留');
    return requestPrepare(g);
  };
  let prepared;
  try {
    let response = await prepareWithFallback(grant);
    if ((response.status === 401 || response.status === 403) && active() && workspaceState && entries.some(currentUpload)) {
      const usedSameOrigin = grant.url === location.origin;
      const fresh = await workspaceFileGrant(activeId).catch(() => null);
      if (fresh && active() && entries.some(currentUpload)) {
        grant = normalizeTransferGrant(fresh, activeId);
        if (usedSameOrigin) grant.url = location.origin;
        transfer = grant;
        for (const u of entries) { u.url = grant.url; u.scope = grant.scope; }
        response = await prepareWithFallback(grant);
      }
    }
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).message || ('HTTP ' + response.status));
    prepared = await response.json();
    if(!active()||maintenanceError)throw Error('连接已切换，文件尚未发送');
  } catch (error) {
    if(!entries.some(currentUpload))return;
    for (const u of entries.filter(currentUpload)) {
      u.state = 'failed';
      u.error = '无法连接 User VM 的传输端点：' + (error.message || error);
    }
    renderAttachments(); refreshComposer();
    if (uploads.some((u) => u.state === 'failed')) restoreQueuedPrompt();
    else flushFirstPrompt();
    toast('文件传输失败：浏览器无法直连 User VM（' + grant.url + '）');
    return;
  }
  if(!entries.some(currentUpload))return;
  for (const u of entries.filter(currentUpload)) {
    u.sessionId = prepared.sessionId;
    u.token = prepared.files[u.id];
    if (!u.token) { u.state = 'failed'; u.error = '服务端未接受该文件'; continue; }
    void sendFile(u);
  }
  if(entries.some(u=>u.state==='failed'))restoreQueuedPrompt();
  renderAttachments();
}

function markUploadUnknown(u){
  if(!currentUpload(u)||u.state==='done')return;
  u.state='failed';u.uncertain=true;
  u.error='保存结果未知，请核对附件。';
  restoreQueuedPrompt();renderAttachments();refreshComposer();
  if(opened)void reconcileUpload(u);
}
async function reconcileUpload(u){
  if(!currentUpload(u)||!u.uncertain||!u.sessionId||!opened)return;
  const receipt=await originalReceipt('upload',{uploadId:u.sessionId,fileId:u.id}).catch(()=>undefined);
  if(!currentUpload(u)||!u.uncertain||receipt?.state!=='published'||
     receipt.size!==u.size||typeof receipt.path!=='string'||!receipt.path||
     !/^[0-9a-f]{64}$/.test(receipt.sha256))return;
  u.path=receipt.path;u.sha256=receipt.sha256;u.received=u.size;
  u.state='done';u.uncertain=false;u.error=null;
  renderAttachments();refreshComposer();
}
function sendFile(u) {
  return new Promise((resolve) => {
    if(!currentUpload(u)){resolve();return;}
    const xhr = new XMLHttpRequest();
    xhr.timeout=120000;
    u.xhr = xhr;
    xhr.open('POST', `${u.url}/api/localsend/v2/upload?sessionId=${encodeURIComponent(u.sessionId)}&fileId=${encodeURIComponent(u.id)}&token=${encodeURIComponent(u.token)}`);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && u.state === 'uploading') { u.received = Math.max(u.received, e.loaded); renderAttachmentProgress(u); } };
    xhr.onload = () => {
      if(!currentUpload(u)||u.state==='done'){resolve();return;}
      if(xhr.status>=500){markUploadUnknown(u);resolve();return;}
      if (xhr.status === 200) { if (u.state === 'uploading') { try{const result=JSON.parse(xhr.responseText);u.path=result.path;u.sha256=result.sha256;}catch{} u.received = u.size; u.state = u.path ? 'done' : 'finishing'; } }
      else { u.state = 'failed'; u.error = xhr.status === 422 ? '校验失败（SHA-256 不匹配）' : xhr.status === 403 ? '令牌无效' : 'HTTP ' + xhr.status; }
      if(u.state==='finishing')u.confirmTimer=setTimeout(()=>{if(currentUpload(u)&&u.state==='finishing')markUploadUnknown(u);},30000);
      renderAttachments(); refreshComposer();
      if (u.state === 'failed') restoreQueuedPrompt(); else flushFirstPrompt();
      resolve();
    };
    xhr.onerror = xhr.ontimeout = () => {markUploadUnknown(u);resolve();};
    xhr.onabort = () => {const current=currentUpload(u);u.state='cancelled';if(current){restoreQueuedPrompt();renderAttachments();refreshComposer();}resolve();};
    xhr.send(u.file);
  });
}

async function sha256Hex(file) {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function handleTransferEvent(event) {
  const u = uploads.find((x) => x.id === event.fileId);
  if (!u || !currentUpload(u) || u.sessionId!==event.sessionId) return;
  if(event.type==='transfer_complete' || event.type==='transfer_failed')clearTimeout(u.confirmTimer);
  if (event.type === 'transfer_progress') { u.received = Math.max(u.received, event.received || 0); renderAttachmentProgress(u); return; }
  if (event.type === 'transfer_complete') {
    u.uncertain=false;u.path = event.path; u.name = event.fileName || u.name; u.sha256 = event.sha256; u.received = u.size;
    if (u.state !== 'cancelled') u.state = 'done';
    renderAttachments(); refreshComposer();
    flushFirstPrompt();
    // Keep a transcript-side aggregate so uploads stay discoverable after the rail rolls on.
    if (!u.file?.__inlineAttached && !uploadLog.some((f) => f.path === u.path)) { uploadLog.push({ name: u.name, size: u.size, path: u.path }); renderUploadLogCard(); }
    return;
  }
  if (event.type === 'transfer_failed' && u.state !== 'cancelled') {
    { u.uncertain=false;u.state = 'failed'; u.error = event.message || '传输失败'; }
    renderAttachments(); refreshComposer();
    if (u.state === 'failed') restoreQueuedPrompt(); else flushFirstPrompt();
  }
}

function downloadUrl(path) {
  if (!transfer || !path) return null;
  return `${transfer.url}/api/localsend/v2/download?scope=${encodeURIComponent(transfer.scope)}&token=${encodeURIComponent(transfer.token)}&fileId=${encodeURIComponent(path)}`;
}
function renderUploadLogCard() {
  let card = $('#upload-log');
  if (!uploadLog.length) { card?.remove(); return; }
  if (!card) { card = el('section', 'upload-log'); card.id = 'upload-log'; card.append(el('h3', '', t("upload.log",'已上传文件'))); ui.thread.append(card); }
  for (const child of [...card.querySelectorAll('.upload-log-row')]) child.remove();
  for (const f of uploadLog.slice(0, 20)) {
    const href = downloadUrl(f.path);
    const row = el('div', 'upload-log-row');
    const sizeLabel = typeof f.size === 'number' ? formatBytes(f.size) : (f.sizeText || '');
    row.append(el('span', 'upload-log-name', f.name + (sizeLabel ? ' · ' + sizeLabel : '')));
    if (href) { const a = el('a', '', t("common.download",'下载')); a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; row.append(a); }
    card.append(row);
  }
  if (uploadLog.length > 20) card.append(el('p', 'workspace-note', `其余 ${uploadLog.length - 20} 个文件仍在工作区可用。`));
}

function bindUserImagePreviews(root) {
  for(const strip of root.querySelectorAll('.user-file-previews')){
    bindWorkspaceArtifactLinks(strip,(action,path)=>fileViewScope()?fileEndpoint(action,path):null,
      {context:fileViewScope,recover:path=>readTaskFile('preview',path,{method:'HEAD'})});
  }
}
function refreshToolDownloadLinks(changed) {
  if(changed?.k==='user' && changed.node)bindUserImagePreviews(changed.node);
  for (const entry of changed?[changed]:entries) if (entry.k === 'tool' && entry.node) addToolDownloadLink(entry);
  for (const chip of (changed?.node||ui.thread).querySelectorAll('.file-chip[data-upload-path]')) {
    const path = chip.dataset.uploadPath;
    const href = downloadUrl(path);
    if (!href) continue;
    if (chip.tagName === 'A') {
      chip.href = href;
    } else {
      const link = el('a', 'file-chip');
      link.dataset.uploadPath = path;
      link.href = href;
      link.target = '_blank';
      link.rel = 'noopener';
      link.title = t('upload.downloadNamed','下载 {file}',{file:chip.querySelector('.file-name')?.textContent || path});
      link.replaceChildren(...chip.childNodes);
      chip.replaceWith(link);
    }
  }
}
function addToolDownloadLink(entry) {
  const args = entry.args && typeof entry.args === 'object' ? entry.args : {};
  const path = args.path || args.file_path;
  if (!path || !['write', 'edit', 'read'].includes(entry.name)) return;
  const summary = entry.node.querySelector('summary');
  if (!summary) return;
  const href = downloadUrl(String(path));
  if (!href) return;
  const existing=summary.querySelector('.tool-dl');if(existing){existing.href=href;return;}
  const link = document.createElement('a');
  link.className = 'tool-dl';
  link.href = href; link.target = '_blank'; link.rel = 'noopener'; link.title = '从 User VM 下载这个文件';
  link.textContent = t("common.download",'下载');
  link.addEventListener('click', (e) => e.stopPropagation());
  summary.insertBefore(link, summary.querySelector('.state'));
}
function renderAttachments() {
  ui.attachments.innerHTML = '';
  const visibleQueued = [...draftFiles,...filesAwaitingTransfer].filter((f) => !f.__inlineAttached);
  ui.attachments.classList.toggle('hidden', attachments.length === 0 && uploads.length === 0 && visibleQueued.length === 0);
  attachments.forEach((image, index) => {
    const wrap = el('div', 'attachment');
    const img = document.createElement('img');
    img.src = 'data:' + image.mimeType + ';base64,' + image.data;
    img.alt = '附图 ' + (index + 1);
    const original=uploads.find(u=>u.file===image.file);
    if(original?.state==='failed')wrap.append(el('span','upload-meta',original.error||t("upload.error",'上传失败，请移除后重试')));
    const remove = el('button', 'attachment-remove', '×');
    remove.type = 'button';
    remove.title = t("common.remove",'移除');
    remove.disabled=false;
    remove.addEventListener('click', () => { restoreQueuedPrompt();draftFiles=draftFiles.filter(file=>file!==image.file);filesAwaitingTransfer=filesAwaitingTransfer.filter(file=>file!==image.file);for(const u of uploads.filter(u=>u.file===image.file))u.xhr?.abort();uploads=uploads.filter(u=>u.file!==image.file);attachments.splice(index, 1); renderAttachments(); refreshComposer(); });
    wrap.append(img, remove);
    ui.attachments.appendChild(wrap);
  });
  for (const file of visibleQueued) {
    const chip = el('div', 'upload-chip uploading');
    chip.innerHTML = '<span class="file-ico">📄</span><span class="upload-main"><span class="upload-name"></span><span class="upload-meta"></span><span class="upload-bar"><span class="upload-fill" style="width:0%"></span></span></span>';
    chip.querySelector('.upload-name').textContent = file.name;
    chip.querySelector('.upload-meta').textContent = `${formatBytes(file.size)} · ${draftFiles.includes(file)?t("upload.waiting",'待发送'):t("upload.waitConversation",'等待建立对话…')}`;
    const remove = el('button', 'attachment-remove', '×');
    remove.type = 'button';
    remove.title = t("common.remove",'移除');
    remove.addEventListener('click', () => {
      draftFiles=draftFiles.filter(x=>x!==file);filesAwaitingTransfer = filesAwaitingTransfer.filter((x) => x !== file);
      renderAttachments(); refreshComposer();
    });
    chip.appendChild(remove);
    ui.attachments.appendChild(chip);
  }
  for (const u of uploads.filter(u=>!u.file?.__inlineAttached)) {
    const chip = el('div', 'upload-chip ' + u.state);
    chip.dataset.id = u.id;
    chip.innerHTML = '<span class="file-ico">📄</span><span class="upload-main"><span class="upload-name"></span><span class="upload-meta"></span><span class="upload-bar"><span class="upload-fill"></span></span></span>';
    chip.querySelector('.upload-name').textContent = u.name;
    const remove = el('button', 'attachment-remove', '×');
    remove.type = 'button';
    remove.title = u.state === 'uploading' ? t("upload.cancel",'取消上传') : t("common.remove",'移除');
    remove.addEventListener('click', () => {
      restoreQueuedPrompt();clearTimeout(u.confirmTimer);
      u.state='cancelled';u.xhr?.abort();
      uploads = uploads.filter((x) => x !== u);
      renderAttachments(); refreshComposer();
    });
    chip.appendChild(remove);
    if(u.state==='failed'){
      const retry=el('button','upload-retry',u.uncertain?t("upload.receipt",'核对回执'):t("agent.retry",'重试'));retry.type='button';
      retry.onclick=()=>{if(!currentUpload(u))return;if(u.uncertain){void reconcileUpload(u);return;}uploads=uploads.filter(item=>item!==u);void uploadFiles([u.file]);};
      chip.append(retry);
    }
    ui.attachments.appendChild(chip);
    renderAttachmentProgress(u);
  }
}
function renderAttachmentProgress(u) {
  const chip = ui.attachments.querySelector(`.upload-chip[data-id="${u.id}"]`);
  if (!chip) return;
  chip.className = 'upload-chip ' + u.state;
  const pct = u.size ? Math.min(100, Math.round((u.received / u.size) * 100)) : 100;
  chip.querySelector('.upload-fill').style.width = pct + '%';
  const meta = chip.querySelector('.upload-meta');
  if (u.state === 'uploading') meta.textContent = `${formatBytes(u.received)} / ${formatBytes(u.size)} · ${pct}%`;
  else if (u.state === 'finishing') meta.textContent = t("upload.verifying",'校验中…');
  else if (u.state === 'done') meta.textContent = `${formatBytes(u.size)} · 已存入 User VM`;
  else if (u.state === 'failed') meta.textContent = u.error || t("common.failed",'失败');
  else meta.textContent = t("upload.cancelled",'已取消');
}
function resetTransfers() {
  // Endpoint and token are per Session; anything in flight belonged to the old one.
  for(const u of uploads){clearTimeout(u.confirmTimer);u.state='cancelled';u.xhr?.abort();}
  uploads = [];
  transferRevision++;transfer = null;
  renderAttachments();
}
function uploadsBusy() { return filesAwaitingTransfer.length>0 || uploads.some((u) => u.state === 'uploading' || u.state === 'finishing'); }
function completedUploads() { return uploads.filter((u) => u.state === 'done' && u.path); }
ui.attach.addEventListener('click', () => ui.file.click());
ui.file.addEventListener('change', () => { addFiles([...ui.file.files]); ui.file.value = ''; });
ui.file.removeAttribute('accept'); // any file type: images inline, everything else straight to the VM
ui.prompt.addEventListener('paste', (event) => {
  const files = [...(event.clipboardData?.items || [])].filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
  if (files.length) { event.preventDefault(); addFiles(files); }
});
for (const type of ['dragenter', 'dragover']) document.addEventListener(type, (e) => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); ui.app.classList.add('dragging'); } });
for (const type of ['dragleave', 'drop']) document.addEventListener(type, (e) => { if (type === 'drop') { e.preventDefault(); addFiles([...(e.dataTransfer?.files || [])]); } ui.app.classList.remove('dragging'); });

// ---------- composer ----------
for(const field of [$('#sshme-request')]){
  field.addEventListener('input',()=>maskConnectionFields(field),{capture:true});
}
function autoGrow() {
  rememberTextDraft();
  ui.prompt.style.height = 'auto';
  ui.prompt.style.height = Math.min(ui.prompt.scrollHeight, 336) + 'px';
}
function syncToBottomPosition() {
  const height = ui.composerWrap?.getBoundingClientRect().height || 150;
  ui.app.style.setProperty('--composer-offset', Math.ceil(height + 18) + 'px');
}
if (globalThis.ResizeObserver && ui.composerWrap) new ResizeObserver(syncToBottomPosition).observe(ui.composerWrap);
ui.prompt.addEventListener('input', () => {
  promptEditRevision++;
  pendingSkillSend=null;
  autoGrow();
  refreshComposer();
  slashIndex = 0;
  loadSlashCommands();
  renderSlash();
});
ui.prompt.addEventListener('keydown', (event) => {
  if(event.isComposing || event.keyCode===229)return;
  if(takeoverBusy()&&!isRestart(ui.prompt.value)){event.preventDefault();return;}
  const slashOpen = !ui.slash.classList.contains('hidden');
  if (slashOpen && slashItems().length) {
    const items = slashItems();
    if (event.key === 'ArrowDown') { event.preventDefault(); slashIndex = (slashIndex + 1) % items.length; renderSlash(); return; }
    if (event.key === 'ArrowUp') { event.preventDefault(); slashIndex = (slashIndex - 1 + items.length) % items.length; renderSlash(); return; }
    if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) { event.preventDefault(); applySlash(items[slashIndex]); return; }
    if (event.key === 'Escape') { ui.slash.classList.add('hidden'); return; }
  }
  if (event.key === 'ArrowUp' && ui.prompt.value === '' && lastUserText) { event.preventDefault(); ui.prompt.value = lastUserText; autoGrow(); refreshComposer(); return; }
  if (event.key === 'Enter' && preferences.sends(event) && !event.isComposing) { event.preventDefault(); $('#composer').requestSubmit(); }
});
$('#composer').addEventListener('submit', (event) => {
  event.preventDefault();
  if(onceLoginEditor?.editing()){toast('请先附加或取消本次登录。');return;}
  if(temporaryPending){toast('正在核对临时 SSH 目标，请勿重复发送。');return;}
  if(maintenanceError){toast('发送已暂停，草稿已保留。');return;}
  if(uploads.some(u=>u.uncertain)){toast('请核对保存结果未知的附件，或移除后继续。');return;}
  const assistance=sshmeSubmission,sshmeRequestId=assistance?.requestId;
  if(!assistance&&restartControls.handle(ui.prompt.value))return;
  if(takeoverBusy()||(mishuChangingId&&mishuChangingId===activeId))return;
  if(queuedPrompt!==null){toast('首条消息正在准备；新输入保留为草稿');return;}
  if(!assistance&&parseSshme(ui.prompt.value)===''){
    if(streaming||compacting||pendingOpenId){toast('请等待当前任务就绪后使用 /sshme');return;}
    openAssistance('',ui.prompt.value.trim(),attachments);return;
  }
  if(assistance&&((streaming&&!assistance.followUp)||compacting||pendingOpenId||draftFiles.length||filesAwaitingTransfer.length))return;
  if(imagesDecoding()){toast('正在读取图片，请稍后发送');return;}
  if(!opened && draftModelEngine() && !models){toast('正在加载模型和思考强度，请稍后发送');return;}
  // Classify slash commands separately. Never normalize a user's Work or Chat body.
  const rawInput=ui.prompt.value;
  const entered=assistance?.prompt??(rawInput.trimStart().startsWith('/')?rawInput.trim():rawInput.trim()?rawInput:'');
  const temporary=!assistance&&!!currentLogins();
  if(!assistance&&entered.includes('〔SSH·')){toast('旧版私密占位符已失效，请移除后再发送。');return;}
  if(temporary&&(entered.startsWith('/')||(activeId?currentTask()?.workspaceKind:$('#task-kind').value)==='chat')){
    toast('请先移除本次登录，或在 Work 发送普通任务。');return;
  }
  pendingSkillSend=null;
  if (/^\/setup-mishu(?:\s|$)/i.test(entered)) {
    if (!mishuRosterEnabled) return toast('当前 Host 未启用新版 MISHU');
    if (!activeId || !opened || !historyReady) return toast('请先打开已有对话。');
    if (!/^\/setup-mishu$/i.test(entered) || sshmeRequestId || attachments.length || draftFiles.length || uploads.length)
      return toast('请单独输入 /setup-mishu，不带参数或附件。');
    ui.prompt.value='';rememberTextDraft();autoGrow();refreshComposer();renderSlash();
    closeBrandMenu();closeSidebarOnMobile();
    void mishuRoster.open(activeId);
    return;
  }
  if (mishuRosterEnabled && /^\/mishu(?:-|\s|$)/i.test(entered)) {
    toast('请从左上角的 MISHU 菜单选择关注的对话。');
    return;
  }
  const description=administratorTestDescription(entered);
  if(description==='')return toast('请输入 /administrator test 和测试任务描述，请勿嵌套命令。');
  if(description!==null){
    if(assistance||temporary)return toast('管理员测试不能与临时登录或 SSHME 混用。');
    if(streaming||compacting)return toast('请在当前任务结束后直接发送管理员测试命令。');
    if((activeId?currentTask()?.workspaceKind:$('#task-kind').value)!=='project'||isSecretary())
      return toast('管理员测试仅适用于普通 Work 对话。');
  }
  if(description===null&&!assistance&&handleCodexSlash(entered))return;
  const text = description??(assistance?entered:codexSkillPrompt(entered));
  const administratorTest=description!==null?{user:currentUser,connection:connectionEpoch}:undefined;
  if(text===null)return;
  const files = completedUploads();
  const pendingNewTaskFiles = !opened && filesAwaitingTransfer.length > 0;
  if ((!text && draftFiles.length===0 && attachments.length === 0 && files.length === 0 && !pendingNewTaskFiles) || !socket || socket.readyState !== WebSocket.OPEN) return;
  if(agentSaveBusy||modelPending||thinkingPending||thinkingToApply||contextPending||speedPending||speedToApply){toast('等待模型、上下文或速度设置确认');return;}
  const sshmeRequest=assistance?null:parseSshme(text);
  if(sshmeRequest!==null){
    if(streaming||compacting||pendingOpenId){toast('请等待当前任务就绪后使用 /sshme');return;}
    if(uploads.some(u=>['uploading','finishing','failed'].includes(u.state))||filesAwaitingTransfer.length){toast('请先完成附件上传');return;}
    if(!draftFiles.length){openAssistance(sshmeRequest,text,attachments);return;}
  }
  const activeUploadsBusy = uploads.some((u) => u.state === 'uploading' || u.state === 'finishing') || (opened && filesAwaitingTransfer.length > 0);
  if (activeUploadsBusy || uploads.some(u=>u.state==='failed')) { toast('请等待原始附件上传成功，或移除失败附件'); return; }
  const images = attachments.slice();
  const follow=!assistance&&!temporary&&activeId&&!entered.startsWith('/')&&sshmePanel.hasSession({activeId,user:currentUser});
  if(follow&&(!opened||!historyReady)){toast('请等待对话同步完成');return;}
  if(draftFiles.length&&opened&&(follow||temporary||sshmeRequest!==null)){
    const current=captureSelection(),revision=promptEditRevision,binding=activeBindingEpoch,recovery=activeRecoveryGeneration;
    const editor=ui.prompt.value,wasStreaming=streaming;
    queuedPrompt={afterUpload:()=>current()&&opened&&binding===activeBindingEpoch&&recovery===activeRecoveryGeneration&&
      revision===promptEditRevision&&editor===ui.prompt.value&&wasStreaming===streaming&&
      (!follow||workspaceState?.capabilities?.sshmePlainInput&&currentTask()?.workspaceKind==='project'||sshmePanel.hasSession({activeId,user:currentUser}))};
    const pending=draftFiles;draftFiles=[];
    void uploadFiles(pending).then(()=>flushFirstPrompt());
    return;
  }
  if(follow){
    void sshmePanel.follow({activeId,user:currentUser,epoch:taskSelectionEpoch,connection:connectionEpoch,workspaceKind:currentTask()?.workspaceKind,
      plainInput:workspaceState?.capabilities?.sshmePlainInput===true,
      text:entered,request:text||(files.length?'（附件）':'（图片）'),followUp:true,proof:assistanceProof(images,text||(files.length?'（附件）':'（图片）'))});
    return;
  }
  if(draftFiles.length){
    queuedPrompt={text,images,sshmeId:sshmeRequestId,administratorTest};
    const pending=draftFiles;draftFiles=[];
    ui.prompt.value='';autoGrow();refreshComposer();
    void uploadFiles(pending).then(()=>flushFirstPrompt());
    return;
  }
  if(activeId&&!historyReady){toast('正在同步对话，请稍后发送');return;}
  if (!opened) {
    // First message of a brand-new conversation: (re)use the in-flight open
    // and send once `history` confirms the Session.
    queuedPrompt = { text, images,sshmeId:sshmeRequestId,sshmeDraft:assistance?.draft,administratorTest };
    if(assistance)assistance.accepted=true;
    attachments = [];
    renderAttachments();
    ui.prompt.value = '';
    autoGrow();
    setStreaming(true);
    showThinking(true);
    if (!pendingOpenId) openSession(null);
    return;
  }
  const accepted=submitPrompt(text || (files.length ? '（附件）' : '（图片）'), images,sshmeRequestId,undefined,false,undefined,administratorTest);
  if(assistance)assistance.accepted=accepted===true;
});
const restartControls=createRestartController({notify:toast,scope:()=>currentUser,accepted:text=>{if(ui.prompt.value===text){ui.prompt.value='';ui.slash.classList.add('hidden');autoGrow();refreshComposer();}}});
$('#restart-btn')?.addEventListener('click',()=>{
  closeBrandMenu();closeSidebarOnMobile();
  restartControls.fromMenu();
});
void restartControls.restore();
function assistanceProof(images,request=ui.prompt.value.trim()){
  const parts=messageParts(parseSshme(request)??request,images,completedUploads(),opened&&supports('images'));
  const proof=parts.files.map(fileProof);
  return {manifest:uploadManifest(parts.files),...(proof.length?{files:proof}:{}),
    images:parts.images.map(({type,data,mimeType})=>({type,data,mimeType}))};
}
function openAssistance(request,text,images){
  const conversationId=activeId || creationRequest?.id || sshmeDraftId || randomId();if(!activeId)sshmeDraftId=conversationId;
  const workspaceKind=currentTask()?.workspaceKind??(!activeId?$('#task-kind').value:undefined);
  void sshmePanel.open({request,conversationId,context:{activeId,workspaceKind,user:currentUser,epoch:taskSelectionEpoch,text,
    restore:workspaceState?.capabilities?.sshmeResume===true,proof:assistanceProof(images,request)}});
}
async function reserveTemporary(split,draft,images,wireText,first) {
  const current=captureSelection(),binding=activeBindingEpoch,recovery=activeRecoveryGeneration;
  const editor=ui.prompt.value,revision=promptEditRevision,follow=streaming;
  const retention=workspaceState?.capabilities?.workConnections===true?split.retention:undefined;
  const attempt={controller:new AbortController(),task:activeId,user:currentUser,draft,first};
  const attachmentsAtSend=JSON.stringify(assistanceProof(attachments));
  const inline=supports('images')?(images??[]).map(({type,data,mimeType})=>({type,data,mimeType})):[];
  temporaryPending=attempt;
  const timer=setTimeout(()=>attempt.controller.abort(),12000);
  let sent=false;
  try{
    const res=await fetch('/api/runners',{method:'POST',signal:attempt.controller.signal,
      headers:{'content-type':'application/json','x-coffee-expected-scope':encodeURIComponent(attempt.user??'')},
      body:JSON.stringify({action:'temporary',conversationId:attempt.task,retention,targets:split.targets,text:wireText,images:inline})});
    if(!res.ok)throw Error();
    const ticket=await res.json();
    if((ticket.retention!==undefined||retention==='conversation'||Array.isArray(retention))&&
        JSON.stringify(ticket.retention)!==JSON.stringify(retention)||typeof ticket.requestId!=='string'||!/^web-temporary-[a-f0-9-]{36}$/.test(ticket.requestId)||
       !Array.isArray(ticket.targets)||ticket.targets.length!==split.targets.length||
       !ticket.targets.every((label,i)=>label==='T'+(i+1)))throw Error();
    // A reservation never sends a prompt on its own. A stale reply can
    // expire unused, but cannot be attached to a different selection.
    if(temporaryPending!==attempt||!current()||!opened||!historyReady||binding!==activeBindingEpoch||
       recovery!==activeRecoveryGeneration||follow!==streaming||revision!==promptEditRevision||
       editor!==ui.prompt.value||attachmentsAtSend!==JSON.stringify(assistanceProof(attachments))||
       JSON.stringify(inline)!==JSON.stringify(supports('images')?(images??[]).map(({type,data,mimeType})=>({type,data,mimeType})):[])||
       attempt.controller.signal.aborted||maintenanceError||uploadsBusy())return;
    temporaryPending=undefined;
    sent=submitPrompt(split.text,images,undefined,{requestId:ticket.requestId,wireText})===true;
    if(sent){
      split.forget();
      if(first){ui.prompt.value=editor;attachments=attempt.laterImages??[];renderAttachments();autoGrow();refreshComposer();}
    }
  }catch{
    if(current())toast('临时 SSH 目标未确认。消息未发送，请核对连接资料。');
  }finally{
    clearTimeout(timer);
    if(temporaryPending===attempt){temporaryPending=undefined;onceLoginEditor?.refresh();}
    if(!sent&&first&&current()&&!ui.prompt.value.includes(draft)){
      ui.prompt.value=[draft,ui.prompt.value].filter(Boolean).join('\n\n');
      autoGrow();refreshComposer();
    }
  }
}
function submitPrompt(text, images,sshmeId,temporary,firstQueued=false,sshmeRelation,administratorTest) {
  if(maintenanceError)return false;
  // Neither regenerated history nor another command may mint a fresh request.
  if(administratorTestDescription(text)!==null)return false;
  if(administratorTest&&(administratorTest.user!==currentUser||administratorTest.connection!==connectionEpoch||
     !opened||!activeId||streaming||sshmeId||temporary||sshmeRelation||currentLogins())){
    toast('任务或连接已变化，请核对后重新输入管理员测试命令。');return false;
  }
  const assistance=sshmeId?null:parseSshme(text);
  if(assistance!==null){openAssistance(assistance,text,images);return false;}
  if (!mishuEnabled && /^\/mishu(?:-|\s|$)/i.test(text.trim())) {
    toast('当前 Host 已停用 MISHU');
    return false;
  }
  if(text.trim()==='/mishu-evidence'){closeBrandMenu();void mishuEvidence?.open();ui.prompt.value='';autoGrow();return true;}
  if(text.trim()==='/mishu-usage'){closeBrandMenu();void mishuUsage?.open();ui.prompt.value='';autoGrow();return true;}
  if(mishuMemory?.handle(text)||mishuCommands?.handle(text)){ui.prompt.value='';autoGrow();return true;}
  if(activeId&&!historyReady)return false;
  if(takeoverBusy()||(mishuChangingId&&mishuChangingId===activeId))return false;
  if(compacting){toast('请等待压缩完成，或先停止');return false;}
  if(streaming && !supports('followUp')){toast('请等待当前轮次结束，或先停止');return false;}
  const inlineImages=supports('images');
  const uploaded=completedUploads();
  if(!inlineImages && images?.some(image=>!uploaded.some(upload=>image.file && upload.file===image.file))){
    toast('当前会话不支持内联图片，请将图片作为文件添加。');return false;
  }
  const mode = streaming ? 'follow_up' : 'prompt';
  let split;
  const login=currentLogins();
  if(!temporary&&!sshmeId&&login){
    if(!opened||!activeId||currentTask()?.workspaceKind!=='project'||temporaryPending||
      workspaceState?.capabilities?.workConnections!==true||text.startsWith('/'))return false;
    split={text,targets:login.targets,retention:'once',forget:()=>{
      if(onceLogins===login)onceLogins=undefined;
      refreshSshRetention();
    }};
  }
  const parts=messageParts(split?.text??text,images,uploaded,inlineImages);
  images=parts.images;
  const files = parts.files.map((u) => ({ name: u.name, size: u.size, path: u.path, href: downloadUrl(u.path) }));
  // Keep the full-resolution source available when the model gets a preview.
  const manifest=uploadManifest(files);
  if(split){
    void reserveTemporary(split,text,images,split.text+manifest,firstQueued);
    return true;
  }
  const wireText = text + manifest;
  if(temporary&&temporary.wireText!==wireText)return false;
  // Only the authenticated submission carries the command. The outbox,
  // optimistic history and regeneration controls retain the task body alone.
  const frame = { v: 1, type: 'prompt', requestId: temporary?.requestId??sshmeId??'web-'+randomId(), text: administratorTest?'/administrator test '+wireText:wireText,...(activeRecoveryGeneration?{recoveryGeneration:activeRecoveryGeneration}:{}) };
  if(!temporary&&!sshmeId&&!images?.length&&!files.length&&sshmeRelation)
    frame.sshmeRelation=sshmeRelation;
  // Only the secretary's direct text prompts can establish a timed watch.
  // The browser supplies the local time zone. The plugin interprets the text.
  if (isSecretary() && !temporary && !sshmeId && !images?.length && !files.length && !text.trimStart().startsWith('/'))
    frame.timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (images?.length && inlineImages) frame.images = images;
  if (mode !== 'prompt') frame.mode = mode;
  const bytes=new TextEncoder().encode(JSON.stringify(withBinding(frame))).byteLength;
  if(bytes>frameLimit){toast('消息或图片超出发送上限，请缩小图片或拆分内容；内容仍保留在输入框',6000);return false;}
  if(promptOutbox.size>=20 || [...promptOutbox.values()].reduce((sum,item)=>sum+item.bytes,bytes)>8*1024*1024){toast('请先核查并处理未确认消息，内容仍保留在输入框',6000);return false;}
  const first=Boolean(currentUser&&activeId&&creationRequest?.owner===currentUser&&creationRequest.id===activeId);
  const savedFirst=first&&mode==='prompt'&&!files.length&&!images?.length;
  // Keep browser File handles only until ACK or explicit dismissal. They
  // never enter a frame, local storage, or another account's draft.
  const originals=sshmeId&&uploaded.length?{text,files:uploaded.map(u=>u.file),
    standalone:images.filter(i=>!i.file)}:undefined;
  promptOutbox.set(frame.requestId,{task:activeId,user:currentUser,text:wireText,originals,images:(frame.images||[]).map(({type,data,mimeType})=>({type,data,mimeType})),bytes,uncertain:false,recoveryGeneration:activeRecoveryGeneration,bindingEpoch:activeBindingEpoch,savedFirst});
  if(savedFirst&&!persistFirstPrompts()){
    promptOutbox.delete(frame.requestId);toast('无法保存首条消息的发送凭据，内容仍保留在输入框');return false;
  }
  if(first){creationRequest=null;saveCreation();}
  if(engine==='codex'&&mode==='prompt'){
    latestCodexSubmission={id:frame.requestId,task:activeId,user:currentUser,
      recoveryGeneration:activeRecoveryGeneration,bindingEpoch:activeBindingEpoch,phase:null};
    renderPromptReceiptStatus();
  }
  clearRecovery();
  if (mode !== 'prompt') queuedRequests.add(frame.requestId);
  if (mode === 'prompt') {
    if(!conversationDisplay.indexed){const optimistic=pushUser(text, images, undefined, files);optimistic.pendingRequestId=frame.requestId;promptOutbox.get(frame.requestId).optimistic=optimistic;}
    lastUserText = sshmeId&&!sshmeId.startsWith('web-sshme-continue-')?'/sshme '+text:text;
    setStreaming(true);
    showThinking(true);
  }
  if(mode==='prompt')pendingPromptRequestId=frame.requestId;
  pendingDelivery=frame.requestId;
  setTimeout(()=>{
    const item=promptOutbox.get(frame.requestId);
    if(!item||item.uncertain)return;
    item.uncertain=true;item.reason='20 秒内未收到发送确认';item.checkReceipt=true;
    if(item.user===currentUser&&item.task===activeId)renderUncertainPrompts();
  },20000);
  if(!send(frame)){promptOutbox.get(frame.requestId).uncertain=true;promptOutbox.get(frame.requestId).checkReceipt=true;pendingDelivery=null;if(mode==='prompt'){pendingPromptRequestId=null;setStreaming(false);}renderUncertainPrompts();}
  attachments = [];
  uploads = uploads.filter((u) => u.state === 'uploading' || u.state === 'finishing');
  renderAttachments();
  ui.prompt.value = '';textDrafts.set(activeId,'');attachmentDrafts.delete(draftKey());
  ui.slash.classList.add('hidden');
  autoGrow();
  refreshComposer();
  renderHeader();
  ui.prompt.focus();
  return true;
}
ui.stop.addEventListener('click', () => { if (opened && send({ v: 1, type: 'abort', preserveQueue:true })) pushNote('已请求停止当前任务。'); });

let speechModuleFailures=0;
mountOptionalSpeech({
 load:async({signal})=>{
  const url=new URL('./completion-speech-module.js'+(speechModuleFailures?'?recovery=1':''),import.meta.url).href;
  const response=await fetch(url,{signal,cache:'no-cache'});if(!response.ok)throw Error('播报组件暂不可用，将自动重试');await response.text();
  try{const module=await import(url);if(typeof module.initCompletionSpeech!=='function')throw Object.assign(Error('播报组件不兼容，请更新页面'),{kind:'compatibility'});return module;}catch(error){speechModuleFailures=Math.min(1,speechModuleFailures+1);throw error;}
 },
 mount:({initCompletionSpeech})=>initCompletionSpeech({request:async(body,{signal}={})=>{
  const response=await fetch('/api/completion-speech',{method:'POST',signal,headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const value=await response.json().catch(()=>{if(!response.ok)return {};throw Object.assign(Error('播报响应格式不兼容，请更新页面'),{kind:'compatibility'});});if(!response.ok){const retry=response.headers.get('retry-after');const seconds=retry===null?NaN:Number(retry);const retryAfterMs=Number.isFinite(seconds)?seconds*1000:Date.parse(retry)-Date.now();throw Object.assign(Error(value.error||'播报设置失败'),{status:response.status,code:value.code,retryAfterMs});}return value;
 },context:()=>({...currentTask(),user:currentUser}),masterButton:$('#speech-master'),settingsButton:$('#speech-settings'),takeoverButton:$('#speech-browser'),toast,onPresentation:()=>{completionSpeech?.project(entries);refreshToolDownloadLinks();maybeReadCompletion();}}),
 onReady:instance=>{completionSpeech=instance;void instance.refresh();},
 onError:error=>{const button=$('#speech-master');button.disabled=true;button.hidden=false;button.textContent=error.kind==='compatibility'?'完成播报（组件不兼容，请更新页面）':'完成播报（组件暂不可用，自动重试中）';}
});
async function mishuRequest(body,signal,owner=currentUser) {
  const check=()=>{if(owner!==currentUser)throw Object.assign(Error('账号已改变，请重新打开 MISHU。'),{status:409});};
  check();
  const response=await fetch('/api/mishu',{method:'POST',signal,headers:{'content-type':'application/json',
    'x-coffee-expected-scope':encodeURIComponent(owner??'')},body:JSON.stringify(body)});
  const value=await response.json();
  check();
  if(!response.ok)throw Object.assign(Error(value.error||'MISHU 设置失败'), {status:response.status});
  return value;
}
const mishuRoster=initMishuRoster({
  overlay:$('#mishu-roster'), dialogs, scope:()=>currentUser, request:mishuRequest, onRead:setMishuSecretary,
  onSaved(snapshot, attached) {
    showArchived=false;
    setMishuSecretary(snapshot);
    closeSidebarOnMobile();
    if (attached && snapshot.secretaryId === activeId) connect();
    else if (snapshot.secretaryId !== activeId) switchSession(snapshot.secretaryId);
    void loadWorkspace();
  }
});
const mishuCollaborationButton=document.createElement('button');mishuCollaborationButton.type='button';mishuCollaborationButton.className='brand-menu-item';mishuCollaborationButton.textContent=t("mishu.collaboration",'MISHU 协作与待决定事项');mishuCollaborationButton.id='mishu-collaboration';$('#mishu-toggle')?.after(mishuCollaborationButton);
mishuCollaborationButton.addEventListener('click',()=>{closeBrandMenu();closeSidebarOnMobile();});
mishuCollaboration=initMishuCollaboration({button:mishuCollaborationButton,context:()=>({...currentTask(),user:currentUser,epoch:taskSelectionEpoch}),request:mishuRequest,dialogs,toast});

const mishuPanelContext=()=>({...currentTask(),user:currentUser,epoch:taskSelectionEpoch});
mishuEvidence=initMishuEvidence({context:mishuPanelContext,request:mishuRequest,toast});
mishuUsage=initMishuUsage({context:mishuPanelContext,request:mishuRequest,toast});
for(const [id,label,panel] of [['mishu-evidence',t("mishu.evidence",'MISHU 原话与证据'),mishuEvidence],['mishu-usage',t("mishu.usage",'MISHU 分类用量'),mishuUsage]]){const button=document.createElement('button');button.type='button';button.className='brand-menu-item';button.id=id;button.textContent=label;button.onclick=()=>{closeBrandMenu();closeSidebarOnMobile();void panel.open();};$('#mishu-toggle')?.after(button);}
mishuMemory=initMishuMemory({context:()=>({...currentTask(),user:currentUser,epoch:taskSelectionEpoch}),request:mishuRequest,button:$('#mishu-memory'),onOpen:()=>{closeBrandMenu();closeSidebarOnMobile();},toast});
mishuCommands=initMishuCommands({context:()=>({...currentTask(),user:currentUser,epoch:taskSelectionEpoch,busy:!opened||!historyReady||streaming||compacting||Boolean(pendingDelivery)}),request:mishuRequest,dialogs,configureButton:$('#mishu-configure'),onOpen:closeBrandMenu,onChanged:()=>void mishuControls.refresh(),toast});
mishuControls=initMishuControls({button:$('#mishu-toggle'),configureButton:$('#mishu-configure'),context:()=>{const task=currentTask();return task?{...task,busy:!opened||!historyReady||streaming||compacting||Boolean(pendingDelivery)}:null;},
  request:mishuRequest,
  busyChanged:(busy,id)=>{if(busy)mishuChangingId=id;else if(mishuChangingId===id)mishuChangingId=null;refreshComposer();},
  changed:id=>{closeBrandMenu();if(activeId===id)connect();},toast:message=>toast(message)});
const githubAccountManager=initGitHubAccounts({scope:()=>currentUser,onOpen:()=>{closeBrandMenu();closeSidebarOnMobile();},projects:()=>workspaceState?.projects??[],task:()=>{
  const task=currentTask(),project=workspaceState?.projects.find(p=>p.id===task?.projectId);
  return workspaceState?.capabilities?.taskGitHubAccounts&&task?.workspaceKind==='project'&&!task.archived&&project&&projectForge(project)==='gitea'?{id:task.id,name:sessionTitle(sessions.find(s=>s.id===task.id)||{id:task.id}),githubAccountId:task.githubAccountId}:null;
},bindTask:async(id,accountId)=>{if(activeId!==id)throw Error('当前对话已切换，请刷新后再操作');await workspaceApi({action:'github_task_bind',id,accountId});await loadWorkspace();},bind:async(projectId,accountId)=>{await workspaceApi({action:'github_bind',projectId,accountId});await loadWorkspace();}});
onceLoginEditor=bindOnceLogin({
  attach:addOnceLogin,notify:toast,
  scope:()=>{
    const task=currentTask();
    if(!connected||!opened||!historyReady||!activeId||task?.workspaceKind!=='project'||task.archived||
       workspaceState?.capabilities?.workConnections!==true||takeoverBusy()||temporaryPending||queuedPrompt)return;
    return JSON.stringify([currentUser,activeId,taskSelectionEpoch,activeBindingEpoch,connectionEpoch]);
  }
});
initRunners({
 onOpen:()=>{closeBrandMenu();closeSidebarOnMobile();},
 workContext:()=>activeId&&workspaceState?.capabilities?.workConnections===true&&currentTask()?.workspaceKind==='project'&&!currentTask()?.archived?
  {id:activeId,owner:currentUser,epoch:taskSelectionEpoch}:undefined
});
function sendAssistance(prompt,context,requestId,relation){
  const ordinary=context.followUp===true&&requestId===undefined;
  if(sshmeSubmission||!ordinary&&(typeof requestId!=='string'||!requestId.startsWith('web-sshme-'))||typeof prompt!=='string'||!prompt.trim())return false;
  // Chromium ignores requestSubmit() inside a trusted form submission,
  // even from its microtask checkpoint. follow() just checked the draft
  // and its full upload proof. Dispatch once through the ordinary outbox.
  if(ordinary&&context.plainInput===true){
    if(draftFiles.length||filesAwaitingTransfer.length||uploads.some(u=>u.state!=='done')||temporaryPending||currentLogins())return false;
    return submitPrompt(prompt,attachments.slice(),undefined,undefined,false,relation);
  }
  if(ordinary&&(context.proof?.manifest||context.proof?.images?.length||context.proof?.files?.length))return false;
  // Only the synchronous submit receives the prepared body. A blocked submit
  // leaves the original /sshme command in the composer, never plain text.
  const submission={prompt,requestId,draft:context.text,followUp:context.followUp===true,accepted:false};
  sshmeSubmission=submission;
  try{ui.composer.requestSubmit();return submission.accepted;}
  finally{sshmeSubmission=undefined;}
}
sshmePanel=initSshme({
  notify:toast,
  onOpen:()=>{closeBrandMenu();closeAgentMenu();closeSidebarOnMobile();ui.slash.classList.add('hidden');},
  isCurrent:context=>context.activeId===activeId&&context.user===currentUser&&context.epoch===taskSelectionEpoch&&context.text===(context.followUp?ui.prompt.value:ui.prompt.value.trim())&&JSON.stringify(context.proof)===JSON.stringify(assistanceProof(attachments,context.request??context.text))&&connected&&(context.followUp?opened&&historyReady&&context.connection===connectionEpoch:!streaming)&&!compacting&&!pendingOpenId&&!modelPending&&!contextPending,
  beforeSend:(context,request)=>{
    if(temporaryVault.mask(request,currentUser,activeId)!==request||request.includes('〔SSH·')){
      return '请在本机协助表单填写登录信息。临时测试机请直接在 Work 输入框指定。';
    }
    // Only the original, still-current composer may adopt an edited request.
    // Keep the slash prefix if preparation fails or the first prompt is restored.
    if(parseSshme(context.text)!==request){
      ui.prompt.value='/sshme '+request;
      context.text=ui.prompt.value.trim();
      autoGrow();refreshComposer();
    }
    if(draftFiles.length)return '协助要求已保留，请关闭此窗口并从输入框发送，以便先上传附件。';
    if(imagesDecoding()||filesAwaitingTransfer.length||uploads.some(u=>['uploading','finishing','failed'].includes(u.state)))
      return '请先完成附件上传或移除失败附件，再确认发送。';
  },
  onReady:sendAssistance,
  onResumed:context=>{
    if(parseSshme(context.text)===''&&ui.prompt.value.trim()===context.text){
      ui.prompt.value='';autoGrow();refreshComposer();
    }
    toast('仅本对话从下一轮起切回测试机。');
  },
});

const skillPanel=initSkills({
  context:()=>{const task=workspaceState?.conversations.find(c=>c.id===activeId);return {id:activeId,engine:task?.engine??engine,kind:task?.archived?null:task?.workspaceKind};},
  onOpen:()=>{setSearchOpen(false);setWorkspaceOpen(false);closeDiffDialog();closeBrandMenu();closeSidebarOnMobile();closeTaskDetails();},
  notify:toast,
  onChanged:target=>{if(target.engine!==engine)return;if(engine==='pi'&&opened&&(target.scope==='user'||target.conversationId===activeId))skillReloadScope=target;resetSlashCommands();},
  onClose:()=>{loadSlashCommands();renderSlash();},
});

// ---------- session actions ----------
function switchSession(id) {navigation.select(id);}
// This transaction owns all state invalidated by changing the selected Conversation.
// Native execution, display synchronization and saved drafts retain separate lifetimes.
function applyConversationSelection(id) {
  if(id!==null){
    if(workspaceState?.conversations.find(c=>c.id===id)?.archived || workspaceState?.legacyArchived?.includes(id)){toast("请从对话菜单恢复后再打开");return false;}
    if(id===activeId&&opened){if(searchOpen)setSearchOpen(false);return false;}
  }
  repositoryControls?.close();if(repositoryPicked)closeGitHubPicker();
  closeMenu();sshmeDraftId=null;
  if(!ui.pluginsModal.classList.contains('hidden'))closePlugins();
  saveComposerDraft();cancelTemporary();disconnectExecution();clearPromptReceiptStatus();clearRecovery();
  preparingCreation=null;
  skillPanel.close();resetSlashCommands();skillReloadScope=null;
  setSearchOpen(false);closeTaskDetails();setWorkspaceOpen(false);closeDiffDialog();clearExtensionUi();
  taskSelectionEpoch++;modelsRequestEpoch++;closeMishuPanels();closeAgentMenu();
  clearModelsSyncTimer();catalogRequest=null;draftModel=null;draftThinking='medium';draftThinkingExplicit=false;
  thinkingToApply=null;thinkingPending=null;modelPending=null;historyReady=false;
  resetTransfers();filesAwaitingTransfer=[];draftFiles=[];attachments=[];
  draftContextPreset='272k';contextToApply=null;contextPending=null;
  draftSpeed='standard';speedToApply=null;clearSpeedPending();queuedPrompt=null;workspaceSync=null;
  activeId=id;models=null;modelPreview=null;capabilities=null;
  workspaceChanges=null;renderWorkspaceSummary();renderWorkspaceList();
  streaming=false;compacting=false;statsCache=null;selectedChangedPath=null;lastChangeCardSignature='';
  if(id!==null){
    restoreModelPreview();engine=currentTask()?.engine||sessions.find(s=>s.id===id)?.engine||modelPreview?.engine||'pi';
    sessionStorage.setItem(ACTIVE_KEY,id);localStorage.setItem(ACTIVE_KEY,id);
  }else{
    prepareNew=false;creationRequest=null;saveCreation();engine='pi';commands=[];
    $('#task-engine').value='pi';$('#task-kind').value='chat';draftProjectForge='gitea';ui.projectSelect.value='';ui.startBranch.value='';
    sessionStorage.removeItem(ACTIVE_KEY);localStorage.removeItem(ACTIVE_KEY);
  }
  resetThread();selectConversationView(id);
  if(id!==null)showRecentThread(id);
  restoreComposerDraft();renderAgentSettings();
  if(id===null)renderHero();
  renderProjectContext();renderHeader();renderSessionList();
}
function newSession(focus = true) {navigation.select(null);if(focus)ui.prompt.focus();}

// ---------- sidebar / global ----------
$('#new-task').addEventListener('click', () => { newSession(); closeSidebarOnMobile(); });
$('#open-side').addEventListener('click', openSidebar);
$('#close-side').addEventListener('click', collapseSidebar);
function closeSidebarOnMobile() { ui.app.classList.remove('side-open'); }
function setSearchOpen(open) {
  if(open)skillPanel.close();
  searchOpen=open;ui.app.classList.toggle('search-open',open);
  $('#search-page').classList.toggle('hidden',!open);
  $('#search-open').setAttribute('aria-expanded',String(open));
  if(open){setWorkspaceOpen(false);closeDiffDialog();closeBrandMenu();closeSidebarOnMobile();renderSearchResults();ui.search.focus();}
}
function renderSearchResults() {
  if(!searchOpen)return;
  const list=$('#search-results');list.replaceChildren();
  const query=ui.search.value.trim().toLowerCase();
  const category=$('#search-categories [aria-pressed=true]').dataset.category;
  $('#search-filters').classList.toggle('hidden',category!=='sessions');
  ui.search.placeholder=category==='sessions'?t("search.sessions",'搜索对话标题和摘要…'):category==='messages'?t("search.messages",'搜索当前对话已加载的消息…'):t("search.files",'搜索当前对话已加载的文件和改动…');
  if(category!=='sessions'){
    return appendLoadedMatches({list,thread:ui.thread,files:workspaceChanges?.files||[],query,category,
      open:()=>setSearchOpen(false),review:path=>void showWorkspaceReview('diff',path).catch(e=>toast(e.message))});
  }
  const known=sessionRows();
  const results=known.filter(session=>{
    const task=workspaceState?.conversations.find(c=>c.id===session.id);
    const archived=Boolean(task?.archived || workspaceState?.legacyArchived?.includes(session.id));
    return archived===(searchFilter==='archived') && (['all','archived'].includes(searchFilter) || task?.workspaceKind===searchFilter) && (!query || [sessionTitle(session),session.preview || ''].some(text=>text.toLowerCase().includes(query)));
  }).sort((a,b)=>String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  if(!results.length){list.append(el('li','empty-list',query?t("search.noMatch",'没有匹配的对话'):t("search.empty",'没有对话')));return;}
  let group=null;
  for(const session of results){
    const current=timeGroup(session.updatedAt);if(current!==group){group=current;list.append(el('li','search-group',groupDisplay(group)));}
    const row=el('li','search-result');const open=el('button','search-result-open');open.type='button';
    open.append(el('span','search-result-title',sessionDisplayTitle(session)),el('span','search-result-meta',relativeTime(session.updatedAt)));
    if(attentionOf(session)==='running')open.prepend(runningCat(document));
    open.addEventListener('click',event=>{if(searchFilter==='archived'){event.stopPropagation();openSessionMenu(session,open);return;}switchSession(session.id);closeSidebarOnMobile();});
    row.append(open);if(searchFilter==='archived')open.title=t("search.restoreTitle",'对话操作 · 恢复后打开');list.append(row);
  }
}
$('#search-open').addEventListener('click',()=>setSearchOpen(true));
$('#search-close').addEventListener('click',()=>{setSearchOpen(false);$('#search-open').focus();});
$('#search-filters').addEventListener('click',event=>{const button=event.target.closest('[data-filter]');if(!button)return;searchFilter=button.dataset.filter;for(const item of $('#search-filters').querySelectorAll('button'))item.setAttribute('aria-pressed',String(item===button));renderSearchResults();});
$('#search-categories').addEventListener('click',event=>{
  const choice=event.target.closest('[data-category]');if(!choice)return;
  for(const button of $('#search-categories').querySelectorAll('button'))button.setAttribute('aria-pressed',String(button===choice));
  renderSearchResults();ui.search.focus();
});
$('#search-page').addEventListener('keydown',event=>{
  if(event.isComposing||event.keyCode===229)return;
  const choices=[...$('#search-results').querySelectorAll('.search-result-open')];
  if(!choices.length)return;
  if(event.key==='Enter'&&event.target===ui.search){event.preventDefault();choices[0].click();}
  if(!['ArrowUp','ArrowDown'].includes(event.key))return;
  event.preventDefault();const index=choices.indexOf(event.target);
  if(event.key==='ArrowDown')choices[(index+1)%choices.length].focus();
  else if(index<=0)ui.search.focus();else choices[index-1].focus();
});
ui.search.addEventListener('input',renderSearchResults);
ui.scroller.addEventListener('scroll', () => {ui.toBottom.classList.toggle('hidden', nearBottom());maybeReadCompletion();});
ui.toBottom.addEventListener('click', scrollToEnd);
document.addEventListener('keydown', (event) => {
  if(event.isComposing || event.keyCode===229 || event.defaultPrevented)return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); newSession(); return; }
  if (event.key === 'Escape') {
    if($('#github-accounts-dialog').open)return; // Native dialog handles Escape. Never stop the active turn here.
    if (!ui.pluginsModal.classList.contains('hidden')) { closePlugins(); return; }
    if (!ui.modal.classList.contains('hidden')) { ui.modalCancel.click(); return; }
    if (!$('#github-modal').classList.contains('hidden')) { closeGitHubPicker(); return; }
    if (!$('#project-create-menu').classList.contains('hidden')) { closeProjectCreateMenu(); $('#project-create').focus(); return; }
    if (menuNode) { closeMenu(); return; }
    if (ui.brandMenu && !ui.brandMenu.classList.contains('hidden')) { closeBrandMenu(); return; }
    if (ui.agentMenu && !ui.agentMenu.classList.contains('hidden')) { closeAgentMenu(); return; }
    if (!ui.taskDetails.classList.contains('hidden')) { closeTaskDetails(); ui.taskDetailsBtn.focus(); return; }
    if (!ui.slash.classList.contains('hidden')) { ui.slash.classList.add('hidden'); return; }
    if ($('#diff-dialog').open) { closeDiffDialog(true); return; }
    if(document.querySelector('dialog[open]'))return; // Escape belongs to the open dialog, including queue and SSHME forms.
    if(onceLoginEditor?.editing()){onceLoginEditor.cancel();return;}
    if (workspaceDetailOpen) { closeWorkspaceDetail(); return; }
    if(skillPanel.isOpen()){skillPanel.close();return;}
    if(searchOpen){setSearchOpen(false);$('#search-open').focus();return;}
    if (!ui.uiModal.classList.contains('hidden')) return;
    closeSidebarOnMobile();
    if ((streaming || compacting) && opened && document.activeElement !== ui.prompt) { send({ v: 1, type: 'abort', preserveQueue:true }); pushNote('已请求停止当前任务。'); }
  }
});
document.addEventListener('visibilitychange', () => {
  if(document.visibilityState!=='visible'){flushTextDraft();heartbeat?.stop();return;}
  maybeReadCompletion();
  resumeLiveSubscription();
});
window.addEventListener('pagehide',()=>{flushTextDraft();cancelTemporary();refreshSshRetention();});
window.addEventListener('online', resumeLiveSubscription);
window.addEventListener('focus', resumeLiveSubscription);
window.addEventListener('pageshow', resumeLiveSubscription);
document.addEventListener('resume', resumeLiveSubscription);
installCopyHandlers(ui.thread);

// ---------- boot ----------
applyTheme(document.documentElement.dataset.theme);
setWorkspaceOpen(false);
resetThread();
renderHero();
renderHeader();
renderSessionList();
autoGrow();
refreshComposer();
syncToBottomPosition();
connect();


// Project metadata stays on the VM. This panel extends the existing shell rather than replacing it.
// Freeze the repository revision for every operation, including confirmations
// and lazy per-file Diff reads. Older Hosts have no revision contract.
function boundRepository(){
  return repositoryRequest(()=>({
    id:activeId,user:currentUser,epoch:taskSelectionEpoch,
    revision:workspaceState?.capabilities?.taskRepositories?(currentTask()?.repositoryRevision??0):undefined,
  }),workspaceApi);
}
function repositoryContext(){
  const task=currentTask();
  const enabled=workspaceState?.capabilities?.taskRepositories===true&&Boolean(task?.taskRoot&&task.projectId&&
    task.workspaceKind==='project'&&!task.archived&&!task.workspaceRemoved&&!task.cleanupStarted&&task.creationState==='ready');
  let blocked='';
  if(enabled){
    if(!connected||!opened||!historyReady)blocked='请等待对话连接完成';
    else if(streaming||compacting||takeoverBusy()||task.runState==='running'||prBusy||uploadsBusy()||modelPending||thinkingPending||contextPending||speedPending)blocked='请等待当前操作结束';
    else if(queuedPrompt||pendingDelivery||queueControls.hasPending||queuedRequests.size||sessions.find(s=>s.id===task.id)?.queued)blocked='还有待发消息，请先处理队列';
  }
  return {task,enabled,blocked,epoch:taskSelectionEpoch,user:currentUser,projects:workspaceState?.projects??[],forges:forgeCapabilities()};
}
repositoryControls=initTaskRepositories({
  context:repositoryContext,request:workspaceApi,dialogs,confirm:askModal,copy:copyText,toast,
  refresh:()=>loadWorkspace(),pick:(forge,onPicked)=>openGitHubPicker(forge,onPicked),
  busy:id=>{
    const previous=repositoryChangingId;
    repositoryChangingId=id;refreshComposer();renderHeader();
    // The Host retires the old socket. If it reconnected while the mutation
    // was still pending, its normal open frame may have been held back.
    if(!id&&previous===activeId&&connected&&!opened&&!pendingOpenId)void openSession(activeId).catch(e=>toast(e.message));
  },
  diff:()=>void showDiffDialog(null,{scope:'branch'}),
});
async function workspaceApi(value,{signal}={}) {
  const expectedScope=value?.action?.startsWith('github_')?{'x-coffee-expected-scope':encodeURIComponent(currentUser??'')}:{};
  const r=await fetch('/api/workspace',{...(value ? {method:'POST',headers:{'content-type':'application/json',...expectedScope},body:JSON.stringify(value)} : {}),...(signal?{signal}:{})});
  const data=await r.json();if(!r.ok)throw Object.assign(new Error(data.error || '工作区请求失败'),{status:r.status});
  if(value&&['archive','delete'].includes(value.action)){invalidatePreview(value.id);if(value.id===activeId)historyReady=false;announceCacheClear('cache');}
  return data;
}
function setWorkspaceOpen(open) {
  if(!open && workspaceDetailOpen)closeWorkspaceDetail();
  if(open)closeDiffDialog();
  (open ? ui.app : $('.topbar-actions')).append($('#files-toggle'));
  ui.app.classList.toggle('files-open', open);
  $('#files-toggle').setAttribute('aria-expanded',String(open));
  $('#workspace-panel').classList.toggle('hidden', !open);
}
// A reload can end browser polling after Host admission but before route adoption.
function recoverableCreation() {
  if(!currentUser || activeId || queuedPrompt || pendingOpenId || selectedPreparation())return null;
  return creationRequest?.owner===currentUser && textDrafts.get(creationRequest.id) ? creationRequest : null;
}
async function loadWorkspace() {
  if(signInHref)return;
  const seq=++workspaceRequestSeq;
  try {
    const data=await workspaceApi();if(seq!==workspaceRequestSeq)return;
    applyDisplayMode(data.displayMode==='detailed'?'detailed':'compact');
    const previous=workspaceState,before=currentTask();workspaceState=data;takeoverControls.sync(currentTask());forkControls.sync();
    // Applies equally to mutations from another tab. A new attachment invalidates
    // stale file grants, pending Diff requests, PR state and workspace details.
    if(before&&currentTask()&&(before.repositoryRevision??0)!==(currentTask().repositoryRevision??0)){
      closeDiffDialog();diffScope='branch';changeCardChecked='';changeCardEpoch++;
      opened=false;navigation.select(activeId,{replace:true});return;
    }
    if(opened)void refreshDesktopReceipt();
    for(const task of previous?.conversations||[])if(!data.conversations.some(c=>c.id===task.id))invalidatePreview(task.id);
    for(const task of data.conversations||[]){
      // Indexed history can be live even when no preview has been written.
      const saved=recentConversations.get(previewKey(task.id));
      const previousBinding=task.id===activeId&&before?bindingFingerprint(before):undefined;
      if((saved&&saved.fingerprint!==bindingFingerprint(task))||
         (previousBinding&&previousBinding!==bindingFingerprint(task)))invalidatePreview(task.id);
    }
    if(previewVisible&&(visiblePreviewFingerprint||previewFingerprint(activeId))&&visiblePreviewFingerprint!==previewFingerprint(activeId))invalidatePreview(activeId);
    for(const task of data.conversations||[])if(task.archived||task.workspaceRemoved||task.cleanupStarted)invalidatePreview(task.id);
    for(const id of data.legacyArchived||[])invalidatePreview(id);
    // After authentication the live socket can win the race with the first
    // workspace response. Cache its confirmed view only once we can identify
    // its binding. Never promote a preview or a different engine's reply.
    if(!previous&&opened&&currentTask()&&!previewVisible&&previewAllowed(activeId)){
      if((currentTask().engine||'pi')!==engine)invalidatePreview(activeId);
      else{
        if(historyReady&&!conversationDisplay.indexed)rememberRecentThread();
        if(models)rememberModelPreview();
      }
    }
    for(const task of data.conversations||[])conversationModels.get(task.id,{engine:task.engine||'pi',fingerprint:previewFingerprint(task.id)});
    if(!models){restoreModelPreview();renderAgentSettings();}
    $('#project-controls').classList.remove('hidden');$('#files-toggle').classList.remove('hidden');
    const select=ui.projectSelect, old=select.value;select.replaceChildren();
    const all=document.createElement("option");all.value="";all.textContent=t("project.repoPicker","选择项目 / 全部任务");select.append(all);
    appendProjectOptions(select,data.projects);
    if(data.projects.some(p=>p.id===old))select.value=old;
    renderProjectContext();
    renderSessionList();
    if($('#diff-dialog').open)renderDiffScope();
    const pending=recoverableCreation();
    const recovered=pending&&data.conversations.find(task=>task.id===pending.id&&task.preparationId===pending.id&&
      task.engine===pending.engine&&task.creationState==='ready'&&!task.archived&&!task.workspaceRemoved&&!task.cleanupStarted);
    if(recovered){
      // Restore the scoped draft and the same task identity; never replay a prompt.
      navigation.select(recovered.id,{replace:true});
      return;
    }
    const hasActive=activeId && data.conversations.some(c=>c.id===activeId);
    if(hasActive) {
      const id=activeId,c=data.conversations.find(c=>c.id===id),chat=c.workspaceKind==='chat';
      $('#migrate-workspace').classList.toggle('hidden',chat || Boolean(c.startSha));
      $('#checkpoint-workspace').classList.toggle('hidden',chat || !c.startSha);
      if(c.creationState==='failed' || c.creationState==='creating' || c.takeover?.status==='preparing'||c.forking?.status==='preparing'||c.fork?.status==='preparing')return;
      const isCurrent=captureSelection(),grantVersion=transferRevision;
      const grant=await workspaceFileGrant(id).catch(()=>null);
      if(isCurrent() && seq===workspaceRequestSeq){
        if(grant && grantVersion===transferRevision){
          transferRevision++;transfer=normalizeTransferGrant(grant,id);
          refreshToolDownloadLinks();
          renderUploadLogCard();
          bindWorkspaceArtifacts();
          if(filesAwaitingTransfer.length){const queued=filesAwaitingTransfer;filesAwaitingTransfer=[];void uploadFiles(queued);}
        }
        void refreshWorkspaceStatus();
        void refreshWorkspaceChanges(false).then(()=>maybeRenderChangesCard()).catch(()=>undefined);
      }
    }
    else {workspaceChanges=null;workspaceSync=null;renderSyncState();for(const id of ['migrate-workspace','checkpoint-workspace','pull-request'])$('#'+id).classList.add('hidden');selectedChangedPath=null;if(workspaceDetailOpen)closeWorkspaceDetail();renderWorkspaceSummary();renderWorkspaceList();}
  } catch(e) {if(seq===workspaceRequestSeq && workspaceState){workspaceSync={...workspaceSync,state:'unknown',error:e.message};renderSyncState();renderProjectContext();}}
}
$('#task-engine').addEventListener('change',()=>{resetSlashCommands();creationRequest=null;catalogRequest=null;draftModel=null;draftThinking='medium';draftThinkingExplicit=false;thinkingToApply=null;thinkingPending=null;models=null;engine=$('#task-engine').value;closeAgentMenu();saveCreation();refreshComposer();loadDraftModels();});
$('#task-kind').addEventListener('change',()=>{resetSlashCommands();creationRequest=null;catalogRequest=null;draftModel=null;draftThinking='medium';draftThinkingExplicit=false;thinkingToApply=null;thinkingPending=null;models=null;closeAgentMenu();saveCreation();refreshComposer();engine=$('#task-engine').value;loadDraftModels();});
$('#create-task').addEventListener('click',async()=>{
  if(activeId && !workspaceState?.conversations.some(c=>c.id===activeId)){
    const id=activeId,workspaceKind=$('#task-kind').value,projectId=ui.projectSelect.value;
    if(workspaceKind==='project' && !projectId)return toast('请先选择项目');
    try{await workspaceApi({action:'conversation',id,workspaceKind,...(workspaceKind==='project'?{projectId,branch:ui.startBranch.value.trim() || undefined}:{})});await loadWorkspace();connect();}catch(e){toast(e.message);}return;
  }
  void openSession(null);
});
ui.projectSelect.addEventListener('change',async()=>{
  if([ADD_GITHUB,ADD_GITEA].includes(ui.projectSelect.value)){const forge=ui.projectSelect.value===ADD_GITEA?'gitea':'github';ui.projectSelect.value=lastProjectValue;void openGitHubPicker(forge);return;}
  const selectedProject=workspaceState?.projects.find(p=>p.id===ui.projectSelect.value);if(selectedProject)draftProjectForge=projectForge(selectedProject);
  creationRequest=null;saveCreation();ui.startBranch.value='';showArchived=false;renderProjectContext();renderAgentSettings();renderSessionList();
  const id=ui.projectSelect.value,list=$('#remote-branches');list.replaceChildren();if(!id || activeId)return;
  try{const branches=await workspaceApi({action:'branches',projectId:id});if(ui.projectSelect.value!==id || activeId)return;for(const branch of branches){const option=document.createElement('option');option.value=branch;list.append(option);}ui.startBranch.placeholder=workspaceState.projects.find(p=>p.id===id)?.branch || branches[0] || t("project.defaultBranch",'默认项目分支');}
  catch(e){toast('分支列表不可用，可填写已知远端分支：'+e.message);}
});
$('#show-archive').addEventListener('click',()=>{closeBrandMenu();showArchived=true;renderSessionList();});
$('#show-active').addEventListener('click',()=>{closeBrandMenu();showArchived=false;renderSessionList();});
$('#project-discover').addEventListener('click',async()=> {closeBrandMenu();try{await workspaceApi({action:'discover'});await loadWorkspace();}catch(e){toast(e.message);}});
$('#project-create').addEventListener('click',()=>{
  if(projectCreating || activeId || pendingOpenId)return;
  const forges=forgeCapabilities();
  if(!forges.github){void createGiteaProject();return;}
  if(!forges.gitea){void openGitHubPicker();return;}
  const menu=$('#project-create-menu'),open=menu.classList.contains('hidden');
  menu.classList.toggle('hidden',!open);$('#project-create').setAttribute('aria-expanded',String(open));
  if(open)setTimeout(()=>menu.querySelector('button')?.focus(),0);
});
$('#project-create-gitea').addEventListener('click',()=>{closeProjectCreateMenu();void createGiteaProject();});
$('#project-create-github').addEventListener('click',()=>{closeProjectCreateMenu();void openGitHubPicker();});
$('#project-create-menu').addEventListener('keydown',event=>{
  if(event.key==='Escape'){event.stopPropagation();closeProjectCreateMenu();$('#project-create').focus();return;}
  if(!['ArrowDown','ArrowUp'].includes(event.key))return;
  event.preventDefault();const items=[...$('#project-create-menu').querySelectorAll('button')];
  const index=items.indexOf(document.activeElement);items[(index+(event.key==='ArrowDown'?1:items.length-1))%items.length]?.focus();
});
function closeProjectCreateMenu(){$('#project-create-menu')?.classList.add('hidden');$('#project-create')?.setAttribute('aria-expanded','false');}
async function createGiteaProject(onPicked){
  if(projectCreating || (activeId&&!onPicked) || pendingOpenId)return;
  projectCreating=true;renderProjectContext();
  const previousProject=ui.projectSelect.value,epoch=taskSelectionEpoch;
  try {
    const name=await askModal({title:t("project.createGitea",'新建 Gitea 项目'),text:'创建私有 Gitea 仓库。名称使用英文字母、数字、短横线或下划线。',input:'',okLabel:t("common.create",'创建')});
    if(!name || epoch!==taskSelectionEpoch)return;
    const project=await workspaceApi({action:'project',name});
    await loadWorkspace();
    if(epoch!==taskSelectionEpoch)return;
    if(onPicked)onPicked(project.id);
    else if(epoch===taskSelectionEpoch && !activeId && !pendingOpenId && $('#task-kind').value==='project' && ui.projectSelect.value===previousProject){
      ui.projectSelect.value=project.id;
      ui.projectSelect.dispatchEvent(new Event('change'));
    }
    toast('Gitea 项目已创建：'+project.name);
  }catch(e){toast(e.message);}
  finally{projectCreating=false;renderProjectContext();}
}
// ---------- GitHub repositories (ADR-0022): add once through the picker, then choose from the dropdown ----------
function appendProjectOptions(select,projects) {
  const forges=forgeCapabilities(),option=(p)=>{const o=document.createElement('option');o.value=p.id;o.textContent=p.name+(p.forge==='github'&&workspaceState?.capabilities?.forges?.githubAccounts?' · '+(p.githubAccountLogin||'待绑定授权'):'');o.dataset.forge=projectForge(p);return o;};
  const addOption=forge=>{const add=document.createElement('option');add.value=forge==='gitea'?ADD_GITEA:ADD_GITHUB;add.textContent=forge==='gitea'?t("project.addChoiceGitea",'＋ 选择已有 Gitea 仓库…'):t("project.addChoiceGithub",'＋ 添加 GitHub 仓库…');return add;};
  if(!forges.github && !projects.some(p=>projectForge(p)==='github')){for(const p of projects)select.append(option(p));if(forges.gitea)select.append(addOption('gitea'));return;}
  for(const forge of ['gitea','github']) {
    const items=projects.filter(p=>projectForge(p)===forge),addable=forges[forge];
    if(!items.length && !addable)continue;
    const group=document.createElement('optgroup');group.label=FORGE_NAMES[forge];
    for(const p of items)group.append(option(p));
    if(addable)group.append(addOption(forge));
    select.append(group);
  }
}
function parseGitHubInput(text) {
  const match=/^(?:https?:\/\/[^/\s]+\/|git@[^:\s]+:)?([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+?)(?:\.git)?(?:\/.*)?$/.exec(text.trim());
  return match ? match[1] : null;
}
async function openGitHubPicker(forge='github',onPicked=null,{choice,query=''}={}) {
  closeProjectCreateMenu();
  if((activeId&&!onPicked) || pendingOpenId || githubAdding)return;
  repositoryPicked=onPicked;
  repositoryPickerForge=forge;
  const seq=++githubSeq,search=$('#github-search'),select=$('#github-account-select');
  const managed=forge==='github'&&workspaceState?.capabilities?.forges?.githubAccounts;
  githubAccountId='';githubAccountRows=[];select.replaceChildren();
  $('#github-account-row').hidden=!managed;
  $('#repository-create-gitea').classList.toggle('hidden',forge!=='gitea');
  $('#repository-create-gitea').disabled=projectCreating;
  $('#github-title').textContent=forge==='gitea'?t("project.addGitea",'选择已有 Gitea 仓库'):t("project.addGithub",'添加 GitHub 仓库');
  search.placeholder=forge==='gitea'?t("project.searchGitea",'搜索仓库，或输入 owner/repo'):t("project.searchGithub",'搜索仓库，或粘贴 owner/repo、仓库 URL');
  search.setAttribute('aria-label','搜索 '+FORGE_NAMES[forge]+' 仓库');
  $('#github-list').setAttribute('aria-label',FORGE_NAMES[forge]+' 仓库');
  dialogs.show($('#github-modal'),closeGitHubPicker,search);search.value=query;githubRepos=null;githubError='';renderGitHubPicker();
  try{
    if(managed){
      const data=await githubAccountRequest({action:'list'},currentUser);if(seq!==githubSeq)return;
      githubAccountRows=data.accounts;
      const placeholder=document.createElement('option');placeholder.value='';placeholder.textContent=data.accounts.length?t("project.githubChoose",'请选择 GitHub 账号'):t("project.githubNoAccount",'尚未连接账号');select.append(placeholder);
      for(const account of data.accounts){const option=document.createElement('option');option.value=account.id;option.textContent=account.login;select.append(option);}
      // A fresh picker can display the only account immediately. A disappeared
      // choice must never silently switch a pending operation to another login.
      if(choice===undefined&&data.accounts.length===1)githubAccountId=data.accounts[0].id;
      else if(data.accounts.some(a=>a.id===choice))githubAccountId=choice;
      select.value=githubAccountId;
      if(!githubAccountId){
        githubRepos=[];renderGitHubPicker();
        (data.accounts.length?select:$('#github-account-manage')).focus();
        return;
      }
      renderGitHubPicker();
    }
    const repos=await workspaceApi({action:forge+'_repos',...(managed?{accountId:githubAccountId}:{})});if(seq===githubSeq)githubRepos=Array.isArray(repos)?repos:[];
  }catch(e){if(seq===githubSeq){githubRepos=[];githubError=e.message;}}
  if(seq===githubSeq)renderGitHubPicker();
}
function closeGitHubPicker() {
  githubSeq++;repositoryPicked=null;dialogs.hide($('#github-modal'));
  githubAccountId='';githubAccountRows=[];githubRepos=null;githubError='';
  $('#github-account-select').replaceChildren();$('#github-list').replaceChildren();$('#github-search').value='';
}
function renderGitHubPicker() {
  const list=$('#github-list'),query=$('#github-search').value.trim(),lower=query.toLowerCase(),repos=githubRepos || [];
  // A successful add closes the picker while controls are disabled. Always
  // reset the controls here, including the empty-list and account-choice paths.
  $('#github-account-select').disabled=Boolean(githubAdding)||!githubAccountRows.length;
  $('#github-account-manage').disabled=Boolean(githubAdding);
  $('#github-sub').textContent=githubRepos ? `${repos.length} 个可访问仓库` : t("common.loading",'正在读取…');
  list.replaceChildren();
  if(!githubRepos){list.append(el('div','github-empty','正在读取所选账号可访问的 '+FORGE_NAMES[repositoryPickerForge]+' 仓库…'));return;}
  if(!$('#github-account-row').hidden&&!githubAccountId&&!githubError){
    $('#github-sub').textContent=githubAccountRows.length?t("project.githubWaiting",'等待选择账号'):t("project.githubDisconnected",'未连接');
    list.append(el('div','github-empty',githubAccountRows.length?'请选择上方的 GitHub 账号以查看仓库。':'请点击「管理账号」连接 GitHub，授权后关闭账号管理即可继续。'));
    return;
  }
  const typed=repositoryPickerForge==='github'?(workspaceState?.capabilities?.forges?.githubAccounts&&!githubAccountId?null:parseGitHubInput(query)):(/^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(query)?query:null);
  if(typed && !repos.some(r=>r.fullName.toLowerCase()===typed.toLowerCase()))list.append(githubRow({fullName:typed,typed:true}));
  const matches=repos.filter(r=>!lower || r.fullName.toLowerCase().includes(lower) || (r.description || '').toLowerCase().includes(lower));
  for(const repo of matches.slice(0,200))list.append(githubRow(repo));
  if(!list.children.length)list.append(el('div','github-empty',githubError ? FORGE_NAMES[repositoryPickerForge]+' 仓库列表不可用：'+githubError : query ? t("project.noMatch",'没有匹配的仓库；可直接输入 owner/repo。') : '所选账号没有可访问的仓库；可直接粘贴 owner/repo。'));
  else if(githubError)list.prepend(el('div','github-empty github-error',FORGE_NAMES[repositoryPickerForge]+' 仓库列表不可用：'+githubError));
}
function githubRow(repo) {
  const row=el('button','github-row');row.type='button';row.setAttribute('role','option');row.dataset.repo=repo.fullName;
  const [owner,name]=repo.fullName.split('/');
  const title=el('span','github-row-name');title.append(el('span','github-owner',owner+'/'),el('strong','',name));
  const badges=el('span','github-badges'),badge=(text,kind='')=>badges.append(el('span','plugin-badge'+(kind ? ' '+kind : ''),text));
  if(repo.typed)badge('按名称添加');
  if(repo.private)badge('私有');
  if(repo.projectId)badge('已添加','added');
  if(repo.archived)badge('已归档','muted');else if(!repo.typed && !repo.canPush)badge('无写权限','muted');
  const blocked=!repo.typed && !repo.projectId && (repo.archived || !repo.canPush);
  const meta=githubAdding===repo.fullName ? '正在核对权限并添加…' : repo.typed ? 'Host 会核对写权限和 VM Git 访问后再添加'
    : [repo.defaultBranch ? '默认分支 '+repo.defaultBranch : '',repo.description || ''].filter(Boolean).join(' · ');
  row.append(title,badges,el('span','github-row-meta',meta));
  row.disabled=Boolean(githubAdding) || blocked;
  row.title=blocked ? (repo.archived ? t("project.archivedRepo",'仓库已归档') : t("project.noRepoWrite",'所选账号没有这个仓库的写权限，任务分支无法推送')) : repo.fullName;
  const seq=githubSeq;
  row.addEventListener('click',()=>{if(seq===githubSeq&&row.isConnected)void chooseGitHubRepo(repo);});
  return row;
}
async function chooseGitHubRepo(repo) {
  if(githubAdding)return;
  const picked=repositoryPicked??selectNewTaskProject;
  if(repo.projectId){closeGitHubPicker();picked(repo.projectId);return;}
  const forge=repositoryPickerForge,seq=githubSeq,epoch=taskSelectionEpoch,user=currentUser,previousProject=ui.projectSelect.value;
  githubAdding=repo.fullName;renderGitHubPicker();
  try {
    const project=await workspaceApi({action:forge+'_project',...(forge==='github'&&workspaceState?.capabilities?.forges?.githubAccounts?{accountId:githubAccountId}:{}),repository:repo.typed ? $('#github-search').value.trim() : repo.fullName});
    if(currentUser!==user)return;
    const pickerUnchanged=seq===githubSeq;
    if(pickerUnchanged)closeGitHubPicker();
    await loadWorkspace();
    if(pickerUnchanged && currentUser===user && epoch===taskSelectionEpoch && ui.projectSelect.value===previousProject)picked(project.id);
    if(currentUser===user)toast(FORGE_NAMES[forge]+' 仓库已添加：'+project.name);
  }catch(e){if(currentUser===user)toast(e.message);}
  finally{githubAdding='';if(!$('#github-modal').classList.contains('hidden'))renderGitHubPicker();}
}
function selectNewTaskProject(id) {
  if(activeId || pendingOpenId || $('#task-kind').value!=='project' || ![...ui.projectSelect.options].some(o=>o.value===id))return;
  ui.projectSelect.value=id;ui.projectSelect.dispatchEvent(new Event('change'));
}
$('#repository-create-gitea').addEventListener('click',()=>{
  if(repositoryPickerForge!=='gitea' || githubAdding || projectCreating)return;
  const picked=repositoryPicked;closeGitHubPicker();void createGiteaProject(picked);
});
$('#github-account-select').addEventListener('change',event=>{
  if(githubAdding||event.target.disabled||$('#github-account-row').hidden)return;
  void openGitHubPicker('github',repositoryPicked,{choice:event.target.value,query:$('#github-search').value});
});
$('#github-account-manage').addEventListener('click',()=>{
  if(githubAdding||$('#github-account-row').hidden)return;
  const picked=repositoryPicked,user=currentUser,epoch=taskSelectionEpoch;
  const options={choice:githubAccountId||undefined,query:$('#github-search').value};
  closeGitHubPicker();
  const seq=githubSeq,dialog=$('#github-accounts-dialog');
  const resume=()=>{
    if(seq===githubSeq&&user===currentUser&&epoch===taskSelectionEpoch)void openGitHubPicker('github',picked,options);
  };
  githubAccountManager.open();
  if(dialog.open)dialog.addEventListener('close',resume,{once:true});else resume();
});
$('#github-search').addEventListener('input',renderGitHubPicker);
$('#github-search').addEventListener('keydown',event=>{
  if(event.key==='Enter'){event.preventDefault();$('#github-list').querySelector('.github-row:not(:disabled)')?.click();}
  if(event.key==='ArrowDown'){event.preventDefault();$('#github-list').querySelector('.github-row:not(:disabled)')?.focus();}
});
$('#github-list').addEventListener('keydown',event=>{
  if(!['ArrowDown','ArrowUp'].includes(event.key))return;
  event.preventDefault();const rows=[...$('#github-list').querySelectorAll('.github-row:not(:disabled)')],index=rows.indexOf(document.activeElement);
  if(event.key==='ArrowUp' && index<=0){$('#github-search').focus();return;}
  rows[Math.min(rows.length-1,index+(event.key==='ArrowDown'?1:-1))]?.focus();
});
$('#github-close').addEventListener('click',closeGitHubPicker);
$('#github-modal').addEventListener('click',event=>{if(event.target===$('#github-modal'))closeGitHubPicker();});
$('#project-add').addEventListener('click',async()=> {
  closeBrandMenu();
  const name=await askModal({title:'新建项目',text:'使用英文字母、数字、短横线或下划线。已存在的目录不会被覆盖。',input:'',okLabel:t("common.next",'下一步')});if(!name)return;
  const source=await askModal({title:t("project.source",'项目来源'),text:'留空创建空 Git 项目；填写 HTTP(S)/SSH Git URL 克隆。导入 ZIP 请填写 zip:文件名（先在现有对话上传）。',input:'',okLabel:t("common.create",'创建')});if(source===null)return;
  try {
    const data=source.startsWith('zip:') ? {action:'import',name,scope:activeId,file:source.slice(4)} : {action:'project',name,url:source || undefined};
    const p=await workspaceApi(data);await loadWorkspace();ui.projectSelect.value=p.id;showArchived=false;renderProjectContext();renderSessionList();toast(t("project.created",'项目已创建'));
  } catch(e){toast(e.message);}
});
function renderSyncState() {
  const node=$('#sync-state');if(!node)return;
  if(!workspaceSync){node.textContent='';node.classList.add('hidden');return;}
  const labels={synced:'已同步',unpublished:'未发布',ahead:'待推送',behind:'远端较新',diverged:'已分叉',unknown:'未知 / 上次值已陈旧',local:'本地文件 · 不适用 Git 同步',branch_mismatch:'分支已改变 · 暂停推送'};
  node.textContent=`${labels[workspaceSync.state] || workspaceSync.state}${workspaceSync.dirty ? ' · 有本地改动' : ''}`;
  node.title=workspaceSync.error || (workspaceSync.remoteSha ? `远端 ${workspaceSync.remoteSha.slice(0,12)} · ${workspaceSync.lastRemoteAt || ''}` : '远端分支尚未确认');node.classList.remove('hidden');node.dataset.state=workspaceSync.state;
}
async function refreshWorkspaceStatus() {
  if(!activeId)return;
  if(statusRequest?.isCurrent())return statusRequest.promise;
  const repo=boundRepository(),selected=captureSelection(),isCurrent=()=>selected()&&repo.current();
  const request={isCurrent,promise:null};
  request.promise=(async()=>{
    try{const value=await repo.call({action:'status'});if(!isCurrent())return;workspaceSync=value;}
    catch(e){if(!isCurrent())return;workspaceSync={...workspaceSync,state:'unknown',error:e.message};}
    renderSyncState();renderProjectContext();
  })();
  statusRequest=request;
  try{return await request.promise;}finally{if(statusRequest===request)statusRequest=null;}
}
$('#checkpoint-workspace').addEventListener('click',async()=>{
  const id=activeId,repo=boundRepository();if(!id)return toast('请先打开代码对话');
  try {
    const changes=await repo.call({action:'changes'}),paths=changes?.checkpointPaths || [];
    if(id!==activeId)return;
    let result;
    if(!paths.length)result=await repo.call({action:'sync'});
    else{
      const message=await askModal({title:'创建并推送 Checkpoint',text:`将提交当前任务 ${id} 的 ${paths.length} 个文件；私密路径不会包含。`,input:'checkpoint: work in progress',okLabel:t("workspace.push",'提交并推送')});
      if(!message || !repo.current())return;
      result=await repo.call({action:'checkpoint',paths,message});
    }
    if(id!==activeId)return;workspaceSync=result;renderSyncState();await refreshWorkspaceChanges(false);toast('提交已由远端 SHA 确认');
  }catch(e){if(id===activeId){await refreshWorkspaceStatus();toast(e.message);}}
});
// 创建 PR is one click: commit + push what is pending (Checkpoint), then open the PR on the Project's forge.
function defaultPullRequestTitle() {
  const session=sessions.find(s=>s.id===activeId);const title=session ? sessionTitle(session) : '';
  return title && title!==t('chat.new','新对话') ? title.slice(0,120) : 'PI Coffee Conversation changes';
}
async function createPullRequest() {
  const id=activeId,task=currentTask(),repo=boundRepository();
  if(!id || !task || task.workspaceKind==='chat')return toast('请先打开代码任务');
  if(task.pullRequest?.url){window.open(task.pullRequest.url,'_blank','noopener,noreferrer');return;}
  if(prBusy)return;
  if(streaming)return toast('请等待当前轮次结束，再创建 PR');
  prBusy='检查改动…';renderStripActions();
  try {
    const [changes,status]=await Promise.all([repo.call({action:'changes'}),repo.call({action:'status'})]);
    if(id!==activeId)return;
    const blocked={behind:'远端分支比本地新，请先在 VM 同步后再创建 PR',diverged:'本地与远端分支已分叉，请先在 VM 处理后再创建 PR',branch_mismatch:'Checkout 不在任务分支上，已暂停推送'}[status.state];
    if(blocked)throw new Error(blocked);
    const paths=changes?.checkpointPaths || [],unpushed=status.state!=='synced',forge=forgeName(taskProject(task));
    const text=paths.length ? `将先提交并推送 ${paths.length} 个文件（Checkpoint），再创建 ${forge} PR。私密路径不会包含。`
      : unpushed ? `将先推送任务分支，再创建 ${forge} PR。` : `为当前任务分支创建 ${forge} PR；合并在 ${forge} 中完成。`;
    prBusy='';renderStripActions();
    const title=await askModal({title:t("workspace.newPR",'创建 PR'),text:[taskProject(task)?.name,task.branch].filter(Boolean).join(' · ')+' → '+repositoryBase(task)+'\n'+text,input:defaultPullRequestTitle(),okLabel:t("workspace.newPR",'创建 PR')});
    if(!title || !repo.current())return;
    if(streaming)return toast('Agent 正在运行，已取消创建 PR');
    prBusy=paths.length ? '提交中…' : unpushed ? '推送中…' : '创建中…';renderStripActions();
    if(paths.length)workspaceSync=await repo.call({action:'checkpoint',paths,message:title});
    else if(unpushed)workspaceSync=await repo.call({action:'sync'});
    if(id===activeId)renderSyncState();
    prBusy='创建中…';renderStripActions();
    const pr=await repo.call({action:'pull_request',title});
    await loadWorkspace();
    toast(`PR #${pr.number} 已创建 · 点「PR #${pr.number}」在 ${forge} 打开`);
  }catch(e){toast(e.message);if(id===activeId)await refreshWorkspaceStatus();}
  finally{prBusy='';renderStripActions();if(id===activeId)void refreshWorkspaceChanges(false).catch(()=>undefined);}
}
$('#pull-request').addEventListener('click',()=>{void createPullRequest();});
$('#branch-diff').addEventListener('click',()=>{
  const scope=$('#branch-diff').dataset.scope;
  if($('#diff-dialog').open && diffScope===scope){closeDiffDialog(true);return;}
  void showDiffDialog(null,{scope});
});
$('#migrate-workspace').addEventListener('click',async()=>{
  const id=activeId;if(!id)return;
  try {
    const conversation=workspaceState.conversations.find(c=>c.id===id),project=workspaceState.projects.find(p=>p.id===conversation?.projectId);if(!conversation || !project)return;
    if(!project.repoUrl){const repoUrl=await askModal({title:'绑定 Gitea Repository',text:'填写无凭据的 clone URL。旧目录会保留用于回滚。',input:'',okLabel:'验证并绑定'});if(!repoUrl)return;await workspaceApi({action:'bind_project',projectId:project.id,repoUrl});}
    const plan=await workspaceApi({action:'migration_plan',id});const ok=await askModal({title:'迁移为独立 Checkout',text:`旧目录：${plan.legacyCwd}\n本地改动：${plan.dirty?'有，将复制':'无'}\n迁移完成前不会删除旧目录。`,okLabel:'开始迁移'});if(!ok || id!==activeId)return;
    await workspaceApi({action:'migrate',id});await loadWorkspace();toast('Checkout 已迁移；旧目录仍保留');
  }catch(e){toast(e.message);}
});
function fileEndpoint(route,path,version) {
  if(!transfer)throw new Error('请先打开对话以获取 VM 文件授权');
  if(path!==undefined)path=canonicalTaskPath(path,currentTask()?.cwd);
  const u=new URL('/api/localsend/v2/'+route,transfer.url);u.search=new URLSearchParams({scope:transfer.scope,token:transfer.token,...(path===undefined?{}:{path}),...(version?{version}:{})});return u.href;
}
function currentTask() { return workspaceState?.conversations.find(c=>c.id===activeId) || null; }
function repositoryBase(task){return task?.repositoryBaseBranch||taskProject(task)?.branch||'默认分支';}
function taskProject(task) { return workspaceState?.projects.find(p=>p.id===task?.projectId) || null; }
// Strip right side: "+A −D ›" (task branch vs base) opens the Diff; 创建 PR / PR #N ↗.
function renderStripActions(task=currentTask()) {
  const work=Boolean(task) && task.workspaceKind!=='chat' && task.creationState!=='failed' && task.creationState!=='creating';
  const files=work && workspaceChanges ? workspaceChanges.files : [];
  // A clean main checkout can still have a recent edit in another repository.
  const diff=$('#branch-diff');
  diff.classList.toggle('hidden',!files.length && !(work && turnScopeState(task).available));
  diff.dataset.scope=files.length?'branch':'turn';
  if(files.length) {
    const add=files.reduce((sum,file)=>sum+(typeof file.additions==='number' ? file.additions : 0),0);
    const del=files.reduce((sum,file)=>sum+(typeof file.deletions==='number' ? file.deletions : 0),0);
    $('#branch-diff-add').textContent=add ? '+'+add : '';$('#branch-diff-del').textContent=del ? '−'+del : '';
    $('#branch-diff-files').textContent=add || del ? '' : files.length+' 个文件';
    diff.title='查看改动（任务分支 vs '+repositoryBase(task)+'）';
    diff.setAttribute('aria-label',`查看改动：${files.length} 个文件，新增 ${add} 行，删除 ${del} 行`);
  }else{
    $('#branch-diff-add').textContent=$('#branch-diff-del').textContent='';
    $('#branch-diff-files').textContent=t("workspace.changes",'改动');
    diff.title=t("workspace.lastChanges",'查看最近一次改动');
    diff.setAttribute('aria-label',diff.title);
  }
  diff.setAttribute('aria-expanded',String($('#diff-dialog').open));
  const pr=$('#pull-request'),label=$('#pull-request-label'),hasCheckout=work && Boolean(task.startSha);
  pr.classList.toggle('hidden',!hasCheckout);
  if(!hasCheckout)return;
  const opened=task.pullRequest?.url ? task.pullRequest : null;
  pr.classList.toggle('pr-open',Boolean(opened));
  label.textContent=prBusy || (opened ? `PR #${opened.number} ↗` : t("workspace.newPR",'创建 PR'));
  pr.setAttribute('aria-label',label.textContent);
  const forge=forgeName(taskProject(task));
  pr.title=opened ? `在 ${forge} 打开 PR #${opened.number}（${opened.state || 'open'}）` : `提交并推送当前改动，然后创建 ${forge} PR`;
  pr.disabled=Boolean(prBusy) || (!opened && streaming);
}
function renderWorkspaceSummary(data=workspaceChanges) {
  renderStripActions();
  const node=$('#workspace-summary');if(!node)return;
  if(!data || !data.files.length){node.replaceChildren();return;}
  const add=data.files.reduce((sum,file)=>sum+(typeof file.additions==='number' ? file.additions : 0),0);
  const del=data.files.reduce((sum,file)=>sum+(typeof file.deletions==='number' ? file.deletions : 0),0);
  node.replaceChildren(el('span','wt-add','+'+add),el('span','wt-del','−'+del));
}
async function refreshWorkspaceChanges(announce=true) {
  if(!workspaceState || !activeId || !workspaceState.conversations.some(c=>c.id===activeId)){workspaceChanges=null;selectedChangedPath=null;renderWorkspaceSummary();renderWorkspaceList();return null;}
  if(announce)toast('正在读取改动与检查结果…');
  if(workspaceState.conversations.find(c=>c.id===activeId)?.workspaceKind==='chat'){workspaceChanges=null;selectedChangedPath=null;renderWorkspaceSummary();renderWorkspaceList();return null;}
  if(changesRequest?.isCurrent())return changesRequest.promise;
  const repo=boundRepository(),selected=captureSelection(),isCurrent=()=>selected()&&repo.current();
  const request={isCurrent,promise:null};
  request.promise=(async()=>{
    let changes;try{changes=await repo.call({action:'changes'});}catch(error){if(!isCurrent())return null;throw error;}
    if(!isCurrent())return null;workspaceChanges=changes;
    if(selectedChangedPath && !workspaceChanges.files.some(file=>file.path===selectedChangedPath))selectedChangedPath=null;
    renderWorkspaceSummary();renderWorkspaceList();return workspaceChanges;
  })();
  changesRequest=request;
  try{return await request.promise;}finally{if(changesRequest===request)changesRequest=null;}
}

function changeFileStats(file) {
  return file.additions==null && file.deletions==null ? (file.status==='?' ? '未跟踪' : '二进制') : `+${file.additions ?? 0} −${file.deletions ?? 0}`;
}
function changedFileRow(file, { selected = false } = {}) {
  const code=file.status==='?' ? 'U' : String(file.status).toUpperCase();
  const row=el('button','file-row workspace-change-row' + (selected ? ' selected' : ''));
  row.type='button';
  row.title=t('workspace.viewFileChanges','查看 {file} 的改动',{file:file.path});
  row.setAttribute('aria-current',selected ? 'true' : 'false');
  const status=el('span','workspace-change-status '+code.toLowerCase(),code);
  const path=el('span','workspace-change-path',file.path);path.title=file.path;
  const stats=el('span','workspace-change-stats',changeFileStats(file));
  row.append(status,path,stats);
  return row;
}
function changedFilesCard(data) {
  const add=data.files.reduce((sum,file)=>sum+(typeof file.additions==='number' ? file.additions : 0),0);
  const del=data.files.reduce((sum,file)=>sum+(typeof file.deletions==='number' ? file.deletions : 0),0);
  const card=el('details','changes-card');
  const repository=turnRepository(data);
  const prefix=data.source==='last' || data.source==='legacy'?'最近一次改动':'本轮已编辑';
  const label=[prefix, repository?.label, data.files.length+' 个文件'].filter(Boolean).join(' ');
  card.setAttribute('aria-label',label);
  const head=el('summary','changes-card-head');
  head.append(
    el('strong','changes-card-title',label),
    el('span','changes-card-stats',`+${add} −${del}`),
  );
  card.append(head);
  const list=el('div','changes-card-list');
  for(const file of data.files) {
    const row=changedFileRow(file,{selected:selectedChangedPath===file.path});
    row.addEventListener('click',()=>showDiffDialog(file.path,{scope:'turn',repositoryId:data.repositoryId}));
    list.append(row);
  }
  card.append(list);
  const actions=el('div','changes-card-actions');
  const review=el('button','btn small',data.repositories?.length>1?`查看 ${data.repositories.length} 个仓库的改动`:t("workspace.diff",'查看改动'));
  review.type='button';review.addEventListener('click',()=>showDiffDialog(null,{scope:'turn',repositoryId:data.repositoryId}));
  actions.append(review);
  card.append(actions);
  return card;
}
async function maybeRenderChangesCard(force=false) {
  const task=currentTask();
  if(!task || task.workspaceKind==='chat' || !['pi','codex'].includes(task.engine||'pi') || streaming)return;
  const id=activeId,selection=taskSelectionEpoch;
  const checked=JSON.stringify([id,selection,task.turnSnapshot?.startedAt,task.lastChange?.startedAt,task.runState]);
  if(!force && checked===changeCardChecked)return;
  const epoch=++changeCardEpoch;
  let data;
  try{data=await boundRepository().call({action:'changes',scope:'turn'});}catch{data=null;}
  if(id!==activeId || selection!==taskSelectionEpoch || epoch!==changeCardEpoch || streaming)return;
  // A settlement message can arrive just before the Host seals the new trees.
  changeCardChecked=force && data?.running?'':checked;
  if(!data || data.scope!=='turn' || data.running || !data.files?.length){
    ui.thread.querySelectorAll('.changes-card').forEach(card=>card.remove());
    lastChangeCardSignature='';return;
  }
  const signature=JSON.stringify([id,data.repositoryId,data.repositories,data.source,data.base,data.target,data.startedAt,data.files]);
  if(signature===lastChangeCardSignature && ui.thread.querySelector('.changes-card'))return;
  lastChangeCardSignature=signature;
  ui.thread.querySelectorAll('.changes-card').forEach(card=>card.remove());
  appendNode(changedFilesCard(data));
}
function middleTruncate(path,max=24) {
  if(path.length<=max)return path;
  const base=path.split('/').pop() || path;
  const head=(path.split('/')[0] || '').slice(0,12);
  let out=(head && base!==path) ? head+'…'+base : base;
  if(out.length>max){const keep=Math.floor((max-1)/2);out=out.slice(0,keep)+'…'+out.slice(-(max-1-keep));}
  return out;
}
function renderWorkspaceList(data=workspaceChanges) {
  const node=$('#workspace-list');if(!node)return;
  node.replaceChildren();
  if(!workspaceState || !activeId || !workspaceState.conversations.some(c=>c.id===activeId)){node.append(el('p','workspace-empty',t("workspace.openProject",'打开项目对话以查看变更。')));return;}
  if(workspaceState.conversations.find(c=>c.id===activeId)?.workspaceKind==='chat'){node.append(el('p','workspace-empty',t("workspace.noChatChanges",'Chat 没有项目变更。')));return;}
  if(!data){node.append(el('p','workspace-empty',t("workspace.loading",'正在读取变更…')));return;}
  if(!data.files.length){node.append(el('p','workspace-empty',t("workspace.noChanges",'没有变更。')));return;}
  for(const file of data.files) {
    const row=el('button','wt-file'+(selectedChangedPath===file.path ? ' selected' : ''));
    row.type='button';
    row.title=file.path;row.setAttribute('aria-label',t('workspace.viewFileChanges','查看 {file} 的改动',{file:file.path}));
    const stats=el('span','wt-file-stats');
    if(typeof file.additions==='number' && file.additions>0)stats.append(el('span','wt-add','+'+file.additions));
    if(typeof file.deletions==='number' && file.deletions>0)stats.append(el('span','wt-del','−'+file.deletions));
    if(!stats.children.length)stats.append(el('span','wt-new',file.additions==null && file.deletions==null ? (file.status==='?' ? t("workspace.untracked",'未跟踪') : t("workspace.binary",'二进制')) : '±0'));
    row.append(el('span','wt-file-name',middleTruncate(file.path)),stats);
    row.addEventListener('click',()=>showWorkspaceReview('diff',file.path));
    node.append(row);
  }
}
function setReviewTab(tab) {
  for(const [id,name] of [['files-diff','diff'],['files-checks','checks'],['files-artifacts','artifacts']]) {
    const active=Boolean(tab) && tab===name;
    $('#'+id).classList.toggle('active',active);
    $('#'+id).setAttribute('aria-selected',String(active));
  }
}
function closeWorkspaceDetail() {
  disposeFilePreview?.();disposeFilePreview=null;
  detailRequestSeq++;
  workspaceDetailOpen=false;
  selectedChangedPath=null;
  $('#workspace-panel').classList.remove('detail-open');
  const detail=$('#workspace-detail');
  detail.classList.add('hidden');
  detail.replaceChildren();
  setReviewTab('diff');
  renderWorkspaceList();
}
function reviewHead(label) {
  const head=el('div','wt-detail-head');
  const back=el('button','btn small',t("workspace.back",'‹ 返回'));back.type='button';back.title=t("workspace.backFiles",'返回变更文件列表');
  back.addEventListener('click',closeWorkspaceDetail);
  head.append(back,el('span','wt-detail-title',label));
  return head;
}
// ---------- Diff: docked right column beside the chat (full-screen overlay below 1100px) ----------
function openDialogElement(dialog) { if(dialog.open)return; if(typeof dialog.show==='function')dialog.show(); else dialog.setAttribute('open',''); }
function closeDialogElement(dialog) { if(!dialog.open)return; if(typeof dialog.close==='function')dialog.close(); else dialog.removeAttribute('open'); }
function shortSha(value) { return typeof value==='string' && value ? value.slice(0,8) : '—'; }
function clockTime(value) { const date=new Date(value);return Number.isNaN(date.getTime()) ? String(value || '') : date.toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}); }
// Completed edits survive later prompts with no file changes.
function turnScopeState(task=currentTask()) {
  if(!task || task.workspaceKind==='chat')return {available:false,reason:'聊天没有项目改动'};
  if(!['pi','codex'].includes(task.engine??'pi'))return {available:false,reason:engineName(task.engine)+' 暂不支持最近一次改动'};
  if(task.lastChange || task.turnSnapshot?.extras?.length)return {available:true};
  if(!task.turnSnapshot)return {available:false,reason:'发送消息后开始记录改动'};
  if(!task.turnSnapshot.tree)return {available:false,reason:'本轮快照不可用'};
  return {available:true,reason:''};
}
function turnRepository(data) {
  return data.repositories?.find(repo=>repo.id===data.repositoryId);
}
function turnStatus(data) {
  if(data.running && data.source!=='last' && data.source!=='legacy')return '本轮改动 · 运行中';
  if(!data.files.length)return '尚无改动记录';
  return '最近一次改动'+(data.startedAt?' · '+clockTime(data.startedAt):'');
}
function renderTurnSummary(data) {
  const region=$('#diff-turn'),select=$('#diff-repository');
  region.classList.toggle('hidden',data?.scope!=='turn');
  if(data?.scope!=='turn'){
    for(const name of ['#diff-turn-status','#diff-repository-name','#diff-turn-notice'])$(name).textContent='';
    select.replaceChildren();delete select.dataset.options;
    return;
  }
  const repos=data.repositories??[];
  $('#diff-turn-status').textContent=turnStatus(data);
  $('#diff-repository-name').textContent=repos.length===1?turnRepository(data)?.label??'':'';
  $('#diff-turn-notice').textContent=[
    data.running && data.source==='last'?'本轮正在运行，尚无可查看的新改动，当前显示上次改动。':'',
    data.source==='legacy'?'以下改动来自旧版快照。':'',
    data.notice
  ].filter(Boolean).join(' ');
  select.classList.toggle('hidden',repos.length<2);
  const options=JSON.stringify(repos);
  if(select.dataset.options!==options){
    select.dataset.options=options;
    select.replaceChildren(...repos.map(repo=>new Option(`${repo.label} · ${repo.files} 个文件`,repo.id)));
  }
  select.value=data.repositoryId??'';
}
function diffScopeInfo(data) {
  if(data.scope==='turn'){
    const target=data.source==='last' || data.source==='legacy'?shortSha(data.target):'当前工作区';
    return `${turnStatus(data)}\n快照 ${shortSha(data.base)} → ${target}`;
  }
  return `${data.branch} → ${repositoryBase(currentTask())}\n基线 ${shortSha(data.base)} · 目标 ${shortSha(data.target)}\n${data.stale?'远端刷新失败 · 基线可能陈旧':'刷新 '+clockTime(data.refreshedAt)}`;
}
function renderDiffScope() {
  const turn=turnScopeState();
  $('#diff-scope-label').textContent=diffScope==='turn' ? t("workspace.recentChanges",'最近一次改动') : t("workspace.branchChanges",'分支改动');
  for(const scope of ['branch','turn'])$('#diff-scope-'+scope).setAttribute('aria-checked',String(scope===diffScope));
  $('#diff-scope-turn').disabled=!turn.available && diffScope!=='turn';
  $('#diff-scope-turn-note').textContent=turn.available ? '本轮没有改动时保留上次改动' : turn.reason;
}
function closeDiffScopeMenu() {
  $('#diff-scope-menu').classList.add('hidden');
  $('#diff-scope').setAttribute('aria-expanded','false');
}
function toggleDiffScopeMenu() {
  const menu=$('#diff-scope-menu');
  if(!menu.classList.contains('hidden')){closeDiffScopeMenu();return;}
  renderDiffScope();
  menu.classList.remove('hidden');$('#diff-scope').setAttribute('aria-expanded','true');
  setTimeout(()=>menu.querySelector('[aria-checked="true"]')?.focus(),0);
}
function syncCollapseToggle() {
  const files=[...$('#diff-content').querySelectorAll('.review-file')];
  const expanded=!files.length || files.some(file=>file.open);
  const label=expanded ? '收起全部文件' : '展开全部文件',button=$('#diff-collapse');
  button.dataset.state=expanded ? 'expanded' : 'collapsed';
  button.setAttribute('aria-label',label);button.disabled=!files.length;
  $('#diff-collapse-tip').textContent=label;
}
// The file list is diff-view.js: @pierre/diffs with per-file lazy loading, or review.js as fallback.
function getDiffView() {
  return diffView ??= new DiffView($('#diff-content'),{onCommentsChange:renderDiffComments,onNotice:toast});
}
function renderDiffComments(count, otherScopeCount = 0) {
  $('#diff-comments').classList.toggle('hidden',!count);
  $('#diff-comments-count').textContent=otherScopeCount > 0 ? `评论 (${count}，含另一视图 ${otherScopeCount} 条)` : `评论 (${count})`;
}
function renderWorkspaceDiff(data, focusPath=null, {preserve=false}={}) {
  renderTurnSummary(data);
  $('#diff-scope-info').textContent=diffScopeInfo(data);
  for(const mode of ['unified','split'])$('#diff-'+mode).setAttribute('aria-pressed',String(mode===reviewLayout));
  const id=activeId,scope=data.scope,base=data.base;
  // Only send coordinates from the Host response that supplied this file list.
  const revision=scope==='turn'?{repositoryId:data.repositoryId,target:data.target}:{};
  const repo=boundRepository();
  const loadFile=(path,extra={})=>repo.call({action:'change_file',scope,base,...revision,path,...extra});
  getDiffView().render(data,{taskId:JSON.stringify([currentUser,id,currentTask()?.repositoryKey??'primary']),layout:reviewLayout,theme:document.documentElement.dataset.theme==='dark' ? 'dark' : 'light',loadFile,focusPath,preserve});
  syncCollapseToggle();
}
function showDiffMessage(node) {
  getDiffView().teardown();
  renderDiffComments(0);
  $('#diff-content').replaceChildren(node);
}
async function readTurnDiff(id,repositoryId,signal) {
  const params={action:'changes',scope:'turn'},repo=boundRepository();
  try{return await repo.call({...params,repositoryId},{signal});}
  catch(error){
    // A newer turn may no longer include the selected repository. Only the
    // list can be reselected. A file read must never silently cross repos.
    if(!repositoryId || signal.aborted || error.status!==409 ||
       error.message!=='Review repository unavailable; refresh the Diff')throw error;
    const current=await repo.call(params,{signal});
    return {...current,notice:['此前选中的仓库已不可用，已重新读取最近改动。',current.notice].filter(Boolean).join(' ')};
  }
}
async function loadDiff(focusPath=null, {preserve=false,repositoryId=preserve?diffData?.repositoryId:undefined}={}) {
  if(!preserve){
    cancelTurnDiffRefresh();
    diffData=null;
    $('#diff-scope-info').textContent='';
    renderTurnSummary(null);
  }
  const id=activeId,user=currentUser,epoch=++diffEpoch,scope=diffScope,dialog=$('#diff-dialog');diffTaskId=id;
  const request=scope==='turn'?new AbortController():null;
  turnDiffRequest=request;
  const current=()=>id===activeId && user===currentUser && epoch===diffEpoch && dialog.open;
  renderDiffScope();
  if(!preserve)showDiffMessage(el('p','workspace-empty',t("workspace.loadingDiff",'正在读取改动…')));
  try {
    const data=request ? await readTurnDiff(id,repositoryId,request.signal) : await refreshWorkspaceChanges(false);
    if(!data || !current())return;
    if(scope==='turn' && data.scope!=='turn')throw new Error('当前 Host 不支持「最近一次改动」，请更新 PI Coffee');
    if(data.sessionId && data.sessionId!==id)throw new Error('任务已切换，请重新打开改动');
    if(request && preserve && editingDiffComment()){turnDiffQueued=TURN_DIFF_REFRESH_MS;return;}
    if(repositoryId && repositoryId!==data.repositoryId)focusPath=null;
    diffData={...data,scope};
    renderWorkspaceDiff(diffData,focusPath,{preserve});
  } catch(e) {
    if(current()){
      if(request && preserve && diffData){
        $('#diff-turn-notice').textContent='刷新失败，保留上次读取的改动。'+e.message;
      }else{
        diffData=null;renderTurnSummary(null);$('#diff-scope-info').textContent='';
        showDiffMessage(el('p','workspace-warning',e.message));syncCollapseToggle();
      }
    }
  } finally {
    if(request && turnDiffRequest===request){
      turnDiffRequest=null;
      const delay=turnDiffQueued;
      turnDiffQueued=null;
      if(delay!==null)scheduleTurnDiffRefresh(delay);
      else if(current() && (streaming || diffData?.running))scheduleTurnDiffRefresh(TURN_DIFF_POLL_MS);
    }
  }
}
function turnDiffLive(){return $('#diff-dialog').open && diffScope==='turn';}
function editingDiffComment(){return Boolean(document.activeElement?.closest?.('#diff-content .diff-comment-box'));}
function scheduleTurnDiffRefresh(delay=TURN_DIFF_REFRESH_MS){
  if(!turnDiffLive())return;
  if(turnDiffRequest){turnDiffQueued=Math.min(delay,turnDiffQueued??delay);return;}
  const due=Date.now()+delay;
  if(turnDiffTimer!==null && turnDiffDue<=due)return;
  clearTimeout(turnDiffTimer);
  turnDiffDue=due;
  turnDiffTimer=setTimeout(runTurnDiffRefresh,delay);
}
function runTurnDiffRefresh(){
  turnDiffTimer=null;
  if(!turnDiffLive())return;
  if(document.hidden || editingDiffComment()){scheduleTurnDiffRefresh();return;}
  void loadDiff(null,{preserve:true});
}
function refreshSettledDiff(){
  if(turnDiffLive())scheduleTurnDiffRefresh(0);
  else if($('#diff-dialog').open)void loadDiff(null,{preserve:true});
}
function cancelTurnDiffRefresh(){
  clearTimeout(turnDiffTimer);turnDiffTimer=null;turnDiffQueued=null;
  turnDiffRequest?.abort();turnDiffRequest=null;
}
async function showDiffDialog(path=null, {scope,repositoryId}={}) {
  const task=currentTask();
  if(task?.workspaceKind==='chat')return toast('聊天没有项目改动');
  if(!workspaceState || !activeId)return toast(t("workspace.openProjectToast",'请先打开项目对话'));
  if(scope)diffScope=scope;
  if(!scope && diffScope==='turn' && !turnScopeState(task).available)diffScope='branch';
  selectedChangedPath=path;
  const dialog=$('#diff-dialog');
  if(!dialog.open) {
    diffReturnFocus=document.activeElement instanceof HTMLElement && document.activeElement!==document.body ? document.activeElement : null;
    filesPanelBeforeDiff=ui.app.classList.contains('files-open');
    if(filesPanelBeforeDiff)setWorkspaceOpen(false);
    closeAgentMenu();closeTaskDetails();
    openDialogElement(dialog);
    ui.app.classList.add('diff-open');
    renderStripActions();
    $('#diff-close').focus();
  }
  await loadDiff(path,{repositoryId});
}
function renderWorkspaceChecks(data) {
  const detail=$('#workspace-detail');detail.replaceChildren();
  detail.append(reviewHead('检查 · '+data.branch,{wrapToggle:false}));
  for(const check of data.checks) {
    const card=el('div','workspace-check '+(check.ok ? 'ok' : 'failed'));
    const head=el('div','workspace-check-head');
    head.append(el('span','workspace-check-icon',check.ok ? '✓' : '!'),el('strong','',check.command),el('span','workspace-check-state',check.ok ? t("workspace.pass",'通过') : t("workspace.problems",'发现问题')));
    card.append(head,el('pre','workspace-check-output',check.output || (check.ok ? t("workspace.noProblems",'无问题') : t("workspace.noOutput",'无输出'))));
    detail.append(card);
  }
  detail.append(el('p','workspace-note','当前检查针对本地项目运行 git diff --check；不会自动运行测试或远程 CI。'));
}
async function showWorkspacePreview(path) {
  const file=typeof path==='string'?{path}:path;
  if(!fileViewScope() || !previewKind(file.path))return;
  disposeFilePreview?.();detailRequestSeq++;
  workspaceDetailOpen=true;setWorkspaceOpen(true);setReviewTab('');
  $('#workspace-panel').classList.add('detail-open');
  const detail=$('#workspace-detail');detail.classList.remove('hidden');
  const actions=el('div','workspace-preview-actions'),download=el('a','btn small',t("workspace.downloadOriginal",'下载原件'));
  download.dataset.deliveryPath=file.path;
  if(file.version)download.dataset.deliveryVersion=file.version;
  download.href=fileEndpoint('workspace-download',file.path,file.version);download.rel='noopener noreferrer';actions.append(download);
  const content=el('div','file-preview-content');
  detail.replaceChildren(reviewHead('预览 · '+middleTruncate(file.path)),actions,content);
  disposeFilePreview=openTaskFilePreview(content,{...file,read:readTaskFile,endpoint:fileEndpoint,context:fileViewScope});
}
async function showWorkspaceReview(tab,path=null) {
  disposeFilePreview?.();disposeFilePreview=null;
  if(!workspaceState || !activeId){toast(t("workspace.openProjectToast",'请先打开项目对话'));return;}
  if(currentTask()?.workspaceKind==='chat'){toast('聊天没有项目检查');return;}
  if(tab==='diff')return showDiffDialog(path,{scope:'branch'});
  const isCurrent=captureSelection(),seq=++detailRequestSeq;
  selectedChangedPath=null;
  workspaceDetailOpen=true;
  setWorkspaceOpen(true);
  setReviewTab(tab);
  $('#workspace-panel').classList.add('detail-open');
  const detail=$('#workspace-detail');detail.classList.remove('hidden');
  detail.replaceChildren(el('p','workspace-empty',t("workspace.checksLoading",'正在读取 Diff / Checks…')));
  try {
    const data=await refreshWorkspaceChanges(false);
    if(!data || !isCurrent() || seq!==detailRequestSeq)return;
    renderWorkspaceChecks(data);
  }
  catch(e){if(isCurrent() && seq===detailRequestSeq){detail.replaceChildren(el('p','workspace-empty',e.message));toast(e.message);}}
}
async function downloadWorkspacePatch() {
  if(!workspaceState || !activeId){toast(t("workspace.openProjectToast",'请先打开项目对话'));return;}
  const data=workspaceChanges || await refreshWorkspaceChanges(false);
  if(!data)return;
  if(!data.patch){toast(t("workspace.noPatch",'没有可下载的文本变更'));return;}
  const blob=new Blob([data.patch],{type:'text/plain;charset=utf-8'});
  const a=document.createElement('a');
  a.href=URL.createObjectURL(blob);
  a.download=((data.projectId || 'workspace')+'-'+(data.branch || 'changes')+'.patch').replace(/[^\w.-]+/g,'-');
  document.body.append(a);a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(a.href),1000);
  if(data.truncated)toast('补丁仅含前 150 KB；完整内容请在 VM 使用 git diff 导出。');
}
$('#files-toggle').addEventListener('click',()=>{const open=!ui.app.classList.contains('files-open');setWorkspaceOpen(open);if(open){renderWorkspaceList();void refreshWorkspaceChanges(false).catch(e=>toast(e.message));}});
$('#files-close').addEventListener('click',()=>setWorkspaceOpen(false));
$('#files-diff').addEventListener('click',closeWorkspaceDetail);
async function showArtifacts(){
  disposeFilePreview?.();disposeFilePreview=null;
  const seq=++detailRequestSeq,scope=fileViewScope();
  const detail=$('#workspace-detail');
  workspaceDetailOpen=true;setReviewTab('artifacts');
  $('#workspace-panel').classList.add('detail-open');
  detail.classList.remove('hidden');
  const retry=el('button','btn small',t("workspace.refreshArtifacts",'刷新产物'));retry.type='button';retry.onclick=showArtifacts;
  const note=el('p','workspace-empty',scope?t("workspace.loadingArtifacts",'正在读取产物…'):'请先打开对话，等待文件授权就绪。');
  detail.replaceChildren(reviewHead('当前任务产物'),note,retry);
  if(!scope)return;
  documentCatalog=null;
  const current=()=>seq===detailRequestSeq && scope===fileViewScope() && workspaceDetailOpen;
  try{
    const files=await loadDocuments();
    if(!current())return;
    if(!Array.isArray(files))throw Error();
    note.textContent=t("workspace.artifactsEmpty",'当前任务还没有生成可列出的文件。');
    for(const file of files){
      if(!file||typeof file.path!=='string'||!file.path)continue;
      note.hidden=true;
      const row=el('div','artifact-row');
      const canPreview=file.available===true && previewKind(file.path);
      const name=el(canPreview?'button':'span','artifact-name',file.path.split('/').at(-1));
      name.title=file.path;
      if(canPreview){name.type='button';name.onclick=()=>{if(current())void showWorkspacePreview(file.path);};}
      row.append(name);
      if(file.available===true){
        const link=el('a','btn small',t("common.download",'下载'));link.dataset.deliveryPath=file.path;
        link.href=fileEndpoint('workspace-download',file.path);
        link.addEventListener('click',event=>{if(!current())event.preventDefault();});
        row.append(link);
      }else row.append(el('small','',t("common.unavailable",'不可用')));
      detail.insertBefore(row,retry);
    }
  }catch{if(current())note.textContent=t("workspace.artifactsError",'无法读取产物，请检查连接后重试。');}
}
$('#files-artifacts').addEventListener('click',showArtifacts);
$('#files-checks').addEventListener('click',()=>{showWorkspaceReview('checks').catch(e=>toast(e.message));});
$('#view-all-changes').addEventListener('click',()=>{showWorkspaceReview('diff').catch(e=>toast(e.message));});
$('#wt-download').addEventListener('click',()=>{void downloadWorkspacePatch().catch(e=>toast(e.message));});
void loadWorkspace();
setInterval(()=>{if(!document.hidden || uploadsBusy())void loadWorkspace();},5000);

const fileViewScope=()=>historyReady && activeId && (transfer?.sessionId||transfer?.scope)===activeId && currentTask() && previewAllowed(activeId)
  ? JSON.stringify([currentUser,activeId,taskSelectionEpoch,activeRecoveryGeneration,activeBindingEpoch,previewFingerprint(activeId)]) : null;
const readTaskFile=createTaskFileAccess({context:fileViewScope,endpoint:fileEndpoint,renew:async()=>{
  const scope=fileViewScope(),id=activeId;
  try {
    const grant=await workspaceFileGrant(id);
    if(fileViewScope()!==scope)throw new DOMException('Selection changed','AbortError');
    transfer=normalizeTransferGrant(grant,id);transferRevision++;
  } catch(error) {if(error.status===401 && fileViewScope()===scope){revokeCachedIdentity();void clearPreviews();connect();}throw error;}
}});
for(const root of [ui.thread,$('#workspace-detail')])installTaskDownloads(root,{read:readTaskFile,context:fileViewScope,onError:toast});
ui.thread.addEventListener('click',event=>{
  const button=event.target.closest('button[data-preview-path]');
  if(button)void showWorkspacePreview({path:button.dataset.previewPath,version:button.dataset.deliveryVersion});
});
let boundGrant,documentCatalog;
const documentReaders=new WeakMap();
function refreshSettledFiles(){
  documentCatalog=null;
  const latest=[...ui.thread.querySelectorAll('.msg.assistant')].at(-1);
  if(latest)bindWorkspaceArtifacts([latest],true);
}
function loadDocuments(){
  const scope=fileViewScope();
  if(documentCatalog?.scope===scope)return documentCatalog.work;
  const item={scope,work:null};
  item.work=fetch(fileEndpoint('artifacts')).then(async response=>{
    if(!response.ok)throw Error('Generated files unavailable');
    return (await response.json()).artifacts;
  }).catch(error=>{if(documentCatalog===item)documentCatalog=null;throw error;});
  documentCatalog=item;return item.work;
}
function bindAnswerReferences(row){
  const endpoint=(action,path)=>answerDeliveries.referenceUrl(row,action,path);
  bindWorkspaceArtifactLinks(row,endpoint,
    {context:fileViewScope,recover:(path,version)=>readTaskFile('preview',path,{method:'HEAD',version})});
  let reader=documentReaders.get(row);
  if(!reader){
    reader=createDocumentDownloads({root:row,context:fileViewScope,load:loadDocuments,endpoint:path=>endpoint('workspace-download',path)});
    documentReaders.set(row,reader);
  }
  void reader.refresh();
}
function bindWorkspaceArtifacts(changed,force=false) {
  if(!changed){
    const grant=JSON.stringify([fileViewScope(),transfer?.url,transfer?.token]);
    if(!force && grant===boundGrant)return;
    boundGrant=grant;
    bindUserImagePreviews(ui.thread);
  }
  const rows=changed??[...ui.thread.querySelectorAll('.msg.assistant')];
  answerDeliveries.refresh(false,rows);
  if(force)for(const row of rows)void documentReaders.get(row)?.refresh(true);
}
const answerDeliveries=createAnswerDeliveries({
 root:ui.thread,
 context:fileViewScope,
 bindReferences:bindAnswerReferences,
 load:async(keys,signal)=>{
   const scope=fileViewScope();
   const params=new URLSearchParams(keys.map(key=>['key',key]));
   const result=await fetch('/api/conversations/'+encodeURIComponent(activeId)+'/deliveries?'+params,{signal,cache:'no-store'});
   if(!result.ok){
     if(result.status===401 && !signal.aborted && scope===fileViewScope()){revokeCachedIdentity();void clearPreviews();connect();}
     throw Object.assign(Error('交付文件暂时无法读取'),{status:result.status});
   }
   return (await result.json()).deliveries;
 },
 canonical:path=>canonicalTaskPath(path,currentTask()?.cwd),
 endpoint:(path,version,action='workspace-download')=>fileViewScope()?fileEndpoint(action,path,version):null,
});
new MutationObserver(mutations=>{
  const rows=new Set();
  for(const m of mutations){
    const parent=m.target.nodeType===1?m.target:m.target.parentElement;
    const owner=parent?.closest('.msg.assistant');
    if(owner){
      if(m.type==='attributes' && owner.dataset.messageComplete==='true')rows.add(owner);
      else if(owner.dataset.messageComplete==='true' && (parent.closest('.body,.answer-references') || [...m.addedNodes].some(n=>n.matches?.('.body,.answer-references'))) &&
        [...m.addedNodes].some(n=>n.nodeType===1 && !n.matches('.generated-document-download,.msg-tool')) && !parent.closest('.generated-document-download,.workspace-image-status'))rows.add(owner);
    } else {
      for(const node of m.addedNodes){
        if(node.nodeType!==1)continue;
        if(node.matches('.msg.assistant'))rows.add(node);
        else for(const row of node.querySelectorAll('.msg.assistant'))rows.add(row);
      }
    }
  }
  const visible=[...rows].filter(row=>ui.thread.contains(row) && (row.dataset.messageComplete==='true'||row.hasAttribute('data-delivery-key')));
  if(visible.length)bindWorkspaceArtifacts(visible);
}).observe(ui.thread,{childList:true,subtree:true,attributes:true,attributeFilter:['data-message-complete']});

// restore=true when the user closes the panel: bring back the Checkout panel it replaced and the focus.
function closeDiffDialog(restore=false) {
  const dialog=$('#diff-dialog');
  ++diffEpoch;diffTaskId=null;diffData=null;
  cancelTurnDiffRefresh();
  renderTurnSummary(null);
  diffView?.close();
  closeDiffScopeMenu();
  const wasOpen=dialog.open;
  closeDialogElement(dialog);
  ui.app.classList.remove('diff-open');
  if(!wasOpen)return;
  renderStripActions();
  const reopenFiles=restore && filesPanelBeforeDiff;filesPanelBeforeDiff=false;
  if(reopenFiles && activeId)setWorkspaceOpen(true);
  const focus=diffReturnFocus;diffReturnFocus=null;
  if(restore && focus?.isConnected && !focus.closest('.hidden'))focus.focus();
}
$('#diff-close').addEventListener('click',()=>closeDiffDialog(true));
$('#diff-dialog').addEventListener('cancel',event=>{event.preventDefault();closeDiffDialog(true);});
// Keys stay inside the panel (no global shortcuts or run abort); Escape closes the scope menu, then the panel.
$('#diff-dialog').addEventListener('keydown',event=>{
  event.stopPropagation();
  if(event.key!=='Escape')return;
  event.preventDefault();
  if(!$('#diff-scope-menu').classList.contains('hidden')){closeDiffScopeMenu();$('#diff-scope').focus();return;}
  closeDiffDialog(true);
});
$('#diff-scope').addEventListener('click',toggleDiffScopeMenu);
$('#diff-repository').addEventListener('change',event=>{
  if(turnDiffLive())void loadDiff(null,{repositoryId:event.target.value});
});
$('#diff-scope-menu').addEventListener('keydown',event=>{
  if(event.key!=='ArrowDown' && event.key!=='ArrowUp')return;
  event.preventDefault();
  const items=[...$('#diff-scope-menu').querySelectorAll('.review-scope-option:not(:disabled)')];
  const index=items.indexOf(document.activeElement);
  items[(index+(event.key==='ArrowDown' ? 1 : -1)+items.length)%items.length]?.focus();
});
for(const option of document.querySelectorAll('.review-scope-option'))option.addEventListener('click',()=>{
  const scope=option.dataset.scope;closeDiffScopeMenu();$('#diff-scope').focus();
  if(scope===diffScope || (scope==='turn' && !turnScopeState().available))return;
  diffScope=scope;void loadDiff();
});
for(const mode of ['unified','split'])$('#diff-'+mode).addEventListener('click',()=>{
  reviewLayout=mode;
  for(const other of ['unified','split'])$('#diff-'+other).setAttribute('aria-pressed',String(other===reviewLayout));
  if(diffData && diffTaskId===activeId){getDiffView().setLayout(mode);syncCollapseToggle();}
});
// Line comments: gathered in the Diff, summarized into one composer message that the user sends.
$('#diff-comments-send').addEventListener('click',()=>{
  const message=getDiffView().takeComments();
  if(!message)return;
  const current=ui.prompt.value.replace(/\s+$/,'');
  ui.prompt.value=current ? current+'\n\n'+message : message;
  ui.prompt.dispatchEvent(new Event('input',{bubbles:true}));
  if(window.matchMedia('(max-width: 1100px)').matches)closeDiffDialog(false);
  ui.prompt.focus();ui.prompt.setSelectionRange(ui.prompt.value.length,ui.prompt.value.length);
  toast(t("workspace.commentsReady",'评论已汇总到输入框，确认后再发送'));
});
$('#diff-comments-clear').addEventListener('click',()=>{
  const count=getDiffView().comments().length;
  if(count && confirm(`清空 ${count} 条改动评论？`))getDiffView().clearComments();
});
$('#diff-content').addEventListener('toggle',syncCollapseToggle,true);
$('#diff-collapse').addEventListener('click',()=>{const files=[...$('#diff-content').querySelectorAll('.review-file')];const open=!files.some(file=>file.open);for(const file of files)file.open=open;syncCollapseToggle();});

// Only browser presentation is refreshed. Preserve the draft, transcript and connection.
document.addEventListener('pi-coffee:languagechange',()=>{
  if (ui.themeLabel) ui.themeLabel.textContent=document.documentElement.dataset.theme==='dark'?t('theme.lightMode','浅色模式'):t('theme.darkMode','深色模式');
  renderHeader();
  if(!connected)renderConnectionCaption();
  refreshComposer();
  renderSessionList();
  if(!ui.agentMenu.classList.contains('hidden'))renderAgentSettings();
  if(searchOpen)renderSearchResults();
  if($('#hero')){removeHero();renderHero();}
});
