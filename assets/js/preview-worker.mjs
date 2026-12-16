// Runs the preview engine off the page's main thread, so an unusual file cannot freeze the tab.
// The page stops this worker if it runs too long.
import { analyzeFiles } from './preview-engine.mjs';

self.addEventListener('message', event => {
  const { files, options } = event.data || {};
  try {
    self.postMessage({ ok: true, result: analyzeFiles(files, options) });
  } catch (error) {
    self.postMessage({ ok: false, message: error instanceof Error ? error.message : 'The files could not be checked.' });
  }
});
