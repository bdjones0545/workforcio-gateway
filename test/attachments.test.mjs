import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAgentOutput } from '../src/attachments.mjs';

test('extracts intentional image markers and keeps the reply clean',()=>{
  assert.deepEqual(parseAgentOutput('Finished\n[[workforcio-image:/tmp/result.png]]'),{reply:'Finished',attachmentPaths:['/tmp/result.png']});
});
test('deduplicates and limits attachment paths',()=>{
  const markers=['a','a','b','c','d','e'].map(name=>`[[workforcio-image:/tmp/${name}.png]]`).join('\n');
  assert.deepEqual(parseAgentOutput(markers).attachmentPaths,['/tmp/a.png','/tmp/b.png','/tmp/c.png','/tmp/d.png']);
});

test('attaches any file Workforcio accepts with workforcio-file, and still refuses other types',async()=>{
  const {mkdtemp,writeFile}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
  const {readAttachment}=await import('../src/attachments.mjs');
  assert.deepEqual(parseAgentOutput('Here is the report.\n[[workforcio-file:/tmp/report.pdf]]\n[[workforcio-image:/tmp/chart.png]]'),{reply:'Here is the report.',attachmentPaths:['/tmp/report.pdf','/tmp/chart.png']});
  const dir=await mkdtemp(join(tmpdir(),'wf-files-'));
  await writeFile(join(dir,'competitors.csv'),'name,price\nA,1\n');await writeFile(join(dir,'run.sh'),'echo hi');
  assert.equal((await readAttachment(join(dir,'competitors.csv'))).contentType,'text/csv');
  await assert.rejects(readAttachment(join(dir,'run.sh')),error=>error.code==='ATTACHMENT_INVALID');
});
