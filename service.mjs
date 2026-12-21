const pageLabel = (page) => `P${String(page.no).padStart(2, '0')} ${page.name}`;
const issueLabel = (issue) => `${issue.code || `#${issue.id}`} ${issue.title}`;

function publicIssue(issue, pages = []) {
  const page = pages.find((row) => row.id === issue.page_id);
  return {
    id: issue.id,
    batch_id: issue.batch_id,
    code: issue.code,
    sequence: issue.seq,
    title: issue.title,
    description: issue.description || '',
    item: issue.item,
    sub_dimension: issue.sub_dim || '',
    device_scope: issue.device_scope || 'desktop',
    platform: issue.platform || '',
    page_id: issue.page_id,
    page: page ? pageLabel(page) : '',
    test_url: page?.test_url || '',
    figma_url: issue.figma_node_url || page?.figma_url || '',
    status: issue.dev_status,
    it_review_required: !!issue.it_review_required,
    retest_result: issue.retest_result || '未复测',
    evidence_count: Number(issue.evidence_count || issue.evidence?.filter((row) => row.kind === 'finding').length || 0),
    updated_at: issue.updated_at,
    review_revision: Number(issue.review_revision || 0),
    supplement: issue.supplement || { waiting: issue.dev_status === '待补充', request: JSON.parse(issue.supplement_request || 'null') },
  };
}

