/* Pricing page: reveal the Upgrade buttons when Stripe billing is configured
 * and route them through the checkout endpoint (CSRF from the page). */

(function () {
    'use strict';

    var root = document.querySelector('[data-pricing]');
    if (!root) return;
    var csrf = root.getAttribute('data-csrf') || '';
    var billing = root.getAttribute('data-billing') === '1';
    var status = document.getElementById('pricing-status');

    if (billing) {
        document.querySelectorAll('.pricing-upgrade').forEach(function (btn) { btn.hidden = false; });
    }

    function showStatus(message, ok) {
        if (!status) return;
        status.hidden = false;
        status.textContent = message;
        status.className = 'pricing-note ' + (ok ? 'pricing-ok' : 'pricing-err');
        window.setTimeout(function () { status.hidden = true; }, 7000);
    }

    document.querySelectorAll('.pricing-upgrade').forEach(function (btn) {
        btn.addEventListener('click', function () {
            btn.disabled = true;
            fetch('/api/billing/checkout', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
                body: JSON.stringify({ tier: btn.getAttribute('data-tier') || 'supporter' })
            }).then(function (r) { return r.json(); }).then(function (data) {
                btn.disabled = false;
                if (data.url) {
                    window.location.href = data.url;
                } else {
                    showStatus(data.error || "Billing isn't ready yet.", false);
                }
            }).catch(function () {
                btn.disabled = false;
                showStatus('Could not reach the server.', false);
            });
        });
    });
})();
