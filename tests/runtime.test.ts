import test from 'node:test';
import assert from 'node:assert/strict';
import { incidentText, listenerCheckText, runtimeHistoryText, runtimeStatusText } from '../src/runtime.ts';

test('核心异常退出不冒充正常停止或自动恢复', () => {
  const status = { running: false, workspaceRevision: 1, settingsRevision: 1, inbounds: 1 };
  assert.match(runtimeStatusText(null), /未连接/);
  assert.match(runtimeStatusText(status), /已停止/);
  assert.match(runtimeStatusText({ ...status, unexpectedExit: true }), /异常退出.*未自动重启/);
  assert.match(runtimeStatusText({ ...status, running: true, version: '26.7.28' }), /运行中 v26.7.28/);
});

test('历史只显示已应用摘要，区分缺失、损坏与空有效配置', () => {
  assert.match(runtimeHistoryText(null), /未读取.*不能恢复/);
  const empty = { revision: 0, available: false, workspaceRevision: 0, settingsRevision: 0, inbounds: 0 };
  assert.match(runtimeHistoryText(empty), /尚无成功应用/);
  assert.equal(runtimeHistoryText({ ...empty, issue: '历史文件已改变，拒绝恢复' }), '历史文件已改变，拒绝恢复');
  const last = { ...empty, version: '26.7.28', workspaceRevision: 3, settingsRevision: 2, appliedAt: '2026-10-18T01:00:00Z' };
  assert.match(runtimeHistoryText(last), /v26.7.28.*入站修订 3／设置修订 2.*无可恢复入站/);
  assert.doesNotMatch(runtimeHistoryText({ ...last, available: true, inbounds: 1 }), /无可恢复/);
  assert.match(runtimeHistoryText({ ...last, appliedAt: 'invalid' }), /时间未知/);
});

test('升级自检区分监听完整、缺失、未知、停用与恢复失败，历史异常不改变当前状态', () => {
  const running = { running: true, workspaceRevision: 3, settingsRevision: 1, inbounds: 2 };
  const status = { ...running, check: { state: 'ready' as const, ready: 2, total: 2 }, lastIncident: { at: '2026-12-20T00:05:00Z', reason: 'Xray 意外退出 · SIGKILL (9)' } };
  assert.match(listenerCheckText(status), /自检通过.*2\/2/);
  assert.match(incidentText(status), /最近异常.*SIGKILL/);
  assert.match(runtimeStatusText(status), /运行中/);
  assert.equal(incidentText(running), '');
  assert.match(listenerCheckText({ ...running, check: { state: 'missing', ready: 1, total: 2, missing: ['UDP/443'] } }), /1\/2.*缺少 UDP\/443/);
  assert.match(listenerCheckText({ ...running, check: { state: 'unknown', ready: 0, total: 2 } }), /未能核实/);
  const stopped = { ...running, running: false };
  assert.match(listenerCheckText({ ...stopped, check: { state: 'failed', ready: 0, total: 0 } }), /未运行/);
  assert.match(listenerCheckText({ ...stopped, check: { state: 'stopped', ready: 0, total: 0 } }), /跳过/);
  assert.match(listenerCheckText({ ...stopped, check: { state: 'empty', ready: 0, total: 0 } }), /没有有效入站/);
});
