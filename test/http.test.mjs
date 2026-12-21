import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createWalkthroughApi} from '../client.mjs';
import {createWalkthroughService} from '../service.mjs';

test('真实 HTTP：详情、截图与三个状态工具携带明确专案，写入 body 包含 batch_id',async t=>{
  const issue={id:8,batch_id:3,page_id:5,seq:1,code:'P01-D01',item:'设计',title:'合成问题',dev_status:'待处理',retest_result:'',evidence:[{id:9,kind:'finding',annotated_path:'9/annotated'}],logs:[]};
  const writes=[],reads=[];
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZ4sAAAAASUVORK5CYII=','base64');
  const server=http.createServer(async(req,res)=>{
    const url=new URL(req.url,'http://127.0.0.1');
    const json=(value,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};
    if(req.headers.authorization!=='Bearer isolated-test-token')return json({error:'Token 已撤销'},401);
    if(req.method==='GET'){
      reads.push(url.pathname+url.search);
      if(url.pathname==='/api/batches/3')return json({id:3,name:'合成专案',pages:[{id:5,no:1,name:'页面'}],issues:[issue]});
      if(['/api/issues/8','/files/9/annotated'].includes(url.pathname)){
        if(url.searchParams.get('batch_id')!=='3')return json({error:'问题不属于指定专案'},409);
        if(url.pathname.startsWith('/api/'))return json(issue);
        res.writeHead(200,{'Content-Type':'image/png'});return res.end(image);
      }
    }
    if(req.method==='POST'&&url.pathname==='/api/issues/8/status'){
      const chunks=[];for await(const chunk of req)chunks.push(chunk);
      const body=JSON.parse(Buffer.concat(chunks).toString());
      // Match the real Worker contract: a query string cannot substitute for body.batch_id.
      if(!Number.isSafeInteger(body.batch_id)||body.batch_id<=0)return json({error:'MCP 请求必须提供 batch_id'},400);
      if(body.batch_id!==issue.batch_id)return json({error:'问题不属于指定专案'},409);
      writes.push(body);
      if(body.dev_status)issue.dev_status=body.dev_status==='已修复待复测'?'待IT确认':body.dev_status;
      return json(issue);
    }
    return json({error:'not found'},404);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
  const baseUrl=`http://127.0.0.1:${server.address().port}`;
  const api=createWalkthroughApi({baseUrl,token:'isolated-test-token'}),service=createWalkthroughService(api);
  assert.equal((await service.getIssue({issue_id:8,batch_id:3})).id,8);
  assert.deepEqual((await service.getIssueEvidence({issue_id:8,batch_id:3})).bytes,new Uint8Array(image));
  assert.equal((await service.startIssue({issue_id:8,batch_id:3})).status,'处理中');
  assert.equal((await service.addIssueNote({issue_id:8,batch_id:3,note:'合成调查说明'})).status,'处理中');
  const fixed=await service.reportIssueFix({issue_id:8,batch_id:3,summary:'合成修正',validation:['isolated check']});
  assert.equal(fixed.status,'待IT确认');assert.match(fixed.next,/IT/);
  assert.equal(writes.length,3);assert.ok(writes.every(body=>body.batch_id===3));
  assert.ok(reads.includes('/files/9/annotated?batch_id=3'));
  await assert.rejects(service.getIssue({issue_id:8,batch_id:4}),e=>e.status===409);
  await assert.rejects(service.startIssue({issue_id:8,batch_id:4}),e=>e.status===409);
  await assert.rejects(api.post('/api/issues/8/status?batch_id=3',{note:'缺 body 专案'}),e=>e.status===400);
  assert.equal(writes.length,3);
  const revoked=createWalkthroughService(createWalkthroughApi({baseUrl,token:'revoked-test-token'}));
  await assert.rejects(revoked.getIssue({issue_id:8,batch_id:3}),e=>e.status===401);
});
