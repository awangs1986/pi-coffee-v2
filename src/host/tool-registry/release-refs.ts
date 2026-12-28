// Each pin releases once. A failed stop is not evidence that a remote lock
// was released. Unconfirmed work remains visible until explicitly reconciled.
export type PinKind='turn'|'call'|'device'|'unconfirmed';
export class ReleaseRefs {
 private readonly counts={turn:0,call:0,device:0,unconfirmed:0};
 private state:'prepared'|'active'|'draining'|'closing'|'retired'|'unknown'='prepared';
 constructor(private readonly close:()=>Promise<void>){}
 observe(){return {...this.counts,state:this.state};}
 activate(){if(this.state!=='prepared')throw Error('Tool not prepared');this.state='active';}
 pin(kind:PinKind){
  if(this.state!=='active'&&(this.state!=='draining'||kind==='turn'))throw Error('Tool retiring');
  this.counts[kind]++;
  let released=false;
  return ()=>{
   if(released)return;
   released=true;
   this.counts[kind]--;
   this.collect();
  };
 }
 drain(){
  if(this.state==='active'||this.state==='prepared')this.state='draining';
  this.collect();
 }
 private collect(){
  if(this.state!=='draining'||Object.values(this.counts).some(Boolean))return;
  this.state='closing';
  // A synchronous group pointer swap never waits on process teardown.
  void Promise.resolve().then(()=>this.close()).then(()=>{this.state='retired';},()=>{this.state='unknown';});
 }
}
