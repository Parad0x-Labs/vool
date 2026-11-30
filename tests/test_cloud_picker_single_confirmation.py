"""Execute the real picker handlers: one server-owned decision per paid selection."""
from __future__ import annotations

import json

import pytest

from core.price_safety_fragment import _GATE_JS
from tests.chat_page_js_harness import DOM, run_node, script


@pytest.mark.parametrize("provider,row_free,server_paid,allow", [
    ("anthropic", False, True, True),
    ("openrouter", False, True, True),
    ("anthropic", False, True, False),
    ("anthropic", True, True, True),  # stale free label cannot bypass the server
    ("openrouter", True, False, True),
])
def test_row_selection_has_one_server_owned_confirmation(provider, row_free, server_paid, allow):
    config = json.dumps(dict(provider=provider, row_free=row_free, server_paid=server_paid, allow=allow))
    result = run_node(DOM + script() + "\nawait new Promise(r=>setImmediate(r));\nconst cfg=" + config + ";\n" + r"""
setDisplayedChat('openclaw:abababababababababab'); setModelValue('vool');
const decisions=[], posts=[];
window.VoolPriceGate={review:async ctx=>{decisions.push(ctx); return cfg.allow;}};
fetch=async (url,opts)=>{
  if (!opts || opts.method!=='POST') return {ok:true,json:async()=>({ok:true})};
  const body=JSON.parse(opts.body); posts.push(body);
  if(cfg.server_paid && !body.confirm_paid)
    return {ok:false,status:409,json:async()=>({code:'paid_model_confirm_required'})};
  return {ok:true,status:200,json:async()=>({ok:true,provider:cfg.provider,model:'demo-model'})};
};
const row=makeCloudRow({provider:cfg.provider,id:'demo-model',name:'Demo',free:cfg.row_free});
await row.__on.click({stopPropagation(){}});
out({decisions,posts,selected:modelValue,acked:paidPinAcked(modelValue)});
""")
    assert result["errors"] == []
    assert result["acked"] == (server_paid and allow)
    assert len(result["decisions"]) == int(server_paid)
    assert "confirm_paid" not in result["posts"][0]
    if server_paid:
        assert result["decisions"][0]["code"] == "paid_model_confirm_required"
    if server_paid and not allow:
        assert len(result["posts"]) == 1
        assert result["selected"] == "vool"
    else:
        assert len(result["posts"]) == (2 if server_paid else 1)
        if server_paid:
            assert result["posts"][1]["confirm_paid"] is True
        assert result["selected"] == ("anthropic:" if provider == "anthropic" else "") + "demo-model"


def test_stale_prices_refresh_before_the_single_confirmation_click():
    result = run_node(DOM + r"""
let releaseRefresh; const requests=[];
fetch=async (url,opts)=>{
  requests.push(url);
  if(opts && opts.method==='POST')
    return {ok:true,status:200,json:async()=>({ok:true})};
  if(url.includes('/acceptances')) return {ok:true,json:async()=>({acceptances:[]})};
  if(url.includes('refresh=1')) return await new Promise(r=>releaseRefresh=r);
  return {ok:true,json:async()=>({provider:'openrouter',age_seconds:1200,models:[{id:'demo',prompt_usd_per_m:1,completion_usd_per_m:2}]})};
};
""" + _GATE_JS + r"""
const decision=window.VoolPriceGate.review({kind:'pin',id:'openrouter:demo',provider:'openrouter'});
await new Promise(r=>setImmediate(r));
const overlay=document.body.children.find(x=>x.id==='vgOverlay');
const actions=overlay.querySelector('#vgActions');
const automatic=Boolean(releaseRefresh), disabledBefore=actions.children[0].disabled;
if(!automatic){out({automatic,disabledBefore});}else{
  releaseRefresh({ok:true,json:async()=>({provider:'openrouter',age_seconds:0,models:[{id:'demo',prompt_usd_per_m:3,completion_usd_per_m:4}]})});
  await new Promise(r=>setImmediate(r));
  const beforeClick=overlay.querySelector('#vgBody').innerHTML;
  const enabledAfter=!actions.children[0].disabled;
  actions.children[0].click();
  out({automatic,disabledBefore,enabledAfter,beforeClick,accepted:await decision,hidden:overlay.hidden,requests});
}
""")
    assert result["automatic"] is True
    assert result["disabledBefore"] is True
    assert result["enabledAfter"] is True
    assert "$3.00" in result["beforeClick"] and "$4.00" in result["beforeClick"]
    assert result["accepted"] == 'conversation' and result["hidden"] is True
    assert sum("refresh=1" in url for url in result["requests"]) == 1


