// Compile against the public package when installed. The optional policy
// contains only the Host's structural subset for the desktop-free build.
export type {Session,Binding,Reply,Observation,Release,Options,Extensions,DisplayPolicy,ChannelRequest,Connection} from '@computer-use/provider';
export type ComputerUse=ReturnType<typeof import('@computer-use/provider').createComputerUse>;
export type R16Module=typeof import('@computer-use/provider');
