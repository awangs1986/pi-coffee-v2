import { expect, it, vi } from 'vitest';
import { ConversationDisplay } from '../public/conversation-display.js';

function preview(indexHint?:{bindingEpoch:string;headRevision:string}){
  const view={select:vi.fn(),show:vi.fn()};
  const repository={
    scope:'one',subscribe:vi.fn(),peek:()=>undefined,getLocal:async()=>undefined,
    watch:vi.fn(),sync:vi.fn(),ingestSnapshot:vi.fn(),
  };
  const display=new ConversationDisplay({view,repository,status:{select:vi.fn(),update:vi.fn()},renderNative:vi.fn()});
  display.select('task');
  expect(display.preview(()=>true,{indexHint})).toBe(true);
  expect(repository.ingestSnapshot).not.toHaveBeenCalled();
  return {display,view,repository};
}
function state(appliedRevision:string,bindingEpoch='epoch'){
  return {conversationId:'task',bindingEpoch,appliedRevision,status:'current',sourceFreshness:'current',
    entries:[{kind:'assistant',id:'demo',text:'indexed'}]};
}

it('allows only demonstrably newer local data to replace a selected Host preview',()=>{
  const {display,view}=preview({bindingEpoch:'epoch',headRevision:'9007199254740993'});
  for(const row of [state('9007199254740992'),state('9007199254740993'),state('9007199254740994','other')]){
    display.update(row,{reason:'local'});
  }
  display.update(state('9007199254740992'),{reason:'snapshot'});
  expect(view.show).not.toHaveBeenCalled();
  display.update(state('9007199254740994'),{reason:'local'});
  expect(view.show).toHaveBeenCalledOnce();
  expect(display.preview(()=>true)).toBe(false);
});

it('preserves a native preview until a verified snapshot replaces it',()=>{
  const {display,view}=preview();
  display.update(state('3'),{reason:'local'});
  display.update({...state('4'),sourceFreshness:'unknown'},{reason:'snapshot'});
  display.update({...state('4'),entries:[],sourceFreshness:'reconciling'},{reason:'snapshot'});
  expect(view.show).not.toHaveBeenCalled();
  display.update(state('5'),{reason:'snapshot'});
  expect(view.show).toHaveBeenCalledOnce();
});

it('does not paint a retained indexed snapshot after navigating away',async()=>{
  const {display,view,repository}=preview();
  const snapshot=Promise.withResolvers<unknown>();
  repository.ingestSnapshot.mockReturnValue(snapshot.promise);
  display.history({sessionId:'task',syncProtocol:2,bindingEpoch:'epoch',baseRevision:'2'});
  display.select('other');
  snapshot.resolve(state('3'));await snapshot.promise;
  expect(view.show).not.toHaveBeenCalled();
});
