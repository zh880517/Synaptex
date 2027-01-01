import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandPath, enableAutostart, launcherScript, statusAutostart, AUTOSTART_TASK_NAME } from '../src/autostart.js';

test('autostart uses the standard Windows npm prefix and a current-user ONLOGON task', { skip: process.platform !== 'win32' }, () => {
  const calls: string[][] = [];
  const run = (args: readonly string[]): string => {
    calls.push([...args]);
    if (args[0] === '/Query') {
      return `TaskName: ${AUTOSTART_TASK_NAME}\nStatus: Ready\nLast Run Result: 0\n`;
    }
    return '';
  };
  const env = { APPDATA: 'C:\\Users\\tester\\AppData\\Roaming' };
  const result = enableAutostart(env, run);
  assert.equal(result.exists, true);
  assert.equal(result.command, 'C:\\Users\\tester\\AppData\\Roaming\\npm\\synaptex.cmd');
  assert.deepEqual(calls[0], [
    '/Create', '/TN', 'Synaptex', '/SC', 'ONLOGON',
    '/TR', '"C:\\Users\\tester\\AppData\\Roaming\\npm\\synaptex.cmd" serve',
    '/RL', 'LIMITED', '/F',
  ]);
  assert.deepEqual(calls[1], ['/Query', '/TN', 'Synaptex', '/FO', 'LIST', '/V']);
});

test('autostart status reports a missing task without writing files', { skip: process.platform !== 'win32' }, () => {
  const run = (): string => { throw new Error('ERROR: The system cannot find the file specified.'); };
  const result = statusAutostart({ APPDATA: 'C:\\Users\\tester\\AppData\\Roaming' }, run);
  assert.equal(result.exists, false);
  assert.equal(commandPath({ APPDATA: 'C:\\Users\\tester\\AppData\\Roaming' }), result.command);
});

test('autostart honors an explicitly configured custom npm prefix', { skip: process.platform !== 'win32' }, () => {
  const prefix = 'D:\\Tools\\synaptex-npm';
  assert.equal(
    commandPath({ APPDATA: 'C:\\Users\\tester\\AppData\\Roaming', SYNAPTEX_NPM_PREFIX: prefix }),
    `${prefix}\\synaptex.cmd`,
  );
});

test('autostart launcher uses a zero-window VBS shell and bypasses the cmd shim', () => {
  const command = 'C:\\Users\\tester\\AppData\\Roaming\\npm\\synaptex.cmd';
  const script = launcherScript(command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.match(script, /CreateObject\("WScript\.Shell"\)/);
  assert.match(script, /shell\.Run """C:\\Program Files\\nodejs\\node\.exe"" ""C:\\Users\\tester\\AppData\\Roaming\\npm\\node_modules\\@synaptex\\cli\\dist\\src\\cli\.js"" serve", 0, False/);
  assert.doesNotMatch(script, /synaptex\.cmd"" serve/);
});

test('autostart launcher preserves an explicitly configured data directory', () => {
  const command = 'C:\\Users\\tester\\AppData\\Roaming\\npm\\synaptex.cmd';
  const script = launcherScript(command, 'C:\\Program Files\\nodejs\\node.exe', 'D:\\Synaptex Data');
  assert.match(script, /Environment\("Process"\)\("SYNAPTEX_HOME"\) = "D:\\Synaptex Data"/);
  assert.throws(() => launcherScript(command, 'node.exe', 'D:\\bad\npath'), /不能包含换行/);
});

test('autostart enable treats an exact existing current-user task as idempotent', { skip: process.platform !== 'win32' }, () => {
  const calls: string[][] = [];
  const run = (args: readonly string[]): string => {
    calls.push([...args]);
    if (args[0] === '/Create') throw new Error('ERROR: Access is denied.');
    return [
      'Status: Ready',
      'Task To Run: C:\\Windows\\System32\\wscript.exe //B //NoLogo "C:\\Users\\tester\\AppData\\Roaming\\Synaptex\\autostart-launcher.vbs"',
      'Scheduled Task State: Enabled',
      'Run As User: tester',
      'Schedule Type: At logon time',
      'Hidden: True',
    ].join('\n');
  };
  const env = {
    APPDATA: 'C:\\Users\\tester\\AppData\\Roaming',
    USERNAME: 'tester',
  };
  const result = enableAutostart(env, run);
  assert.equal(result.exists, true);
  assert.equal(calls[0]?.[0], '/Create');
  assert.equal(calls[1]?.[0], '/Query');
});

