import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { Workspaces } from "../src/host/workspaces.js";

const exec = promisify(execFile);
const git = (cwd: string, args: string[]) => exec("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { cwd });

async function project(root: string, taskRoot?:string) {
  const source = join(root, "source"), remote = join(root, "remote.git");
  await mkdir(source);
  await git(source, ["init", "-b", "main"]);
  await writeFile(join(source, "README.md"), "base\n");
  await writeFile(join(source, "gone.txt"), "remove me\n");
  await git(source, ["add", "."]);
  await git(source, ["commit", "-m", "base"]);
  await git(root, ["clone", "--bare", source, remote]);
  const workspaces = new Workspaces(join(root, "workspaces"), { ownerId: "vm-a", taskRoot });
  return { workspaces, project: await workspaces.registerProject("demo", remote) };
}

describe("last-turn review", () => {
  it("diffs only what the latest Pi run changed, including new and deleted files, without touching the checkout index", async () => {
    const root = await mkdtemp(join(tmpdir(), "coffee-turn-"));
    try {
      const { workspaces, project: p } = await project(root);
      const c = await workspaces.createConversation(p.id, "main", "turn-pi", "pi");
      // Changes from before the turn belong to the branch review, not the turn review.
      await writeFile(join(c.cwd, "README.md"), "base\nbefore turn\n");
      await writeFile(join(c.cwd, "earlier.txt"), "made earlier\n");
      await expect(workspaces.turnChanges(c.id)).rejects.toThrow("No turn recorded yet");

      await workspaces.markRun(c.id, "running", "req-1");
      const snapshot = (await workspaces.lookup(c.id))!.turnSnapshot!;
      expect(snapshot.tree).toMatch(/^[0-9a-f]{40}$/);
      expect(snapshot).toMatchObject({ requestId: "req-1" });
      expect((await git(c.cwd, ["status", "--porcelain"])).stdout).toContain("?? earlier.txt");
      expect((await git(c.cwd, ["diff", "--cached", "--name-only"])).stdout).toBe("");

      await writeFile(join(c.cwd, "README.md"), "base\nbefore turn\nduring turn\n");
      await writeFile(join(c.cwd, "src.ts"), "const a = 1;\nconst b = 2;\n");
      await rm(join(c.cwd, "gone.txt"));
      await rm(join(c.cwd, "earlier.txt"));
      await mkdir(join(c.cwd, ".pi-coffee", "inbox"), { recursive: true });
      await writeFile(join(c.cwd, ".pi-coffee", "inbox", "upload.txt"), "runtime upload\n");
      await writeFile(join(c.cwd, ".env"), "TOKEN=private\n");

      const turn = await workspaces.turnChanges(c.id);
      expect(turn).toMatchObject({ scope: "turn", running: true, branch: c.branch, base: snapshot.tree, startedAt: snapshot.startedAt });
      expect(turn.files).toEqual([
        { path: "earlier.txt", status: "D", additions: 0, deletions: 1 },
        { path: "gone.txt", status: "D", additions: 0, deletions: 1 },
        { path: "README.md", status: "M", additions: 1, deletions: 0 },
        { path: "src.ts", status: "A", additions: 2, deletions: 0 },
      ]);
      expect(turn.patch).toContain("+during turn");
      expect(turn.patch).toContain("+const b = 2;");
      expect(turn.patch).not.toContain("+before turn");
      expect(turn.patch).not.toContain("runtime upload");
      expect(turn.patch).not.toContain("TOKEN");
      expect((await git(c.cwd, ["diff", "--cached", "--name-only"])).stdout).toBe("");
      expect((await git(c.cwd, ["ls-files"])).stdout.split("\n").filter(Boolean).sort()).toEqual(["README.md", "gone.txt"]);

      // Keep the finished run until the next one produces its own reviewable edit.
      await workspaces.markRun(c.id, "idle");
      expect((await workspaces.turnChanges(c.id)).running).toBe(false);
      await workspaces.markRun(c.id, "running", "req-2");
      expect(await workspaces.turnChanges(c.id)).toMatchObject({source:'last',running:true,base:turn.base,target:turn.target,files:turn.files});
      await writeFile(join(c.cwd, "src.ts"), "const a = 1;\nconst b = 3;\n");
      expect((await workspaces.turnChanges(c.id)).files).toEqual([{ path: "src.ts", status: "M", additions: 1, deletions: 1 }]);

      // Branch review now counts the lines of new files instead of reporting them as unknown.
      const branch = await workspaces.changes(c.id);
      expect(branch.scope).toBe("branch");
      expect(branch.files.find(file => file.path === "src.ts")).toMatchObject({ status: "?", additions: 2, deletions: 0 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('retains a frozen nonempty range through a read-only turn, restart, private edits and a reverted edit',async()=>{
    const root=await mkdtemp(join(tmpdir(),'coffee-last-review-'));
    try {
      const {workspaces:ws,project:p}=await project(root);
      const task=await ws.createConversation(p.id,'main','recent','codex');
      const file=join(task.cwd,'README.md');
      await ws.markRun(task.id,'running','first');
      await writeFile(file,'first edit\n');
      await ws.recordRunStatus(task.id,'settled');
      await writeFile(file,'outside\n');
      const first=await ws.turnChanges(task.id);
      expect(first.patch).toContain('+first edit');
      expect(first.patch).not.toContain('outside');
      await ws.markRun(task.id,'running','question');
      await writeFile(file,'reverted\n');
      expect((await ws.turnChanges(task.id)).patch).toContain('+reverted');
      await writeFile(file,'outside\n');
      await writeFile(join(task.cwd,'.env'),'PRIVATE_NAME=hidden\n');
      await ws.recordRunStatus(task.id,'settled');
      const recovered=new Workspaces(join(root,'workspaces'),{ownerId:'vm-a'});
      expect(await recovered.turnChanges(task.id)).toMatchObject({source:'last',running:false,base:first.base,target:first.target,patch:first.patch});
      await recovered.markRun(task.id,'running','cancelled');
      await writeFile(file,'partial edit\n');
      await recovered.markRun(task.id,'interrupted');
      const latest=await recovered.turnChanges(task.id);
      expect(latest.patch).toContain('-outside');
      expect(latest.patch).toContain('+partial edit');
      expect(latest.patch).not.toContain('PRIVATE_NAME');
    } finally {await rm(root,{recursive:true,force:true});}
  });

  it('includes same-task worktrees, isolates identical paths and excludes other tasks and symlinks',async()=>{
    const root=await mkdtemp(join(tmpdir(),'coffee-review-repos-'));
    try {
      const {workspaces:ws,project:p}=await project(root,join(root,'tasks'));
      const task=await ws.createConversation(p.id,'main','multi','pi');
      const dir=task.taskRoot!;
      const sibling=join(dir,'v2-r10'),base=join(dir,'merge');
      await git(dir,['clone',join(root,'remote.git'),base]);
      await git(base,['worktree','add','-b','v2',sibling]);
      await git(dir,['clone',join(root,'remote.git'),join(dir,'artifacts','private')]);
      await symlink(join(root,'source'),join(dir,'foreign'),'dir');
      await mkdir(join(dir,'untrusted'));
      await writeFile(join(dir,'untrusted','.git'),'gitdir: '+join(root,'source','.git')+'\n');
      await writeFile(join(sibling,'README.md'),'already dirty\n');
      // A pattern in the source checkout must not hide an already tracked file.
      await writeFile(join(sibling,'.gitignore'),'README.md\nignored.log\n');
      await ws.markRun(task.id,'running','multi');
      await writeFile(join(sibling,'README.md'),'second repo\n');
      await writeFile(join(sibling,'ignored.log'),'untracked ignored file\n');
      await writeFile(join(sibling,'.env'),'private\n');
      await git(sibling,['commit','-am','within the turn']);
      await writeFile(join(root,'source','README.md'),'unrelated\n');
      await writeFile(join(dir,'untrusted','README.md'),'unrelated\n');
      await writeFile(join(dir,'artifacts','private','README.md'),'unrelated\n');
      const live=await ws.turnChanges(task.id);
      expect(live).toMatchObject({source:'current',running:true,repositories:[{label:'v2-r10',files:1}]});
      expect(live.patch).toContain('-already dirty');
      expect(live.patch).toContain('+second repo');
      expect(live.patch).not.toContain('private');
      await writeFile(join(task.cwd,'README.md'),'main checkout\n');
      // Details are tied to the list the browser saw, not to a new scan.
      await writeFile(join(sibling,'README.md'),'newer than the displayed list\n');
      const original=await ws.changeFile(task.id,{scope:'turn',path:'README.md',repositoryId:live.repositoryId,base:live.base,target:live.target,contents:true});
      expect(original.newContents).toBe('second repo\n');
      await writeFile(join(sibling,'README.md'),'second repo\n');
      await ws.markRun(task.id,'idle');
      const main=await ws.turnChanges(task.id);
      expect(main.repositoryId).toBe('workspace');
      expect(main.repositories).toHaveLength(2);
      expect(main.patch).toContain('+main checkout');
      const other=await ws.turnChanges(task.id,live.repositoryId);
      expect(other.patch).toEqual(live.patch);
      await writeFile(join(sibling,'README.md'),'later edit\n');
      const detail=await ws.changeFile(task.id,{scope:'turn',path:'README.md',repositoryId:other.repositoryId,base:other.base,target:other.target,contents:true});
      expect(detail).toMatchObject({oldContents:'already dirty\n',newContents:'second repo\n'});
      await expect(ws.changeFile(task.id,{scope:'turn',path:'README.md',repositoryId:'workspace',base:other.base,target:other.target})).rejects.toThrow();
      await expect(ws.changeFile(task.id,{scope:'turn',path:'../foreign/README.md',repositoryId:other.repositoryId})).rejects.toThrow();
      await ws.markRun(task.id,'running','plain');
      await ws.markRun(task.id,'idle');
      expect((await ws.turnChanges(task.id,other.repositoryId)).patch).toEqual(other.patch);
      await rm(sibling,{recursive:true,force:true});
      const restarted=new Workspaces(join(root,'workspaces'),{ownerId:'vm-a',taskRoot:join(root,'tasks')});
      expect((await restarted.turnChanges(task.id,other.repositoryId)).patch).toEqual(other.patch);
    } finally {await rm(root,{recursive:true,force:true});}
  });

  it('does not invent an end snapshot on restart or erase earlier edits after a failed capture',async()=>{
    const root=await mkdtemp(join(tmpdir(),'coffee-review-restart-'));
    try{
      const {workspaces:ws,project:p}=await project(root);
      const c=await ws.createConversation(p.id,'main','restart','pi');
      await ws.markRun(c.id,'running','saved');
      await writeFile(join(c.cwd,'new.txt'),'recorded\n');
      const settled=ws.recordRunStatus(c.id,'settled');
      const first=await ws.turnChanges(c.id);
      await settled;
      expect(first).toMatchObject({source:'last',running:false});
      await ws.markRun(c.id,'running','unsettled');
      await writeFile(join(c.cwd,'new.txt'),'not confirmed\n');
      const next=new Workspaces(join(root,'workspaces'),{ownerId:'vm-a'});
      expect(await next.turnChanges(c.id)).toMatchObject({running:false,source:'last',patch:first.patch,notice:expect.any(String)});
      await next.markRun(c.id,'running','unavailable');
      const target=next as unknown as {workingTree:()=>Promise<unknown>};
      target.workingTree=async()=>{throw Error('simulated end failure');};
      await next.recordRunStatus(c.id,'settled');
      expect(await next.turnChanges(c.id)).toMatchObject({running:false,source:'last',patch:first.patch,notice:expect.any(String)});
    }finally{await rm(root,{recursive:true,force:true});}
  });

  it('records an ordinary sibling checkout with no main edits and does not execute its Git config',async()=>{
    const root=await mkdtemp(join(tmpdir(),'coffee-review-config-'));
    try{
      const {workspaces:ws,project:p}=await project(root,join(root,'tasks'));
      const c=await ws.createConversation(p.id,'main','ordinary','codex');
      const cwd=join(c.taskRoot!,'component');
      await git(c.taskRoot!,['clone',join(root,'remote.git'),cwd]);
      const marker=join(root,'filter-ran');
      await git(cwd,['config','filter.custom.clean','touch '+marker+' && cat']);
      await writeFile(join(cwd,'.gitattributes'),'*.ts filter=custom\n');
      await ws.markRun(c.id,'running','edit');
      await writeFile(join(cwd,'new.ts'),'const item = 1;\n');
      await rm(join(cwd,'gone.txt'));
      await ws.settleRuns(()=>false);
      const view=await ws.turnChanges(c.id);
      expect(view).toMatchObject({source:'last',running:false,repositories:[{label:'component',files:2}]});
      expect(view.files.map(f=>f.path)).toEqual(['gone.txt','new.ts']);
      await expect(readFile(marker)).rejects.toMatchObject({code:'ENOENT'});
    }finally{await rm(root,{recursive:true,force:true});}
  });

  it("records Codex runs, but not Claude Code or Chat runs", async () => {
    const root = await mkdtemp(join(tmpdir(), "coffee-turn-engines-"));
    try {
      const { workspaces, project: p } = await project(root);
      const codex = await workspaces.createConversation(p.id, "main", "turn-codex", "codex");
      await workspaces.markRun(codex.id, "running", "codex-1");
      await writeFile(join(codex.cwd, "codex.txt"), "native\n");
      expect((await workspaces.turnChanges(codex.id)).files).toEqual([{ path: "codex.txt", status: "A", additions: 1, deletions: 0 }]);

      const claude = await workspaces.createConversation(p.id, "main", "turn-claude", "claude");
      await workspaces.markRun(claude.id, "running", "claude-1");
      expect((await workspaces.lookup(claude.id))!.turnSnapshot).toBeUndefined();
      await expect(workspaces.turnChanges(claude.id)).rejects.toThrow("not available for this Agent");

      const chat = await workspaces.createChatConversation("turn-chat", "pi");
      await workspaces.markRun(chat.id, "running", "chat-1");
      expect((await workspaces.lookup(chat.id))!.turnSnapshot).toBeUndefined();
      await expect(workspaces.turnChanges(chat.id)).rejects.toThrow("Chat workspace has no project Diff");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("never blocks a run when the snapshot fails and never keeps an older run's tree", async () => {
    const root = await mkdtemp(join(tmpdir(), "coffee-turn-failure-"));
    try {
      const { workspaces, project: p } = await project(root);
      const c = await workspaces.createConversation(p.id, "main", "turn-failure", "pi");
      await workspaces.markRun(c.id, "running", "ok-1");
      await workspaces.markRun(c.id, "idle");
      const target = workspaces as unknown as { workingTree: (cwd: string) => Promise<unknown> };
      target.workingTree = async () => { throw new Error("simulated snapshot failure"); };
      await workspaces.markRun(c.id, "running", "fail-1");
      const stored = (await workspaces.lookup(c.id))!;
      expect(stored.runState).toBe("running");
      expect(stored.turnSnapshot).toMatchObject({ error: "simulated snapshot failure" });
      expect(stored.turnSnapshot?.tree).toBeUndefined();
      await expect(workspaces.turnChanges(c.id)).rejects.toThrow("Last-turn snapshot unavailable: simulated snapshot failure");
      const state = JSON.parse(await readFile(join(root, "workspaces", ".coffee", "state.json"), "utf8"));
      expect(state.conversations[0].turnSnapshot.error).toBe("simulated snapshot failure");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
