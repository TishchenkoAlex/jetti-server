const { execFileSync, spawn } = require('child_process');
const http = require('http');
const path = require('path');
const dotenv = require('dotenv');

const root = path.resolve(__dirname, '..');
const args = ['DISABLED_LIST_LOG=true', ...process.argv.slice(2)];
const portArg = args.filter(arg => /^port=.+/i.test(arg)).pop();

function portOwners() {
  const script = [
    // Windows PowerShell 5.1 does not accept a pipeline that starts a line.
    '$ids = @(Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue |',
    '  Select-Object -ExpandProperty OwningProcess -Unique)',
    '$owners = @(foreach ($ownerId in $ids) {',
    '  Get-CimInstance Win32_Process -Filter "ProcessId=$ownerId" | Select-Object ProcessId, Name, CommandLine, CreationDate',
    '})',
    'ConvertTo-Json -InputObject $owners -Compress'
  ].join('\n');
  const results = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', timeout: 20000
  }).trim();
  return results ? [].concat(JSON.parse(results)) : [];
}

function isJettiProcess(owner) {
  if (String(owner.Name).toLowerCase() !== 'node.exe' || !owner.CommandLine) return false;
  const entry = /^(?:"[^"]+"|\S+)\s+(?:"([^"]+)"|(\S+))/.exec(owner.CommandLine);
  if (!entry) return false;
  const entryPath = path.resolve(root, entry[1] || entry[2]).toLowerCase();
  return [
    path.join(root, 'dist', 'server', 'index.js'),
    path.join(root, 'tmp', 'mcp-pilot-dist', 'server', 'index.js')
  ].some(known => entryPath === known.toLowerCase());
}

function respondsAsJetti() {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port: 3000, timeout: 2000 }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        body += chunk;
        if (body.length > 1024) req.destroy();
      });
      res.on('end', () => resolve(res.statusCode === 200 && /^Jetti API .+ is running\. DB: .+, contour: /.test(body)));
      res.on('error', () => resolve(false));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

async function releaseJettiPort() {
  const owners = portOwners();
  if (!owners.length) return;
  if (owners.length !== 1 || !isJettiProcess(owners[0]) || !await respondsAsJetti()) {
    throw new Error('Port 3000 belongs to an unrecognized service. Stop it manually or select another Jetti port.');
  }

  const [owner] = owners;
  const current = portOwners();
  if (!current.length) return;
  if (current.length !== 1 || current[0].ProcessId !== owner.ProcessId ||
      current[0].CreationDate !== owner.CreationDate || !isJettiProcess(current[0])) {
    throw new Error('The listener on port 3000 changed. Check the process and start Jetti again.');
  }

  console.log('Stopping the previous Jetti API on port 3000 (PID ' + owner.ProcessId + ').');
  try {
    process.kill(owner.ProcessId);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }

  for (let attempt = 0; attempt < 10; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 200));
    if (!portOwners().length) return;
  }
  throw new Error('Port 3000 is still occupied after stopping the previous Jetti API.');
}

async function start() {
  dotenv.config({ path: path.join(root, '.env') });
  const port = portArg ? portArg.split('=')[1] : process.env.PORT || '3000';
  if (process.platform === 'win32' && Number(port) === 3000) await releaseJettiPort();

  const child = spawn(process.execPath, ['dist/server/index.js', ...args], { cwd: root, stdio: 'inherit' });
  child.on('error', error => {
    console.error('Jetti API could not start: ' + error.message);
    process.exitCode = 1;
  });
  child.on('exit', code => { process.exitCode = code === null ? 1 : code; });
}

start().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
