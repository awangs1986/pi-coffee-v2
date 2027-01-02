import {randomUUID} from 'node:crypto';
import {restorePlanDigest, type RestorePlan} from '../../src/host/restore.js';

export function approvedPlan(): RestorePlan {
  const createdAt = new Date().toISOString();
  const plan: RestorePlan = {
    schemaVersion:1, id:randomUUID(), scope:'synthetic-alice', taskId:'task', jobId:randomUUID(),
    requestedBy:'synthetic-alice', revision:1, createdAt, updatedAt:createdAt, state:'approved',
    phase:'prepared', approvedBy:'synthetic-alice', approvedRevision:1,
    plan:{
      conversation:{id:'task', cwd:'/synthetic/task', workspaceKind:'chat', branch:'main', createdAt},
      actions:[], expectedRegistry:null, registryDigest:'registry',
      registryIdentity:{dev:1, ino:2, uid:process.getuid!()}, checkpointDirectory:'/synthetic/sealed', warnings:[],
    },
  };
  plan.digest = restorePlanDigest(plan);
  plan.approvalDigest = plan.digest;
  return plan;
}
