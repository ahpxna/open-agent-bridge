import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync,mkdirSync,rmSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {NativeWorkflow,linkedWorktree} from '../gemini-web/native-workflow.js';
import type {AgentRegistration,ChannelMessage} from '../types/messages.js';
const clean:Array<()=>void>=[];afterEach(()=>{while(clean.length)clean.pop()!();});
const git=(cwd:string,...args:string[])=>execFileSync('git',['-c','user.name=t','-c','user.email=t@t','-c','init.defaultBranch=main',...args],{cwd,stdio:'pipe'}).toString();
function fixture(){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'native-wt-'))),project=join(root,'project');mkdirSync(join(project,'src'),{recursive:true});
 writeFileSync(join(project,'code.txt'),'main');git(project,'init','-q');git(project,'add','.');git(project,'commit','-qm','init');
 const n=new NativeWorkflow(join(root,'queue.native.sqlite'));
 const as=(projectPath:string)=>({agentId:'claude-a',projectPath,identity:'global',sessionContext:{provider:'claude',sessionId:'11111111-1111-4111-8111-111111111111'}}) as AgentRegistration;
 const codexAt=(projectPath:string)=>({...as(projectPath),agentId:'codex-a',sessionContext:{provider:'codex',sessionId:'22222222-2222-4222-8222-222222222222'}}) as AgentRegistration;
 const bind=(folder:string,title:string)=>n.bind({project:folder,folder,title,account:'user',status:'active',evidence:'Exact title and folder observed'});
 bind(project,'project');
 const worktree=(path:string,branch:string)=>{git(project,'worktree','add','-q','-b',branch,path);return realpathSync(path);};
 clean.push(()=>{n.close();rmSync(root,{recursive:true,force:true});});
 return {root,project,n,as,codexAt,bind,worktree};
}
const objective={objective:'Improve code',acceptance:['Exact expected content'],constraints:[],paths:['code.txt']};

it('routes a git worktree to the bound main checkout and reads/applies task files in the worktree',()=>{
 const {project,n,as,codexAt,worktree}=fixture();
 const wt=worktree(join(project,'.claude','worktrees','wizardly'),'feature-x');writeFileSync(join(wt,'code.txt'),'worktree');
 expect(linkedWorktree(join(wt,'src'))).toMatchObject({root:wt,main:project,branch:'feature-x',mainBranch:'main'});
 const claude=as(wt),codex=codexAt(project);
 expect(n.route(wt).project).toBe(project);
 const p=n.create(claude,codex.sessionContext!.sessionId,'task',objective);
 expect(p.route.folder).toBe(project);
 expect(p.source).toMatchObject({root:wt,worktree:true,branch:'feature-x',folderBranch:'main'});
 expect(p.source!.note).toContain('may differ');
 // Pairing still works when Codex runs in the main checkout and Claude in the worktree.
 n.confirm(p.id,claude,p.hash);n.confirm(p.id,codex,p.hash);n.attachJob(p.id,claude,'job');
 const message={messageId:'job',fromAgentId:claude.agentId,identity:'global',meta:{nativePlanId:p.id}} as unknown as ChannelMessage;
 const ctx=n.workerContext(message,['code.txt']);
 expect(ctx.files[0].content).toBe('worktree');expect(ctx.project).toBe(project);expect((ctx as any).worktree.root).toBe(wt);
 expect(n.prompt(p,'Do it')).toContain(`Worktree: Claude works in git worktree ${wt} (branch feature-x)`);
 const c=n.record(p.id,'Proposal',[{path:'code.txt',content:'after'}]);
 n.audit(c.id,codex,c.hash,'accepted',['Checked worktree file']);n.approve(c.id,claude,c.hash);
 expect(n.apply(c.id,claude,c.hash).state).toBe('applied');
 expect(readFileSync(join(wt,'code.txt'),'utf8')).toBe('after');expect(readFileSync(join(project,'code.txt'),'utf8')).toBe('main');
});

it('routes a worktree created outside the bound folder via its git common dir',()=>{
 const {root,project,n,worktree}=fixture();
 const wt=worktree(join(root,'elsewhere'),'outside');
 expect(n.resolve(join(wt)).route.project).toBe(project);
 mkdirSync(join(wt,'deep'));expect(n.resolve(join(wt,'deep')).source?.root).toBe(wt);
});

it('routes a plain subfolder to the bound folder without a worktree note',()=>{
 const {project,n,as,codexAt}=fixture();
 const r=n.resolve(join(project,'src'));expect(r.route.project).toBe(project);expect(r.source).toBeUndefined();
 const p=n.create(as(join(project,'src')),codexAt(project).sessionContext!.sessionId,'sub',objective);
 expect(p.source).toBeUndefined();expect(p.base['code.txt']).toBeTruthy();
});

it('blocks unrelated folders, unbound worktrees inside bound folders, and ambiguous matches',()=>{
 const {root,project,n,bind,worktree}=fixture();
 const other=join(root,'other');mkdirSync(other);
 expect(()=>n.route(other)).toThrow('No active exact');
 expect(()=>n.route(root)).toThrow('No active exact');
 // A worktree placed inside another bound folder matches two chats: block, never pick one.
 const outer=join(root,'outer');mkdirSync(outer);bind(outer,'outer');
 const wt=worktree(join(outer,'wt'),'ambiguous');
 expect(()=>n.route(wt)).toThrow('Ambiguous');
 // Nested bound folders: a subfolder of both is ambiguous; the exact folder still routes.
 const inner=join(outer,'inner');mkdirSync(join(inner,'deep'),{recursive:true});bind(inner,'inner');
 expect(()=>n.route(join(inner,'deep'))).toThrow('Ambiguous');expect(n.route(inner).title).toBe('inner');
 // Worktree of an unbound repo inside a bound folder would read the wrong checkout.
 const repo=join(other,'repo');mkdirSync(repo);writeFileSync(join(repo,'a.txt'),'a');git(repo,'init','-q');git(repo,'add','.');git(repo,'commit','-qm','init');
 bind(other,'other');git(repo,'worktree','add','-q','-b','w',join(other,'repo-wt'));
 expect(()=>n.route(join(other,'repo-wt'))).toThrow('main checkout is not the bound folder');
 expect(n.route(join(repo)).title).toBe('other');
 // A non-active exact or sole match still blocks.
 n.bind({project,folder:project,title:'project',account:'user',status:'pending',evidence:'x'});
 expect(()=>n.route(join(project,'src'))).toThrow('No active exact');
});