def test_conversation_ack_is_bounded_scoped_and_once_really_is_once():
    result = run_node(DOM + script() + "\nawait new Promise(r=>setImmediate(r));\n" + r"""
const a='openclaw:aaaaaaaaaaaaaaaaaaaa', b='openclaw:bbbbbbbbbbbbbbbbbbbb';
setDisplayedChat(a); setModelValue('anthropic:astra');
acknowledgePaidPin(a,'anthropic:astra','conversation');
consumePaidPinAck(a,'anthropic:astra');
const retained=paidPinAcked('anthropic:astra',a);
const otherChat=paidPinAcked('anthropic:astra',b), otherProvider=paidPinAcked('openrouter:astra',a);
setModelValue('anthropic:other');setModelValue('anthropic:astra');
const afterSwitch=paidPinAcked('anthropic:astra',a);
acknowledgePaidPin(a,'anthropic:astra',true);
const onceBefore=paidPinAcked('anthropic:astra',a);
consumePaidPinAck(a,'anthropic:astra');const onceAfter=paidPinAcked('anthropic:astra',a);
acknowledgePaidPin(a,'anthropic:astra','conversation');
const now=Date.now;Date.now=()=>now()+86400001;  // conversation acks now last 24h
const expired=paidPinAcked('anthropic:astra',a);
out({retained,otherChat,otherProvider,afterSwitch,onceBefore,onceAfter,expired});
""")
    assert result["retained"] and result["onceBefore"]
    assert not any(result[k] for k in ['otherChat','otherProvider','afterSwitch','onceAfter','expired'])


def test_price_toggle_only_repaints_matching_rows_without_catalogue_fetch():
    result = run_node(DOM + script() + "\nawait new Promise(r=>setImmediate(r));\n" + r"""
let paints=0, requests=0;fetch=async()=>{requests++;throw Error('unexpected fetch');};
const toolbar=buildCloudToolbar(()=>paints++);
const label=toolbar.children[toolbar.children.length-1];const checkbox=label.children[0];
checkbox.checked=true;checkbox.__on.change({stopPropagation(){}});
out({paints,requests,showPrices:cloudShowPrices});
""")
    assert result["paints"] == 1 and result["requests"] == 0 and result["showPrices"]


@pytest.mark.parametrize("kind", ["pin", "per-send"])
def test_gate_offers_a_conversation_decision_with_explicit_limits(kind):
    result = run_node(DOM + r"""
// The gate reads two endpoints before it paints (acceptances, catalog prices); both accept
// buttons resolve the same chat-scoped acceptance. Every read succeeds here.
fetch=async (url,opts)=>{
  if(opts && opts.method==='POST')
    return {ok:true,status:200,json:async()=>({ok:true})};
  if(url.includes('/acceptances')) return {ok:true,json:async()=>({acceptances:[]})};
  return {ok:true,json:async()=>({provider:'openrouter',age_seconds:0,
    models:[{id:'demo',prompt_usd_per_m:1,completion_usd_per_m:6}]})};
};
""" + _GATE_JS + "\nconst kind=" + json.dumps(kind) + ";\n" + r"""
const decision=window.VoolPriceGate.review({kind,id:'openrouter:demo',provider:'openrouter'});
await new Promise(r=>setImmediate(r));
const overlay=document.body.children.find(x=>x.id==='vgOverlay');
const actions=overlay.querySelector('#vgActions');
const button=actions.children.find(x=>String(x.className||'').split(' ').includes('vg-conversation'));
const label=button.textContent;
const body=overlay.querySelector('#vgBody').innerHTML;
button.click();out({decision:await decision,body,hidden:overlay.hidden,label});
""")
    assert result["decision"] == "conversation" and result["hidden"]
    assert result["label"] == "Accept price for this chat (24 hours)"
    assert "24 hours" in result["body"] and "spending limits" in result["body"]
    # Price acceptance does not widen the spending limits: a higher price needs a new decision.
    assert "existing spending limits still apply" in result["body"]
    assert "requires a new decision" in result["body"]
    assert "Provider <b>OpenRouter</b>" in result["body"] and "$6.00" in result["body"]


