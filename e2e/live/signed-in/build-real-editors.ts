import path from 'node:path';
import webpack from 'webpack';

export const REAL_EDITORS_BUNDLE = path.resolve('.artifacts', 'live-e2e', 'real-editors.js');

/** Playwright global setup: bundle the page script once for all workers. */
export default function buildRealEditors(): Promise<void> {
  return new Promise((resolve, reject) => {
    webpack(
      {
        mode: 'production',
        target: 'web',
        devtool: false,
        performance: { hints: false },
        entry: path.join(__dirname, 'real-editors.js'),
        output: { path: path.dirname(REAL_EDITORS_BUNDLE), filename: path.basename(REAL_EDITORS_BUNDLE) },
      },
      (error, stats) => {
        if (error) reject(error);
        else if (stats?.hasErrors()) reject(new Error(stats.toString({ all: false, errors: true })));
        else resolve();
      },
    );
  });
}
