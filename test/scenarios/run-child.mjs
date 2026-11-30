import { fork } from 'node:child_process';

export function runChild(input) {
  return new Promise((resolve, reject) => {
    const child = fork(new URL('./scenario-worker.mjs', import.meta.url), [], {
      execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
    });
    let answer;
    child.once('error', reject);
    child.on('message', message => {
      answer = message;
      if (message.checkpoint) child.kill();
    });
    child.once('exit', (code, signal) => {
      if (answer?.error) reject(new Error(answer.error));
      else if (answer && (code === 0 || answer.checkpoint)) resolve(answer);
      else reject(new Error(`シナリオの子プロセスが途中で終了しました（${code ?? signal}）`));
    });
    child.send(input, error => {
      if (error) { child.kill(); reject(error); }
    });
  });
}
