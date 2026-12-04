// Preloaded with `--import`: makes @verdict/core print diagnostics through console.log/info/debug
// while it is being loaded, as a chatty dependency would. The engine must keep them off stdout.
import { registerHooks } from 'node:module';

registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (/\/core\/dist\/index\.js$/.test(url)) {
      const noise = [
        'console.log("noisy dependency: log");',
        'console.info("noisy dependency: info");',
        'console.debug("noisy dependency: debug");',
      ].join('\n');
      return { ...result, source: `${String(result.source)}\n${noise}\n` };
    }
    return result;
  },
});
