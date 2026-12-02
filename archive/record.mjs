#!/usr/bin/env node
// Record the snapshot NOTAM Watch is publishing now into an archive checkout.
//   node archive/record.mjs --dir <archive checkout> [--site url] [--summary file] [--output file]
// Writes nothing when the live snapshot is recorded already.
import {parseArgs} from 'node:util';
import {siteReader} from './snapshot.mjs';
import {recordLive} from './live.mjs';

const {values} = parseArgs({
  options: {
    dir: {type: 'string'},
    site: {type: 'string'},
    summary: {type: 'string'},
    output: {type: 'string'},
  },
});
if (!values.dir) throw new Error('--dir is required');

await recordLive({
  dir: values.dir,
  read: siteReader(values.site ? {site: values.site} : {}),
  summary: values.summary,
  output: values.output,
});
