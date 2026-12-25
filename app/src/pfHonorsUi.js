import { kvGet, kvSet } from './db.js';
import { pfAccountCode, pfCertificate, pfPassDate } from './propFirmStats.js';
import { getExam } from './propFirmStore.js';
import { t as tr, getLocale } from './i18n.js';

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const signedDollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', signDisplay: 'exceptZero' });
const percent = () => new Intl.NumberFormat(getLocale(), { style: 'percent', maximumFractionDigits: 1 });
const defaultName = () => tr('pfHonors.localTrader');
const nameKey = id => `pf:certificate:name:${id}`;

function makeCertificate(details) {
  const paper = document.createElement('article');
  paper.className = 'pf-certificate';
  paper.innerHTML = `
    <header class="pf-certificate-head">
      <div><strong>TraderTrain</strong><span>${tr('pfHonors.certSub')}</span></div>
      <div><span>${tr('pfHonors.certSerial')}</span><b data-cert="serial"></b></div>
    </header>
    <div class="pf-certificate-title">
      <p>PROP FIRM EVALUATION</p><h3>${tr('pfHonors.certTitle')}</h3>
      <strong data-cert="name"></strong><p>${tr('pfHonors.certBody')}</p>
    </div>
    <dl class="pf-certificate-stats">
      <div><dt>${tr('pfHonors.netPnl')}</dt><dd data-cert="pnl"></dd></div>
      <div><dt>${tr('pfHonors.finalBalance')}</dt><dd data-cert="balance"></dd></div>
      <div><dt>${tr('pfHonors.tradingDays')}</dt><dd data-cert="days"></dd></div>
      <div><dt>${tr('pfHonors.bestDayShare')}</dt><dd data-cert="share"></dd></div>
    </dl>
    <footer class="pf-certificate-foot">
      <div><span>${tr('pfHonors.account')}</span><b data-cert="account"></b></div>
      <div><span data-cert="dateLabel"></span><time data-cert="date"></time></div>
      <strong class="pf-certificate-seal">${tr('pfHonors.passed')}</strong>
    </footer>`;
  const values = {
    serial: details.serial, name: defaultName(), account: details.accountCode,
    pnl: signedDollars.format(details.realized), balance: dollars.format(details.balance), days: tr('pfHonors.days', { n: details.tradingDays }),
    share: details.bestDayShare == null ? '—' : percent().format(details.bestDayShare),
    date: details.date, dateLabel: details.dateLabel
  };
  for (const [key, value] of Object.entries(values)) paper.querySelector(`[data-cert="${key}"]`).textContent = value;
  paper.querySelector('time').dateTime = details.date;
  return paper;
}

function printCertificate(paper) {
  if (document.getElementById('pfCertificatePrint')) return;
  const sheet = document.createElement('div');
  sheet.id = 'pfCertificatePrint';
  sheet.append(paper.cloneNode(true));
  document.body.append(sheet);
  document.body.classList.add('pf-certificate-print');
  const clean = () => {
    document.body.classList.remove('pf-certificate-print');
    sheet.remove();
    window.removeEventListener('afterprint', clean);
  };
  window.addEventListener('afterprint', clean, { once: true });
  try { window.print(); } catch (error) { clean(); throw error; }
}

export function mountPfHonors(section) {
  section.innerHTML = `
    <header class="db-pf-honors-head"><h2 id="dbPfHonorsTitle">${tr('pfHonors.honorsTitle')}</h2><span data-honor="count"></span></header>
    <ul class="db-pf-honors-list" data-honor="list"></ul>
    <dialog class="db-new-dialog db-pf-dialog pf-certificate-dialog" aria-labelledby="dbPfCertificateTitle" data-honor="dialog">
      <header class="db-new-head"><h2 id="dbPfCertificateTitle">${tr('pfHonors.dialogTitle')}</h2>
        <button class="db-new-close" type="button" aria-label="${tr('common.close')}" data-honor="close" autofocus>×</button></header>
      <div class="db-pf-dialog-body">
        <div data-honor="preview"></div>
        <div class="db-new-fields pf-certificate-edit"><label>${tr('pfHonors.certName')}
          <input maxlength="40" placeholder="${defaultName()}" data-honor="name"></label>
          <p class="db-new-error" role="status" data-honor="status"></p></div>
      </div>
      <footer class="db-new-actions"><button class="db-pf-primary" type="button" data-honor="print">${tr('pfHonors.print')}</button></footer>
    </dialog>`;
  const select = key => section.querySelector(`[data-honor="${key}"]`);
  const dialog = select('dialog'), preview = select('preview'), name = select('name');
  const print = select('print'), status = select('status'), list = select('list');
  let current = null;
  let linkedId = new URLSearchParams(location.search).get('certificate');

  function fillName() {
    current.paper.querySelector('[data-cert="name"]').textContent = name.value.trim() || defaultName();
  }

  async function saveName() {
    const entry = current;
    if (!entry || name.disabled || entry.name === name.value.trim()) return;
    const previous = entry.name;
    const value = name.value.trim();
    entry.name = value;
    try {
      await kvSet(nameKey(entry.id), value);
    } catch {
      if (current === entry && entry.name === value) {
        entry.name = previous;
        status.textContent = tr('pfHonors.saveFailed');
      }
    }
  }

  async function openCertificate(record) {
    if (dialog.open) return;
    if (record?.summary) {
      try { record = await getExam(record.id); } catch { record = null; }
      if (!record || dialog.open) return;
    }
    const details = pfCertificate(record);
    if (!details) return;
    const entry = { id: details.id, paper: makeCertificate(details), name: '' };
    current = entry;
    preview.replaceChildren(entry.paper);
    name.value = '';
    name.disabled = print.disabled = true;
    status.textContent = '';
    dialog.showModal();
    try {
      const saved = await kvGet(nameKey(entry.id));
      if (current !== entry) return;
      entry.name = typeof saved === 'string' ? saved.slice(0, name.maxLength) : '';
      name.value = entry.name;
      fillName();
    } catch {
      if (current === entry) status.textContent = tr('pfHonors.readFailed');
    } finally {
      if (current === entry) name.disabled = print.disabled = false;
    }
  }

  name.addEventListener('input', () => { status.textContent = ''; fillName(); });
  name.addEventListener('change', saveName);
  select('close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    saveName();
    current = null;
  });
  print.addEventListener('click', () => {
    saveName();
    try { printCertificate(current.paper); } catch { status.textContent = tr('pfHonors.printFailed'); }
  });

  return {
    render(records) {
      const passed = records.filter(record => record.account.exam.status === 'passed');
      section.hidden = passed.length === 0;
      select('count').textContent = tr('pfHonors.certCount', { n: passed.length });
      list.replaceChildren(...passed.map(record => {
        const item = document.createElement('li');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'db-pf-honor';
        button.innerHTML = `<span class="db-pf-honor-art"><span>TraderTrain</span><strong>${tr('pfHonors.certTitle')}</strong></span>
          <span class="db-pf-honor-meta"><b></b><time></time></span>`;
        const code = pfAccountCode(record.id);
        const { date, dateLabel } = pfPassDate(record);
        button.querySelector('b').textContent = code;
        const time = button.querySelector('time');
        time.dateTime = time.textContent = date;
        time.title = dateLabel;
        button.setAttribute('aria-label', tr('pfHonors.viewAria', { code, dateLabel, date }));
        button.addEventListener('click', () => openCertificate(record));
        item.append(button);
        return item;
      }));
      const linked = linkedId && passed.find(record => record.id === linkedId);
      linkedId = null;
      if (linked) openCertificate(linked);
    }
  };
}
