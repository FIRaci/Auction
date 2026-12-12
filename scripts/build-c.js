const { execSync } = require('child_process');
const path = require('path');

const netDir = path.resolve(__dirname, '../network-core');
const makeCmd = process.platform === 'win32' ? 'mingw32-make' : 'make';

console.log(`[net:build] Compiling C LTM Network Suite via ${makeCmd}...`);
execSync(makeCmd, { cwd: netDir, stdio: 'inherit' });
console.log('[net:build] Build completed cleanly -> network-core/bin/');
