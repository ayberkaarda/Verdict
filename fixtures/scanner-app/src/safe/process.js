import { execFile, spawn } from 'node:child_process';
export const gitStatus = () => execFile('/usr/bin/git', ['status']);
export const gitWithFixedArgs = () => spawn('/usr/bin/git', ['status'], { shell: true });
export const regexMatch = (pattern, input) => pattern.exec(input);
