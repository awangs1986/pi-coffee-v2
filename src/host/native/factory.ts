// Compatibility entry for embedders and development probes that opt into
// discovering the full installed catalog. Production selects its roster first.
import {discoverAgents} from '../agent-registry.js';
await discoverAgents();
export * from './agent-factory.js';
