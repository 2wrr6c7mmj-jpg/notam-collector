// Reads collection-report.json after the data is published. Exit 1 when no location's NOTAMs could
// be fetched; a warning when more than a tenth are missing.
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

export function verdict(aviation) {
  if (!aviation || aviation.state === 'ok') return {code: 0, line: null};
  const what = `${aviation.ok}/${aviation.locations} NOTAM locations fetched${aviation.reasons?.length ? `: ${aviation.reasons.join(' / ')}` : ''}`;
  if (aviation.state === 'failed') return {code: 1, line: `::error title=NOTAM not updated::${what}`};
  return {code: 0, line: aviation.ok < aviation.locations * 0.9 ? `::warning title=NOTAM partly updated::${what}` : `::notice title=NOTAM::${what}`};
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {code, line} = verdict(JSON.parse(readFileSync(process.argv[2], 'utf8')).aviation);
  if (line) console.log(line);
  process.exitCode = code;
}
