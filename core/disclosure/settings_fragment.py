"""Domain-owned privacy settings mounted in the existing Settings page."""
from __future__ import annotations


def render_settings_fragment() -> str:
    return r'''
<style>
.disclosure-settings label{display:flex;gap:10px;align-items:start;margin-block:12px}
.disclosure-settings input[type=checkbox]{margin-top:4px;flex:none}
.disclosure-settings select,.disclosure-settings input[type=text]{font:inherit;max-width:100%;padding:8px;border:1px solid #8888;border-radius:6px;background:var(--panel,#1b1b1b);color:inherit}
.disclosure-settings button{font:inherit;padding:8px 12px;margin:6px 8px 6px 0;border:1px solid #8888;border-radius:7px;cursor:pointer;background:var(--panel,#1b1b1b);color:inherit}
.disclosure-settings button:disabled{opacity:.55;cursor:default}
.disclosure-settings .disclosure-rule{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding-block:8px;border-bottom:1px solid #8884}
.disclosure-settings .disclosure-review{padding:14px;border:1px solid #8888;border-radius:8px;margin-block:12px}
.disclosure-settings [role=status]{min-height:1.4em;overflow-wrap:anywhere}
.disclosure-settings .disclosure-project{padding-block:10px;border-top:1px solid #8884}
.disclosure-settings .disclosure-project-name{font-weight:600}
.disclosure-settings .disclosure-switch-note{margin:0 0 6px 28px;opacity:.85}
.disclosure-settings details.disclosure-advanced{margin-left:28px}
.disclosure-settings details.disclosure-advanced>summary{cursor:pointer;margin-block:6px}
</style>
<script>
(() => {
  const tr=(key,fallback)=>{try{const value=window.VOOLT?.('disclosure.'+key);return value&&value!=='disclosure.'+key?value:fallback;}catch(_){return fallback;}};
  const node=(tag,text)=>{const item=document.createElement(tag);if(text!==undefined)item.textContent=text;return item;};
  async function api(path,value){const response=await fetch('/api/disclosure/'+path,{cache:'no-store',...(value===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)})});const data=await response.json();if(!response.ok)throw new Error(tr('settings_failed','Not saved. Refresh and try again.'));return data;}
  const kinds={folder:()=>tr('folder','Folder'),attachment:()=>tr('attachments','Attachments in this project'),memory:()=>tr('memory','Saved facts in this project'),tool:()=>tr('tools','Tool results')};
  const modes={local:()=>tr('stays_local','Stays on this computer'),ask:()=>tr('ask','Ask each time'),allow:()=>tr('allow','May go to cloud')};
  function picker(values,current){const select=node('select');for(const [value,label] of Object.entries(values)){const option=node('option',label());option.value=value;select.append(option);}select.value=current;return select;}
  async function mount(host){
    if(host.dataset.mounted)return;host.dataset.mounted='1';host.classList.add('disclosure-settings');
    const status=node('p');status.setAttribute('role','status');status.textContent=tr('loading','Loading…');
    const label=node('label'),check=node('input');check.type='checkbox';check.disabled=true;check.id='disclosurePreviewSetting';
    label.append(check,node('span',tr('setting_preview','Show me what leaves before cloud models see my files')));host.append(label);
    host.append(node('p',tr('setting_note',"When this is off, your saved facts and files go to the cloud model you chose without a preview. Project rules set to ask, and private data sent by VOOL's own helper tasks, still need a preview.")));
    // Copies of what was sent are never kept, so there is no switch for them: a box that can never be ticked only misleads.
    const copyNote=node('p',tr('copies_never_kept','VOOL keeps no copy of what was sent. A preview stays open for up to five minutes.'));copyNote.id='disclosureCopiesNote';host.append(copyNote,status);
    const projects=node('div');projects.id='disclosureProjectRules';host.append(node('h3',tr('projects_heading','Projects')),projects);
    try{
      const [settings,data]=await Promise.all([api('settings'),api('projects')]);check.checked=settings.preview_enabled;check.disabled=false;status.textContent='';
      check.onchange=async()=>{const wanted=check.checked;check.disabled=true;try{await api('settings',{preview_enabled:wanted});const saved=await api('settings');if(saved.preview_enabled!==wanted)throw new Error();check.checked=saved.preview_enabled;status.textContent=tr('saved','Saved.');}catch(_){check.checked=!wanted;status.textContent=tr('settings_failed','Not saved. Refresh and try again.');}finally{check.disabled=false;}};
      // The Extra privacy switch on the same page writes this setting too: follow it at once.
      document.addEventListener('vool:boundary-changed',async()=>{if(!check.isConnected||check.disabled)return;try{check.checked=(await api('settings')).preview_enabled;}catch(_){}});
      if(!data.projects.length)projects.append(node('p',tr('no_projects','Create a project to choose which folders cloud models may see.')));
      for(const project of data.projects)mountProject(projects,project);
    }catch(_){status.textContent=tr('settings_unreadable','Privacy settings could not be read. Nothing changed.');}
  }
  /* What cloud models may do with this project's attachments. With rules of its own, the rules decide (a rule for
     attachments, else they stay). Without, the project's own choice: on until the owner turns it off
     (core.disclosure.rules.read_rules). */
  function attachmentMode(rules,chosen){const rule=rules.find(item=>item.kind==='attachment'&&item.source==='*');return rule?rule.mode:(rules.length?'local':(chosen==='local'?'local':'allow'));}
  function mountProject(host,project){
    const section=node('div');section.className='disclosure-project';section.dataset.disclosureProject=project.project_id;host.append(section);
    const rows=node('div'),review=node('div'),status=node('p');status.setAttribute('role','status');let rules=project.rules.map(rule=>({...rule})),saved=project.rules.map(rule=>({...rule})),chosen=project.attachments,proposal=null;
    /* One plain switch per project. It writes through the same propose and confirm doors as the rules below;
       the owner's own press is the confirmation. */
    section.append(node('div',project.name));section.lastChild.className='disclosure-project-name';
    const switchLine=node('label'),attach=node('input');attach.type='checkbox';attach.className='disclosure-attachments-switch';
    switchLine.append(attach,node('span',tr('attachments_switch','Let cloud models see files attached in this project')));
    const note=node('p');note.className='disclosure-switch-note';section.append(switchLine,note);
    function drawSwitch(){const mode=attachmentMode(saved,chosen);attach.checked=mode!=='local';
      const others=saved.filter(rule=>rule.kind!=='attachment');
      /* Only rules under Advanced keep more than attachments here; the switch alone keeps only them. */
      note.textContent=mode==='ask'?tr('attachments_ask_note','VOOL asks each time before an attachment goes to a cloud model.')
        :mode!=='local'||!saved.length?'':!others.some(rule=>rule.kind==='memory'||rule.kind==='tool')?tr('attachments_off_also','While this is off, saved facts and tool results in this project also stay on this computer.')
        :tr('attachments_off_unmatched','While this is off, sources without their own rule under Advanced also stay on this computer.');note.hidden=!note.textContent;}
    async function reread(){const data=await api('projects');const fresh=data.projects.find(item=>item.project_id===project.project_id);if(!fresh)throw new Error();
      saved=fresh.rules.map(rule=>({...rule}));rules=fresh.rules.map(rule=>({...rule}));chosen=fresh.attachments;invalidate();draw();drawSwitch();return fresh;}
    attach.onchange=async()=>{const wanted=attach.checked;attach.disabled=true;status.textContent='';
      try{
        const rest=saved.filter(rule=>!(rule.kind==='attachment'&&rule.source==='*'));
        if(rest.length||saved.length){
          /* With rules of its own the project's attachments follow a rule: written through the same propose and
             confirm doors as the rules below; the owner's own press is the confirmation. */
          const next=wanted?(rest.length?[...rest,{kind:'attachment',source:'*',mode:'allow'}]:[]):[...rest,{kind:'attachment',source:'*',mode:'local'}];
          const proposed=await api('rules/propose',{project_id:project.project_id,rules:next});await api('rules/confirm',{id:proposed.id,sha256:proposed.sha256});
        }
        await api('attachments',{project_id:project.project_id,allow:wanted});
        const fresh=await reread();if((attachmentMode(fresh.rules,fresh.attachments)!=='local')!==wanted)throw new Error();
        status.textContent=tr('saved','Saved.');
      }catch(_){status.textContent=tr('settings_failed','Not saved. Refresh and try again.');drawSwitch();}finally{attach.disabled=false;}};
    const invalidate=()=>{proposal=null;review.replaceChildren();};
    function draw(){rows.replaceChildren();for(const rule of rules){const row=node('div');row.className='disclosure-rule';
      const source=rule.kind==='folder'?rule.source:rule.kind==='attachment'&&rule.source!=='*'?tr('selected_attachment','Selected attachment'):(kinds[rule.kind]?.()||tr('source','Source'));
      row.append(node('span',(kinds[rule.kind]?.()||tr('source','Source'))+' · '+source));
      const mode=picker(modes,rule.mode);mode.setAttribute('aria-label',tr('cloud_rule','Cloud rule'));mode.onchange=()=>{rule.mode=mode.value;invalidate();};row.append(mode);
      const remove=node('button',tr('remove','Remove'));remove.type='button';remove.onclick=()=>{rules=rules.filter(item=>item!==rule);invalidate();draw();};row.append(remove);rows.append(row);}}
    const add=node('div');add.className='disclosure-rule';
    const kind=picker({folder:kinds.folder,attachment:kinds.attachment,memory:kinds.memory},'folder');kind.setAttribute('aria-label',tr('source','Source'));
    const path=node('input');path.type='text';path.placeholder=tr('folder_example','Folder inside this project, such as public-specs');path.setAttribute('aria-label',tr('folder','Folder'));
    kind.onchange=()=>{path.hidden=kind.value!=='folder';invalidate();};
    const mode=picker(modes,'local');mode.setAttribute('aria-label',tr('cloud_rule','Cloud rule'));
    const addButton=node('button',tr('add_rule','Add rule'));addButton.type='button';addButton.onclick=()=>{
      const source=kind.value==='folder'?path.value.trim():'*';if(!source){status.textContent=tr('choose_folder','Choose a folder inside this project.');return;}
      if(rules.some(rule=>rule.kind===kind.value&&rule.source===source)){status.textContent=tr('duplicate_rule','That source already has a rule. Change the existing rule.');return;}
      rules.push({kind:kind.value,source,mode:mode.value});invalidate();draw();status.textContent=tr('review_needed','Review and confirm to apply these changes.');};
    add.append(kind,path,mode,addButton);
    const save=node('button',tr('review_rules','Review changes'));save.type='button';
    save.onclick=async()=>{save.disabled=true;try{proposal=await api('rules/propose',{project_id:project.project_id,rules});review.replaceChildren();review.className='disclosure-review';review.append(node('h4',tr('confirm_rules','Confirm these cloud rules')));
      for(const rule of proposal.rules)review.append(node('p',(kinds[rule.kind]?.()||tr('source','Source'))+' · '+(rule.kind==='folder'?rule.source:rule.source==='*'?tr('all_sources','All of this kind'):tr('selected_attachment','Selected attachment'))+' · '+modes[rule.mode]()));
      if(!proposal.rules.length)review.append(node('p',tr('default_rules','No project rules. Normal disclosure previews still apply.')));
      const confirm=node('button',tr('confirm','Confirm'));confirm.type='button';confirm.onclick=async()=>{if(!proposal)return;confirm.disabled=true;try{await api('rules/confirm',{id:proposal.id,sha256:proposal.sha256});const data=await api('projects');const fresh=data.projects.find(item=>item.project_id===project.project_id);if(!fresh||JSON.stringify(fresh.rules)!==JSON.stringify(proposal.rules))throw new Error();saved=fresh.rules.map(rule=>({...rule}));rules=fresh.rules.map(rule=>({...rule}));chosen=fresh.attachments;invalidate();draw();drawSwitch();status.textContent=tr('rules_saved','Project rules saved.');}catch(_){status.textContent=tr('settings_failed','Not saved. Refresh and try again.');confirm.disabled=false;}};
      const cancel=node('button',tr('cancel_changes','Cancel changes'));cancel.type='button';cancel.onclick=()=>{invalidate();status.textContent=tr('not_applied','Changes were not applied.');};review.append(confirm,cancel);status.textContent=tr('review_needed','Review and confirm to apply these changes.');
    }catch(_){status.textContent=tr('choose_folder','Choose a folder inside this project.');}finally{save.disabled=false;}};
    const advanced=node('details');advanced.className='disclosure-advanced';advanced.append(node('summary',tr('advanced_rules','Advanced: rules for folders, saved facts and tool results')));
    advanced.append(node('p',tr('unknown_sources','When a project has rules, sources without a matching rule stay on this computer.')),rows,add,save,review);
    section.append(advanced,status);draw();drawSwitch();
  }
  window.VoolDisclosureSettings=Object.freeze({mount});
  document.querySelectorAll('[data-disclosure-settings]').forEach(mount);
})();
</script>'''
