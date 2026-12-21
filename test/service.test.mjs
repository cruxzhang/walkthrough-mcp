import test from 'node:test';
import assert from 'node:assert/strict';
import { createWalkthroughService } from '../service.mjs';
import { createWalkthroughMcpServer } from '../server.mjs';
import { createWalkthroughApi } from '../client.mjs';

function fixtureApi() {
  const calls = [];
  const issue = { id: 8, batch_id: 3, page_id: 5, seq: 2, code: 'P01-D02', title: '按钮间距', description: '间距应为 16px', item: '设计', device_scope: 'both', dev_status: '待处理', retest_result: '', evidence: [{ id: 9, kind: 'finding', annotated_path: '9/annotated', caption: '红框区域' }], logs: [] };
  const parent = { id: 3, name: '官网走查', env: 'staging', pages: [{ id: 5, no: 1, name: '首页', test_url: 'https://example.test', figma_url: 'https://figma.test' }], issues: [issue, { ...issue, id: 10, code: 'P01-F01', title: '已经完成', retest_result: '已修正' }] };
  return {
    calls,
    async get(path) {
      if (path === '/api/batches') return [{ id: 3, name: '官网走查', issue_count: 2, open_count: 1 }];
      if (path === '/api/batches/3') return parent;
      if (path === '/api/issues/8?batch_id=3') return issue;
      throw new Error(`unexpected GET ${path}`);
    },
    async post(path, body) { calls.push({ path, body }); return { ...issue, dev_status: body.dev_status || issue.dev_status }; },
    async file(path) { assert.equal(path, '9/annotated'); return { mimeType: 'image/png', bytes: new Uint8Array([1, 2, 3]) }; },
  };
}

test('MCP 默认只列出未复测通过的问题并补上页面资料', async () => {
  const service = createWalkthroughService(fixtureApi());
  const result = await service.listIssues({ batch_id: 3 });
  assert.equal(result.total, 1);
  assert.equal(result.issues[0].page, 'P01 首页');
  assert.equal(result.issues[0].test_url, 'https://example.test');
  assert.equal(result.issues[0].device_scope, 'both');
});

test('MCP 回报修正时固定更新为待 IT 确认，并记录验证内容', async () => {
  const api = fixtureApi(); const service = createWalkthroughService(api);
  const result = await service.reportIssueFix({ batch_id: 3, issue_id: 8, summary: '改为 16px', validation: ['npm test'], reference: 'abc123' });
  assert.equal(result.status, '待IT确认');
  assert.equal(api.calls[0].body.dev_status, '待IT确认');
  assert.match(result.next, /IT 人员/);
  assert.equal(api.calls[0].body.batch_id, 3);
  assert.equal(result.batch_id, 3);
  assert.equal(result.issue_id, 8);
  assert.match(api.calls[0].body.note, /npm test/);
  assert.match(api.calls[0].body.note, /abc123/);
});

test('MCP 要求补充携带专案、最新版本与部分修正资料', async () => {
  const api = fixtureApi(), service = createWalkthroughService(api);
  await service.requestIssueSupplement({ batch_id: 3, issue_id: 8, reasons: ['figma'], note: '请确认节点', partial_work: '已修间距', validation: ['测试通过'], reference: 'abc123' });
  assert.equal(api.calls[0].path, '/api/issues/8/supplement-request');
  assert.deepEqual(api.calls[0].body, { batch_id: 3, expected_revision: 0, reasons: ['figma'], note: '请确认节点', partial_work: '已修间距', validation: ['测试通过'], reference: 'abc123' });
});

test('MCP 暴露八个约定工具的输入定义', () => {
  const server = createWalkthroughMcpServer(createWalkthroughService(fixtureApi()));
  for (const name of ['list_batches', 'list_issues', 'get_issue', 'get_issue_evidence', 'start_issue', 'add_issue_note', 'request_issue_supplement', 'report_issue_fix']) {
    assert.ok(server.toolInputSchemaJson(name), `${name} missing`);
    if (name !== 'list_batches') assert.ok(server.toolInputSchemaJson(name).required.includes('batch_id'), `${name} must require project`);
  }
});

test('MCP 固定专案后，拒绝其他专案与未指定专案的读取和写入', async () => {
  const api = fixtureApi(), service = createWalkthroughService(api, { batchId: 3 });
  assert.deepEqual((await service.listBatches()).map((b) => b.id), [3]);
  for (const method of ['getIssue', 'getIssueEvidence', 'startIssue', 'addIssueNote', 'requestIssueSupplement', 'reportIssueFix']) {
    await assert.rejects(service[method]({ batch_id: 4, issue_id: 8, note: 'test', summary: 'test' }), /仅绑定专案/);
    await assert.rejects(service[method]({ issue_id: 8, note: 'test', summary: 'test' }), /batch_id/);
  }
  await assert.rejects(service.listIssues({ batch_id: 4 }), /仅绑定专案/);
  assert.equal(api.calls.length, 0);
  assert.throws(() => createWalkthroughService(api, { batchId: NaN }), /正整数/);
});

test('MCP 不根据相同问题编号或网址推测归属，不相符时不发送写入', async () => {
  const api = fixtureApi();
  const get = api.get;
  api.get = async (path) => path.startsWith('/api/issues/') ? { ...await get('/api/issues/8?batch_id=3'), batch_id: 4 } : get(path);
  const service = createWalkthroughService(api);
  for (const method of ['getIssue', 'getIssueEvidence', 'startIssue', 'addIssueNote', 'requestIssueSupplement', 'reportIssueFix']) {
    await assert.rejects(service[method]({ batch_id: 3, issue_id: 8, note: 'test', summary: 'test' }), /不属于指定专案/);
  }
  assert.equal(api.calls.length, 0);
});

test('MCP 生产地址强制 HTTPS，但允许本机 HTTP 开发', () => {
  assert.throws(() => createWalkthroughApi({ baseUrl: 'http://example.com', token: 'test' }), /HTTPS/);
  assert.doesNotThrow(() => createWalkthroughApi({ baseUrl: 'http://127.0.0.1:8787', token: 'test' }));
});