def test_late_acceptance_read_cannot_replace_enabled_confirmation_buttons():
    result = run_node(DOM + r'''
const acceptanceReads=[];
fetch=async (url,opts)=>{
  if(opts && opts.method==='POST')
    return {ok:true,status:200,json:async()=>({ok:true})};
  if(url.includes('/acceptances'))
    return await new Promise(resolve=>acceptanceReads.push(resolve));
  return {ok:true,json:async()=>({provider:'openrouter',age_seconds:0,models:[{id:'demo',prompt_usd_per_m:1,completion_usd_per_m:6}]})};
};
''' + _GATE_JS + r'''
const decision=window.VoolPriceGate.review({kind:'pin',id:'openrouter:demo',provider:'openrouter'});
await new Promise(r=>setImmediate(r));
const overlay=document.body.children.find(x=>x.id==='vgOverlay');
const actions=overlay.querySelector('#vgActions');
const before=actions.children[0].disabled;
acceptanceReads.forEach(resolve=>resolve({ok:true,json:async()=>({acceptances:[]})}));
await new Promise(r=>setImmediate(r));
const button=actions.children[0];
await new Promise(r=>setImmediate(r));
const unchanged=button===actions.children[0], enabled=!button.disabled;
button.click();out({before,unchanged,enabled,decision:await decision});
''')
    assert result['before'] and result['unchanged'] and result['enabled']
    # Both accept buttons resolve the same chat-scoped 'conversation' acceptance; a bare
    # one-turn `true` is not offered by any button.
    assert result['decision'] == 'conversation'


def test_rapid_double_click_on_one_model_row_creates_one_decision():
    result = run_node(DOM + script() + '\nawait new Promise(r=>setImmediate(r));\n' + r'''
setDisplayedChat('openclaw:abababababababababab');setModelValue('vool');
let resolveDecision, decisions=0;const posts=[];
window.VoolPriceGate={review:()=>{decisions++;return new Promise(r=>resolveDecision=r);}};
fetch=async (url,opts)=>{
 if(!opts || opts.method!=='POST')return {ok:true,json:async()=>({})};
 const b=JSON.parse(opts.body);posts.push(b);
 return {ok:!!b.confirm_paid,status:b.confirm_paid?200:409,json:async()=>b.confirm_paid?{ok:true,provider:'anthropic',model:'demo'}:{code:'paid_model_confirm_required'}};
};
const row=makeCloudRow({provider:'anthropic',id:'demo',name:'Demo',free:false});
const event={stopPropagation(){}};
const first=row.__on.click(event), second=row.__on.click(event);
await new Promise(r=>setImmediate(r));const disabled=row.disabled;
resolveDecision(true);await Promise.all([first,second]);
out({decisions,posts:posts.length,disabled,selected:modelValue});
''')
    assert result['decisions']==1 and result['posts']==2 and result['disabled']
    assert result['selected']=='anthropic:demo'


def test_chat_provider_badge_ignores_global_provider_and_stale_response():
    result = run_node(DOM + script() + '\nawait new Promise(r=>setImmediate(r));\n' + r'''
setDisplayedChat('openclaw:abababababababababab');
const pending=[], urls=[];
fetch=async url=>{urls.push(url);return new Promise(resolve=>pending.push(resolve));};
cloudProviderRows=[{id:'plugin-sample-provider',label:'Example service',plugin_id:'sample-provider'}];
setModelValue('plugin-sample-provider:demo');
renderConnections([{id:'cloud',provider:'openrouter',label:'OpenRouter',state:'ok'}]);
const label=()=>cloudPillEl.children.map(n=>n.children.map(c=>c.textContent).join('')).join('');
const initial=label();
setModelValue('openai:demo');
pending[0]({json:async()=>({connections:[{id:'cloud',provider:'plugin-sample-provider',label:'Example service',state:'ok'}]})});
await new Promise(r=>setImmediate(r));
const afterStale=label();
out({initial,afterStale,urls});
''')
    assert result['initial']=='Example service' and result['afterStale']=='OpenAI'
    assert any('provider=plugin-sample-provider' in u for u in result['urls'])
    assert any('provider=openai' in u for u in result['urls'])
