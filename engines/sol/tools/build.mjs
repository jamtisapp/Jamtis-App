import {build} from 'esbuild';
import {readFile,writeFile} from 'node:fs/promises';
const result=await build({entryPoints:['client/transactions.js'],outfile:'dist/transactions.js',bundle:true,format:'esm',platform:'browser',target:'es2022',minify:true,legalComments:'eof',inject:['client/buffer-shim.js'],define:{'process.env.NODE_ENV':'"production"'},metafile:true});
console.log('Lazy transaction bundle:',result.metafile.outputs['dist/transactions.js'].bytes,'bytes');
await writeFile('dist/THIRD_PARTY_LICENSES.txt',await readFile('third_party/sapling/LICENSE'));