export function createWalkthroughService(api, { batchId } = {}) {
  const pinnedBatch = batchId === undefined ? undefined : positiveId(batchId, 'WALKTHROUGH_DESK_BATCH_ID');
  function project(value) {
    const id = positiveId(value, 'batch_id');
    if (pinnedBatch !== undefined && id !== pinnedBatch) throw new Error(`此 MCP 仅绑定专案 ${pinnedBatch}，不能操作专案 ${id}`);
    return id;
  }
  async function batch(batchId) {
    const id = project(batchId);
    const parent = await api.get(`/api/batches/${id}`);
    if (parent.id !== id) throw new Error('走查台回传的专案与请求不符，已停止操作');
    return parent;
  }

  async function issueContext(batchId, issueId) {
    const id = project(batchId);
    const issue = await api.get(`/api/issues/${positiveId(issueId, 'issue_id')}?batch_id=${id}`);
    if (issue.id !== issueId || issue.batch_id !== id) throw new Error('问题不属于指定专案，已停止操作');
    const parent = await batch(id);
    return { issue, batch: parent, pages: parent.pages || [] };
  }

  async function updateIssue(batchId, issueId, body) {
    const id = project(batchId);
    // No shared "current project": every mutation carries its own project identity.
    const { issue } = await issueContext(id, issueId);
    const updated = await api.post(`/api/issues/${issue.id}/status`, { ...body, batch_id: id });
    if (updated.id !== issue.id || updated.batch_id !== id) throw new Error('走查台回传的问题与指定专案不符');
    return { ok: true, batch_id: id, issue_id: updated.id, issue: issueLabel(updated), status: updated.dev_status };
  }

  return {
    async listBatches() {
      const rows = await api.get('/api/batches');
      return rows.filter((row) => pinnedBatch === undefined || row.id === pinnedBatch).map((row) => ({
        id: row.id, name: row.name, environment: row.env || '', base_url: row.base_url || '',
        pages: Number(row.page_count || 0), issues: Number(row.issue_count || 0), open_issues: Number(row.open_count || 0),
        updated_at: row.updated_at,
      }));
    },

    async listIssues({ batch_id, status = 'open', page_id, item, search, limit = 50 }) {
      const parent = await batch(batch_id);
      const query = String(search || '').trim().toLowerCase();
      const issues = (parent.issues || []).filter((issue) => {
        if (issue.batch_id !== parent.id) throw new Error('走查台的问题专案资料不一致，已停止读取');
        if (status === 'open' && (issue.retest_result === '已修正' || issue.dev_status === '待补充')) return false;
        if (!['open', 'all'].includes(status) && issue.dev_status !== status) return false;
        if (page_id && issue.page_id !== page_id) return false;
        if (item && issue.item !== item) return false;
        if (query && !`${issue.code} ${issue.title} ${issue.description || ''}`.toLowerCase().includes(query)) return false;
        return true;
      });
      return {
        batch: { id: parent.id, name: parent.name },
        total: issues.length,
        issues: issues.slice(0, Math.min(100, Math.max(1, limit))).map((issue) => publicIssue(issue, parent.pages)),
      };
    },

    async getIssue({ batch_id, issue_id }) {
      const context = await issueContext(batch_id, issue_id);
      const detail = publicIssue(context.issue, context.pages);
      return {
        ...detail,
        closure: context.issue.closure || null,
        review: context.issue.review || null,
        batch: { id: context.batch.id, name: context.batch.name, environment: context.batch.env || '', base_url: context.batch.base_url || '' },
        evidence: (context.issue.evidence || []).filter((row) => row.kind === 'finding').map((row) => ({
          id: row.id, caption: row.caption || '', annotated_path: row.annotated_path, width: row.width, height: row.height,
        })),
        history: (context.issue.logs || []).map((row) => ({
          field: row.field, from: row.from_value, to: row.to_value, note: row.note || '', operator: row.operator || '',
          operator_user_id: row.operator_user_id || null, operator_token_id: row.operator_token_id || null,
          operator_email: row.operator_email || '', created_at: row.created_at,
        })),
      };
    },

    async getIssueEvidence({ batch_id, issue_id, evidence_id }) {
      const context = await issueContext(batch_id, issue_id);
      const findings = (context.issue.evidence || []).filter((row) => row.kind === 'finding');
      const evidence = evidence_id ? findings.find((row) => row.id === evidence_id) : findings[0];
      if (!evidence) throw new Error(evidence_id ? '找不到这个问题的指定截图' : '这个问题没有走查截图');
      const image = await api.file(evidence.annotated_path || evidence.original_path, { batchId: context.batch.id });
      return {
        issue: publicIssue(context.issue, context.pages), evidence: { id: evidence.id, caption: evidence.caption || '' }, ...image,
      };
    },

    async startIssue({ batch_id, issue_id, note = '' }) {
      return updateIssue(batch_id, issue_id, {
        dev_status: '处理中', note: String(note || '').trim().slice(0, 2000), operator: '技术端 AI',
      });
    },

    async requestIssueSupplement({ batch_id, issue_id, reasons, note, partial_work = '', validation = [], reference = '' }) {
      const { issue } = await issueContext(batch_id, issue_id);
      const updated = await api.post(`/api/issues/${issue.id}/supplement-request`, {
        batch_id: project(batch_id), expected_revision: Number(issue.review_revision || 0), reasons, note, partial_work, validation, reference,
      });
      if (updated.id !== issue.id || updated.batch_id !== batch_id) throw new Error('走查台回传的问题与指定专案不符');
      return { ok: true, batch_id, issue_id, status: updated.dev_status,
        next: '等待设计人员补充并交回 IT；先处理其他问题，不要反复修正此问题或代替人员完成补充' };
    },

    async addIssueNote({ batch_id, issue_id, note }) {
      const result = await updateIssue(batch_id, issue_id, {
        note: String(note).trim().slice(0, 4000), operator: '技术端 AI',
      });
      return { ...result, note_recorded: true };
    },

    async reportIssueFix({ batch_id, issue_id, summary, validation = [], reference = '' }) {
      const checks = Array.isArray(validation) ? validation : [validation];
      const lines = [`修正说明：${String(summary).trim()}`];
      if (checks.filter(Boolean).length) lines.push(`验证：${checks.filter(Boolean).map(String).join('；')}`);
      if (String(reference || '').trim()) lines.push(`参考：${String(reference).trim()}`);
      const result = await updateIssue(batch_id, issue_id, {
        dev_status: '待IT确认', note: lines.join('\n').slice(0, 4000), operator: '技术端 AI',
      });
      return { ...result, next: '请 IT 人员在走查台确认 AI 修正；确认后交付复测，管理者或编辑者可直接复测关闭，无需提报者或超级管理员再次审核' };
    },
  };
}

function positiveId(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} 必须是正整数；请明确指定本次操作的专案与问题`);
  return value;
}
