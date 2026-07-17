const { spawn } = require('child_process');
const path = require('path');

// Simple wrapper around child process
class ProcessInstance {
  constructor(name, command, args, cwd) {
    this.name = name;
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.child = null;
  }

  start() {
    console.log(`[ORCHESTRATOR] Launching ${this.name}: ${this.command} ${this.args.join(' ')}`);
    this.child = spawn(this.command, this.args, {
      cwd: this.cwd,
      shell: true,
      env: { ...process.env, FORCE_COLOR: 'true' }
    });

    this.child.stdout.on('data', (data) => {
      const lines = data.toString().split('\n');
      for (const line of lines) {
        if (line.trim()) {
          console.log(`[${this.name}] ${line}`);
        }
      }
    });

    this.child.stderr.on('data', (data) => {
      const lines = data.toString().split('\n');
      for (const line of lines) {
        if (line.trim()) {
          console.error(`[${this.name} ERR] ${line}`);
        }
      }
    });

    this.child.on('close', (code) => {
      console.log(`[ORCHESTRATOR] Process ${this.name} exited with code ${code}`);
    });
  }

  kill() {
    if (this.child) {
      console.log(`[ORCHESTRATOR] Stopping process ${this.name}`);
      this.child.kill('SIGTERM');
      // For Windows shell compatibility:
      try {
        process.kill(this.child.pid, 'SIGINT');
      } catch (e) {}
    }
  }
}

const rootDir = path.resolve(__dirname, '..');

const processes = [
  // 1. Telemetry observer server
  new ProcessInstance('VISUALIZER', 'npx', ['ts-node', 'src/backend/visualizer_server.ts'], rootDir),
  
  // 2. React frontend (Vite)
  new ProcessInstance('FRONTEND', 'npx', ['vite', '--port', '5173'], rootDir),

  // 3. Decentralized Peer nodes forming a 5-way mesh
  new ProcessInstance('PEER-10001', 'npx', ['ts-node', 'src/backend/peer.ts', '--port', '10001', '--peers', '10002,10003,10004,10005'], rootDir),
  new ProcessInstance('PEER-10002', 'npx', ['ts-node', 'src/backend/peer.ts', '--port', '10002', '--peers', '10001,10003,10004,10005'], rootDir),
  new ProcessInstance('PEER-10003', 'npx', ['ts-node', 'src/backend/peer.ts', '--port', '10003', '--peers', '10001,10002,10004,10005'], rootDir),
  new ProcessInstance('PEER-10004', 'npx', ['ts-node', 'src/backend/peer.ts', '--port', '10004', '--peers', '10001,10002,10003,10005'], rootDir),
  new ProcessInstance('PEER-10005', 'npx', ['ts-node', 'src/backend/peer.ts', '--port', '10005', '--peers', '10001,10002,10003,10004'], rootDir)
];

// Start all processes
for (const p of processes) {
  p.start();
}

// Graceful cleanup on termination signals
const cleanup = () => {
  console.log('\n[ORCHESTRATOR] Received shutdown signal. Cleaning up background cluster...');
  for (const p of processes) {
    p.kill();
  }
  setTimeout(() => {
    console.log('[ORCHESTRATOR] All processes cleaned up. Exiting.');
    process.exit(0);
  }, 1500);
};

process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
process.on('exit', cleanup);
