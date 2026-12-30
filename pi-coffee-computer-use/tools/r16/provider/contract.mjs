import profile from './profile.mjs';
export const release=Object.freeze({protocol:1,assistant:'0.16.0-rc.1',driver:'0.84.1',...profile});
const tools=[
 {name:'status',required:[],fields:[],effect:'local'},
 {name:'inspect',required:['window'],fields:['window','query','offset','image','region','requestControl'],effect:'observe'},
 {name:'run',required:['base','steps'],fields:['base','steps'],effect:'write'}
];
export function describe(images=true){
 const result=structuredClone({release,tools});
 if(!images){
  const inspect=result.tools.find(t=>t.name==='inspect');
  inspect.fields=inspect.fields.filter(f=>f!=='image'&&f!=='region');
 }
 return result;
}
export function identifier(value){
 return typeof value==='string'&&!!value.trim()&&value.length<=256&&!/[\0\r\n]/.test(value);
}
