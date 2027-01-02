"""Exercise locally registered MCP commands without sending any AI prompts."""
from pathlib import Path
import json, subprocess, tomllib
home=Path.home()
repo=Path(__file__).resolve().parents[1]
cfg=json.loads((home/'.local/share/qiu-test/config.json').read_text())
trust=json.loads((home/'.gemini/trustedFolders.json').read_text())
for folder in (repo, Path(cfg['project'])):
    if trust.get(str(folder.resolve()))!='TRUST_FOLDER':
        raise SystemExit('Missing Gemini trust for '+str(folder))
for client,file in [('Codex','.codex/config.toml'),('Claude','.claude.json'),('Gemini','.gemini/settings.json')]:
    data=(tomllib.loads if file.endswith('toml') else json.loads)((home/file).read_text())
    entry=data.get('mcpServers',data.get('mcp_servers',{})).get('qiu-test',{})
    if entry.get('command')!=cfg['node'] or entry.get('args')!=[str(repo/'mcp-server/index.ts')] or entry.get('enabled') is False:
        raise SystemExit(client+' QiuTest registration mismatch')
    subprocess.run([cfg['node'],'--input-type=module','-e',"""
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import assert from 'node:assert/strict'
const [,name,command,...args] = process.argv
const client = new Client({name:'QiuTest-config-check',version:'1.0.0'})
try {
  await client.connect(new StdioClientTransport({command,args}))
  const tools = (await client.listTools()).tools
  for (const name of ['start_session','finish_session','run_test','create_snapshot','extend_manual','stop_manual','start_manual_latest','get_current_manual','plan_demo_data','seed_demo_data']) assert(tools.some(t=>t.name===name))
  const manual = await client.callTool({name:'get_current_manual',arguments:{}})
  assert(!manual.isError)
  const {state,storage,phase,reason} = JSON.parse(manual.content[0].text)
  assert(['none','ambiguous','blocked','ready'].includes(state))
  console.log(name,'manual discovery',state,storage ?? '',phase ?? '',reason ?? '')
  const suites = tools.find(t=>t.name==='run_test').inputSchema.properties.suite.enum
  for (const suite of ['native','lan','electron','manual']) assert(suites.includes(suite))
  const result = await client.callTool({name:'list_devices',arguments:{}})
  const {devices} = JSON.parse(result.content[0].text)
  for (const name of ['win-01','mac-01']) assert(devices.find(d=>d.name===name)?.online)
  console.log(name,tools.length,'tools',suites.join(','),'both workers online')
} finally { await client.close() }
""",client,entry['command'],*entry['args']],cwd=repo,timeout=30,check=True)
