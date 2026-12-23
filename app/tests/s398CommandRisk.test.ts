import { describe, expect, it } from 'vitest';
import { commandRisk } from '../src/main/commandRisk';

describe('S398 conservative command grammar', () => {
  for (const cmd of ['npm test', 'npm run lint', 'git status', 'git diff --stat', 'pwd', 'dir', 'Get-Location',
    'ls', 'cat app/index.ts', 'Get-Content "My Folder/Guide.md"', 'type foo.md', 'cargo test --offline'])
    it(cmd, () => expect(commandRisk(cmd, 'root', 'root').ask).toBe(false));
  for (const cmd of [
    'del /q app.ts', 'eRaSe README.md', 'Rm -r dir', 'Remove-Item foo', 'ri foo', 'copy /y a b', 'Set-Content x y',
    'git push', 'git "push"', 'git reset --hard', 'git clean -fd', 'git -C ../other status',
    'cat ../a.ts', 'type C:\\a.ts', 'cat /etc/passwd', 'get-content "$HOME/login.json"', 'cat .ssh/id_rsa',
    'cat ".env"', 'cat auth.ts', 'type coN.md', 'cat tokens.md', 'Get-Content credentials.json',
    'npm i', 'pip uninstall aaa', 'winget install x', 'curl -F a', 'iwr url', 'wget url', 'scp a b', 'sudo ls',
    'Start-Process -Verb RunAs', 'reg add x', 'regedit', 'setx A B', 'taskkill /f', 'stop-process x', 'kill 1',
    'pwsh -EncodedCommand ABC', 'powershell -c dir', 'cmd /c dir', 'bash -lc ls', 'eval ls', 'iex foo',
    'git status && del x', 'git status; rm x', 'pwd | bash', 'npm test > out', 'npm test\nrm x',
    'ls `rm`', 'ls $(cmd)', 'git %CMD%', 'git !CMD!', 'g^it status', 'npm test -- x', 'git status --help',
    'cat "ab;rm x.md"', "cat 'x.md'", 'npm\ttest', 'ls\u200b', 'cd foo', 'unknown', '', null,
  ]) it('asks about ' + String(cmd), () => expect(commandRisk(cmd, 'root', 'root').ask).toBe(true));
  it('an extra root always asks', () => expect(commandRisk('npm test', 'extra', 'root').ask).toBe(true));
});
