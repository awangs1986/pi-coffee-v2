// Host-side integration example. No network or process starts on import.
import {createComputerUse, type Binding, type Options, type Reply} from '@computer-use/provider';

export async function observeWindow(options:Options, binding:Binding, window:string,
                                     select?:(candidates:readonly unknown[])=>Promise<string>):Promise<Reply>{
 const consumer=createComputerUse(options);
 const session=await consumer.open({...binding,mode:'view'});
 try {
  const first=await session.inspect({window});
  if(!select||first.reason!=='ambiguous_window')return first;
  const choices=first.result.windows;
  if(!Array.isArray(choices))return first;
  const selectedId=await select(structuredClone(choices));
  if(!choices.some(w=>w?.id===selectedId))return first;
  return await session.inspect({window:selectedId});
 } finally {
  const returned=await session.close();
  if(!returned.confirmed||returned.displayReturned===false)throw Error('release_unconfirmed');
 }
}
