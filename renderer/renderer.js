const $ = id => document.getElementById(id);
const status = (t, cls = '') => { $('status').textContent = t; $('status').className = cls; };
const items = new Map();
window.organizer.defaultDir().then(d => { $('dir').value = d; });
$('browse').onclick = async () => { const d = await window.organizer.chooseDir(); if (d) $('dir').value = d; };
$('cancel').onclick = () => window.organizer.cancel();
function setBusy(b) { $('organize').disabled = b; $('cancel').disabled = !b; $('dir').disabled = b; $('browse').disabled = b; }
function showCard(m) {
  const card = $('card'); card.replaceChildren(); card.className = m.type; card.hidden = false;
  const el = (tag, text) => { const e = document.createElement(tag); e.textContent = text; return e; };
  const reply = v => { card.hidden = true; window.organizer.respond(m.id, v); };
  if (m.type === 'question') {
    card.append(el('strong', 'The agent needs your preference'), el('p', m.question));
    for (const o of m.options) { const b = el('button', o); b.onclick = () => reply(o); card.append(b); }
  } else {
    card.append(el('strong', 'Approve moving a confidential file?'), el('pre', m.tool + '\n' + JSON.stringify(m.arguments, null, 2)));
    const y = el('button', 'Allow once'); y.className = 'primary'; y.onclick = () => reply(true);
    const n = el('button', 'Deny'); n.onclick = () => reply(false);
    card.append(y, n);
  }
}
window.organizer.onEvent(m => {
  if (m.type === 'approval' || m.type === 'question') return showCard(m);
  if (m.type === 'done' || m.type === 'error') $('card').hidden = true;
  if (m.type === 'phase') $('phase').textContent = m.text;
  else if (m.type === 'log') status(($('status').textContent ? $('status').textContent + '\n' : '') + m.text);
  else if (m.type === 'text') $('answer').textContent = m.text;
  else if (m.type === 'tool') {
    let li = items.get(m.id);
    if (!li) { li = document.createElement('li'); items.set(m.id, li); $('tools').append(li); li.scrollIntoView(); }
    if (m.name) li.dataset.label = `${m.name}  ${JSON.stringify(m.args)}`;
    li.className = m.state; li.textContent = (m.state === 'done' ? '✓ ' : '… ') + (li.dataset.label ?? 'tool call');
  } else if (m.type === 'done') { status($('status').textContent + '\n' + m.text); $('phase').textContent = 'Finished'; }
  else if (m.type === 'error') { status($('status').textContent + '\n' + m.text, 'error'); $('phase').textContent = 'Stopped'; }
});
$('organize').onclick = async () => {
  status(''); $('tools').replaceChildren(); items.clear(); $('answer').textContent = ''; $('phase').textContent = '';
  let info;
  try { info = await window.organizer.preflight($('dir').value); } catch (e) { return status(e.message, 'error'); }
  if (info.blockers.length) return status('Not safe to organize this folder:\n' + info.blockers.slice(0, 6).join('\n'), 'error');
  if (!confirm(`Flatten ${info.nestedFiles} file(s) from ${info.dirs} subfolder(s) into\n${info.dir}\ndelete the emptied subfolders, then reorganize all ${info.files} files?\n\nThis reshuffles the folder; subfolder structure is not restored.`)) return;
  setBusy(true);
  try { await window.organizer.organize($('dir').value); } finally { setBusy(false); }
};
