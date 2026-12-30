/**
 * VOOL Spark — Desktop Gift Code Redemption UI Controller (`<= 400` LOC, Strict CSP)
 *
 * Pure `document.createElement` DOM construction (`0` `innerHTML`, `0` inline `style=""`, `0` lines added to `index.html`).
 * TRADEMARK RULE: Always use compound sub-brands `VOOL Mind` and `VOOL Spark` (never bare "Spark").
 */

function extractCleanGiftInput(raw) {
  let s = String(raw || '').trim();
  const idx = s.indexOf('gift=');
  if (idx >= 0) {
    try { s = decodeURIComponent(s.slice(idx + 5).split('&')[0] || ''); } catch {}
  }
  return s.trim();
}

export function mountVoolSparkGiftUi({ api, onActivated, setSparkStatusMsg }) {
  const dlg = document.getElementById('cloud-pass-dialog');
  if (!dlg || document.getElementById('cp-gift-redeem-box')) return;

  const toggleAuthBtn = document.getElementById('cp-account-toggle-btn');
  const headRow = toggleAuthBtn?.parentElement;
  const giftToggleBtn = document.createElement('button');
  giftToggleBtn.id = 'cp-gift-toggle-btn';
  giftToggleBtn.type = 'button';
  giftToggleBtn.className = 'btn-sm';
  giftToggleBtn.textContent = 'Redeem Gift';
  if (headRow && toggleAuthBtn) {
    headRow.insertBefore(giftToggleBtn, toggleAuthBtn);
  }

  const section = document.createElement('section');
  section.id = 'cp-gift-redeem-box';
  section.className = 'cp-auth-box hidden';
  section.setAttribute('aria-labelledby', 'cp-gift-heading');

  const topRow = document.createElement('div');
  topRow.className = 'cp-row-between';
  const heading = document.createElement('h2');
  heading.id = 'cp-gift-heading';
  heading.textContent = 'Redeem VOOL Spark Gift Card';
  const sub = document.createElement('span');
  sub.className = 'field-help';
  sub.textContent = 'Never-expiring VOOL Spark credits · Stacks on any account or unlocks a new pass';
  topRow.append(heading, sub);

  const inputRow = document.createElement('div');
  inputRow.className = 'cp-pay-row';
  const codeInput = document.createElement('input');
  codeInput.id = 'cp-gift-code-input';
  codeInput.type = 'text';
  codeInput.className = 'text-input mono';
  codeInput.placeholder = 'VOOL-GIFT-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX';
  codeInput.autocomplete = 'off';
  codeInput.spellcheck = false;
  codeInput.setAttribute('aria-label', 'VOOL Spark Gift Code');

  const previewBtn = document.createElement('button');
  previewBtn.id = 'cp-gift-preview-btn';
  previewBtn.type = 'button';
  previewBtn.className = 'btn-sm';
  previewBtn.textContent = 'Check Code';

  const redeemBtn = document.createElement('button');
  redeemBtn.id = 'cp-gift-redeem-btn';
  redeemBtn.type = 'button';
  redeemBtn.className = 'btn-primary-sm';
  redeemBtn.textContent = 'Redeem VOOL Spark';
  inputRow.append(codeInput, previewBtn, redeemBtn);

  const consentRow = document.createElement('label');
  consentRow.className = 'field-help';
  consentRow.htmlFor = 'cp-gift-consent-check';
  const consentCheck = document.createElement('input');
  consentCheck.id = 'cp-gift-consent-check';
  consentCheck.type = 'checkbox';
  const consentText = document.createElement('span');
  consentText.textContent = ' I accept the VOOL Spark Terms & Refund Policy (one-time redemption into non-transferable VOOL Spark compute credits). ';
  const buyGiftLink = document.createElement('a');
  buyGiftLink.href = 'https://vool.dev/spark#buy-gift';
  buyGiftLink.target = '_blank';
  buyGiftLink.rel = 'noopener noreferrer';
  buyGiftLink.textContent = 'Buy a Gift Card ↗';
  consentRow.append(consentCheck, consentText, buyGiftLink);

  const statusLine = document.createElement('p');
  statusLine.id = 'cp-gift-status';
  statusLine.className = 'field-help';
  statusLine.setAttribute('role', 'status');
  statusLine.setAttribute('aria-live', 'polite');

  section.append(topRow, inputRow, consentRow, statusLine);

  const anchor = document.getElementById('cp-email-auth-box');
  if (anchor && anchor.parentElement) {
    anchor.parentElement.insertBefore(section, anchor.nextSibling);
  } else {
    dlg.querySelector('.cp-dialog-body')?.prepend(section);
  }

  const checkoutBox = dlg.querySelector('.cp-checkout-box');
  if (checkoutBox && !document.getElementById('cp-buy-gift-web-link')) {
    const giftFooter = document.createElement('p');
    giftFooter.className = 'cp-web-note';
    const buyAnchor = document.createElement('a');
    buyAnchor.id = 'cp-buy-gift-web-link';
    buyAnchor.href = 'https://vool.dev/spark#buy-gift';
    buyAnchor.target = '_blank';
    buyAnchor.rel = 'noopener noreferrer';
    buyAnchor.textContent = 'Gifting someone? Buy a preloaded VOOL Spark Gift Card (USDC) ↗';
    giftFooter.appendChild(buyAnchor);
    checkoutBox.appendChild(giftFooter);
  }

  giftToggleBtn.addEventListener('click', () => {
    section.classList.toggle('hidden');
    if (!section.classList.contains('hidden')) codeInput.focus();
  });

  previewBtn.addEventListener('click', async () => {
    const clean = extractCleanGiftInput(codeInput.value);
    if (!clean) {
      statusLine.textContent = 'Paste a VOOL-GIFT-… code or gift link first.';
      codeInput.focus();
      return;
    }
    codeInput.value = clean;
    statusLine.textContent = 'Checking VOOL Spark gift code…';
    previewBtn.disabled = true;
    try {
      const r = await api('/api/vool-cloud/gift/preview', {
        method: 'POST',
        body: JSON.stringify({ gift_code: clean }),
      });
      const unitsFmt = Number(r.spark_units || 0).toLocaleString('en-US');
      statusLine.textContent = `✓ Valid ${r.pack_name || 'VOOL Spark Gift Card'} · +${unitsFmt} VOOL Spark (never expires). Tick Terms above and click Redeem VOOL Spark.`;
    } catch (err) {
      statusLine.textContent = `✗ ${err.message}`;
    } finally {
      previewBtn.disabled = false;
    }
  });

  redeemBtn.addEventListener('click', async () => {
    const clean = extractCleanGiftInput(codeInput.value);
    if (!clean) {
      statusLine.textContent = 'Paste a VOOL-GIFT-… code or gift link first.';
      codeInput.focus();
      return;
    }
    if (!consentCheck.checked) {
      statusLine.textContent = 'Please tick the VOOL Spark Terms confirmation checkbox first.';
      consentCheck.focus();
      return;
    }
    codeInput.value = clean;
    statusLine.textContent = 'Redeeming VOOL Spark gift code…';
    redeemBtn.disabled = true;
    try {
      const r = await api('/api/vool-cloud/gift/redeem', {
        method: 'POST',
        body: JSON.stringify({ gift_code: clean, consent_accepted: true, terms_version: '2026-12-29' }),
      });
      codeInput.value = '';
      consentCheck.checked = false;
      if (typeof onActivated === 'function') {
        await onActivated(r);
      }
      const unitsFmt = Number(r.spark_units_added || 0).toLocaleString('en-US');
      const backupHint = r.created_new_pass ? ' (Saved securely on this device — click Sign In anytime to link email backup.)' : '';
      const msg = `✓ Redeemed +${unitsFmt} VOOL Spark (never expires)!${backupHint}`;
      statusLine.textContent = msg;
      if (typeof setSparkStatusMsg === 'function') setSparkStatusMsg(msg);
    } catch (err) {
      statusLine.textContent = `✗ ${err.message}`;
    } finally {
      redeemBtn.disabled = false;
    }
  });
}
