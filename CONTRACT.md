# 辰运通 Agent 工作台 — Host/Client 契约

## 传输

- JSON-RPC：POST /dsh-cyt-forwarder/api/rpc，body {method, args}；成功返回对象（含 ok:true），失败返回 {ok:false,error}。
- 流式：POST /dsh-cyt-forwarder/api/agent-stream，body {kind, input, roleId, toolId, toolArgs, provider, model, question}；返回 SSE，帧格式：data: <json> + 两个换行。
  - t 取值：attempt（开始）、r（思考片段）、x（正文片段）、step（工作流步骤）、tool（工具结果）、done（完成，d 为完整结果对象）、fail（失败，d 为错误文本）。

## RPC 方法（Host 必须实现）

| method | args | 返回 |
|---|---|---|
| ping | {} | {ok:true,version,backend:{running,port,dataFile}} |
| llmOptions | {} | {ok:true,providers:[{id,name,models:[{id,name}]}],resolved:{provider,model}|null} |
| overview | {} | {ok:true,metrics:{orders,quotes,tasks,jobs,approvals},recent:[...],sources:{backend:boolean},generatedAt} |
| roles | {} | {ok:true,roles:[{id,name,icon,description,steps:[string]}]} |
| tools | {} | {ok:true,tools:[{id,name,description,group,fields:[{key,label,type,required,options?}]}]} |
| toolRun | {id,args} | {ok:true,result}（调用后端白名单 /api/open/v1/*） |
| jobs | {status?} | {ok:true,jobs:[...]}（读后端 data.json 的 agentRuns，不要求登录） |
| jobAction | {id,action} | {ok:true,result}（approve/reject/retry/cancel） |
| artifacts | {roleId?} | {ok:true,items:[{id,roleId,title,createdAt,preview}]} |
| artifactGet | {id} | {ok:true,content} |
| settingsGet | {} | {ok:true,settings:{autoOpen,port,dataFile,themeAccent}} |
| settingsSet | {settings} | {ok:true,settings} |
| memoryList | {} | {ok:true,items:[{id,title,updatedAt}]} |
| memoryGet | {id} | {ok:true,content} |
| memorySet | {id,title,content} | {ok:true} |

## 流式 kind

- ask：question —— 把业务快照作为上下文，调用 Harness 模型回答。
- role：roleId,input —— 按岗位步骤串行调用 Harness 模型，每步发 step，最终 done 返回完整 Markdown 并落盘为 artifact。
- tool：toolId,toolArgs —— 调工具后让模型用自然语言解释结果。

## 模型调用（Host）

const llm = ctx.get('llm')（懒取，不写 inject，保持可降级）。await llm.listProviders()、await llm.listModels(providerId)。
for await (const chunk of llm.stream({provider,model,system,messages:[{role:'user',content:[{type:'text',text}]}],sessionId:'dsh-cyt-forwarder',purpose:'dsh-cyt-forwarder'}))。
chunk.type：reasoning-delta、text-delta/text、finish（reason 可能是 {kind,...}）。temperature/maxTokens 仅在显式给出时透传。

## 界面槽位（Client）

- sidebar.panellist：左侧入口图标，注册 id dsh-cyt-forwarder。
- main：全屏页面，key: dsh-cyt-forwarder。
- sidebar.right.pane.tab 与 sidebar.right.pane.tab.title：右侧页签，key 同为注册 id；同时 ctx.sidebarRightTabs.register({id,kind:'dsh-cyt-forwarder',multiple:false,title,guide})。
- 不打开外部浏览器，不 iframe，不使用 --dsw-alias-* 之外的硬编码颜色（图标/渐变除外）。
