// Reads texts (text-reader.ts). The API runs from its TypeScript sources: this process needs the loader too.
import { writeFileSync } from 'node:fs';
import { register } from 'tsx/esm/api';

// When the machine runs out of memory this process goes, not the server.
try { writeFileSync('/proc/self/oom_score_adj', '1000'); } catch { /* not Linux */ }
register();
await import('./text-reader-process.ts');
